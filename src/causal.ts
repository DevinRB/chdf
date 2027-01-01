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

import type { CausalCertificate, CausalCheckOptions, CausalFinding, Duration, FixedDuration, Ledger, NodePath, Roles } from "../spec/contracts.ts";
import type { Node } from "./expr.ts";
import type { PlanNode } from "./plan.ts";
import { NO_PROOF, meets, prove, type Proof } from "./evidence.ts";
import { attachInspectHooks, formatCausalCertificate } from "./format.ts";
import { NONE, TEMPORAL_CAST, bounds, finalized, parseTemporalRt, peelTemporal, safeTemporalCastChain, step, type Facts } from "./roles.ts";
import { sourceKey, type Col } from "./sql.ts";
import { bucketRt, laterClockType, resolveUnionSchema, type RType } from "./types.ts";

const RANKED = /^(rowNumber|rank|denseRank)$/;
const ANY_RT: RType = Object.freeze({ kind: "any", text: "", nullable: false });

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

/** Bare column name (peeling `nanToNull` and lossless temporal precision/nullability casts, matching `roles.ts`). */
function colOf(
  node: Node | undefined,
  rtOf?: (ref: { readonly name: string; readonly side?: "left" | "right" }) => Col["rt"] | undefined,
): { readonly name: string; readonly side?: "left" | "right" } | undefined {
  let cur = node;
  const casts: string[] = [];
  while (cur) {
    if (cur.kind === "unary" && cur.op === "NAN_TO_NULL") cur = cur.arg;
    else if (cur.kind === "cast" && TEMPORAL_CAST.test(cur.to)) {
      casts.push(cur.to);
      cur = cur.arg;
    } else break;
  }
  if (cur?.kind !== "col") return undefined;
  const ref = { name: cur.name, ...(cur.side ? { side: cur.side } : {}) };
  if (casts.length) {
    const fromRt = rtOf?.(ref);
    if (!safeTemporalCastChain(fromRt, casts)) return undefined;
  }
  return ref;
}

/** Preserve temporal/column runtime types through projections so downstream temporal cast checks never see erased `any` types. */
function inferExprRt(expr: Node, srcCols: readonly Col[]): RType {
  if (expr.kind === "col") return srcCols.find((c) => c.name === expr.name)?.rt ?? ANY_RT;
  if (expr.kind === "unary" && expr.op === "NAN_TO_NULL") {
    const inner = inferExprRt(expr.arg, srcCols);
    return inner.kind === "any" ? inner : { ...inner, nullable: true };
  }
  if (expr.kind === "cast") {
    const parsed = parseTemporalRt(expr.to);
    if (!parsed) return ANY_RT;
    const inner = inferExprRt(expr.arg, srcCols);
    return inner.nullable && !parsed.nullable ? { ...parsed, nullable: true } : parsed;
  }
  if (expr.kind === "as") return parseTemporalRt(expr.type) ?? ANY_RT;
  return ANY_RT;
}

/** Preserve temporal runtime type for value-preserving aggregations (`max`, `min`, `first`, `last`, `argMax`, `argMin`). */
function inferAggRt(expr: Node, srcCols: readonly Col[]): RType {
  if (expr.kind === "agg" && /^(max|min|first|last|argMax|argMin)$/.test(expr.kernel) && expr.args[0]) {
    return inferExprRt(expr.args[0], srcCols);
  }
  return inferExprRt(expr, srcCols);
}

/** Fixed duration in nanoseconds, or undefined for calendar durations (not compared as fixed ns). */
function fixedNs(d: Duration | undefined): bigint | undefined {
  return d && d.kind === "fixed" ? BigInt(d.ns) : undefined;
}

/** Extract `col + d` (or bare `col`) on a given side, returning the column name and fixed shift in ns (0n for bare). */
function shiftedCol(
  node: Node,
  side: "left" | "right",
  dir: "plus" | "minus",
  rtOf?: (ref: { readonly name: string; readonly side?: "left" | "right" }) => Col["rt"] | undefined,
): { readonly name: string; readonly shiftNs: bigint } | undefined {
  const bare = colOf(node, rtOf);
  if (bare && bare.side === side) return { name: bare.name, shiftNs: 0n };
  if (node.kind === "builtin" && node.name === dir && node.args.length === 1) {
    const inner = colOf(node.args[0], rtOf);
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
  leftCols?: readonly Col[],
  rightCols?: readonly Col[],
): boolean {
  if (offsetNs === 0n && rCol === lCol && node.on.includes(lCol)) return true;
  if (offsetNs === undefined) return false; // calendar offset requires explicit bucket-end / knownAt column
  const rtOf = leftCols && rightCols
    ? (ref: { readonly name: string; readonly side?: "left" | "right" }): Col["rt"] | undefined =>
        (ref.side === "left" ? leftCols : rightCols).find((c) => c.name === ref.name)?.rt
    : undefined;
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
      const r = shiftedCol(rExpr, "right", "plus", rtOf);
      const l = shiftedCol(lExpr, "left", "minus", rtOf);
      if (r && l && r.name === rCol && l.name === lCol && r.shiftNs + l.shiftNs >= offsetNs) return true;
    }
  }
  return false;
}

interface TaintVia {
  readonly from: string;
  readonly path: NodePath;
  readonly verb: number;
  readonly origins: readonly CausalFinding[];
}

interface ColTaint {
  readonly direct: readonly CausalFinding[];
  readonly via: readonly TaintVia[];
}

const findingKey = (f: CausalFinding): string => `${f.verb}\0${f.path.join(".")}\0${f.reason}`;

function dedupFindings(list: readonly CausalFinding[]): readonly CausalFinding[] {
  if (list.length <= 1) return list;
  const seen = new Set<string>();
  const out: CausalFinding[] = [];
  for (const f of list) {
    const k = findingKey(f);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(f);
  }
  return out;
}

function originsOf(taint: ColTaint): readonly CausalFinding[] {
  const all: CausalFinding[] = [...taint.direct];
  for (const v of taint.via) all.push(...v.origins);
  return dedupFindings(all);
}

function mergeTaint(a: ColTaint | undefined, b: ColTaint | undefined): ColTaint | undefined {
  if (!a) return b;
  if (!b) return a;
  const direct = dedupFindings([...a.direct, ...b.direct]);
  const viaSeen = new Set<string>();
  const via: TaintVia[] = [];
  for (const v of [...a.via, ...b.via]) {
    const k = `${v.from}\0${v.verb}\0${v.path.join(".")}`;
    if (viaSeen.has(k)) continue;
    viaSeen.add(k);
    via.push(v);
  }
  return { direct, via };
}

function addDirect(existing: ColTaint | undefined, findings: readonly CausalFinding[]): ColTaint {
  return mergeTaint(existing, { direct: dedupFindings(findings), via: [] })!;
}

interface NodeState {
  readonly facts: Facts;
  readonly proof: Proof;
  readonly cols: readonly Col[];
  /** Columns bounded from above by a static `<=`/`<`/`=` filter beneath this node (for Check 3). */
  readonly boundedCols: ReadonlySet<string>;
  /** True when this node is a time-collapsed un-bucketed aggregate (for Check 5). */
  readonly wholeSample: boolean;
  /** Forward look-ahead taint attached to each column on this node (decision 0099). */
  readonly colTaint: ReadonlyMap<string, ColTaint>;
  /** Taint from active sortBy keys; enforced if a downstream limit/limitBy selects rows by it. */
  readonly sortTaint: readonly TaintVia[];
}

export interface CausalResult {
  readonly certificate: CausalCertificate;
  readonly assumedLags: readonly FixedDuration[];
}

export interface CausalOptions {
  readonly asOf?: string;
  readonly recordedAsOf?: string;
  readonly granularity?: "time" | "sequence";
  readonly vintagePolicy?: "strict" | "allowBackfill";
  readonly allowLookahead?: readonly string[];
}

/**
 * Run all six causal checks of spec §8.2 over `root`, with optional column-scoped
 * `allowLookahead` overrides and dual-clock `recordedAt` enforcement (decisions 0099, 0159).
 * `scanInfo(database, table)` supplies the initial columns and declared roles of each scan leaf.
 */
export function checkCausalPlan(
  root: PlanNode,
  scanInfo: (database: string, table: string) => { readonly cols: readonly Col[]; readonly facts: Facts },
  options?: CausalOptions,
): CausalResult {
  const granularity: "time" | "sequence" = options?.granularity ?? "time";
  const explicitAsOf = options?.asOf;
  const explicitRecordedAsOf = options?.recordedAsOf;
  const vintagePolicy: "strict" | "allowBackfill" = options?.vintagePolicy ?? "strict";
  const allowedList = options?.allowLookahead?.length ? [...new Set(options.allowLookahead)].sort() : [];
  const allowed = new Set<string>(allowedList);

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
  const seenViolation = new Set<string>();
  const pushFinding = (finding: CausalFinding): void => {
    const k = findingKey(finding);
    if (seenViolation.has(k)) return;
    seenViolation.add(k);
    violations.push(finding);
  };
  const makeFinding = (path: NodePath, verb: number, reason: string): CausalFinding =>
    Object.freeze({ path: Object.freeze([...path]), verb, reason });
  const violate = (path: NodePath, verb: number, reason: string): void => {
    pushFinding(makeFinding(path, verb, reason));
  };

  const opaque: NodePath[] = [];
  const markOpaque = (path: NodePath): void => {
    opaque.push(Object.freeze([...path]));
  };

  if (explicitAsOf !== undefined) assume(`asOf: ${quote(explicitAsOf)}`);
  if (explicitRecordedAsOf !== undefined) assume(`recordedAsOf: ${quote(explicitRecordedAsOf)}`);
  if (vintagePolicy === "allowBackfill") {
    assume('vintagePolicy: "allowBackfill" (permits recordedAt after asOf; enforces knownAt <= asOf)');
  }
  if (allowedList.length > 0) assume(`allowLookahead: [${allowedList.map(quote).join(", ")}]`);

  const inferredEventTimes = new Set<string>();
  const noteInferredEventTime = (state: NodeState): string | undefined => {
    const et = state.facts.roles.eventTime;
    if (et !== undefined && state.facts.inferred.has("eventTime")) {
      if (explicitAsOf === undefined || explicitAsOf !== et) inferredEventTimes.add(et);
      return et;
    }
    return undefined;
  };

  /** Timeline columns on a frame (explicit asOf if present, plus annotated eventTime & knownAt). */
  const timelineOf = (state: NodeState): ReadonlySet<string> => {
    const out = new Set<string>();
    const colNames = new Set(state.cols.map((c) => c.name));
    if (explicitAsOf !== undefined && colNames.has(explicitAsOf)) out.add(explicitAsOf);
    const et = annotated(state.facts, "eventTime");
    if (et !== undefined) out.add(et);
    else noteInferredEventTime(state);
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
    noteInferredEventTime(state);
    return undefined;
  };

  /** Effective left system-recording cutoff column: explicit recordedAsOf, else left's annotated recordedAt, else leftAsOf. */
  const leftRecordedAsOfOf = (state: NodeState, lAsOf: string | undefined): string | undefined => {
    const colNames = new Set(state.cols.map((c) => c.name));
    if (explicitRecordedAsOf !== undefined && colNames.has(explicitRecordedAsOf)) return explicitRecordedAsOf;
    const rec = annotated(state.facts, "recordedAt");
    if (rec !== undefined && rec.offset === undefined) {
      assume(`recordedAt: ${quote(rec.column)}`);
      return rec.column;
    }
    return lAsOf;
  };

  /** Visit every direct child expression of `n` with its NodePath. */
  const walkChildren = (n: Node, p: NodePath, fn: (child: Node, cp: NodePath) => void): void => {
    switch (n.kind) {
      case "raw": n.parts.forEach((part, i) => { if (typeof part !== "string") fn(part, [...p, "parts", i]); }); return;
      case "call": case "aggCall":
        n.params.forEach((a, i) => fn(a, [...p, "params", i]));
        n.args.forEach((a, i) => fn(a, [...p, "args", i]));
        return;
      case "unary": case "cast": case "as": fn(n.arg, [...p, "arg"]); return;
      case "bin": fn(n.lhs, [...p, "lhs"]); fn(n.rhs, [...p, "rhs"]); return;
      case "decimalDiv": fn(n.num, [...p, "num"]); fn(n.den, [...p, "den"]); return;
      case "in": fn(n.arg, [...p, "arg"]); n.values.forEach((v, i) => fn(v, [...p, "values", i])); return;
      case "inSubquery": fn(n.arg, [...p, "arg"]); return;
      case "case":
        n.branches.forEach(([c, v], i) => { fn(c, [...p, "branches", i, 0]); fn(v, [...p, "branches", i, 1]); });
        if (n.otherwise) fn(n.otherwise, [...p, "otherwise"]);
        return;
      case "at": fn(n.base, [...p, "base"]); fn(n.key, [...p, "key"]); return;
      case "dictGet":
        n.keys.forEach((k, i) => fn(k, [...p, "keys", i]));
        if (n.default) fn(n.default, [...p, "default"]);
        return;
      case "builtin":
      case "geo":
        n.args.forEach((a, i) => fn(a, [...p, "args", i]));
        return;
      case "lambda": fn(n.body, [...p, "body"]); return;
      case "agg":
        n.args.forEach((a, i) => fn(a, [...p, "args", i]));
        if (n.where) fn(n.where, [...p, "where"]);
        n.options.orderBy?.forEach((k, i) => fn(k.expr, [...p, "options", "orderBy", i, "expr"]));
        return;
      default: return;
    }
  };

  /** Collect every column name referenced inside `expr` (matching `side` when specified). Iterative for L13. */
  const exprRefs = (expr: Node, side?: "left" | "right" | "rightOrBare"): Set<string> => {
    const out = new Set<string>();
    const stack: Node[] = [expr];
    while (stack.length > 0) {
      const n = stack.pop()!;
      if (n.kind === "col") {
        const match =
          side === undefined
            ? n.side === undefined
            : side === "rightOrBare"
              ? n.side === "right" || n.side === undefined
              : n.side === side;
        if (match) out.add(n.name);
        continue;
      }
      if (n.kind === "shift") {
        stack.push(n.arg);
        for (const b of n.by) stack.push(b);
        for (const k of n.orderBy) stack.push(k.expr);
        continue;
      }
      if (n.kind === "window") {
        stack.push(n.body);
        for (const b of n.scope.by) stack.push(b);
        if (n.scope.kind === "cum") {
          for (const k of n.scope.orderBy) stack.push(k.expr);
        } else if (n.scope.kind === "roll") {
          if (n.scope.frame.kind === "rows") for (const k of n.scope.frame.orderBy) stack.push(k.expr);
          else stack.push(n.scope.frame.on);
        }
        continue;
      }
      walkChildren(n, [], (child) => { stack.push(child); });
    }
    return out;
  };

  /** Walk an expression tree for opaque nodes, forward reads (Check 1), whole-sample over() (Check 5), and sequence range frames (Check 6). */
  const walkExpr = (
    expr: Node,
    path: NodePath,
    verb: number,
    inputState: NodeState,
    report: (p: NodePath, v: number, r: string) => void = violate,
  ): void => {
    const timeline = timelineOf(inputState);
    const rtOf = (ref: { readonly name: string }): Col["rt"] | undefined => inputState.cols.find((x) => x.name === ref.name)?.rt;
    const checkOrder = (
      first: { readonly expr: Node; readonly dir: "asc" | "desc" } | undefined,
      at: NodePath,
      label: string,
      descMsg: string,
      nonTimeVerb: string,
      recordEventTime: boolean,
    ): boolean => {
      const firstCol = colOf(first?.expr, rtOf)?.name;
      if (first?.dir === "desc") { report(at, verb, descMsg); return false; }
      if (first !== undefined && firstCol === undefined) {
        report(at, verb, `${label} ordered by a non-bare expression cannot be verified as ascending in time and ${nonTimeVerb} future rows.`);
        return false;
      }
      if (timeline.size > 0 && firstCol !== undefined && !timeline.has(firstCol)) {
        report(at, verb, `${label} ordered by ${quote(firstCol)} rather than the frame's time column ${nonTimeVerb} future rows.`);
        return false;
      }
      if (recordEventTime && firstCol !== undefined && timeline.has(firstCol)) {
        const et = annotated(inputState.facts, "eventTime");
        if (et === firstCol) assume(`eventTime: ${quote(et)}`);
      }
      return true;
    };
    const visit = (node: Node, at: NodePath): void => {
      if (node.kind === "call" || node.kind === "aggCall" || node.kind === "raw") {
        markOpaque(at);
        walkChildren(node, at, visit);
        return;
      }
      if (node.kind === "shift") {
        if (node.n < 0) report(at, verb, `shift(${node.n}) reads ${-node.n} row(s) forward.`);
        else if (node.n > 0) checkOrder(node.orderBy[0], at, `shift(${node.n})`, `shift(${node.n}) over a descending order reads forward in time.`, "can read", true);
        visit(node.arg, [...at, "arg"]);
        node.by.forEach((b, i) => visit(b, [...at, "by", i]));
        node.orderBy.forEach((k, i) => visit(k.expr, [...at, "orderBy", i, "expr"]));
        return;
      }
      if (node.kind === "window") {
        const { scope } = node;
        if (scope.kind === "over") {
          const byTimeCol = scope.by.map((b) => colOf(b, rtOf)?.name).find((n): n is string => n !== undefined && timeline.has(n));
          if (inputState.wholeSample) {
            // Check 5 forbids whole-sample aggregates feeding a row-level output; input is already a whole-sample summary.
          } else if (byTimeCol !== undefined && granularity === "time") {
            const et = annotated(inputState.facts, "eventTime");
            const ka = annotated(inputState.facts, "knownAt");
            if (et === byTimeCol) assume(`eventTime: ${quote(et)}`);
            else if (ka?.column === byTimeCol) assume(`knownAt: ${quote(ka.column)}`);
          } else {
            const collectLeaves = (n: Node, p: NodePath): void => {
              if (n.kind !== "agg") { walkChildren(n, p, collectLeaves); return; }
              if (!RANKED.test(n.kernel)) {
                if (byTimeCol !== undefined) {
                  report(at, verb, `over({ by }) partitioned on ${quote(byTimeCol)} includes same-timestamp peers; with granularity "sequence", use a row frame roll({ rows }) on a total order.`);
                } else {
                  report(at, verb, `over() feeds a whole-partition aggregate (${n.kernel}) into a row-level output, reading future rows.`);
                }
              } else if (
                checkOrder(n.options.orderBy?.[0], p, `${n.kernel}()`, `${n.kernel}() over a descending order reads future rows.`, "reads", false) &&
                granularity === "sequence" &&
                (n.kernel === "rank" || n.kernel === "denseRank")
              ) {
                report(p, verb, `${n.kernel}() groups same-timestamp peers together; with granularity "sequence", use rowNumber() on a total order.`);
              }
            };
            collectLeaves(node.body, [...at, "body"]);
          }
        } else if (scope.kind === "cum") {
          checkOrder(scope.orderBy[0], at, "cum()", "cum() over a descending order extends into future rows.", "can read", true);
        } else if (scope.frame.kind === "time") {
          if (scope.frame.following !== undefined) {
            report(at, verb, `roll({ following: ${durationText(scope.frame.following)} }) reads ${durationText(scope.frame.following)} forward in time.`);
          }
          const onCol = colOf(scope.frame.on, rtOf)?.name;
          if (granularity === "sequence") {
            report(at, verb, 'roll({ window }) is a time-range frame that includes same-timestamp peers (S17); with granularity "sequence", use a row frame roll({ rows }) on a total order.');
          } else if (onCol === undefined) {
            report(at, verb, "roll({ window }) on a non-bare or lossy-cast expression cannot be verified against the frame's time column.");
          } else if (timeline.size > 0 && !timeline.has(onCol)) {
            report(at, verb, `roll({ window }) on ${quote(onCol)} does not align with the frame's time column.`);
          } else if (timeline.has(onCol)) {
            const et = annotated(inputState.facts, "eventTime");
            if (et === onCol) assume(`eventTime: ${quote(et)}`);
          }
        } else {
          if (scope.frame.following !== undefined) {
            report(at, verb, `roll({ following: ${scope.frame.following} }) reads ${scope.frame.following} row(s) forward.`);
          }
          checkOrder(scope.frame.orderBy[0], at, "roll({ rows })", "roll({ rows }) over a descending order extends into future rows.", "can read", true);
        }
        visit(node.body, [...at, "body"]);
        scope.by.forEach((b, i) => visit(b, [...at, "scope", "by", i]));
        if (scope.kind === "cum") scope.orderBy.forEach((k, i) => visit(k.expr, [...at, "scope", "orderBy", i, "expr"]));
        else if (scope.kind === "roll") {
          if (scope.frame.kind === "rows") scope.frame.orderBy.forEach((k, i) => visit(k.expr, [...at, "scope", "frame", "orderBy", i, "expr"]));
          else visit(scope.frame.on, [...at, "scope", "frame", "on"]);
        }
        return;
      }
      if (node.kind === "subquery") {
        const sub = analyze(node.plan, [...at, "plan"]);
        if (!inputState.wholeSample && sub.wholeSample) {
          report(at, verb, "subquery() embeds a whole-sample aggregate in a row-level frame, leaking future rows.");
        }
        return;
      }
      if (node.kind === "inSubquery") {
        visit(node.arg, [...at, "arg"]);
        const sub = analyze(node.plan, [...at, "plan"]);
        if (!inputState.wholeSample && sub.wholeSample) {
          report(at, verb, "isIn(frame) embeds a whole-sample frame in a row-level frame, leaking future rows.");
        }
        return;
      }
      walkChildren(node, at, visit);
    };
    visit(expr, path);
  };

  /** Emit a global violation when a row-selecting/partitioning operator reads a tainted column. */
  const violateTaintedOp = (
    path: NodePath,
    verb: number,
    taint: ColTaint,
    scopedReason: string,
  ): void => {
    if (allowed.size > 0) {
      violate(path, verb, scopedReason);
    } else {
      for (const f of originsOf(taint)) pushFinding(f);
    }
  };

  /** Evaluate an output column expression (in project or aggregate measures) and return any resulting ColTaint. */
  const evalColumnTaint = (
    outName: string,
    expr: Node,
    path: NodePath,
    verb: number,
    src: NodeState,
    preserveIdentity: boolean,
  ): ColTaint | undefined => {
    const direct: CausalFinding[] = [];
    walkExpr(expr, path, verb, src, (p, v, r) => direct.push(makeFinding(p, v, r)));
    const rtOf = (ref: { readonly name: string }): Col["rt"] | undefined => src.cols.find((x) => x.name === ref.name)?.rt;
    if (preserveIdentity && direct.length === 0 && colOf(expr, rtOf)?.name === outName) {
      return src.colTaint.get(outName);
    }
    const via: TaintVia[] = [];
    for (const ref of exprRefs(expr)) {
      const t = src.colTaint.get(ref);
      if (t) via.push({ from: ref, path, verb, origins: originsOf(t) });
    }
    if (direct.length === 0 && via.length === 0) return undefined;
    return { direct: dedupFindings(direct), via };
  };

  /** Check 4: a bucket used as a join or as-of key must be keyed on its end or its knownAt, not its start label. */
  const checkBucketKey = (
    verbKind: "join" | "asofJoin",
    side: "left" | "right",
    facts: Facts,
    keyCol: string,
    path: NodePath,
    verb: number,
    report: (p: NodePath, v: number, r: string) => void,
  ): void => {
    const vi = annotated(facts, "validInterval");
    if (!vi) return;
    if ("column" in vi) {
      assume(`validInterval: ${quote(vi.column)} (${vi.label}, ${durationText(vi.step)})`);
      if (keyCol === vi.column && vi.label === "left") {
        report(
          path,
          verb,
          `${verbKind}() keys ${side} side on left-labelled bucket ${quote(keyCol)} (bucket start); key on bucket end (label: "right") or knownAt instead.`,
        );
      }
    } else {
      assume(`validInterval: [${quote(vi[0])}, ${quote(vi[1])}]`);
      if (keyCol === vi[0]) {
        report(
          path,
          verb,
          `${verbKind}() keys ${side} side on validInterval start ${quote(keyCol)}; key on interval end ${quote(vi[1])} or knownAt instead.`,
        );
      }
    }
  };

  const EMPTY_TAINT: ReadonlyMap<string, ColTaint> = new Map();
  const NO_SORT_TAINT: readonly TaintVia[] = [];

  /** Check 3: verify a revision-folding deduplication (`latestBy` / `limitBy`) is bounded by `knownAt`/`asOf` (and `recordedAt` under `vintagePolicy: "strict"`). */
  const checkDedupBounds = (
    src: NodeState,
    path: NodePath,
    verb: number,
    opName: string,
    boundNote: string,
  ): void => {
    const ka = annotated(src.facts, "knownAt");
    const et = annotated(src.facts, "eventTime");
    const rec = annotated(src.facts, "recordedAt");
    const colNames = new Set(src.cols.map((c) => c.name));
    let isBounded = false;
    if (ka !== undefined) {
      if (ka.offset === undefined && src.boundedCols.has(ka.column)) {
        assume(`knownAt: ${quote(ka.column)} (bounded before ${boundNote})`);
        isBounded = true;
      }
    } else if (explicitAsOf !== undefined && colNames.has(explicitAsOf) && src.boundedCols.has(explicitAsOf)) {
      isBounded = true;
    } else if (et !== undefined && src.boundedCols.has(et)) {
      assume(`eventTime: ${quote(et)} (bounded before ${boundNote})`);
      isBounded = true;
    }
    if (!isBounded) {
      noteInferredEventTime(src);
      violate(
        path,
        verb,
        `${opName} deduplicates rows without an asOf or knownAt upper bound; future revisions can fold into earlier rows.`,
      );
    }
    if (rec !== undefined) {
      const recBounded = rec.offset === undefined && src.boundedCols.has(rec.column);
      if (vintagePolicy === "allowBackfill") {
        assume(`recordedAt: ${quote(rec.column)} (backfill permitted by vintagePolicy "allowBackfill")`);
      } else if (recBounded) {
        assume(`recordedAt: ${quote(rec.column)} (bounded before ${boundNote})`);
      } else {
        violate(
          path,
          verb,
          `${opName} deduplicates rows with unbounded recordedAt ${quote(rec.column)} under vintagePolicy "strict"; add an upper-bound filter on ${quote(rec.column)} before ${opName} or pass { vintagePolicy: "allowBackfill" }.`,
        );
      }
    }
  };

  /** Bottom-up traversal computing exact per-node Facts and running all checks at each node. */
  const analyze = (node: PlanNode, path: NodePath): NodeState => {
    switch (node.kind) {
      case "scan": {
        const info = scanInfo(node.database, node.table);
        const facts = node.final ? finalized(info.facts) : info.facts;
        const ka = annotated(facts, "knownAt");
        if (ka?.collapsed) {
          violate(
            path,
            0,
            node.final && !annotated(info.facts, "knownAt")?.collapsed
              ? `Table ${node.database}.${node.table} scanned with FINAL collapses revisions on knownAt ${quote(ka.column)} without an asOf bound.`
              : `Table ${node.database}.${node.table} declares knownAt ${quote(ka.column)} as collapsed; revisions were already folded without an asOf bound.`,
          );
        }
        const rec = annotated(facts, "recordedAt");
        if (rec?.collapsed) {
          if (vintagePolicy === "allowBackfill") {
            assume(`recordedAt: ${quote(rec.column)} (collapsed snapshot permitted by vintagePolicy "allowBackfill")`);
          } else {
            violate(
              path,
              0,
              node.final && !annotated(info.facts, "recordedAt")?.collapsed
                ? `Table ${node.database}.${node.table} scanned with FINAL collapses revisions on recordedAt ${quote(rec.column)} without a recordedAsOf bound (or pass { vintagePolicy: "allowBackfill" }).`
                : `Table ${node.database}.${node.table} declares recordedAt ${quote(rec.column)} as collapsed under vintagePolicy "strict" (bound recordedAt before deduplication or pass { vintagePolicy: "allowBackfill" }).`,
            );
          }
        }
        const lag = annotated(facts, "assumedLag");
        if (lag) recordLag(lag);
        return { facts, proof: NO_PROOF, cols: info.cols, boundedCols: new Set(), wholeSample: false, colTaint: EMPTY_TAINT, sortTaint: NO_SORT_TAINT };
      }
      case "inline": {
        const cols: Col[] = node.columns.map(([name, typeText]) => ({ name, rt: parseTemporalRt(typeText) ?? ANY_RT }));
        return { facts: NONE, proof: NO_PROOF, cols, boundedCols: new Set(), wholeSample: false, colTaint: EMPTY_TAINT, sortTaint: NO_SORT_TAINT };
      }
      case "view": {
        markOpaque(path);
        const empty: NodeState = { facts: NONE, proof: NO_PROOF, cols: [], boundedCols: new Set(), wholeSample: false, colTaint: EMPTY_TAINT, sortTaint: NO_SORT_TAINT };
        node.args.forEach(([, e], i) => walkExpr(e, [...path, "args", i, 1], 0, empty));
        return empty;
      }
      case "rawQuery": {
        markOpaque(path);
        const empty: NodeState = { facts: NONE, proof: NO_PROOF, cols: [], boundedCols: new Set(), wholeSample: false, colTaint: EMPTY_TAINT, sortTaint: NO_SORT_TAINT };
        node.parts.forEach((p, i) => { if (typeof p !== "string") walkExpr(p, [...path, "parts", i], 0, empty); });
        return empty;
      }
      case "filter": {
        const src = analyze(node.source, [...path, "source"]);
        const facts = step(node, [src.facts], undefined, undefined, src.cols);
        const proof = prove(node, [src.proof], [src.facts], src.cols, facts.verb);
        node.predicates.forEach((p, i) => {
          const predPath = [...path, "predicates", i];
          walkExpr(p, predPath, facts.verb, src);
          for (const ref of exprRefs(p)) {
            const t = src.colTaint.get(ref);
            if (t) {
              violateTaintedOp(
                predPath,
                facts.verb,
                t,
                `filter() depends on look-ahead column ${quote(ref)}; row filtering affects all columns and cannot be exempted with column-level allowLookahead (use expect(law.causal(), { assume: true }) for whole-frame hindsight analysis).`,
              );
            }
          }
        });
        const boundedCols = new Set(src.boundedCols);
        for (const col of src.cols) {
          if (node.predicates.some((p) => bounds(peelTemporal(p, (name, casts) => { const c = src.cols.find((x) => x.name === name); return c ? safeTemporalCastChain(c.rt, casts) : false; }), col.name))) boundedCols.add(col.name);
        }
        return { facts, proof, cols: src.cols, boundedCols, wholeSample: src.wholeSample, colTaint: src.colTaint, sortTaint: src.sortTaint };
      }
      case "project": {
        const src = analyze(node.source, [...path, "source"]);
        const facts = step(node, [src.facts], undefined, undefined, src.cols);
        const outCols: Col[] =
          node.mode === "assign"
            ? [
                ...src.cols.filter((c) => !node.exprs.some(([n]) => n === c.name)),
                ...node.exprs.map(([name, e]) => ({ name, rt: inferExprRt(e, src.cols) })),
              ]
            : node.exprs.map(([name, e]) => ({ name, rt: inferExprRt(e, src.cols) }));
        const proof = prove(node, [src.proof], [src.facts], outCols, facts.verb, undefined, undefined, src.cols);
        const colTaint = new Map<string, ColTaint>(node.mode === "assign" ? src.colTaint : []);
        node.exprs.forEach(([outName, e], i) => {
          const next = evalColumnTaint(outName, e, [...path, "exprs", i, 1], facts.verb, src, true);
          if (next) colTaint.set(outName, next);
          else colTaint.delete(outName);
        });
        const srcRtOf = (ref: { readonly name: string }): Col["rt"] | undefined => src.cols.find((x) => x.name === ref.name)?.rt;
        const boundedCols = new Set<string>();
        if (node.mode === "assign") {
          for (const c of src.boundedCols) boundedCols.add(c);
          for (const [name, e] of node.exprs) {
            const inner = colOf(e, srcRtOf)?.name;
            if (inner !== name) boundedCols.delete(name);
            if (inner !== undefined && src.boundedCols.has(inner)) boundedCols.add(name);
          }
        } else {
          for (const [name, e] of node.exprs) {
            const inner = colOf(e, srcRtOf)?.name;
            if (inner !== undefined && src.boundedCols.has(inner)) boundedCols.add(name);
          }
        }
        return { facts, proof, cols: outCols, boundedCols, wholeSample: src.wholeSample, colTaint, sortTaint: src.sortTaint };
      }
      case "drop": {
        const src = analyze(node.source, [...path, "source"]);
        const gone = new Set(node.names);
        const outCols = src.cols.filter((c) => !gone.has(c.name));
        const facts = step(node, [src.facts], undefined, undefined, src.cols);
        const proof = prove(node, [src.proof], [src.facts], outCols, facts.verb);
        const boundedCols = new Set([...src.boundedCols].filter((c) => !gone.has(c)));
        const colTaint = new Map<string, ColTaint>();
        for (const [col, taint] of src.colTaint) if (!gone.has(col)) colTaint.set(col, taint);
        return { facts, proof, cols: outCols, boundedCols, wholeSample: src.wholeSample, colTaint, sortTaint: src.sortTaint };
      }
      case "rename": {
        const src = analyze(node.source, [...path, "source"]);
        const to = new Map(node.pairs);
        const outCols = src.cols.map((c) => ({ ...c, name: to.get(c.name) ?? c.name }));
        const facts = step(node, [src.facts], undefined, undefined, src.cols);
        const proof = prove(node, [src.proof], [src.facts], outCols, facts.verb);
        const boundedCols = new Set([...src.boundedCols].map((c) => to.get(c) ?? c));
        const colTaint = new Map<string, ColTaint>();
        for (const [col, taint] of src.colTaint) colTaint.set(to.get(col) ?? col, taint);
        const sortTaint = src.sortTaint.map((s) => ({ ...s, from: to.get(s.from) ?? s.from }));
        return { facts, proof, cols: outCols, boundedCols, wholeSample: src.wholeSample, colTaint, sortTaint };
      }
      case "aggregate": {
        const src = analyze(node.source, [...path, "source"]);
        const facts = step(node, [src.facts], undefined, undefined, src.cols);
        const bucketCol: Col[] = [];
        if (node.bucket && node.bucket.on.kind === "col") {
          const bName = node.bucket.on.name;
          const inRt = src.cols.find((c) => c.name === bName)?.rt;
          const rt = inRt && inRt.kind !== "any" ? bucketRt(inRt, node.bucket.every, node.bucket.tz) : ANY_RT;
          bucketCol.push({ name: bName, rt });
        }
        const outCols: Col[] = [
          ...bucketCol,
          ...node.keys.map(([name, e]) => ({ name, rt: inferExprRt(e, src.cols) })),
          ...node.measures.map(([name, e]) => ({ name, rt: inferAggRt(e, src.cols) })),
        ];
        const proof = prove(node, [src.proof], [src.facts], outCols, facts.verb);
        if (node.bucket) {
          const bPath = [...path, "bucket", "on"];
          walkExpr(node.bucket.on, bPath, facts.verb, src);
          for (const ref of exprRefs(node.bucket.on)) {
            const t = src.colTaint.get(ref);
            if (t) {
              violateTaintedOp(
                bPath,
                facts.verb,
                t,
                `resample() bucket depends on look-ahead column ${quote(ref)}; time bucketing affects all groups and cannot be exempted with column-level allowLookahead.`,
              );
            }
          }
        }
        node.keys.forEach(([keyName, e], i) => {
          const kPath = [...path, "keys", i, 1];
          walkExpr(e, kPath, facts.verb, src);
          for (const ref of exprRefs(e)) {
            const t = src.colTaint.get(ref);
            if (t) {
              violateTaintedOp(
                kPath,
                facts.verb,
                t,
                `groupBy() key ${quote(keyName)} depends on look-ahead column ${quote(ref)}; grouping partitions all measures and cannot be exempted with column-level allowLookahead (use expect(law.causal(), { assume: true }) for whole-frame hindsight grouping).`,
              );
            }
          }
        });
        const colTaint = new Map<string, ColTaint>();
        node.measures.forEach(([measName, e], i) => {
          const next = evalColumnTaint(measName, e, [...path, "measures", i, 1], facts.verb, src, false);
          if (next) colTaint.set(measName, next);
        });
        const srcRtOf = (ref: { readonly name: string }): Col["rt"] | undefined => src.cols.find((x) => x.name === ref.name)?.rt;
        // An un-bucketed aggregate that drops eventTime/knownAt from its group keys collapses the whole sample across time (Check 5).
        const keyCols = new Set(node.keys.map(([, e]) => colOf(e, srcRtOf)?.name).filter((n): n is string => n !== undefined));
        const srcEt = annotated(src.facts, "eventTime");
        const srcKa = annotated(src.facts, "knownAt");
        const keepsTimeKey =
          node.modifier === undefined &&
          (node.bucket !== null ||
            (srcEt !== undefined && keyCols.has(srcEt)) ||
            (srcKa !== undefined && keyCols.has(srcKa.column)) ||
            (explicitAsOf !== undefined && keyCols.has(explicitAsOf)));
        const wholeSample = !keepsTimeKey;
        const boundedCols = new Set<string>();
        if (node.modifier === undefined) {
          for (const [name, e] of node.keys) {
            const inner = colOf(e, srcRtOf)?.name;
            if (inner !== undefined && src.boundedCols.has(inner)) boundedCols.add(name);
          }
        }
        for (const [name, e] of node.measures) {
          if (e.kind === "agg" && e.kernel === "max" && !e.where) {
            const inner = colOf(e.args[0], srcRtOf)?.name;
            if (inner !== undefined && src.boundedCols.has(inner)) boundedCols.add(name);
          }
        }
        return { facts, proof, cols: outCols, boundedCols, wholeSample, colTaint, sortTaint: NO_SORT_TAINT };
      }
      case "latestBy": {
        const src = analyze(node.source, [...path, "source"]);
        const facts = step(node, [src.facts], undefined, undefined, src.cols);
        const proof = prove(node, [src.proof], [src.facts], src.cols, facts.verb);
        node.key.forEach((k, i) => {
          const kPath = [...path, "key", i];
          walkExpr(k, kPath, facts.verb, src);
          for (const ref of exprRefs(k)) {
            const t = src.colTaint.get(ref);
            if (t) {
              violateTaintedOp(
                kPath,
                facts.verb,
                t,
                `latestBy() key depends on look-ahead column ${quote(ref)}; row deduplication affects all columns and cannot be exempted with column-level allowLookahead.`,
              );
            }
          }
        });
        node.orderBy.forEach((k, i) => {
          const oPath = [...path, "orderBy", i, "expr"];
          walkExpr(k.expr, oPath, facts.verb, src);
          for (const ref of exprRefs(k.expr)) {
            const t = src.colTaint.get(ref);
            if (t) {
              violateTaintedOp(
                oPath,
                facts.verb,
                t,
                `latestBy() orderBy depends on look-ahead column ${quote(ref)}; row deduplication affects all columns and cannot be exempted with column-level allowLookahead.`,
              );
            }
          }
        });
        // Check 3: every de-duplication must be bounded by asOf / knownAt (and recordedAt under vintagePolicy "strict").
        checkDedupBounds(src, path, facts.verb, "latestBy()", "latestBy");
        return { facts, proof, cols: src.cols, boundedCols: src.boundedCols, wholeSample: src.wholeSample, colTaint: src.colTaint, sortTaint: NO_SORT_TAINT };
      }
      case "join":
      case "asofJoin": {
        const left = analyze(node.left, [...path, "left"]);
        const right = analyze(node.right, [...path, "right"]);
        const leftNames = new Set(left.cols.map((c) => c.name));
        const taken = (name: string): boolean => leftNames.has(name);
        const once = node.kind === "join" && ((node.validate && node.expect !== "1:m") || meets(node, right.proof, right.facts) !== undefined);
        const facts = step(node, [left.facts, right.facts], taken, once, left.cols);
        const onSet = new Set(node.on);
        const makeNullable = (c: Col): Col => (c.rt.nullable || c.rt.kind === "any" ? c : { ...c, rt: { ...c.rt, nullable: true } });
        const rightOuter = node.how === "left" || (node.kind === "join" && node.how === "full");
        const leftOuter = node.kind === "join" && node.how === "full";
        const addedPairs: (readonly [string, Col])[] =
          node.kind === "join" && (node.how === "semi" || node.how === "anti")
            ? []
            : right.cols
                .filter((c) => !onSet.has(c.name))
                .map((c) => {
                  const renamed = { ...c, name: taken(c.name) ? c.name + node.rightSuffix : c.name };
                  return [c.name, rightOuter ? makeNullable(renamed) : renamed] as const;
                });
        const added = addedPairs.map(([, c]) => c);
        const extra =
          node.kind === "asofJoin" && node.validate
            ? [{ name: node.validate.statusAs, rt: { kind: "enum" as const, text: "Enum8('valid' = 1, 'invalid' = 2, 'unmatched' = 3)", nullable: false } }]
            : [];
        let leftOutCols: readonly Col[] = leftOuter
          ? left.cols.map((c) => (onSet.has(c.name) ? c : makeNullable(c)))
          : left.cols;
        if (node.kind === "join" && (node.knownAt || node.recordedAt)) {
          leftOutCols = leftOutCols.map((c) => {
            for (const pair of [node.knownAt, node.recordedAt]) {
              if (!pair || pair[0] !== c.name) continue;
              const rCol = right.cols.find((x) => x.name === pair[1]);
              if (!rCol) continue;
              const merged = laterClockType(c.rt, rCol.rt);
              if (typeof merged !== "string") return { ...c, rt: merged };
            }
            return c;
          });
        }
        const outCols: Col[] = [...leftOutCols, ...added, ...extra];
        const proof = prove(node, [left.proof, right.proof], [left.facts, right.facts], outCols, facts.verb, undefined, taken);

        // A left join whose right side matches at most once (asofJoin or unique/validated join) preserves left rows
        // untouched: look-ahead from the right side only taints the added right-side columns (decision 0099).
        const isLeftPreserving = node.how === "left" && (node.kind === "asofJoin" || once);
        const rightAddedNames = [...added.map((c) => c.name), ...extra.map((c) => c.name)];
        const colTaint = new Map<string, ColTaint>(left.colTaint);
        for (const [srcRightName, outRightCol] of addedPairs) {
          const rt = right.colTaint.get(srcRightName);
          if (rt) colTaint.set(outRightCol.name, rt);
        }

        const joinReport = (p: NodePath, v: number, reason: string, scopeToRight = true): void => {
          if (scopeToRight && isLeftPreserving && rightAddedNames.length > 0) {
            const finding = makeFinding(p, v, reason);
            for (const colName of rightAddedNames) {
              colTaint.set(colName, addDirect(colTaint.get(colName), [finding]));
            }
          } else {
            violate(p, v, reason);
          }
        };

        const reportTaintedJoinKey = (p: NodePath, ref: string, taint: ColTaint, what: string): void => {
          if (isLeftPreserving && rightAddedNames.length > 0) {
            const via: TaintVia = { from: ref, path: p, verb: facts.verb, origins: originsOf(taint) };
            for (const colName of rightAddedNames) {
              colTaint.set(colName, mergeTaint(colTaint.get(colName), { direct: [], via: [via] })!);
            }
          } else {
            violateTaintedOp(
              p,
              facts.verb,
              taint,
              `${node.kind}() ${what} depends on look-ahead column ${quote(ref)}; row-filtering or duplicating joins cannot be exempted with column-level allowLookahead.`,
            );
          }
        };

        // Walk join expressions for opaque nodes and tainted column references.
        for (const k of node.on) {
          const lt = left.colTaint.get(k);
          if (lt) reportTaintedJoinKey(path, k, lt, `join key ${quote(k)}`);
          const rt = right.colTaint.get(k);
          if (rt) reportTaintedJoinKey(path, k, rt, `right join key ${quote(k)}`);
        }
        if (node.kind === "join") {
          node.where.forEach((w, i) => {
            const wPath = [...path, "where", i];
            walkExpr(w, wPath, facts.verb, left);
            for (const ref of exprRefs(w, "left")) {
              const t = left.colTaint.get(ref);
              if (t) reportTaintedJoinKey(wPath, ref, t, "where predicate");
            }
            for (const ref of exprRefs(w, "right")) {
              const t = right.colTaint.get(ref);
              if (t) reportTaintedJoinKey(wPath, ref, t, "where predicate");
            }
          });
        } else {
          const lt = left.colTaint.get(node.time[0]);
          if (lt) reportTaintedJoinKey(path, node.time[0], lt, `left time column ${quote(node.time[0])}`);
          const rt = right.colTaint.get(node.time[1]);
          if (rt) reportTaintedJoinKey(path, node.time[1], rt, `right time column ${quote(node.time[1])}`);
          if (node.recordedAt) {
            if ("left" in node.recordedAt) {
              const lRecT = left.colTaint.get(node.recordedAt.left);
              if (lRecT) reportTaintedJoinKey(path, node.recordedAt.left, lRecT, `left recordedAt column ${quote(node.recordedAt.left)}`);
              const rRecT = right.colTaint.get(node.recordedAt.right);
              if (rRecT) reportTaintedJoinKey(path, node.recordedAt.right, rRecT, `right recordedAt column ${quote(node.recordedAt.right)}`);
            } else {
              const cPath = [...path, "recordedAt", "cutoff"];
              walkExpr(node.recordedAt.cutoff, cPath, facts.verb, right);
              const rRecT = right.colTaint.get(node.recordedAt.right);
              if (rRecT) reportTaintedJoinKey(cPath, node.recordedAt.right, rRecT, `right recordedAt column ${quote(node.recordedAt.right)}`);
            }
          }
          if (node.tieBreak !== "unique") {
            node.tieBreak.forEach((k, i) => {
              const tPath = [...path, "tieBreak", i, "expr"];
              walkExpr(k.expr, tPath, facts.verb, right);
              for (const ref of exprRefs(k.expr, "rightOrBare")) {
                const t = right.colTaint.get(ref);
                if (t) reportTaintedJoinKey(tPath, ref, t, "tieBreak");
              }
            });
          }
          if (node.validate) {
            const vPath = [...path, "validate", "valid"];
            walkExpr(node.validate.valid, vPath, facts.verb, right);
            for (const ref of exprRefs(node.validate.valid, "rightOrBare")) {
              const t = right.colTaint.get(ref);
              if (t) {
                const via: TaintVia = { from: ref, path: vPath, verb: facts.verb, origins: originsOf(t) };
                colTaint.set(node.validate.statusAs, mergeTaint(colTaint.get(node.validate.statusAs), { direct: [], via: [via] })!);
              }
            }
          }
        }

        // Check 1: forward asofJoin looks ahead in time.
        if (node.kind === "asofJoin" && node.direction === "forward") {
          joinReport(path, facts.verb, 'asofJoin({ direction: "forward" }) reads future right-side rows.', true);
        }

        // Check 4: bucket keys must use bucket end or knownAt, not start label.
        for (const k of node.on) {
          checkBucketKey(node.kind, "left", left.facts, k, path, facts.verb, (p, v, r) => joinReport(p, v, r, true));
          checkBucketKey(node.kind, "right", right.facts, k, path, facts.verb, (p, v, r) => joinReport(p, v, r, true));
        }
        if (node.kind === "asofJoin") {
          checkBucketKey("asofJoin", "left", left.facts, node.time[0], path, facts.verb, (p, v, r) => joinReport(p, v, r, true));
          checkBucketKey("asofJoin", "right", right.facts, node.time[1], path, facts.verb, (p, v, r) => joinReport(p, v, r, true));
        }

        // Check 5: whole-sample aggregate feeding a row-level output.
        if (!left.wholeSample && right.wholeSample) {
          joinReport(path, facts.verb, `${node.kind}() joins a whole-sample aggregate onto a row-level frame, leaking future rows.`, true);
        } else if (left.wholeSample && !right.wholeSample) {
          violate(path, facts.verb, `${node.kind}() joins a row-level frame onto a whole-sample aggregate, leaking future rows.`);
        }

        // Check 2: joined right input with annotated knownAt or assumedLag must satisfy right.knownAt <= left.asOf.
        // Reads right.facts and left.facts directly, BEFORE the join drops knownAt (#187, #208).
        const rKnownAt = annotated(right.facts, "knownAt");
        const rLag = annotated(right.facts, "assumedLag");
        const rEventTime = annotated(right.facts, "eventTime");
        const rRecordedAt = annotated(right.facts, "recordedAt");
        const lAsOf = leftAsOfOf(left);

        if (rKnownAt) {
          assume(`knownAt: ${quote(rKnownAt.column)}${rKnownAt.offset ? ` (+${durationText(rKnownAt.offset)})` : ""}`);
          if (rKnownAt.collapsed) {
            joinReport(path, facts.verb, `Joined right input's knownAt ${quote(rKnownAt.column)} has collapsed revisions (unbounded deduplication).`, true);
          }
          if (!lAsOf) {
            const inferredLeft = noteInferredEventTime(left);
            const hint = inferredLeft
              ? ` (note: ${quote(inferredLeft)} is inferred only; declare .withRoles({ eventTime: ${quote(inferredLeft)} }) or pass { asOf: ${quote(inferredLeft)} })`
              : "";
            joinReport(
              path,
              facts.verb,
              `Joined right input declares knownAt ${quote(rKnownAt.column)}, but left input has no annotated eventTime/knownAt or asOf column to bound it against${hint}.`,
              true,
            );
          } else if (node.kind === "asofJoin") {
            const ok =
              node.direction === "backward" &&
              node.time[0] === lAsOf &&
              node.time[1] === rKnownAt.column &&
              rKnownAt.offset === undefined;
            if (!ok && node.direction !== "forward") {
              joinReport(
                path,
                facts.verb,
                `asofJoin() matches [${quote(node.time[0])}, ${quote(node.time[1])}], which does not enforce right.knownAt (${quote(rKnownAt.column)}${rKnownAt.offset ? ` + ${durationText(rKnownAt.offset)}` : ""}) <= left.asOf (${quote(lAsOf)}).`,
                true,
              );
            }
          } else {
            const offsetNs = rKnownAt.offset === undefined ? 0n : fixedNs(rKnownAt.offset);
            if (!provesJoinBound(node, rKnownAt.column, offsetNs, lAsOf, left.cols, right.cols)) {
              joinReport(
                path,
                facts.verb,
                `join() with right input carrying knownAt ${quote(rKnownAt.column)} does not enforce right.knownAt <= left.asOf (${quote(lAsOf)}).`,
                true,
              );
            }
          }
        } else if (rLag) {
          recordLag(rLag);
          const lagNs = BigInt(rLag.ns);
          if (!lAsOf) {
            const inferredLeft = noteInferredEventTime(left);
            const hint = inferredLeft
              ? ` (note: ${quote(inferredLeft)} is inferred only; declare .withRoles({ eventTime: ${quote(inferredLeft)} }) or pass { asOf: ${quote(inferredLeft)} })`
              : "";
            joinReport(
              path,
              facts.verb,
              `Joined right input declares assumedLag ${durationText(rLag)}, but left input has no annotated eventTime/knownAt or asOf column to bound it against${hint}.`,
              true,
            );
          } else if (!rEventTime) {
            const inferredRight = noteInferredEventTime(right);
            const hint = inferredRight
              ? ` (note: ${quote(inferredRight)} is inferred only; declare .withRoles({ eventTime: ${quote(inferredRight)} }))`
              : "";
            joinReport(path, facts.verb, `Joined right input declares assumedLag ${durationText(rLag)} without an annotated eventTime${hint}.`, true);
          } else if (node.kind === "asofJoin") {
            const ok = node.direction === "backward" && lagNs === 0n && node.time[0] === lAsOf && node.time[1] === rEventTime;
            if (!ok && node.direction !== "forward") {
              joinReport(
                path,
                facts.verb,
                `asofJoin() matches [${quote(node.time[0])}, ${quote(node.time[1])}], which does not enforce right.eventTime + assumedLag (${durationText(rLag)}) <= left.asOf (${quote(lAsOf)}).`,
                true,
              );
            }
          } else if (!provesJoinBound(node, rEventTime, lagNs, lAsOf, left.cols, right.cols)) {
            joinReport(
              path,
              facts.verb,
              `join() with right input carrying assumedLag ${durationText(rLag)} does not enforce right.eventTime + ${durationText(rLag)} <= left.asOf (${quote(lAsOf)}).`,
              true,
            );
          }
        }

        // Dual-clock system-recording check (decision 0159): under vintagePolicy "strict", joined right input
        // carrying annotated recordedAt must satisfy right.recordedAt <= left.recordedAsOf (or static cutoff).
        if (rRecordedAt) {
          if (vintagePolicy === "allowBackfill") {
            assume(`recordedAt: ${quote(rRecordedAt.column)} (backfill permitted by vintagePolicy "allowBackfill")`);
          } else {
            assume(`recordedAt: ${quote(rRecordedAt.column)}${rRecordedAt.offset ? ` (+${durationText(rRecordedAt.offset)})` : ""}`);
            if (rRecordedAt.collapsed) {
              joinReport(
                path,
                facts.verb,
                `Joined right input's recordedAt ${quote(rRecordedAt.column)} has collapsed revisions (unbounded deduplication) under vintagePolicy "strict"; bound ${quote(rRecordedAt.column)} before deduplication or pass { vintagePolicy: "allowBackfill" }.`,
                true,
              );
            }
            const lRecAsOf = leftRecordedAsOfOf(left, lAsOf);
            const staticRightBound = rRecordedAt.offset === undefined && right.boundedCols.has(rRecordedAt.column);
            if (staticRightBound) {
              assume(`recordedAt: ${quote(rRecordedAt.column)} (bounded on right input)`);
            } else if (node.kind === "asofJoin") {
              const offsetFree = rRecordedAt.offset === undefined;
              const cutoffGuard =
                offsetFree &&
                node.recordedAt !== undefined &&
                "cutoff" in node.recordedAt &&
                node.recordedAt.right === rRecordedAt.column &&
                !(node.recordedAt.cutoff.kind === "param" && node.recordedAt.cutoff.optional);
              const pairGuard =
                offsetFree &&
                lRecAsOf !== undefined &&
                ((node.recordedAt !== undefined &&
                  "left" in node.recordedAt &&
                  node.recordedAt.left === lRecAsOf &&
                  node.recordedAt.right === rRecordedAt.column) ||
                  (node.direction === "backward" && node.time[0] === lRecAsOf && node.time[1] === rRecordedAt.column));
              if (cutoffGuard) {
                assume(`recordedAt: ${quote(rRecordedAt.column)} (bounded by asofJoin cutoff)`);
              } else if (pairGuard) {
                assume(`recordedAt: ${quote(rRecordedAt.column)} <= ${quote(lRecAsOf!)} (guarded by asofJoin)`);
              } else if (!lRecAsOf) {
                joinReport(
                  path,
                  facts.verb,
                  `Joined right input declares recordedAt ${quote(rRecordedAt.column)}, but left input has no annotated recordedAt, eventTime/knownAt, or recordedAsOf/asOf column to bound it against under vintagePolicy "strict" (pass asofJoin({ recordedAt }), filter ${quote(rRecordedAt.column)}, or pass { vintagePolicy: "allowBackfill" }).`,
                  true,
                );
              } else {
                joinReport(
                  path,
                  facts.verb,
                  `asofJoin() does not enforce right.recordedAt (${quote(rRecordedAt.column)}${rRecordedAt.offset ? ` + ${durationText(rRecordedAt.offset)}` : ""}) <= left.recordedAsOf (${quote(lRecAsOf)}) under vintagePolicy "strict"; pass asofJoin({ recordedAt: [${quote(lRecAsOf)}, ${quote(rRecordedAt.column)}] }), bound ${quote(rRecordedAt.column)} in filter(), or pass { vintagePolicy: "allowBackfill" }.`,
                  true,
                );
              }
            } else if (!lRecAsOf) {
              joinReport(
                path,
                facts.verb,
                `Joined right input declares recordedAt ${quote(rRecordedAt.column)}, but left input has no annotated recordedAt, eventTime/knownAt, or recordedAsOf/asOf column to bound it against under vintagePolicy "strict" (bound ${quote(rRecordedAt.column)} or pass { vintagePolicy: "allowBackfill" }).`,
                true,
              );
            } else {
              const recOffsetNs = rRecordedAt.offset === undefined ? 0n : fixedNs(rRecordedAt.offset);
              if (!provesJoinBound(node, rRecordedAt.column, recOffsetNs, lRecAsOf, left.cols, right.cols)) {
                joinReport(
                  path,
                  facts.verb,
                  `join() with right input carrying recordedAt ${quote(rRecordedAt.column)} does not enforce right.recordedAt (${quote(rRecordedAt.column)}) <= left.recordedAsOf (${quote(lRecAsOf)}) under vintagePolicy "strict"; bound ${quote(rRecordedAt.column)} in join({ where }) or filter(), or pass { vintagePolicy: "allowBackfill" }.`,
                  true,
                );
              } else {
                assume(`recordedAt: ${quote(rRecordedAt.column)} <= ${quote(lRecAsOf)}`);
              }
            }
          }
        }

        let boundedCols: Set<string>;
        if (node.kind === "join" && node.how === "full") {
          boundedCols = new Set();
        } else {
          boundedCols = new Set(left.boundedCols);
          if (node.kind === "join" && (node.how === "inner" || node.how === "cross")) {
            for (const c of right.boundedCols) {
              boundedCols.add(onSet.has(c) ? c : taken(c) ? c + node.rightSuffix : c);
            }
          }
          if (node.kind === "join" && node.knownAt && !(right.facts.roles.knownAt && !right.facts.roles.knownAt.offset && right.boundedCols.has(right.facts.roles.knownAt.column))) {
            boundedCols.delete(node.knownAt[0]);
          }
          if (node.kind === "join" && node.recordedAt && !(right.facts.roles.recordedAt && !right.facts.roles.recordedAt.offset && right.boundedCols.has(right.facts.roles.recordedAt.column))) {
            boundedCols.delete(node.recordedAt[0]);
          }
        }
        return { facts, proof, cols: outCols, boundedCols, wholeSample: left.wholeSample && right.wholeSample, colTaint, sortTaint: NO_SORT_TAINT };
      }
      case "union": {
        const inputs = node.inputs.map((inp, i) => analyze(inp, [...path, "inputs", i]));
        const facts = step(node, inputs.map((s) => s.facts));
        const outCols = node.byName
          ? resolveUnionSchema(inputs.map((s) => s.cols), node.allowMissing ?? true)
          : inputs[0]!.cols;
        const proof = prove(node, inputs.map((s) => s.proof), inputs.map((s) => s.facts), outCols, facts.verb);
        const boundedCols = new Set([...inputs[0]!.boundedCols].filter((c) => inputs.every((s) => s.boundedCols.has(c))));
        const colTaint = new Map<string, ColTaint>();
        for (const inp of inputs) {
          for (const [col, taint] of inp.colTaint) {
            colTaint.set(col, mergeTaint(colTaint.get(col), taint)!);
          }
        }
        return { facts, proof, cols: outCols, boundedCols, wholeSample: inputs.some((s) => s.wholeSample), colTaint, sortTaint: NO_SORT_TAINT };
      }
      case "sort": {
        const src = analyze(node.source, [...path, "source"]);
        const facts = step(node, [src.facts]);
        const proof = prove(node, [src.proof], [src.facts], src.cols, facts.verb);
        const sortTaint: TaintVia[] = [];
        node.keys.forEach((k, i) => {
          const kPath = [...path, "keys", i, "expr"];
          walkExpr(k.expr, kPath, facts.verb, src);
          for (const ref of exprRefs(k.expr)) {
            const t = src.colTaint.get(ref);
            if (t) sortTaint.push({ from: ref, path: kPath, verb: facts.verb, origins: originsOf(t) });
          }
        });
        return { facts, proof, cols: src.cols, boundedCols: src.boundedCols, wholeSample: src.wholeSample, colTaint: src.colTaint, sortTaint };
      }
      case "annotate": {
        const src = analyze(node.source, [...path, "source"]);
        const facts = step(node, [src.facts]);
        const proof = prove(node, [src.proof], [src.facts], src.cols, facts.verb);
        const ka = annotated(facts, "knownAt");
        if (ka?.collapsed && !src.facts.folded) {
          violate(path, facts.verb, `withRoles() declares knownAt ${quote(ka.column)} as collapsed; revisions were already folded without an asOf bound.`);
        }
        const rec = annotated(facts, "recordedAt");
        if (rec?.collapsed && !src.facts.foldedRecorded) {
          if (vintagePolicy === "allowBackfill") {
            assume(`recordedAt: ${quote(rec.column)} (collapsed snapshot permitted by vintagePolicy "allowBackfill")`);
          } else {
            violate(
              path,
              facts.verb,
              `withRoles() declares recordedAt ${quote(rec.column)} as collapsed under vintagePolicy "strict"; revisions were already folded without a recordedAsOf bound (or pass { vintagePolicy: "allowBackfill" }).`,
            );
          }
        }
        const lag = annotated(facts, "assumedLag");
        if (lag) recordLag(lag);
        for (const claim of node.roles.assumptions ?? []) {
          if (/\bnon-?causal\b/i.test(claim)) violate(path, facts.verb, claim);
        }
        return { facts, proof, cols: src.cols, boundedCols: src.boundedCols, wholeSample: src.wholeSample, colTaint: src.colTaint, sortTaint: src.sortTaint };
      }
      case "distinct": {
        const src = analyze(node.source, [...path, "source"]);
        const facts = step(node, [src.facts]);
        const proof = prove(node, [src.proof], [src.facts], src.cols, facts.verb);
        if (src.colTaint.size > 0) {
          if (allowed.size > 0) {
            const names = [...src.colTaint.keys()].sort().map(quote).join(", ");
            violate(
              path,
              facts.verb,
              `distinct() deduplicates across look-ahead column(s) ${names}; row deduplication affects all columns and cannot be exempted with column-level allowLookahead (use expect(law.causal(), { assume: true }) for whole-frame hindsight analysis).`,
            );
          } else {
            for (const taint of src.colTaint.values()) {
              for (const f of originsOf(taint)) pushFinding(f);
            }
          }
        }
        return { facts, proof, cols: src.cols, boundedCols: src.boundedCols, wholeSample: src.wholeSample, colTaint: src.colTaint, sortTaint: NO_SORT_TAINT };
      }
      case "explode": {
        const src = analyze(node.source, [...path, "source"]);
        const facts = step(node, [src.facts]);
        const srcCol = src.cols.find((c) => c.name === node.column);
        const itemRt = srcCol?.rt.item ?? { kind: "any" as const, text: "", nullable: true };
        const outCols: Col[] =
          node.as === node.column
            ? src.cols.map((c) => (c.name === node.column ? { name: node.as, rt: itemRt } : c))
            : [...src.cols, { name: node.as, rt: itemRt }];
        const proof = prove(node, [src.proof], [src.facts], outCols, facts.verb);
        const colTaint = new Map<string, ColTaint>(src.colTaint);
        const arrTaint = src.colTaint.get(node.column);
        if (arrTaint) {
          colTaint.set(node.as, arrTaint);
          if (!node.outer) {
            violateTaintedOp(
              path,
              facts.verb,
              arrTaint,
              `explode(${quote(node.column)}) drops rows with empty arrays based on look-ahead column ${quote(node.column)}; row filtering affects all columns and cannot be exempted with column-level allowLookahead.`,
            );
          }
        }
        const boundedCols = new Set(src.boundedCols);
        if (node.as === node.column) boundedCols.delete(node.column);
        return { facts, proof, cols: outCols, boundedCols, wholeSample: src.wholeSample, colTaint, sortTaint: NO_SORT_TAINT };
      }
      case "unpivot": {
        const src = analyze(node.source, [...path, "source"]);
        const facts = step(node, [src.facts]);
        const unpivoted = new Set(node.columns);
        const keptCols = src.cols.filter((c) => !unpivoted.has(c.name));
        const outCols: Col[] = [
          ...keptCols,
          { name: node.nameAs, rt: { kind: "string", text: "String", nullable: false } },
          { name: node.valueAs, rt: { kind: "any", text: "", nullable: true } },
        ];
        const proof = prove(node, [src.proof], [src.facts], outCols, facts.verb);
        const colTaint = new Map<string, ColTaint>();
        for (const [col, taint] of src.colTaint) {
          if (!unpivoted.has(col) && col !== node.nameAs && col !== node.valueAs) colTaint.set(col, taint);
        }
        let valTaint: ColTaint | undefined;
        for (const col of node.columns) {
          valTaint = mergeTaint(valTaint, src.colTaint.get(col));
        }
        if (valTaint) colTaint.set(node.valueAs, valTaint);
        const boundedCols = new Set([...src.boundedCols].filter((c) => !unpivoted.has(c) && c !== node.nameAs && c !== node.valueAs));
        return { facts, proof, cols: outCols, boundedCols, wholeSample: src.wholeSample, colTaint, sortTaint: NO_SORT_TAINT };
      }
      case "limit":
      case "limitBy": {
        const src = analyze(node.source, [...path, "source"]);
        const facts = step(node, [src.facts], undefined, undefined, src.cols);
        const proof = prove(node, [src.proof], [src.facts], src.cols, facts.verb);
        for (const s of src.sortTaint) {
          if (allowed.size > 0) {
            violate(
              path,
              facts.verb,
              `${node.kind}() after sorting by look-ahead column ${quote(s.from)} selects rows using future information; row selection cannot be exempted with column-level allowLookahead (use expect(law.causal(), { assume: true }) for whole-frame hindsight analysis).`,
            );
          } else {
            for (const f of s.origins) pushFinding(f);
          }
        }
        if (node.kind === "limitBy") {
          for (const b of node.by) {
            const t = src.colTaint.get(b);
            if (t) {
              violateTaintedOp(
                path,
                facts.verb,
                t,
                `limitBy() partitions by look-ahead column ${quote(b)}; row selection affects all columns and cannot be exempted with column-level allowLookahead.`,
              );
            }
          }
          // Check 3: limitBy (including dedup(..., { orderBy }) -> sortBy().limitBy(1)) folds revisions per key and requires the same bounds as latestBy().
          if (node.n > 0) {
            const isDedup = node.n === 1 && node.offset === 0;
            checkDedupBounds(src, path, facts.verb, isDedup ? "limitBy(1) / dedup()" : "limitBy()", isDedup ? "limitBy(1)/dedup" : "limitBy");
          }
        }
        return { facts, proof, cols: src.cols, boundedCols: src.boundedCols, wholeSample: src.wholeSample, colTaint: src.colTaint, sortTaint: src.sortTaint };
      }
      case "expect": {
        const src = analyze(node.source, [...path, "source"]);
        const facts = step(node, [src.facts]);
        const proof = prove(node, [src.proof], [src.facts], src.cols, facts.verb);
        return { facts, proof, cols: src.cols, boundedCols: src.boundedCols, wholeSample: src.wholeSample, colTaint: src.colTaint, sortTaint: src.sortTaint };
      }
    }
  };

  const rootState = analyze(root, []);

  // Resolve column-level look-ahead taint at the root against `allowLookahead` (decision 0099).
  for (const col of rootState.cols) {
    const taint = rootState.colTaint.get(col.name);
    if (!taint || allowed.has(col.name)) continue;
    for (const f of taint.direct) pushFinding(f);
    if (taint.via.length > 0) {
      if (allowed.size > 0) {
        for (const v of taint.via) {
          violate(v.path, v.verb, `Column ${quote(col.name)} (not in allowLookahead) depends on look-ahead column ${quote(v.from)}.`);
        }
      } else {
        for (const v of taint.via) {
          for (const f of v.origins) pushFinding(f);
        }
      }
    }
  }
  for (const s of rootState.sortTaint) {
    if (allowed.has(s.from) || rootState.colTaint.has(s.from)) continue;
    if (allowed.size > 0) {
      violate(s.path, s.verb, `sortBy() orders by look-ahead column ${quote(s.from)}, which is not listed in allowLookahead.`);
    } else {
      for (const f of s.origins) pushFinding(f);
    }
  }
  if (explicitRecordedAsOf !== undefined && rootState.colTaint.has(explicitRecordedAsOf)) {
    violate(
      [],
      rootState.facts.verb,
      `recordedAsOf column ${quote(explicitRecordedAsOf)} carries look-ahead taint and cannot certify system-recording time causality.`,
    );
  }

  noteInferredEventTime(rootState);
  const baseCert = {
    ok: violations.length === 0 && opaque.length === 0,
    granularity,
    assumptions: Object.freeze([...assumptionSet]),
    violations: Object.freeze(violations),
    opaque: Object.freeze(opaque),
  };
  const text = formatCausalCertificate(baseCert, [...inferredEventTimes].sort());
  const certificate: CausalCertificate = { ...baseCert, text };
  attachInspectHooks(certificate, () => certificate.text);
  Object.freeze(certificate);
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

/**
 * Derive `checkCausal()` options from a frame's ledger and output fields so `seal()` and `chdf check`
 * apply identical semantics: pick the latest `causal` law and drop `allowLookahead`/`recordedAsOf`
 * references to columns no longer present in the frame's output schema.
 */
export function causalCheckOptions(
  ledger: Ledger,
  infoFields: readonly { readonly name: string }[],
): { readonly options: CausalCheckOptions; readonly allowLookahead: readonly string[] } {
  const presentCols = infoFields.length > 0 ? new Set(infoFields.map((c) => c.name)) : undefined;
  let causalLaw: Extract<(typeof ledger.laws)[number]["law"], { readonly kind: "causal" }> | undefined;
  for (let i = ledger.laws.length - 1; i >= 0; i--) {
    const entry = ledger.laws[i]!.law;
    if (entry.kind === "causal") {
      causalLaw = entry;
      break;
    }
  }
  const allowLookahead =
    causalLaw?.allowLookahead?.length
      ? Object.freeze(presentCols ? causalLaw.allowLookahead.filter((name) => presentCols.has(name)) : [...causalLaw.allowLookahead])
      : Object.freeze([]);
  const recordedAsOf =
    causalLaw?.recordedAsOf !== undefined && (!presentCols || presentCols.has(causalLaw.recordedAsOf))
      ? causalLaw.recordedAsOf
      : undefined;
  const options: CausalCheckOptions = {
    granularity: causalLaw ? causalLaw.granularity : "time",
    ...(allowLookahead.length ? { allowLookahead } : {}),
    ...(recordedAsOf !== undefined ? { recordedAsOf } : {}),
    ...(causalLaw?.vintagePolicy !== undefined ? { vintagePolicy: causalLaw.vintagePolicy } : {}),
  };
  return { options, allowLookahead };
}
