// Pass 2: result-preserving rewrites (spec §10, L3).
//
// A rewrite takes a plan that pass 1 bound and gives one that means the same rows. It is untrusted (§3.5): the kernel binds
// what it gives again and confirms what no result-preserving rewrite can change, the schema, the roles, the parameters and the
// ledger (`confirm` in bind.ts), and `sql({ rewrites: false })` skips the pass so that the two can be compared (L3).
//
// Alongside predicate pushdown (`pushIntoJoin`), pass 2 lowers filter-only inner joins to semi-joins (§10) and computes per-node
// live column sets (projection pushdown / column pruning) so inner stages and join inputs never project unused columns.

import { allowedCalls } from "./classify.ts";
import { nodeType, type Node } from "./expr.ts";
import type { PlanNode } from "./plan.ts";
import { named as roleColumns } from "./roles.ts";

export interface Place {
  readonly up: Place | null;
  readonly key: string | number;
}

export interface At {
  readonly place: Place;
  readonly verb: number;
}

export interface Origin {
  readonly at: At;
  readonly below: ReadonlyMap<string, At>;
}

export interface Rewritten {
  readonly root: PlanNode;
  readonly origin: ReadonlyMap<object, Origin>;
  readonly live?: ReadonlyMap<PlanNode, ReadonlySet<string>>;
}

export interface Context {
  names(node: PlanNode): readonly string[];
  failable(predicate: Node): boolean;
  colKind?(node: PlanNode, name: string): string | undefined;
  canSemi?(join: Join, deduped: boolean): boolean;
  canPruneAsofRight?(asof: AsofJoin): boolean;
}

type Join = Extract<PlanNode, { kind: "join" }>;
type AsofJoin = Extract<PlanNode, { kind: "asofJoin" }>;
type Filter = Extract<PlanNode, { kind: "filter" }>;
type Project = Extract<PlanNode, { kind: "project" }>;

export interface Push {
  readonly left: readonly number[];
  readonly right: readonly (readonly [index: number, predicate: Node])[];
  readonly how?: Join["how"];
}

export type Rule = (filter: Filter, join: Join, context: Context) => Push | undefined;

/** Iterative expression DAG walk (L13). Stops early when `visit` returns `true`. */
export function walkExpr(root: Node, visit: (node: { kind?: string; name?: string; side?: string }) => boolean | void): boolean {
  const todo: unknown[] = [root];
  const seen = new WeakSet<object>();
  while (todo.length) {
    const value = todo.pop();
    if (value === null || typeof value !== "object" || seen.has(value)) continue;
    seen.add(value);
    if (visit(value as { kind?: string; name?: string; side?: string })) return true;
    if ((value as { kind?: unknown }).kind === "subquery") continue;
    if ((value as { kind?: unknown }).kind === "inSubquery") {
      todo.push((value as { arg: unknown }).arg);
      continue;
    }
    for (const part of Object.values(value)) todo.push(part);
  }
  return false;
}

/** The columns an expression reads by name, or nothing where it reads a side of a join (a reference only a join's `where` holds). */
export function reads(root: Node): ReadonlySet<string> | undefined {
  const found = new Set<string>();
  return walkExpr(root, (n) => {
    if (n.kind !== "col") return;
    if (n.side) return true;
    found.add(n.name!);
  }) ? undefined : found;
}

function addCols(root: Node, targets: readonly Set<string>[], side?: "left" | "right"): void {
  walkExpr(root, (n) => {
    if (n.kind === "col" && (side ? n.side === side || (side === "left" && !n.side) : !n.side)) for (const s of targets) s.add(n.name!);
  });
}

const NON_DROPPABLE = /^(param|relativeTime|window|shift|call|aggCall|raw|as|subquery|inSubquery)$/;
const isDroppable = (root: Node, failable: (expr: Node) => boolean, allowAgg = false): boolean =>
  !walkExpr(root, (n) => n.kind !== undefined && (NON_DROPPABLE.test(n.kind) || (!allowAgg && n.kind === "agg"))) && !failable(root);

function renamed(root: Node, names: ReadonlyMap<string, string>): Node {
  if (!walkExpr(root, (n) => n.kind === "col" && !n.side && names.has(n.name!) && names.get(n.name!) !== n.name)) return root;
  const copy = (value: unknown): unknown => {
    if (value === null || typeof value !== "object") return value;
    if (Array.isArray(value)) return Object.freeze(value.map(copy));
    const node = value as { kind?: string; name?: string; arg?: Node };
    if (node.kind === "subquery") return value;
    const made = Object.freeze(
      node.kind === "inSubquery"
        ? { ...node, arg: copy(node.arg) as Node }
        : node.kind === "col" && names.has(node.name!)
          ? { ...node, name: names.get(node.name!)! }
          : Object.fromEntries(Object.entries(value).map(([key, part]) => [key, copy(part)])),
    );
    const type = nodeType.get(value as Node);
    if (type) nodeType.set(made as Node, type);
    if (allowedCalls.has(value)) allowedCalls.add(made);
    return made;
  };
  return copy(root) as Node;
}

/** Push predicates into join inputs (§10, pass 2). */
export const pushIntoJoin: Rule = (filter, join, context) => {
  if (join.how === "full") return undefined;
  const left = new Set(context.names(join.left));
  const outOfRight = new Map<string, string>();
  if (join.how === "inner" || join.how === "left" || join.how === "cross") {
    for (const name of context.names(join.right)) if (!join.on.includes(name)) outOfRight.set(left.has(name) ? name + join.rightSuffix : name, name);
  }
  if (join.knownAt) left.delete(join.knownAt[0]);
  if (join.recordedAt) left.delete(join.recordedAt[0]);
  const push: { left: number[]; right: (readonly [number, Node])[] } = { left: [], right: [] };
  filter.predicates.forEach((predicate, i) => {
    const names = reads(predicate);
    if (!names) return;
    if ([...names].every((name) => left.has(name))) {
      if (join.how === "left" || !context.failable(predicate)) push.left.push(i);
    } else if ((join.how === "inner" || join.how === "cross") && names.size && [...names].every((name) => outOfRight.has(name))) {
      if (!context.failable(predicate)) push.right.push([i, renamed(predicate, outOfRight)]);
    }
  });
  return push.left.length || push.right.length ? push : undefined;
};

export const RULES: readonly Rule[] = [pushIntoJoin];
export const testing: { rules: readonly Rule[] | undefined } = { rules: undefined };

const next = (node: PlanNode): "source" | "left" | "inputs" | undefined =>
  "source" in node ? "source" : node.kind === "join" || node.kind === "asofJoin" ? "left" : node.kind === "union" ? "inputs" : undefined;
const child = (node: PlanNode, key: "source" | "left" | "inputs"): PlanNode =>
  key === "inputs" ? (node as Extract<PlanNode, { kind: "union" }>).inputs[0]! : (node as unknown as Record<string, PlanNode>)[key]!;
const childPlace = (here: Place, key: "source" | "left" | "inputs"): Place =>
  key === "inputs" ? { up: { up: here, key: "inputs" }, key: 0 } : { up: here, key };
const at = (up: Place | null, key: string | number, verb: number): At => ({ place: { up, key }, verb });

/** Pass 2 over a plan: predicate pushdown, filter-only join -> semi-join lowering, and projection pushdown (L3, L13). */
export function rewrite(root: PlanNode, rules: readonly Rule[], context: Context): Rewritten {
  const origin = new Map<object, Origin>();
  const stands = new Map<object, PlanNode>();
  const written = (node: PlanNode): PlanNode => stands.get(node) ?? node;
  const made = <T extends PlanNode>(node: T, like: PlanNode): T => {
    const frozen = Object.freeze(node);
    stands.set(frozen, written(like));
    return frozen;
  };
  const record = <T extends PlanNode>(node: T, like: PlanNode, where: At, below: ReadonlyMap<string, At> = new Map()): T => {
    const frozen = made(node, like);
    origin.set(frozen, Object.freeze({ at: where, below }));
    return frozen;
  };
  const knownSafe = new WeakSet<Node>();
  const ask: Context = {
    names: (node) => context.names(written(node)),
    failable: (predicate) => (knownSafe.has(predicate) ? false : context.failable(predicate)),
    colKind: context.colKind ? (node, name) => context.colKind!(written(node), name) : undefined,
    canSemi: context.canSemi ? (join, deduped) => context.canSemi!(written(join) as Join, deduped) : undefined,
    canPruneAsofRight: context.canPruneAsofRight ? (asof) => context.canPruneAsofRight!(written(asof) as AsofJoin) : undefined,
  };
  const renameExpr = (expr: Node, names: ReadonlyMap<string, string>): Node => {
    const out = renamed(expr, names);
    if (out !== expr && !ask.failable(expr)) knownSafe.add(out);
    return out;
  };
  const tops = new Map<PlanNode, number>();
  const seenNodes = new WeakSet<PlanNode>();
  const sharedNodes = new WeakSet<PlanNode>();
  const chain = (top: PlanNode, place: Place): PlanNode => {
    const nodes: PlanNode[] = [];
    const places: Place[] = [];
    for (let node: PlanNode | undefined = top, here = place; node; ) {
      nodes.push(node);
      places.push(here);
      const key = next(node);
      if (!key) break;
      node = child(node, key);
      here = childPlace(here, key);
    }
    tops.set(top, nodes.length - 1);
    let below: PlanNode | undefined;
    for (let i = nodes.length - 1; i >= 0; i--) {
      const node = nodes[i]!;
      const key = next(node);
      const was = key ? child(node, key) : undefined;
      const verb = nodes.length - 1 - i;
      let now: PlanNode = node;
      if (node.kind === "join" || node.kind === "asofJoin") {
        const right = chain(node.right, { up: places[i]!, key: "right" });
        if (below !== was || right !== node.right) now = made({ ...node, left: below!, right } as PlanNode, node);
        if (right !== node.right && !origin.has(right)) origin.set(now, Object.freeze({ at: { place: places[i]!, verb }, below: new Map([["right", at(places[i]!, "right", tops.get(node.right)!)]]) }));
      } else if (node.kind === "union") {
        const inputsPlace: Place = { up: places[i]!, key: "inputs" };
        const rest = node.inputs.slice(1).map((inp, j) => chain(inp, { up: inputsPlace, key: j + 1 }));
        if (below !== was || rest.some((r, j) => r !== node.inputs[j + 1])) {
          now = made({ ...node, inputs: Object.freeze([below!, ...rest]) }, node);
          const moved = new Map<string, At>();
          rest.forEach((r, j) => {
            if (r !== node.inputs[j + 1] && !origin.has(r)) moved.set(`inputs/${j + 1}`, at(inputsPlace, j + 1, tops.get(node.inputs[j + 1]!)!));
          });
          if (moved.size) origin.set(now, Object.freeze({ at: { place: places[i]!, verb }, below: moved }));
        }
      } else if (key && below !== was) now = made({ ...node, [key]: below! } as PlanNode, node);
      if (now.kind === "filter") now = pushDown(now, { place: places[i]!, verb }, { place: places[i + 1]!, verb: verb - 1 }, false, true);
      if (seenNodes.has(now)) sharedNodes.add(now);
      else seenNodes.add(now);
      below = now;
    }
    return below!;
  };
  const DAY_NS = 86_400_000_000_000n;
  const floorDiv = (a: bigint, b: bigint): bigint => {
    const q = a / b;
    return a % b !== 0n && a < 0n ? q - 1n : q;
  };
  const widenTimeLit = (litNode: Extract<Node, { kind: "lit" }>, subNs: bigint): Node | undefined => {
    if (litNode.value === null) return undefined;
    const v = String(litNode.value);
    if (!/^-?\d+$/.test(v)) return undefined;
    const { type } = litNode;
    let tickNs: bigint, minTick: bigint, maxTick: bigint;
    if (type === "Date" || type === "Date32") {
      tickNs = DAY_NS;
      [minTick, maxTick] = type === "Date32" ? [-25_567n, 120_529n] : [0n, 65_535n];
    } else if (type.startsWith("DateTime64")) {
      const m = /^DateTime64\((\d+)/.exec(type);
      if (!m) return undefined;
      const prec = Number(m[1]);
      tickNs = 10n ** BigInt(9 - prec);
      const unit = 10n ** BigInt(prec);
      minTick = -2_208_988_800n * unit;
      maxTick = prec === 9 ? 9_223_372_036_854_775_807n : 10_413_791_999n * unit;
    } else if (type.startsWith("DateTime")) {
      tickNs = 1_000_000_000n;
      minTick = 0n;
      maxTick = 4_294_967_295n;
    } else return undefined;
    const widened = floorDiv(BigInt(v) * tickNs - subNs, tickNs);
    if (widened < minTick || widened > maxTick) return undefined;
    const out: Node = Object.freeze({ kind: "lit", type, value: widened.toString() });
    const rt = nodeType.get(litNode);
    if (rt) nodeType.set(out, rt);
    return out;
  };
  const unsafeCopy = (expr: Node): boolean =>
    walkExpr(expr, (n) => {
      const node = n as { kind?: string; optional?: boolean };
      if (!node.kind) return false;
      if (node.kind === "param") return node.optional === true;
      return /^(relativeTime|window|shift|agg|call|aggCall|raw|as|lambda)$/.test(node.kind);
    });
  const splitAnd = (node: Node, place: At): (readonly [Node, At])[] =>
    node.kind === "bin" && node.op === "AND"
      ? [
          ...splitAnd(node.lhs, { place: { up: place.place, key: "lhs" }, verb: place.verb }),
          ...splitAnd(node.rhs, { place: { up: place.place, key: "rhs" }, verb: place.verb }),
        ]
      : [[node, place]];
  const canCascade = (node: PlanNode): boolean => {
    let cur = node;
    while (cur.kind === "annotate" || cur.kind === "expect") cur = cur.source;
    return cur.kind === "project" || cur.kind === "drop" || cur.kind === "rename" || cur.kind === "join" || cur.kind === "asofJoin";
  };
  const childAtOf = (parent: PlanNode, parentAt: At, key: "source" | "left" | "right", ch: PlanNode): At => {
    const known = origin.get(ch)?.at ?? origin.get(parent)?.below.get(key);
    if (known) return known;
    return at(parentAt.place, key, key === "right" ? tops.get(written(ch))! : parentAt.verb - 1);
  };
  const predAtOf = (filter: Filter, here: At, i: number): At =>
    origin.get(filter)?.below.get(`predicates/${i}`) ?? at({ up: here.place, key: "predicates" }, i, here.verb);

  /** Pass 2 pushdown across a projection: exact pass-through move for pure projections, widened/partition scan pushdown for windowed projections (T3, S18, L3, decision 0090, #395). */
  const pushedProject = (filter: Filter, here: At, project: Project, projAt: At, isCopy: boolean, allowJoin: boolean): PlanNode => {
    const windows: Extract<Node, { kind: "window" | "shift" }>[] = [];
    for (const [, expr] of project.exprs) {
      if (ask.failable(expr)) return filter;
      walkExpr(expr, (n) => {
        if (n.kind === "window" || n.kind === "shift") windows.push(n as Extract<Node, { kind: "window" | "shift" }>);
      });
    }
    const inNames = ask.names(project.source);
    const passThrough = new Map<string, string>();
    if (project.mode === "assign") {
      const assigned = new Set(project.exprs.map(([n]) => n));
      for (const c of inNames) if (!assigned.has(c)) passThrough.set(c, c);
    }
    for (const [name, expr] of project.exprs) {
      if (expr.kind === "col" && !expr.side) passThrough.set(name, expr.name);
    }

    const projWhere = origin.get(project)?.at ?? projAt;
    const projOriginBelow = origin.get(project)?.below;
    const subChildAt = childAtOf(project, projWhere, "source", project.source);

    // Pure (non-windowed) projection: push predicates referencing only pass-through columns below `project` when a downstream barrier/stage can consume them (#395).
    if (!windows.length) {
      if (!isCopy && !canCascade(project.source)) return filter;
      const moved: (readonly [Node, At])[] = [];
      const kept: (readonly [Node, At])[] = [];
      const canMove = (expr: Node): boolean => {
        const cols = reads(expr);
        return cols !== undefined && [...cols].every((c) => passThrough.has(c));
      };
      filter.predicates.forEach((predicate, i) => {
        const pAt = predAtOf(filter, here, i);
        if (canMove(predicate)) {
          moved.push([renameExpr(predicate, passThrough), pAt]);
        } else if (predicate.kind === "bin" && predicate.op === "AND") {
          for (const [conj, conjAt] of splitAnd(predicate, pAt)) {
            if (canMove(conj)) moved.push([renameExpr(conj, passThrough), conjAt]);
            else kept.push([conj, conjAt]);
          }
        } else {
          kept.push([predicate, pAt]);
        }
      });
      if (!moved.length) return filter;
      const subSteps = new Map<string, At>(moved.map(([, cAt], j) => [`predicates/${j}`, cAt]));
      if (!origin.has(project.source)) subSteps.set("source", subChildAt);
      let sub: PlanNode = record({ kind: "filter", source: project.source, predicates: Object.freeze(moved.map(([p]) => p)) }, project.source, here, subSteps);
      if (sub.kind === "filter") sub = pushDown(sub, here, subChildAt, isCopy, allowJoin);
      const nextProj = record({ ...project, source: sub }, project, projWhere, projOriginBelow);
      if (!kept.length || isCopy) return nextProj;
      return record({ ...filter, source: nextProj, predicates: Object.freeze(kept.map(([p]) => p)) }, filter, here, new Map(kept.map(([, kAt], j) => [`predicates/${j}`, kAt])));
    }

    // Common non-float partition columns across every window/shift in this projection.
    let commonBy: Set<string> | undefined;
    for (const w of windows) {
      const byList = w.kind === "window" ? w.scope.by : w.by;
      const cols = new Set<string>();
      for (const b of byList) {
        if (b.kind === "col" && !b.side && ask.colKind?.(project.source, b.name) !== "float") cols.add(b.name);
      }
      commonBy = commonBy === undefined ? cols : new Set([...commonBy].filter((c) => cols.has(c)));
      if (!commonBy.size) break;
    }
    // Check whether every window/shift is backward-causal on one common time column.
    let backTimeCol: string | null | undefined;
    let allBoundedTime = true;
    let maxWindowNs = 0n;
    for (const w of windows) {
      let col: string | undefined;
      if (w.kind === "window") {
        const { scope } = w;
        if (scope.kind === "roll" && scope.frame.kind === "time") {
          col = scope.frame.on.kind === "col" && !scope.frame.on.side ? scope.frame.on.name : undefined;
          const ns = BigInt(scope.frame.length.ns);
          if (ns > maxWindowNs) maxWindowNs = ns;
        } else if (scope.kind === "cum") {
          allBoundedTime = false;
          const first = scope.orderBy[0];
          if (first && first.dir === "asc" && first.nulls === "last" && first.expr.kind === "col" && !first.expr.side) col = first.expr.name;
        } else if (scope.kind === "roll" && scope.frame.kind === "rows") {
          allBoundedTime = false;
          const first = scope.frame.orderBy[0];
          if (first && first.dir === "asc" && first.nulls === "last" && first.expr.kind === "col" && !first.expr.side) col = first.expr.name;
        } else {
          allBoundedTime = false;
        }
      } else {
        allBoundedTime = false;
        const first = w.orderBy[0];
        if (w.n >= 0 && first && first.dir === "asc" && first.nulls === "last" && first.expr.kind === "col" && !first.expr.side) col = first.expr.name;
      }
      if (!col || (backTimeCol !== undefined && backTimeCol !== col)) {
        backTimeCol = null;
        allBoundedTime = false;
        break;
      }
      backTimeCol = col;
    }
    const tsKind = backTimeCol ? ask.colKind?.(project.source, backTimeCol) : undefined;
    if (tsKind !== "time" && tsKind !== "date") {
      backTimeCol = null;
      allBoundedTime = false;
    }

    const toPush: (readonly [Node, At])[] = [];
    let allExactPartition = true;

    filter.predicates.forEach((predicate, i) => {
      for (const [conj, conjAt] of splitAnd(predicate, predAtOf(filter, here, i))) {
        if (ask.failable(conj) || unsafeCopy(conj)) { allExactPartition = false; continue; }
        const cols = reads(conj);
        if (!cols || !cols.size) { allExactPartition = false; continue; }
        if (commonBy && commonBy.size && [...cols].every((c) => { const inc = passThrough.get(c); return inc !== undefined && commonBy!.has(inc); })) {
          toPush.push([renameExpr(conj, passThrough), conjAt]);
          continue;
        }
        allExactPartition = false;
        if (!backTimeCol || conj.kind !== "bin") continue;
        const { op, lhs, rhs } = conj;
        const lCol = lhs.kind === "col" && !lhs.side ? passThrough.get(lhs.name) : undefined;
        const rCol = rhs.kind === "col" && !rhs.side ? passThrough.get(rhs.name) : undefined;
        const isLit = (n: Node): n is Extract<Node, { kind: "lit" }> => n.kind === "lit" && n.value !== null;
        const colSide = lCol === backTimeCol && isLit(rhs) ? "lhs" : rCol === backTimeCol && isLit(lhs) ? "rhs" : undefined;
        if (!colSide) continue;
        const litNode = (colSide === "lhs" ? rhs : lhs) as Extract<Node, { kind: "lit" }>;
        const colNode = Object.freeze({ kind: "col" as const, name: backTimeCol });
        const mkBin = (binOp: "LT" | "LTE" | "GT" | "GTE", litVal: Node): Node => {
          const out: Node = Object.freeze(colSide === "lhs" ? { kind: "bin" as const, op: binOp, lhs: colNode, rhs: litVal } : { kind: "bin" as const, op: binOp, lhs: litVal, rhs: colNode });
          knownSafe.add(out);
          return out;
        };
        // Upper time bound (safe for all backward windows on ts ASC NULLS LAST).
        const isUpper = (colSide === "lhs" && (op === "LT" || op === "LTE" || op === "EQ")) || (colSide === "rhs" && (op === "GT" || op === "GTE" || op === "EQ"));
        if (isUpper) {
          const upperOp = colSide === "lhs" ? (op === "LT" ? "LT" : "LTE") : op === "GT" ? "GT" : "GTE";
          toPush.push([mkBin(upperOp, litNode), conjAt]);
        }
        // Widened lower time bound (safe when every window is a bounded roll({ window }) on ts).
        const isLower = allBoundedTime && ((colSide === "lhs" && (op === "GT" || op === "GTE" || op === "EQ")) || (colSide === "rhs" && (op === "LT" || op === "LTE" || op === "EQ")));
        if (isLower) {
          const widened = widenTimeLit(litNode, maxWindowNs);
          if (widened) toPush.push([mkBin(colSide === "lhs" ? "GTE" : "LTE", widened), conjAt]);
        }
      }
    });

    if (!toPush.length) return filter;
    const subSteps = new Map<string, At>(toPush.map(([, cAt], j) => [`predicates/${j}`, cAt]));
    if (!origin.has(project.source)) subSteps.set("source", subChildAt);
    let sub: PlanNode = record({ kind: "filter", source: project.source, predicates: Object.freeze(toPush.map(([p]) => p)) }, project.source, here, subSteps);
    // Cascade the pushed scan filter through stacked windows, drop/rename/pure projects, and underlying joins.
    if (sub.kind === "filter") sub = pushDown(sub, here, subChildAt, true, allowJoin);
    const nextProj = record({ ...project, source: sub }, project, projWhere, projOriginBelow);
    // For synthetic scan copies already guarded by an outer filter above, avoid duplicating exact partition-key filters on every intermediate window stage.
    if (isCopy && allExactPartition) return nextProj;
    return record({ ...filter, source: nextProj }, filter, here, origin.get(filter)?.below);
  };
  const pushedAsof = (filter: Filter, here: At, asof: AsofJoin, asofAt: At, isCopy: boolean): PlanNode => {
    const leftNames = new Set(ask.names(asof.left));
    const canLeft = (predicate: Node): boolean => {
      const names = reads(predicate);
      return names !== undefined && [...names].every((name) => leftNames.has(name)) && (asof.how === "left" || !ask.failable(predicate));
    };
    const pushLeft: (readonly [Node, At])[] = [];
    const kept: (readonly [Node, At])[] = [];
    filter.predicates.forEach((predicate, i) => {
      const pAt = predAtOf(filter, here, i);
      if (canLeft(predicate)) pushLeft.push([predicate, pAt]);
      else if (predicate.kind === "bin" && predicate.op === "AND") {
        for (const [conj, conjAt] of splitAnd(predicate, pAt)) {
          if (canLeft(conj)) pushLeft.push([conj, conjAt]);
          else kept.push([conj, conjAt]);
        }
      } else kept.push([predicate, pAt]);
    });
    if (!pushLeft.length) return filter;
    const where = origin.get(asof)?.at ?? asofAt;
    const leftAt = childAtOf(asof, where, "left", asof.left);
    const steps = new Map<string, At>(pushLeft.map(([, pAt], j) => [`predicates/${j}`, pAt]));
    if (!origin.has(asof.left)) steps.set("source", leftAt);
    let left: PlanNode = record({ kind: "filter", source: asof.left, predicates: Object.freeze(pushLeft.map(([p]) => p)) }, asof.left, here, steps);
    if (left.kind === "filter") left = pushDown(left, here, leftAt, isCopy, false);
    const joined: AsofJoin = { ...asof, left };
    const carried = origin.get(asof)?.below;
    if (!kept.length || isCopy) return record(joined, asof, where, carried);
    const nextAsof = origin.has(asof) ? record(joined, asof, where, carried) : made(joined, asof);
    return record({ ...filter, source: nextAsof, predicates: Object.freeze(kept.map(([p]) => p)) }, filter, here, new Map(kept.map(([, kAt], j) => [`predicates/${j}`, kAt])));
  };
  const pushed = (filter: Filter, here: At, join: Join, joinAt: At, isCopy: boolean): PlanNode => {
    const predicatesAt = { place: { up: here.place, key: "predicates" }, verb: here.verb };
    for (const rule of rules) {
      const push = rule(filter, join, ask);
      if (!push) continue;
      const of = filter;
      const placed = (i: number): At => origin.get(of)?.below.get(`predicates/${i}`) ?? at(predicatesAt.place, i, here.verb);
      const where = origin.get(join)?.at ?? joinAt;
      const moved = new Set([...push.left, ...push.right.map(([i]) => i)]);
      const into = (side: "left" | "right", predicates: readonly (readonly [number, Node])[]): PlanNode => {
        const input = join[side];
        if (!predicates.length) return input;
        const sideAt = childAtOf(join, where, side, input);
        const steps = new Map<string, At>(predicates.map(([i], j) => [`predicates/${j}`, placed(i)]));
        if (!origin.has(input)) steps.set("source", sideAt);
        let sub: PlanNode = record({ kind: "filter", source: input, predicates: Object.freeze(predicates.map(([, predicate]) => predicate)) }, input, here, steps);
        if (rules === RULES && sub.kind === "filter") sub = pushDown(sub, here, sideAt, isCopy, false);
        return sub;
      };
      const left = into("left", push.left.map((i) => [i, filter.predicates[i]!] as const));
      const right = into("right", push.right);
      const joined: Join = { ...join, left, right, ...(push.how ? { how: push.how } : {}) };
      const kept = filter.predicates.map((predicate, i) => [i, predicate] as const).filter(([i]) => !moved.has(i));
      const carried = origin.get(join)?.below;
      if (!kept.length || isCopy) return record(joined, join, where, carried);
      join = origin.has(join) ? record(joined, join, where, carried) : made(joined, join);
      filter = record({ ...filter, source: join, predicates: Object.freeze(kept.map(([, predicate]) => predicate)) }, filter, here, new Map(kept.map(([i], j) => [`predicates/${j}`, placed(i)])));
    }
    return filter;
  };
  const pushDown = (filter: Filter, here: At, childAt: At, isCopy: boolean, allowJoin: boolean): PlanNode => {
    if (filter.predicates.some((p) => walkExpr(p, (n) => n.kind === "window" || n.kind === "shift"))) return filter;
    const ch = filter.source;
    if (ch.kind === "join") return allowJoin ? pushed(filter, here, ch, childAt, isCopy) : filter;
    if (rules !== RULES) return filter;
    if (ch.kind === "asofJoin") return allowJoin ? pushedAsof(filter, here, ch, childAt, isCopy) : filter;
    if (ch.kind === "project") return pushedProject(filter, here, ch, childAt, isCopy, allowJoin);
    if (ch.kind === "drop" || ch.kind === "rename" || (ch.kind === "expect" && canCascade(ch.source)) || (ch.kind === "annotate" && canCascade(ch.source) && (isCopy || (!ch.roles.knownAt && !ch.roles.recordedAt)))) {
      const chWhere = origin.get(ch)?.at ?? childAt;
      const chOrigBelow = origin.get(ch)?.below;
      const subChildAt = childAtOf(ch, chWhere, "source", ch.source);
      const rev = ch.kind === "rename" ? new Map(ch.pairs.map(([from, to]) => [to, from])) : undefined;
      const preds = rev ? Object.freeze(filter.predicates.map((p) => renameExpr(p, rev))) : filter.predicates;
      const subSteps = new Map<string, At>(filter.predicates.map((_, i) => [`predicates/${i}`, predAtOf(filter, here, i)]));
      if (!origin.has(ch.source)) subSteps.set("source", subChildAt);
      let sub: PlanNode = record({ kind: "filter", source: ch.source, predicates: preds }, ch.source, here, subSteps);
      if (sub.kind === "filter") sub = pushDown(sub, here, subChildAt, isCopy, allowJoin);
      return record({ ...ch, source: sub } as PlanNode, ch, chWhere, chOrigBelow);
    }
    return filter;
  };

  const afterPush = chain(root, { up: null, key: "root" });
  if (rules !== RULES) return { root: afterPush, origin };

  // Phase 2: projection pushdown (column pruning) + filter-only join -> semi-join lowering (§10).
  const liveMap = new Map<PlanNode, ReadonlySet<string>>();
  const pruneChain = (top: PlanNode, needed: Set<string>, mustExist: Set<string>, deduped: boolean, topNames?: readonly string[]): PlanNode => {
    const nodes: PlanNode[] = [];
    for (let node: PlanNode | undefined = top; node; ) {
      nodes.push(node);
      const key = next(node);
      if (!key) break;
      node = child(node, key);
    }
    const perLive: (ReadonlySet<string> | undefined)[] = new Array(nodes.length);
    const perTotal: number[] = new Array(nodes.length);
    const perForced: (string[] | undefined)[] = new Array(nodes.length);
    const toSemi: boolean[] = new Array(nodes.length);
    const rights: (PlanNode | undefined)[] = new Array(nodes.length);
    const unionInputs: (readonly PlanNode[] | undefined)[] = new Array(nodes.length);
    const keepIfSmaller = (i: number, set: ReadonlySet<string>, total: number): void => {
      perTotal[i] = total;
      if (total > 0 && set.size < total) perLive[i] = set;
    };

    let knownNames = topNames;
    for (let i = 0; i < nodes.length; i++) {
      const node = nodes[i]!;
      const all = knownNames ?? ask.names(node);
      knownNames = undefined;
      const allSet = new Set(all);
      const own = new Set([...needed].filter((c) => allSet.has(c)));
      if (!own.size && all.length && node.kind !== "project" && node.kind !== "aggregate") own.add(all[0]!);

      if (node.kind === "distinct" || node.kind === "latestBy") {
        needed = new Set(all);
        mustExist = new Set(all);
        deduped = node.kind === "distinct";
        knownNames = all;
      } else if (node.kind === "project" || node.kind === "aggregate") {
        const nextN = new Set<string>(), nextM = new Set<string>(), kept = new Set<string>(), forcedHere: string[] = [];
        const isAgg = node.kind === "aggregate";
        let hasAgg = false;
        if (isAgg) {
          if (node.bucket) {
            if (node.bucket.on.kind === "col") kept.add(node.bucket.on.name);
            addCols(node.bucket.on, [nextN, nextM]);
          }
          for (const [name, expr] of node.keys) { kept.add(name); addCols(expr, [nextN, nextM]); }
        } else if (node.mode === "assign") {
          const assigned = new Set(node.exprs.map(([n]) => n));
          for (const c of own) if (!assigned.has(c)) { kept.add(c); nextN.add(c); }
          for (const c of mustExist) if (!assigned.has(c)) nextM.add(c);
        }
        const entries = isAgg ? node.measures : node.exprs;
        for (const [name, expr] of entries) {
          const keep = own.has(name) || !isDroppable(expr, ask.failable, isAgg);
          if (keep) {
            kept.add(name);
            if (!own.has(name)) forcedHere.push(name);
            if (isAgg && (expr.kind === "agg" || expr.kind === "aggCall")) hasAgg = true;
          }
          addCols(expr, keep ? [nextN, nextM] : [nextM]);
        }
        if (isAgg) {
          if (!node.keys.length && !node.bucket && !hasAgg && node.measures.length) {
            const first = node.measures.find(([, e]) => e.kind === "agg" || e.kind === "aggCall") ?? node.measures[0]!;
            kept.add(first[0]);
            forcedHere.push(first[0]);
            addCols(first[1], [nextN]);
          }
          deduped = false;
        } else {
          if (!kept.size && all.length) {
            const first = all[0]!;
            kept.add(first);
            const found = node.exprs.find(([n]) => n === first);
            if (found) addCols(found[1], [nextN]); else nextN.add(first);
          }
          if (deduped && node.exprs.some(([, e]) => walkExpr(e, (n) => n.kind === "window" || n.kind === "shift"))) deduped = false;
        }
        if (forcedHere.length) perForced[i] = forcedHere;
        keepIfSmaller(i, kept, all.length);
        needed = nextN;
        mustExist = nextM;
      } else if (node.kind === "join") {
        const takesRight = node.how === "inner" || node.how === "left" || node.how === "full" || node.how === "cross";
        const lNames = takesRight ? ask.names(node.left) : all;
        const lSet = takesRight ? new Set(lNames) : allSet;
        const rNames = takesRight ? ask.names(node.right) : undefined;
        const onSet = new Set(node.on);
        const outName = (c: string): string => (lSet.has(c) ? c + node.rightSuffix : c);
        const semi = node.how === "inner" && !rNames!.some((c) => !onSet.has(c) && (own.has(outName(c)) || mustExist.has(outName(c)))) && ask.canSemi?.(node, deduped) === true;
        if (semi) toSemi[i] = true;
        const how = semi ? "semi" : node.how;
        keepIfSmaller(i, own, (semi ? lNames : all).length);

        const lN = new Set(node.on), lM = new Set(node.on), rN = new Set(node.on), rM = new Set(node.on);
        if (node.knownAt) { lN.add(node.knownAt[0]); lM.add(node.knownAt[0]); rN.add(node.knownAt[1]); rM.add(node.knownAt[1]); }
        if (node.recordedAt) { lN.add(node.recordedAt[0]); lM.add(node.recordedAt[0]); rN.add(node.recordedAt[1]); rM.add(node.recordedAt[1]); }
        for (const w of node.where) { addCols(w, [lN, lM], "left"); addCols(w, [rN, rM], "right"); }
        for (const c of own) if (lSet.has(c)) lN.add(c);
        for (const c of mustExist) if (lSet.has(c)) lM.add(c);
        if (how === "inner" || how === "left" || how === "full" || how === "cross") {
          for (const c of rNames!) if (!onSet.has(c)) {
            const o = outName(c);
            if (own.has(o)) rN.add(c);
            if (mustExist.has(o)) rM.add(c);
          }
        }
        rights[i] = pruneChain(node.right, rN, rM, how === "semi" || how === "anti" || deduped, rNames);
        needed = lN;
        mustExist = lM;
        knownNames = lNames;
      } else if (node.kind === "asofJoin") {
        const lNames = ask.names(node.left);
        const lSet = new Set(lNames);
        const rNames = ask.names(node.right);
        const onSet = new Set(node.on);
        const outName = (c: string): string => (lSet.has(c) ? c + node.rightSuffix : c);
        keepIfSmaller(i, own, all.length);

        const lN = new Set([...node.on, node.time[0]]), lM = new Set([...node.on, node.time[0]]);
        if (node.recordedAt && "left" in node.recordedAt) { lN.add(node.recordedAt.left); lM.add(node.recordedAt.left); }
        for (const c of own) if (lSet.has(c)) lN.add(c);
        for (const c of mustExist) if (lSet.has(c)) lM.add(c);

        // When S10 fallback tie-break appends all right columns in schema order, keep all right columns alive so pruning never alters tie-break winner (L3).
        const canPruneR = node.tieBreak === "unique" || ask.canPruneAsofRight?.(node) === true;
        const rN = canPruneR ? new Set([...node.on, node.time[1]]) : new Set(rNames);
        const rM = canPruneR ? new Set([...node.on, node.time[1]]) : new Set(rNames);
        if (canPruneR) {
          if (node.recordedAt) { rN.add(node.recordedAt.right); rM.add(node.recordedAt.right); }
          if (Array.isArray(node.tieBreak)) for (const k of node.tieBreak) addCols(k.expr, [rN, rM], "right");
          if (node.validate) addCols(node.validate.valid, [rN, rM], "right");
          for (const c of rNames) if (!onSet.has(c)) {
            const o = outName(c);
            if (own.has(o)) rN.add(c);
            if (mustExist.has(o)) rM.add(c);
          }
        }
        rights[i] = pruneChain(node.right, rN, rM, false, rNames);
        needed = lN;
        mustExist = lM;
        knownNames = lNames;
      } else if (node.kind === "union") {
        keepIfSmaller(i, own, all.length);
        unionInputs[i] = node.inputs.slice(1).map((inp) => pruneChain(inp, new Set(own), new Set(mustExist), deduped, ask.names(inp)));
        needed = new Set(own);
        mustExist = new Set(mustExist);
        knownNames = ask.names(node.inputs[0]!);
      } else {
        if (node.kind !== "annotate" && node.kind !== "expect") keepIfSmaller(i, own, all.length);
        if (node.kind === "filter" || node.kind === "sort") {
          needed = new Set(own);
          mustExist = new Set(mustExist);
          const exprs = node.kind === "filter" ? node.predicates : node.keys.map((k) => k.expr);
          for (const e of exprs) addCols(e, [needed, mustExist]);
          if (deduped && exprs.some((e) => walkExpr(e, (n) => n.kind === "window" || n.kind === "shift"))) deduped = false;
          knownNames = all;
        } else if (node.kind === "explode") {
          needed = new Set(own);
          mustExist = new Set(mustExist);
          if (node.as !== node.column) {
            needed.delete(node.as);
            mustExist.delete(node.as);
          }
          needed.add(node.column);
          mustExist.add(node.column);
          deduped = false;
        } else if (node.kind === "unpivot") {
          needed = new Set(own);
          mustExist = new Set(mustExist);
          needed.delete(node.nameAs);
          needed.delete(node.valueAs);
          mustExist.delete(node.nameAs);
          mustExist.delete(node.valueAs);
          for (const col of node.columns) {
            needed.add(col);
            mustExist.add(col);
          }
          deduped = false;
        } else if (node.kind === "limitBy") {
          needed = new Set([...own, ...node.by]);
          mustExist = new Set([...mustExist, ...node.by]);
          deduped = false;
          knownNames = all;
        } else if (node.kind === "rename") {
          const rev = new Map(node.pairs.map(([a, b]) => [b, a]));
          needed = new Set([...own].map((c) => rev.get(c) ?? c));
          mustExist = new Set([...[...mustExist].map((c) => rev.get(c) ?? c), ...node.pairs.map(([a]) => a)]);
        } else {
          needed = own;
          if (node.kind === "limit") { deduped = false; knownNames = all; }
          else if (node.kind === "drop") mustExist = new Set([...mustExist, ...node.names]);
          else if (node.kind === "annotate") { mustExist = new Set([...mustExist, ...roleColumns(node.roles)]); knownNames = all; }
          else if (node.kind === "expect") {
            mustExist = new Set(mustExist);
            for (const req of node.laws) for (const c of req.law.kind === "unique" ? req.law.keys : req.law.kind === "notNull" ? req.law.columns : []) mustExist.add(c);
            knownNames = all;
          }
        }
      }
    }

    let below: PlanNode | undefined;
    let forced: Set<string> | undefined;
    for (let i = nodes.length - 1; i >= 0; i--) {
      const node = nodes[i]!;
      const key = next(node);
      const was = key ? child(node, key) : undefined;
      if (node.kind === "join" || node.kind === "asofJoin" || node.kind === "union" || node.kind === "aggregate" || node.kind === "latestBy" || (node.kind === "project" && node.mode === "select")) forced = undefined;
      else if (forced) {
        if (node.kind === "rename") {
          const fwd = new Map(node.pairs);
          forced = new Set([...forced].map((c) => fwd.get(c) ?? c));
        } else if (node.kind === "drop") {
          for (const d of node.names) forced.delete(d);
        } else if (node.kind === "unpivot") {
          for (const col of node.columns) forced.delete(col);
        }
      }
      if (perForced[i]) {
        forced ??= new Set();
        for (const c of perForced[i]!) forced.add(c);
      }
      let live = perLive[i];
      if (live && forced?.size) {
        const merged = new Set(live);
        for (const c of forced) merged.add(c);
        live = merged.size < perTotal[i]! ? merged : undefined;
      }
      let now: PlanNode = node;
      const needClone = Boolean(live && sharedNodes.has(node));
      const clone = node.kind === "join"
        ? (below !== was || rights[i] !== node.right || toSemi[i] || needClone ? { ...node, left: below!, right: rights[i]!, ...(toSemi[i] ? { how: "semi" as const } : {}) } : undefined)
        : node.kind === "asofJoin"
          ? (below !== was || rights[i] !== node.right || needClone ? { ...node, left: below!, right: rights[i]! } : undefined)
          : node.kind === "union"
            ? (below !== was || unionInputs[i]!.some((r, j) => r !== node.inputs[j + 1]) || needClone ? { ...node, inputs: Object.freeze([below!, ...unionInputs[i]!]) } : undefined)
            : (key && below !== was ? ({ ...node, [key]: below! } as PlanNode) : needClone ? { ...node } : undefined);
      if (clone) {
        const prev = origin.get(node);
        now = prev ? record(clone, node, prev.at, prev.below) : made(clone, node);
      }
      if (live) liveMap.set(now, live);
      below = now;
    }
    return below!;
  };

  const rootCols = ask.names(afterPush);
  const rootNames = new Set(rootCols);
  const finalRoot = pruneChain(afterPush, rootNames, rootNames, false, rootCols);
  return liveMap.size ? { root: finalRoot, origin, live: liveMap } : { root: finalRoot, origin };
}
