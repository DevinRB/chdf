// Causal checker (spec §8.2; R2 #236).
//
// Walks the full PlanNode tree bottom-up with per-node Facts (computed before any ancestor join drops
// `knownAt`, #187/#208) and evaluates all six checks of §8.2 against annotated roles only (§8.1, §8.5):
//   1. Windows and ordered kernels do not read forward;
//   2. Every joined input with `knownAt` (or `assumedLag`) satisfies `right.knownAt <= left.asOf`;
//   3. Every de-duplication (`latestBy`) is bounded by `asOf` / `knownAt`;
//   4. A bucket used as a join or as-of key is keyed on its end or its `knownAt`, not its start label;
//   5. No whole-sample aggregate feeds a row-level output;
//   6. With `granularity: "sequence"`, time-range frames (`roll({ window })`) are rejected in favour of
//      row frames on a total order, because range frames include same-timestamp peers (S17).
//
// Also lists every opaque node (`fn.*`, `aggFn.*`, `sql` fragment, `view`, `rawQuery`) as a NodePath.
// Pure (L10) and single-pass O(n) over the plan tree (L13).

import type { CausalCertificate, CausalFinding, Duration, FixedDuration, NodePath, Roles } from "../spec/contracts.ts";
import type { Node } from "./expr.ts";
import type { PlanNode } from "./plan.ts";
import { NO_PROOF, meets, prove, type Proof } from "./evidence.ts";
import { NONE, bounds, step, type Facts } from "./roles.ts";
import { sourceKey, type Col } from "./sql.ts";

const RANKED = /^(rowNumber|rank|denseRank)$/;

const quote = (s: string): string => JSON.stringify(s);

function durationText(d: Duration): string {
  if (d.kind === "calendar") return `${d.months}mo`;
  const ns = BigInt(d.ns);
  if (ns === 0n) return "0ns";
  if (ns % 86_400_000_000_000n === 0n) return `${ns / 86_400_000_000_000n}d`;
  if (ns % 3_600_000_000_000n === 0n) return `${ns / 3_600_000_000_000n}h`;
  if (ns % 60_000_000_000n === 0n) return `${ns / 60_000_000_000n}m`;
  if (ns % 1_000_000_000n === 0n) return `${ns / 1_000_000_000n}s`;
  if (ns % 1_000_000n === 0n) return `${ns / 1_000_000n}ms`;
  if (ns % 1_000n === 0n) return `${ns / 1_000n}us`;
  return `${ns}ns`;
}

/** An annotated role of `facts` — inferred roles are defaults only and never satisfy `checkCausal` (§8.1, §8.5). */
function annotated<K extends keyof Roles>(facts: Facts, key: K): Roles[K] | undefined {
  return facts.inferred.has(key) ? undefined : facts.roles[key];
}

/** Bare column name (peeling `nanToNull`, matching `roles.ts`). */
function colOf(node: Node | undefined): { readonly name: string; readonly side?: "left" | "right" } | undefined {
  const inner = node?.kind === "unary" && node.op === "NAN_TO_NULL" ? node.arg : node;
  return inner?.kind === "col" ? { name: inner.name, ...(inner.side ? { side: inner.side } : {}) } : undefined;
}

/** Fixed duration in nanoseconds, or undefined for calendar durations (not compared as fixed ns). */
function fixedNs(d: Duration | undefined): bigint | undefined {
  return d && d.kind === "fixed" ? BigInt(d.ns) : undefined;
}

/** Extract `col + d` (or bare `col`) on a given side, returning the column name and fixed shift in ns (0n for bare). */
function shiftedCol(node: Node, side: "left" | "right", dir: "plus" | "minus"): { readonly name: string; readonly shiftNs: bigint } | undefined {
  const bare = colOf(node);
  if (bare && bare.side === side) return { name: bare.name, shiftNs: 0n };
  if (node.kind === "builtin" && node.name === dir && node.args.length === 1) {
    const inner = colOf(node.args[0]);
    const ns = fixedNs(node.options.length);
    if (inner && inner.side === side && ns !== undefined) return { name: inner.name, shiftNs: ns };
  }
  return undefined;
}

/**
 * Whether `join`'s `on` / `where` enforces `right[rCol] + offsetNs <= left[lCol]` (or `<` / `=`).
 * Supports `r.col <= l.asOf`, `r.col.plus(d) <= l.asOf`, `r.col <= l.asOf.minus(d)`, and symmetric `>=` / `>` / `=`.
 */
function provesJoinBound(
  node: Extract<PlanNode, { kind: "join" }>,
  rCol: string,
  offsetNs: bigint | undefined,
  lCol: string,
): boolean {
  if (offsetNs === 0n && rCol === lCol && node.on.includes(lCol)) return true;
  if (offsetNs === undefined) return false; // calendar offset requires explicit bucket-end / knownAt column
  const todo: Node[] = [...node.where];
  while (todo.length) {
    const cur = todo.pop()!;
    if (cur.kind !== "bin") continue;
    if (cur.op === "AND") {
      todo.push(cur.lhs, cur.rhs);
      continue;
    }
    const pairs: (readonly [Node, Node])[] =
      cur.op === "LTE" || cur.op === "LT" ? [[cur.lhs, cur.rhs]]
      : cur.op === "GTE" || cur.op === "GT" ? [[cur.rhs, cur.lhs]]
      : cur.op === "EQ" ? [[cur.lhs, cur.rhs], [cur.rhs, cur.lhs]]
      : [];
    for (const [rExpr, lExpr] of pairs) {
      const r = shiftedCol(rExpr, "right", "plus");
      const l = shiftedCol(lExpr, "left", "minus");
      if (r && l && r.name === rCol && l.name === lCol && r.shiftNs + l.shiftNs >= offsetNs) return true;
    }
  }
  return false;
}

interface NodeState {
  readonly facts: Facts;
  readonly proof: Proof;
  readonly cols: readonly Col[];
  /** Columns bounded from above by a static `<=`/`<`/`=` filter beneath this node (for Check 3). */
  readonly boundedCols: ReadonlySet<string>;
  /** True when this node is a time-collapsed un-bucketed aggregate (for Check 5). */
  readonly wholeSample: boolean;
}

export interface CausalResult {
  readonly certificate: CausalCertificate;
  readonly assumedLags: readonly FixedDuration[];
}

export interface CausalOptions {
  readonly asOf?: string;
  readonly granularity?: "time" | "sequence";
}

/**
 * Run all six causal checks of spec §8.2 over `root`.
 * `scanInfo(database, table)` supplies the initial columns and declared roles of each scan leaf.
 */
export function checkCausalPlan(
  root: PlanNode,
  scanInfo: (database: string, table: string) => { readonly cols: readonly Col[]; readonly facts: Facts },
  options?: CausalOptions,
): CausalResult {
  const granularity: "time" | "sequence" = options?.granularity ?? "time";
  const explicitAsOf = options?.asOf;

  const assumptionSet = new Set<string>();
  const assume = (text: string): void => {
    assumptionSet.add(text);
  };
  const assumedLags: FixedDuration[] = [];
  const seenLag = new Set<string>();
  const recordLag = (lag: FixedDuration): void => {
    assume(`assumedLag: ${durationText(lag)}`);
    if (!seenLag.has(lag.ns)) {
      seenLag.add(lag.ns);
      assumedLags.push(lag);
    }
  };

  const violations: CausalFinding[] = [];
  const violate = (path: NodePath, verb: number, reason: string): void => {
    violations.push(Object.freeze({ path: Object.freeze([...path]), verb, reason }));
  };

  const opaque: NodePath[] = [];
  const markOpaque = (path: NodePath): void => {
    opaque.push(Object.freeze([...path]));
  };

  if (explicitAsOf !== undefined) assume(`asOf: ${quote(explicitAsOf)}`);

  /** Timeline columns on a frame (explicit asOf if present, plus annotated eventTime & knownAt). */
  const timelineOf = (state: NodeState): ReadonlySet<string> => {
    const out = new Set<string>();
    const colNames = new Set(state.cols.map((c) => c.name));
    if (explicitAsOf !== undefined && colNames.has(explicitAsOf)) out.add(explicitAsOf);
    const et = annotated(state.facts, "eventTime");
    if (et !== undefined) out.add(et);
    const ka = annotated(state.facts, "knownAt");
    if (ka !== undefined) out.add(ka.column);
    return out;
  };

  /** Effective left decision-time column at a join / asofJoin. */
  const leftAsOfOf = (state: NodeState): string | undefined => {
    const colNames = new Set(state.cols.map((c) => c.name));
    if (explicitAsOf !== undefined && colNames.has(explicitAsOf)) return explicitAsOf;
    const ka = annotated(state.facts, "knownAt");
    if (ka !== undefined && ka.offset === undefined) {
      assume(`knownAt: ${quote(ka.column)}`);
      return ka.column;
    }
    const et = annotated(state.facts, "eventTime");
    if (et !== undefined) {
      assume(`eventTime: ${quote(et)}`);
      return et;
    }
    return undefined;
  };

  /** Walk an expression tree for opaque nodes, forward reads (Check 1), whole-sample over() (Check 5), and sequence range frames (Check 6). */
  const walkExpr = (expr: Node, path: NodePath, verb: number, inputState: NodeState): void => {
    const timeline = timelineOf(inputState);
    const visit = (node: Node, at: NodePath, inWindow: boolean): void => {
      switch (node.kind) {
        case "call":
        case "aggCall":
        case "raw":
          markOpaque(at);
          if (node.kind === "raw") {
            node.parts.forEach((part, i) => {
              if (typeof part !== "string") visit(part, [...at, "parts", i], inWindow);
            });
          } else {
            node.params.forEach((p, i) => visit(p, [...at, "params", i], inWindow));
            node.args.forEach((arg, i) => visit(arg, [...at, "args", i], inWindow));
          }
          return;
        case "shift": {
          // Check 1: negative shift looks forward; positive shift on descending or non-timeline order looks forward.
          const first = node.orderBy[0];
          const firstCol = colOf(first?.expr)?.name;
          if (node.n < 0) {
            violate(at, verb, `shift(${node.n}) reads ${-node.n} row(s) forward.`);
          } else if (node.n > 0) {
            if (first?.dir === "desc") {
              violate(at, verb, `shift(${node.n}) over a descending order reads forward in time.`);
            } else if (timeline.size > 0 && firstCol !== undefined && !timeline.has(firstCol)) {
              violate(at, verb, `shift(${node.n}) ordered by ${quote(firstCol)} rather than the frame's time column can read future rows.`);
            } else if (firstCol !== undefined && timeline.has(firstCol)) {
              const et = annotated(inputState.facts, "eventTime");
              if (et === firstCol) assume(`eventTime: ${quote(et)}`);
            }
          }
          visit(node.arg, [...at, "arg"], inWindow);
          node.by.forEach((b, i) => visit(b, [...at, "by", i], inWindow));
          node.orderBy.forEach((k, i) => visit(k.expr, [...at, "orderBy", i, "expr"], inWindow));
          return;
        }
        case "window": {
          const { scope } = node;
          if (scope.kind === "over") {
            // Check 5 & Check 1: over() computes over the whole partition (future rows included) unless it is a causal ascending rank.
            const leaves: { readonly leaf: Extract<Node, { kind: "agg" }>; readonly leafAt: NodePath }[] = [];
            const collectLeaves = (n: Node, p: NodePath): void => {
              if (n.kind === "agg") { leaves.push({ leaf: n, leafAt: p }); return; }
              if (n.kind === "unary") collectLeaves(n.arg, [...p, "arg"]);
              else if (n.kind === "bin") { collectLeaves(n.lhs, [...p, "lhs"]); collectLeaves(n.rhs, [...p, "rhs"]); }
              else if (n.kind === "decimalDiv") { collectLeaves(n.num, [...p, "num"]); collectLeaves(n.den, [...p, "den"]); }
              else if (n.kind === "cast" || n.kind === "as") collectLeaves(n.arg, [...p, "arg"]);
              else if (n.kind === "in") { collectLeaves(n.arg, [...p, "arg"]); n.values.forEach((v, i) => collectLeaves(v, [...p, "values", i])); }
              else if (n.kind === "case") {
                n.branches.forEach(([c, v], i) => { collectLeaves(c, [...p, "branches", i, 0]); collectLeaves(v, [...p, "branches", i, 1]); });
                if (n.otherwise) collectLeaves(n.otherwise, [...p, "otherwise"]);
              } else if (n.kind === "builtin") n.args.forEach((a, i) => collectLeaves(a, [...p, "args", i]));
              else if (n.kind === "at") { collectLeaves(n.base, [...p, "base"]); collectLeaves(n.key, [...p, "key"]); }
            };
            collectLeaves(node.body, [...at, "body"]);
            for (const { leaf, leafAt } of leaves) {
              if (!RANKED.test(leaf.kernel)) {
                violate(at, verb, `over() feeds a whole-partition aggregate (${leaf.kernel}) into a row-level output, reading future rows.`);
              } else {
                const first = leaf.options.orderBy?.[0];
                const firstCol = colOf(first?.expr)?.name;
                if (first?.dir === "desc") {
                  violate(leafAt, verb, `${leaf.kernel}() over a descending order reads future rows.`);
                } else if (timeline.size > 0 && firstCol !== undefined && !timeline.has(firstCol)) {
                  violate(leafAt, verb, `${leaf.kernel}() ordered by ${quote(firstCol)} rather than the frame's time column reads future rows.`);
                } else if (granularity === "sequence" && (leaf.kernel === "rank" || leaf.kernel === "denseRank")) {
                  violate(leafAt, verb, `${leaf.kernel}() groups same-timestamp peers together; with granularity "sequence", use rowNumber() on a total order.`);
                }
              }
            }
          } else if (scope.kind === "cum") {
            const first = scope.orderBy[0];
            const firstCol = colOf(first?.expr)?.name;
            if (first?.dir === "desc") {
              violate(at, verb, "cum() over a descending order extends into future rows.");
            } else if (timeline.size > 0 && firstCol !== undefined && !timeline.has(firstCol)) {
              violate(at, verb, `cum() ordered by ${quote(firstCol)} rather than the frame's time column can read future rows.`);
            } else if (firstCol !== undefined && timeline.has(firstCol)) {
              const et = annotated(inputState.facts, "eventTime");
              if (et === firstCol) assume(`eventTime: ${quote(et)}`);
            }
          } else if (scope.kind === "roll") {
            if (scope.frame.kind === "time") {
              const onCol = colOf(scope.frame.on)?.name;
              if (granularity === "sequence") {
                violate(at, verb, 'roll({ window }) is a time-range frame that includes same-timestamp peers (S17); with granularity "sequence", use a row frame roll({ rows }) on a total order.');
              } else if (timeline.size > 0 && onCol !== undefined && !timeline.has(onCol)) {
                violate(at, verb, `roll({ window }) on ${quote(onCol)} does not align with the frame's time column.`);
              } else if (onCol !== undefined && timeline.has(onCol)) {
                const et = annotated(inputState.facts, "eventTime");
                if (et === onCol) assume(`eventTime: ${quote(et)}`);
              }
            } else {
              const first = scope.frame.orderBy[0];
              const firstCol = colOf(first?.expr)?.name;
              if (first?.dir === "desc") {
                violate(at, verb, "roll({ rows }) over a descending order extends into future rows.");
              } else if (timeline.size > 0 && firstCol !== undefined && !timeline.has(firstCol)) {
                violate(at, verb, `roll({ rows }) ordered by ${quote(firstCol)} rather than the frame's time column can read future rows.`);
              } else if (firstCol !== undefined && timeline.has(firstCol)) {
                const et = annotated(inputState.facts, "eventTime");
                if (et === firstCol) assume(`eventTime: ${quote(et)}`);
              }
            }
          }
          visit(node.body, [...at, "body"], true);
          scope.by.forEach((b, i) => visit(b, [...at, "scope", "by", i], true));
          if (scope.kind === "cum") scope.orderBy.forEach((k, i) => visit(k.expr, [...at, "scope", "orderBy", i, "expr"], true));
          else if (scope.kind === "roll") {
            if (scope.frame.kind === "rows") scope.frame.orderBy.forEach((k, i) => visit(k.expr, [...at, "scope", "frame", "orderBy", i, "expr"], true));
            else visit(scope.frame.on, [...at, "scope", "frame", "on"], true);
          }
          return;
        }
        case "unary":
        case "cast":
        case "as":
          visit(node.arg, [...at, "arg"], inWindow);
          return;
        case "bin":
          visit(node.lhs, [...at, "lhs"], inWindow);
          visit(node.rhs, [...at, "rhs"], inWindow);
          return;
        case "decimalDiv":
          visit(node.num, [...at, "num"], inWindow);
          visit(node.den, [...at, "den"], inWindow);
          return;
        case "in":
          visit(node.arg, [...at, "arg"], inWindow);
          node.values.forEach((v, i) => visit(v, [...at, "values", i], inWindow));
          return;
        case "case":
          node.branches.forEach(([c, v], i) => {
            visit(c, [...at, "branches", i, 0], inWindow);
            visit(v, [...at, "branches", i, 1], inWindow);
          });
          if (node.otherwise) visit(node.otherwise, [...at, "otherwise"], inWindow);
          return;
        case "at":
          visit(node.base, [...at, "base"], inWindow);
          visit(node.key, [...at, "key"], inWindow);
          return;
        case "builtin":
          node.args.forEach((a, i) => visit(a, [...at, "args", i], inWindow));
          return;
        case "lambda":
          visit(node.body, [...at, "body"], inWindow);
          return;
        case "agg":
          node.args.forEach((a, i) => visit(a, [...at, "args", i], inWindow));
          if (node.where) visit(node.where, [...at, "where"], inWindow);
          node.options.orderBy?.forEach((k, i) => visit(k.expr, [...at, "options", "orderBy", i, "expr"], inWindow));
          return;
        case "col":
        case "lit":
        case "param":
        case "relativeTime":
        case "var":
          return;
      }
    };
    visit(expr, path, false);
  };

  /** Check 4: a bucket used as a join or as-of key must be keyed on its end or its knownAt, not its start label. */
  const checkBucketKey = (
    verbKind: "join" | "asofJoin",
    side: "left" | "right",
    facts: Facts,
    keyCol: string,
    path: NodePath,
    verb: number,
  ): void => {
    const vi = annotated(facts, "validInterval");
    if (!vi) return;
    if ("column" in vi) {
      assume(`validInterval: ${quote(vi.column)} (${vi.label}, ${durationText(vi.step)})`);
      if (keyCol === vi.column && vi.label === "left") {
        violate(
          path,
          verb,
          `${verbKind}() keys ${side} side on left-labelled bucket ${quote(keyCol)} (bucket start); key on bucket end (label: "right") or knownAt instead.`,
        );
      }
    } else {
      assume(`validInterval: [${quote(vi[0])}, ${quote(vi[1])}]`);
      if (keyCol === vi[0]) {
        violate(
          path,
          verb,
          `${verbKind}() keys ${side} side on validInterval start ${quote(keyCol)}; key on interval end ${quote(vi[1])} or knownAt instead.`,
        );
      }
    }
  };

  /** Bottom-up traversal computing exact per-node Facts and running all checks at each node. */
  const analyze = (node: PlanNode, path: NodePath): NodeState => {
    switch (node.kind) {
      case "scan": {
        const info = scanInfo(node.database, node.table);
        const ka = annotated(info.facts, "knownAt");
        if (ka?.collapsed) {
          violate(path, 0, `Table ${node.database}.${node.table} declares knownAt ${quote(ka.column)} as collapsed; revisions were already folded without an asOf bound.`);
        }
        const lag = annotated(info.facts, "assumedLag");
        if (lag) recordLag(lag);
        return { facts: info.facts, proof: NO_PROOF, cols: info.cols, boundedCols: new Set(), wholeSample: false };
      }
      case "inline": {
        const cols: Col[] = node.columns.map(([name]) => ({ name, rt: { kind: "any", text: "", nullable: false } }));
        return { facts: NONE, proof: NO_PROOF, cols, boundedCols: new Set(), wholeSample: false };
      }
      case "view": {
        markOpaque(path);
        const empty: NodeState = { facts: NONE, proof: NO_PROOF, cols: [], boundedCols: new Set(), wholeSample: false };
        node.args.forEach(([, e], i) => walkExpr(e, [...path, "args", i, 1], 0, empty));
        return empty;
      }
      case "rawQuery": {
        markOpaque(path);
        const empty: NodeState = { facts: NONE, proof: NO_PROOF, cols: [], boundedCols: new Set(), wholeSample: false };
        node.parts.forEach((p, i) => { if (typeof p !== "string") walkExpr(p, [...path, "parts", i], 0, empty); });
        return empty;
      }
      case "filter": {
        const src = analyze(node.source, [...path, "source"]);
        const facts = step(node, [src.facts]);
        const proof = prove(node, [src.proof], [src.facts], src.cols, facts.verb);
        node.predicates.forEach((p, i) => walkExpr(p, [...path, "predicates", i], facts.verb, src));
        const boundedCols = new Set(src.boundedCols);
        for (const col of src.cols) {
          if (node.predicates.some((p) => bounds(p, col.name))) boundedCols.add(col.name);
        }
        return { facts, proof, cols: src.cols, boundedCols, wholeSample: src.wholeSample };
      }
      case "project": {
        const src = analyze(node.source, [...path, "source"]);
        const facts = step(node, [src.facts]);
        const outCols: Col[] =
          node.mode === "assign"
            ? [
                ...src.cols.filter((c) => !node.exprs.some(([n]) => n === c.name)),
                ...node.exprs.map(([name]) => ({ name, rt: { kind: "any" as const, text: "", nullable: false } })),
              ]
            : node.exprs.map(([name]) => ({ name, rt: { kind: "any" as const, text: "", nullable: false } }));
        const proof = prove(node, [src.proof], [src.facts], outCols, facts.verb);
        node.exprs.forEach(([, e], i) => walkExpr(e, [...path, "exprs", i, 1], facts.verb, src));
        const boundedCols = new Set<string>();
        if (node.mode === "assign") {
          for (const c of src.boundedCols) boundedCols.add(c);
          for (const [name, e] of node.exprs) {
            const inner = colOf(e)?.name;
            if (inner !== name) boundedCols.delete(name);
            if (inner !== undefined && src.boundedCols.has(inner)) boundedCols.add(name);
          }
        } else {
          for (const [name, e] of node.exprs) {
            const inner = colOf(e)?.name;
            if (inner !== undefined && src.boundedCols.has(inner)) boundedCols.add(name);
          }
        }
        return { facts, proof, cols: outCols, boundedCols, wholeSample: src.wholeSample };
      }
      case "drop": {
        const src = analyze(node.source, [...path, "source"]);
        const gone = new Set(node.names);
        const outCols = src.cols.filter((c) => !gone.has(c.name));
        const facts = step(node, [src.facts]);
        const proof = prove(node, [src.proof], [src.facts], outCols, facts.verb);
        const boundedCols = new Set([...src.boundedCols].filter((c) => !gone.has(c)));
        return { facts, proof, cols: outCols, boundedCols, wholeSample: src.wholeSample };
      }
      case "rename": {
        const src = analyze(node.source, [...path, "source"]);
        const to = new Map(node.pairs);
        const outCols = src.cols.map((c) => ({ ...c, name: to.get(c.name) ?? c.name }));
        const facts = step(node, [src.facts]);
        const proof = prove(node, [src.proof], [src.facts], outCols, facts.verb);
        const boundedCols = new Set([...src.boundedCols].map((c) => to.get(c) ?? c));
        return { facts, proof, cols: outCols, boundedCols, wholeSample: src.wholeSample };
      }
      case "aggregate": {
        const src = analyze(node.source, [...path, "source"]);
        const facts = step(node, [src.facts]);
        const outCols: Col[] = [
          ...(node.bucket && node.bucket.on.kind === "col" ? [{ name: node.bucket.on.name, rt: { kind: "any" as const, text: "", nullable: false } }] : []),
          ...node.keys.map(([name]) => ({ name, rt: { kind: "any" as const, text: "", nullable: false } })),
          ...node.measures.map(([name]) => ({ name, rt: { kind: "any" as const, text: "", nullable: false } })),
        ];
        const proof = prove(node, [src.proof], [src.facts], outCols, facts.verb);
        if (node.bucket) walkExpr(node.bucket.on, [...path, "bucket", "on"], facts.verb, src);
        node.keys.forEach(([, e], i) => walkExpr(e, [...path, "keys", i, 1], facts.verb, src));
        node.measures.forEach(([, e], i) => walkExpr(e, [...path, "measures", i, 1], facts.verb, src));
        // An un-bucketed aggregate that drops eventTime/knownAt from its group keys collapses the whole sample across time (Check 5).
        const keyCols = new Set(node.keys.map(([, e]) => colOf(e)?.name).filter((n): n is string => n !== undefined));
        const srcEt = annotated(src.facts, "eventTime");
        const srcKa = annotated(src.facts, "knownAt");
        const keepsTimeKey =
          node.bucket !== null ||
          (srcEt !== undefined && keyCols.has(srcEt)) ||
          (srcKa !== undefined && keyCols.has(srcKa.column)) ||
          (explicitAsOf !== undefined && keyCols.has(explicitAsOf));
        const wholeSample = !keepsTimeKey;
        const boundedCols = new Set<string>();
        for (const [name, e] of node.keys) {
          const inner = colOf(e)?.name;
          if (inner !== undefined && src.boundedCols.has(inner)) boundedCols.add(name);
        }
        return { facts, proof, cols: outCols, boundedCols, wholeSample };
      }
      case "latestBy": {
        const src = analyze(node.source, [...path, "source"]);
        const facts = step(node, [src.facts]);
        const proof = prove(node, [src.proof], [src.facts], src.cols, facts.verb);
        node.key.forEach((k, i) => walkExpr(k, [...path, "key", i], facts.verb, src));
        node.orderBy.forEach((k, i) => walkExpr(k.expr, [...path, "orderBy", i, "expr"], facts.verb, src));
        // Check 3: every de-duplication must be bounded by asOf / knownAt.
        const ka = annotated(src.facts, "knownAt");
        const et = annotated(src.facts, "eventTime");
        const colNames = new Set(src.cols.map((c) => c.name));
        let isBounded = false;
        if (ka !== undefined && ka.offset === undefined && src.facts.bounded) {
          assume(`knownAt: ${quote(ka.column)} (bounded before latestBy)`);
          isBounded = true;
        } else if (explicitAsOf !== undefined && colNames.has(explicitAsOf) && src.boundedCols.has(explicitAsOf)) {
          isBounded = true;
        } else if (ka === undefined && et !== undefined && src.boundedCols.has(et)) {
          assume(`eventTime: ${quote(et)} (bounded before latestBy)`);
          isBounded = true;
        }
        if (!isBounded) {
          violate(
            path,
            facts.verb,
            "latestBy() deduplicates rows without an asOf or knownAt upper bound; future revisions can fold into earlier rows.",
          );
        }
        return { facts, proof, cols: src.cols, boundedCols: src.boundedCols, wholeSample: src.wholeSample };
      }
      case "join":
      case "asofJoin": {
        const left = analyze(node.left, [...path, "left"]);
        const right = analyze(node.right, [...path, "right"]);
        const leftNames = new Set(left.cols.map((c) => c.name));
        const taken = (name: string): boolean => leftNames.has(name);
        const once = node.kind === "join" && (node.validate || meets(node, right.proof, right.facts) !== undefined);
        const facts = step(node, [left.facts, right.facts], taken, once);
        const onSet = new Set(node.on);
        const added =
          node.kind === "join" && (node.how === "semi" || node.how === "anti")
            ? []
            : right.cols
                .filter((c) => !onSet.has(c.name))
                .map((c) => ({ ...c, name: taken(c.name) ? c.name + node.rightSuffix : c.name }));
        const extra =
          node.kind === "asofJoin" && node.validate
            ? [{ name: node.validate.statusAs, rt: { kind: "enum" as const, text: "Enum8('valid' = 1, 'invalid' = 2, 'unmatched' = 3)", nullable: false } }]
            : [];
        const outCols: Col[] = [...left.cols, ...added, ...extra];
        const proof = prove(node, [left.proof, right.proof], [left.facts, right.facts], outCols, facts.verb);

        // Walk join expressions for opaque nodes.
        if (node.kind === "join") {
          node.where.forEach((w, i) => walkExpr(w, [...path, "where", i], facts.verb, left));
        } else {
          if (node.tieBreak !== "unique") {
            node.tieBreak.forEach((k, i) => walkExpr(k.expr, [...path, "tieBreak", i, "expr"], facts.verb, right));
          }
          if (node.validate) walkExpr(node.validate.valid, [...path, "validate", "valid"], facts.verb, right);
        }

        // Check 1: forward asofJoin looks ahead in time.
        if (node.kind === "asofJoin" && node.direction === "forward") {
          violate(path, facts.verb, 'asofJoin({ direction: "forward" }) reads future right-side rows.');
        }

        // Check 4: bucket keys must use bucket end or knownAt, not start label.
        for (const k of node.on) {
          checkBucketKey(node.kind, "left", left.facts, k, path, facts.verb);
          checkBucketKey(node.kind, "right", right.facts, k, path, facts.verb);
        }
        if (node.kind === "asofJoin") {
          checkBucketKey("asofJoin", "left", left.facts, node.time[0], path, facts.verb);
          checkBucketKey("asofJoin", "right", right.facts, node.time[1], path, facts.verb);
        }

        // Check 5: whole-sample aggregate feeding a row-level output.
        if (!left.wholeSample && right.wholeSample) {
          violate(path, facts.verb, `${node.kind}() joins a whole-sample aggregate onto a row-level frame, leaking future rows.`);
        } else if (left.wholeSample && !right.wholeSample) {
          violate(path, facts.verb, `${node.kind}() joins a row-level frame onto a whole-sample aggregate, leaking future rows.`);
        }

        // Check 2: joined right input with annotated knownAt or assumedLag must satisfy right.knownAt <= left.asOf.
        // Reads right.facts and left.facts directly, BEFORE the join drops knownAt (#187, #208).
        const rKnownAt = annotated(right.facts, "knownAt");
        const rLag = annotated(right.facts, "assumedLag");
        const rEventTime = annotated(right.facts, "eventTime");
        const lAsOf = leftAsOfOf(left);

        if (rKnownAt) {
          assume(`knownAt: ${quote(rKnownAt.column)}${rKnownAt.offset ? ` (+${durationText(rKnownAt.offset)})` : ""}`);
          if (rKnownAt.collapsed) {
            violate(path, facts.verb, `Joined right input's knownAt ${quote(rKnownAt.column)} has collapsed revisions (unbounded deduplication).`);
          }
          if (!lAsOf) {
            violate(
              path,
              facts.verb,
              `Joined right input declares knownAt ${quote(rKnownAt.column)}, but left input has no annotated eventTime/knownAt or asOf column to bound it against.`,
            );
          } else if (node.kind === "asofJoin") {
            const ok =
              node.direction === "backward" &&
              node.time[0] === lAsOf &&
              node.time[1] === rKnownAt.column &&
              rKnownAt.offset === undefined;
            if (!ok && node.direction !== "forward") {
              violate(
                path,
                facts.verb,
                `asofJoin() matches [${quote(node.time[0])}, ${quote(node.time[1])}], which does not enforce right.knownAt (${quote(rKnownAt.column)}${rKnownAt.offset ? ` + ${durationText(rKnownAt.offset)}` : ""}) <= left.asOf (${quote(lAsOf)}).`,
              );
            }
          } else {
            const offsetNs = rKnownAt.offset === undefined ? 0n : fixedNs(rKnownAt.offset);
            if (!provesJoinBound(node, rKnownAt.column, offsetNs, lAsOf)) {
              violate(
                path,
                facts.verb,
                `join() with right input carrying knownAt ${quote(rKnownAt.column)} does not enforce right.knownAt <= left.asOf (${quote(lAsOf)}).`,
              );
            }
          }
        } else if (rLag) {
          recordLag(rLag);
          const lagNs = BigInt(rLag.ns);
          if (!lAsOf) {
            violate(
              path,
              facts.verb,
              `Joined right input declares assumedLag ${durationText(rLag)}, but left input has no annotated eventTime/knownAt or asOf column to bound it against.`,
            );
          } else if (!rEventTime) {
            violate(path, facts.verb, `Joined right input declares assumedLag ${durationText(rLag)} without an annotated eventTime.`);
          } else if (node.kind === "asofJoin") {
            const ok = node.direction === "backward" && lagNs === 0n && node.time[0] === lAsOf && node.time[1] === rEventTime;
            if (!ok && node.direction !== "forward") {
              violate(
                path,
                facts.verb,
                `asofJoin() matches [${quote(node.time[0])}, ${quote(node.time[1])}], which does not enforce right.eventTime + assumedLag (${durationText(rLag)}) <= left.asOf (${quote(lAsOf)}).`,
              );
            }
          } else if (!provesJoinBound(node, rEventTime, lagNs, lAsOf)) {
            violate(
              path,
              facts.verb,
              `join() with right input carrying assumedLag ${durationText(rLag)} does not enforce right.eventTime + ${durationText(rLag)} <= left.asOf (${quote(lAsOf)}).`,
            );
          }
        }

        const boundedCols = new Set(left.boundedCols);
        return { facts, proof, cols: outCols, boundedCols, wholeSample: left.wholeSample && right.wholeSample };
      }
      case "union": {
        const inputs = node.inputs.map((inp, i) => analyze(inp, [...path, "inputs", i]));
        const facts = step(node, inputs.map((s) => s.facts));
        const outCols = inputs[0]!.cols;
        const proof = prove(node, inputs.map((s) => s.proof), inputs.map((s) => s.facts), outCols, facts.verb);
        const boundedCols = new Set([...inputs[0]!.boundedCols].filter((c) => inputs.every((s) => s.boundedCols.has(c))));
        return { facts, proof, cols: outCols, boundedCols, wholeSample: inputs.every((s) => s.wholeSample) };
      }
      case "sort": {
        const src = analyze(node.source, [...path, "source"]);
        const facts = step(node, [src.facts]);
        const proof = prove(node, [src.proof], [src.facts], src.cols, facts.verb);
        node.keys.forEach((k, i) => walkExpr(k.expr, [...path, "keys", i, "expr"], facts.verb, src));
        return { facts, proof, cols: src.cols, boundedCols: src.boundedCols, wholeSample: src.wholeSample };
      }
      case "annotate": {
        const src = analyze(node.source, [...path, "source"]);
        const facts = step(node, [src.facts]);
        const proof = prove(node, [src.proof], [src.facts], src.cols, facts.verb);
        const ka = annotated(facts, "knownAt");
        if (ka?.collapsed && !src.facts.folded) {
          violate(path, facts.verb, `withRoles() declares knownAt ${quote(ka.column)} as collapsed; revisions were already folded without an asOf bound.`);
        }
        const lag = annotated(facts, "assumedLag");
        if (lag) recordLag(lag);
        return { facts, proof, cols: src.cols, boundedCols: src.boundedCols, wholeSample: src.wholeSample };
      }
      case "distinct":
      case "limit":
      case "limitBy":
      case "expect": {
        const src = analyze(node.source, [...path, "source"]);
        const facts = step(node, [src.facts]);
        const proof = prove(node, [src.proof], [src.facts], src.cols, facts.verb);
        return { facts, proof, cols: src.cols, boundedCols: src.boundedCols, wholeSample: src.wholeSample };
      }
    }
  };

  analyze(root, []);

  const certificate: CausalCertificate = Object.freeze({
    ok: violations.length === 0 && opaque.length === 0,
    granularity,
    assumptions: Object.freeze([...assumptionSet]),
    violations: Object.freeze(violations),
    opaque: Object.freeze(opaque),
  });
  return { certificate, assumedLags: Object.freeze(assumedLags) };
}

/** Convenience helper building `scanInfo` from a frame's `sources` map and `declared` WeakMap. */
export function scanInfoFrom(
  sources: ReadonlyMap<string, readonly Col[]>,
  declared: WeakMap<readonly Col[], Facts>,
): (database: string, table: string) => { readonly cols: readonly Col[]; readonly facts: Facts } {
  return (database, table) => {
    const cols = sources.get(sourceKey(database, table)) ?? [];
    return { cols, facts: declared.get(cols) ?? NONE };
  };
}
