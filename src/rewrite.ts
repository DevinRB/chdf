// Pass 2: result-preserving rewrites (spec §10, L3).
//
// A rewrite takes a plan that pass 1 bound and gives one that means the same rows. It is untrusted (§3.5): the kernel binds
// what it gives again and confirms what no result-preserving rewrite can change, the schema, the roles, the parameters and the
// ledger (`confirm` in bind.ts), and `sql({ rewrites: false })` skips the pass so that the two can be compared (L3).
//
// A rewritten plan is made of the nodes it did not touch and fresh ones, never edited in place. Each fresh node records where
// in the plan as written it stands (`Origin`), so that the source map still speaks of the chain the user wrote: a predicate
// moved into a join's input maps to the filter that holds it there, at that filter's position.

import { allowedCalls } from "./classify.ts";
import { nodeType, type Node } from "./expr.ts";
import type { PlanNode } from "./plan.ts";

/** Where a node stands in the plan as written: its key below its parent, linked to its parent's place, so each costs one cell. */
export interface Place {
  readonly up: Place | null;
  readonly key: string | number;
}

/** A place, with the position on its chain of the plan node it belongs to, the scan being 0 (spec §10). */
export interface At {
  readonly place: Place;
  readonly verb: number;
}

/**
 * Where a node pass 2 moved stands in the plan as written: the node it stands for, and, below it, where each child it holds stands
 * when that is not the moved node's own place and the key: by its key, `source` or `predicates/2`. A node that only holds a
 * rewritten child is where it was, and is not recorded.
 */
export interface Origin {
  readonly at: At;
  readonly below: ReadonlyMap<string, At>;
}

export interface Rewritten {
  readonly root: PlanNode;
  /** Every node pass 2 moved, and where it stands in the plan as written. Empty when no rule changed anything. */
  readonly origin: ReadonlyMap<object, Origin>;
}

/**
 * What a rule may ask of the plan, as pass 1 bound it. A rule may ask of a part pass 2 made: it is asked of the part of the plan as
 * written that has the same columns.
 */
export interface Context {
  /** The names of the columns of a part of the plan. */
  names(node: PlanNode): readonly string[];
  /** Whether a predicate of a filter as written can make the query fail: decimal arithmetic, which S13 lets fail. */
  failable(predicate: Node): boolean;
}

type Join = Extract<PlanNode, { kind: "join" }>;
type Filter = Extract<PlanNode, { kind: "filter" }>;

/**
 * What a rule does to a filter that reads a join: the predicates, by index, that move into the join's left input; those that
 * move into its right input, each as it reads there; and the kind of join after, where it changes.
 */
export interface Push {
  readonly left: readonly number[];
  readonly right: readonly (readonly [index: number, predicate: Node])[];
  readonly how?: Join["how"];
}

export type Rule = (filter: Filter, join: Join, context: Context) => Push | undefined;

/** The columns an expression reads by name, or nothing where it reads a side of a join (a reference only a join's `where` holds). */
export function reads(root: Node): ReadonlySet<string> | undefined {
  const found = new Set<string>();
  const todo: unknown[] = [root];
  while (todo.length) {
    const value = todo.pop();
    if (value === null || typeof value !== "object") continue;
    const node = value as { kind?: string; name?: string; side?: string };
    if (node.kind === "col") {
      if (node.side) return undefined;
      found.add(node.name!);
    }
    for (const part of Object.values(value)) todo.push(part);
  }
  return found;
}

/**
 * An expression with each column it reads by a name in `names` read by the name given there instead. Each node is copied with the
 * type its builder gave it, which the printer reads (a literal's, for one).
 */
function renamed(root: Node, names: ReadonlyMap<string, string>): Node {
  const copy = (value: unknown): unknown => {
    if (value === null || typeof value !== "object") return value;
    if (Array.isArray(value)) return Object.freeze(value.map(copy));
    const node = value as { kind?: string; name?: string };
    const made = Object.freeze(node.kind === "col" && names.has(node.name!) ? { ...node, name: names.get(node.name!)! } : Object.fromEntries(Object.entries(value).map(([key, part]) => [key, copy(part)])));
    const type = nodeType.get(value as Node);
    if (type) nodeType.set(made as Node, type);
    if (allowedCalls.has(value)) allowedCalls.add(made);
    return made;
  };
  return copy(root) as Node;
}

/**
 * Push predicates into join inputs (§10, pass 2). A predicate of a filter that reads a join and reads only columns of the join's
 * left side holds of a row exactly when it holds of that row's left side, which the join leaves as it is: the rows it removes
 * after the join are those that come from the left rows it removes before. That is so for every kind of join. In an inner join
 * the same holds of a predicate that reads only the right side's columns, read there by their own names; in a left join it does
 * not, since a left row that met nothing has NULL on the right and would come back. A predicate that can make the query fail
 * (S13) moves only where every row it would meet there meets it as written: into the left side of a left join, which keeps every
 * left row. Elsewhere it would meet rows the join removes, and could fail on one of them. A join that takes the later of the two
 * sides' `knownAt` columns writes it into the left side's column (decision 0062), which is then not the left side's value: a
 * predicate that reads it stays after the join (#246). The right side's column is as it was.
 */
export const pushIntoJoin: Rule = (filter, join, context) => {
  const left = new Set(context.names(join.left));
  const outOfRight = new Map<string, string>();
  if (join.how === "inner" || join.how === "left") {
    for (const name of context.names(join.right)) if (!join.on.includes(name)) outOfRight.set(left.has(name) ? name + join.rightSuffix : name, name);
  }
  // The later of the two is no column of either side as it was. Taken out after the right side's names are read, which it suffixes.
  if (join.knownAt) left.delete(join.knownAt[0]);
  const push: { left: number[]; right: (readonly [number, Node])[] } = { left: [], right: [] };
  filter.predicates.forEach((predicate, i) => {
    const names = reads(predicate);
    if (!names) return;
    if ([...names].every((name) => left.has(name))) {
      if (join.how === "left" || !context.failable(predicate)) push.left.push(i);
    } else if (join.how === "inner" && names.size && [...names].every((name) => outOfRight.has(name))) {
      // Renamed, a predicate has the types it had: an inner join changes no column's type.
      if (!context.failable(predicate)) push.right.push([i, renamed(predicate, outOfRight)]);
    }
  });
  return push.left.length || push.right.length ? push : undefined;
};

/** The rules pass 2 applies, in order, to each filter that reads a join. */
export const RULES: readonly Rule[] = [pushIntoJoin];

/**
 * For the tests alone, and never from the entry point: rules to apply in place of `RULES`, so that a deliberately wrong one
 * can be shown to be caught (issue #35).
 */
export const testing: { rules: readonly Rule[] | undefined } = { rules: undefined };

/** The key a chain goes on by below a plan node: its source, or a join's left side; none below a scan. */
const next = (node: PlanNode): "source" | "left" | undefined => ("source" in node ? "source" : node.kind === "join" ? "left" : undefined);
const child = (node: PlanNode, key: "source" | "left"): PlanNode => (node as unknown as Record<string, PlanNode>)[key]!;

const at = (up: Place | null, key: string | number, verb: number): At => ({ place: { up, key }, verb });

/**
 * Pass 2 over a plan. A chain is walked as a loop, from its scan up, so its length costs no stack (L13); the right side of a
 * join is a chain of its own. A node that only holds a rewritten child is copied and recorded nowhere: it is where it was. A node
 * that is not where it was, or whose predicates are not, records its origin as a place, which costs one cell (L13).
 */
export function rewrite(root: PlanNode, rules: readonly Rule[], context: Context): Rewritten {
  const origin = new Map<object, Origin>();
  // For each node pass 2 made, the node of the plan as written with the same columns, which is what pass 1 bound.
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
  const ask: Context = { names: (node) => context.names(written(node)), failable: (predicate) => context.failable(predicate) };
  // The position of the top of each chain as written: a join's right side is numbered from its own scan.
  const tops = new Map<PlanNode, number>();
  const chain = (top: PlanNode, place: Place): PlanNode => {
    const nodes: PlanNode[] = [];
    const places: Place[] = [];
    for (let node: PlanNode | undefined = top, here = place; node; ) {
      nodes.push(node);
      places.push(here);
      const key = next(node);
      if (!key) break;
      node = child(node, key);
      here = { up: here, key };
    }
    tops.set(top, nodes.length - 1);
    let below: PlanNode | undefined;
    for (let i = nodes.length - 1; i >= 0; i--) {
      const node = nodes[i]!;
      const key = next(node);
      const was = key ? child(node, key) : undefined;
      const verb = nodes.length - 1 - i;
      let now: PlanNode = node;
      if (node.kind === "join") {
        const right = chain(node.right, { up: places[i]!, key: "right" });
        if (below !== was || right !== node.right) now = made({ ...node, left: below!, right }, node);
        // A right side pass 2 made longer is still numbered as written: the join says where its top stands, unless the top says so.
        if (right !== node.right && !origin.has(right)) origin.set(now, Object.freeze({ at: { place: places[i]!, verb }, below: new Map([["right", at(places[i]!, "right", tops.get(node.right)!)]]) }));
      } else if (key && below !== was) now = made({ ...node, [key]: below! } as PlanNode, node);
      // A filter that reads a join, as pass 2 left it, and the rules on it. The join as written is the next node down the chain.
      if (now.kind === "filter" && now.source.kind === "join") now = pushed(now, { place: places[i]!, verb }, now.source, { place: places[i + 1]!, verb: verb - 1 });
      below = now;
    }
    return below!;
  };
  /**
   * The rules on a filter at `here` that reads `join`, at `joinAt` unless a rule moved it. Each predicate is placed where it stands
   * in the filter as written, through what an earlier rule recorded of it.
   */
  const pushed = (filter: Filter, here: At, join: Join, joinAt: At): PlanNode => {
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
        // The filter on the input stands for the filter as written, each predicate for itself there, and the input for the join's side:
        // its left side is one down the join's chain, and its right side the top of a chain of its own.
        const steps = new Map<string, At>(predicates.map(([i], j) => [`predicates/${j}`, placed(i)]));
        if (!origin.has(input)) steps.set("source", at(where.place, side, side === "left" ? where.verb - 1 : tops.get((written(join) as Join).right)!));
        return record({ kind: "filter", source: input, predicates: Object.freeze(predicates.map(([, predicate]) => predicate)) }, input, here, steps);
      };
      const left = into("left", push.left.map((i) => [i, filter.predicates[i]!] as const));
      const right = into("right", push.right);
      const joined: Join = { ...join, left, right, ...(push.how ? { how: push.how } : {}) };
      const kept = filter.predicates.map((predicate, i) => [i, predicate] as const).filter(([i]) => !moved.has(i));
      // What the join recorded of its right side holds of the join after, whose right side says so itself if a rule changed it.
      const carried = origin.get(join)?.below;
      if (!kept.length) return record(joined, join, where, carried);
      // The join stays where it was, below the filter; the filter's predicates that are left keep the places they had.
      join = origin.has(join) ? record(joined, join, where, carried) : made(joined, join);
      filter = record({ ...filter, source: join, predicates: Object.freeze(kept.map(([, predicate]) => predicate)) }, filter, here, new Map(kept.map(([i], j) => [`predicates/${j}`, placed(i)])));
    }
    return filter;
  };
  return { root: chain(root, { up: null, key: "root" }), origin };
}
