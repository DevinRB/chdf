// Uniqueness evidence, total order, laws and the ledger (spec §8.3, §8.4; L7; S1; decision 0049).
//
// A frame carries, beside its roles, what is known to tell its rows apart: key sets, each with how strongly it holds.
// From them follow two refusals and one report:
//
//   - `E-ORDER`: an operation whose answer depends on the order of rows (`first`, `last`, `ewm`, `rowNumber`, `shift`,
//     `cum`, a window of rows) whose order, with its partition, covers no key set (S1, L7), or a rank with no order at all;
//   - `E-LAW`: a law stated with `expect` that the algebra and the types do not prove, where its author did not accept
//     a check or an assumption (§8.3);
//   - the ledger: every law with its verdict, and everything the plan relied on without proof.
//
// A refusal is found where the verb is built and raised where the plan compiles: by `sql()`, by `ledger()`, and by pass
// 1 for a plan as data. A frame over a table that says less (a `tableRef`) builds the same plan, which a catalog that
// says more may compile.
//
// Like src/roles.ts, everything here is a pure function of a node and of what the frames it reads carry.

import type { CausalCertificate, Law, LawRequirement, LawResult, Ledger, LedgerEntry } from "../spec/contracts.ts";
import { ChdfError } from "./errors.ts";
import type { Node } from "./expr.ts";
import type { Named, PlanNode, SortKey } from "./plan.ts";
import type { Facts } from "./roles.ts";
import type { Col } from "./sql.ts";

/** Plan node that first originated a deferred `E-ORDER` or `E-LAW` refusal (used to resolve exact `NodePath` at compile/throw time). */
export const refusedNode = new WeakMap<ChdfError, PlanNode>();

type Strength = "proved" | "checked" | "assumed";
/** A set of columns no two rows share, and how strongly that holds. */
interface Unique {
  readonly keys: readonly string[];
  readonly verdict: Strength;
}
/** A law as the ledger reports it, with the verb that stated it where it is on this frame's own chain. */
type Stated = LawResult & { readonly verb?: number };

export interface BoundProof {
  readonly min?: number;
  readonly minExclusive?: boolean;
  readonly max?: number;
  readonly maxExclusive?: boolean;
}

export interface ColumnDomainProof {
  readonly bounds?: BoundProof;
  readonly patterns?: ReadonlySet<string>;
}

export interface Proof {
  /** What the algebra proves and what laws say. What roles say is read from the frame's roles when it is needed. */
  readonly unique: readonly Unique[];
  readonly laws: readonly Stated[];
  readonly entries: readonly LedgerEntry[];
  /** The first `E-ORDER` or `E-LAW` found on the chain, raised where the plan compiles. */
  readonly refused: ChdfError | undefined;
  /** Of a frame whose node is an `expect`: the proof of the frame it was stated on, which a law stated next is held to. */
  readonly before?: Proof;
  /** True when a sort made the row order total and nothing after it broke that order (S2). */
  readonly totalOrder?: boolean;
  /** Column names from the active sortBy order (present when an explicit sort is still in force). */
  readonly orderCols?: readonly string[];
  /** Order-dependent agg nodes whose empty orderBy is proved total by partition uniqueness alone (S1, §8.4). */
  readonly uniqueOrdered?: ReadonlySet<Node>;
  /** Static non-NULL column bounds and regex matches established by upstream filters (§8.3). */
  readonly domainProofs?: ReadonlyMap<string, ColumnDomainProof>;
}

export const NO_PROOF: Proof = Object.freeze({ unique: Object.freeze([]), laws: Object.freeze([]), entries: Object.freeze([]), refused: undefined, totalOrder: false });

const RANK: Readonly<Record<Strength, number>> = { proved: 0, checked: 1, assumed: 2 };
const weakest = (a: Strength, b: Strength): Strength => (RANK[a] >= RANK[b] ? a : b);
const quote = (name: string): string => JSON.stringify(name);
const listed = (names: readonly string[]): string => names.map(quote).join(", ");
/** A law as its author wrote it. */
export const lawText = (law: Law): string => {
  switch (law.kind) {
    case "unique":
      return `unique(${listed(law.keys)})`;
    case "notNull":
      return `notNull(${listed(law.columns)})`;
    case "causal": {
      const opts: string[] = [quote(law.granularity)];
      if (law.allowLookahead?.length) opts.push(`allowLookahead: [${listed(law.allowLookahead)}]`);
      if (law.recordedAsOf !== undefined) opts.push(`recordedAsOf: ${quote(law.recordedAsOf)}`);
      if (law.vintagePolicy !== undefined && law.vintagePolicy !== "strict") opts.push(`vintagePolicy: ${quote(law.vintagePolicy)}`);
      return `causal(${opts.join(", ")})`;
    }
    case "between":
      return `between(${quote(law.column)}, ${law.minExclusive ? "(" : "["}${law.min}, ${law.max}${law.maxExclusive ? ")" : "]"})`;
    case "matches":
      return `matches(${quote(law.column)}, ${quote(law.pattern)})`;
  }
};

/** A column a value is, for what tells rows apart: the column itself and nothing else. NaN made NULL is not: two NaNs and a NULL become equal. */
const columnOf = (node: Node | undefined): string | undefined => (node?.kind === "col" ? node.name : undefined);

type RoleSource = "role" | "uniqueOrder" | "uniqueKeys";

/**
 * The key sets the roles of a frame stand for (§8.4): an annotated `uniqueKeys` for `entityKeys` alone, an annotated
 * `tieBreakSeq` for the entity keys, the event time and the tie-break together, and `uniqueOrder` for the entity keys
 * and the event time. Each is an assumption, and only annotated roles are evidence: an inferred one never is (§8.5).
 */
function declared(facts: Facts): { keys: readonly string[]; source: RoleSource; what: string }[] {
  const { roles, inferred } = facts;
  const said = (key: "eventTime" | "entityKeys"): boolean => roles[key] !== undefined && !inferred.has(key);
  const out: { keys: readonly string[]; source: RoleSource; what: string }[] = [];
  if (roles.uniqueKeys === true && said("entityKeys") && !inferred.has("uniqueKeys")) {
    out.push({ keys: roles.entityKeys!, source: "uniqueKeys", what: `uniqueKeys: assumes rows are unique on entityKeys ${listed(roles.entityKeys!)}` });
  }
  if (!said("eventTime") || (roles.entityKeys && !said("entityKeys"))) return out;
  const keys = [...(roles.entityKeys ?? []), roles.eventTime!];
  const keyed = roles.entityKeys ? `entityKeys ${listed(roles.entityKeys)}, ` : "";
  if (roles.tieBreakSeq !== undefined && !inferred.has("tieBreakSeq")) out.push({ keys: [...keys, roles.tieBreakSeq], source: "role", what: `tieBreakSeq ${quote(roles.tieBreakSeq)}: assumes rows are unique on ${keyed}eventTime ${quote(roles.eventTime!)} and tieBreakSeq ${quote(roles.tieBreakSeq)}` });
  if (roles.uniqueOrder === true) out.push({ keys, source: "uniqueOrder", what: `uniqueOrder: assumes rows are unique on ${keyed ? `${keyed.slice(0, -2)} and ` : ""}eventTime ${quote(roles.eventTime!)}` });
  return out;
}

/** Where an operation that depends on the order of rows is, with the columns that bound its partition and its order. */
interface Site {
  readonly what: string;
  readonly partition: readonly string[];
  /** As written; empty where none was given, and the frame's event time and tie-break are the order (S1). */
  readonly orderBy: readonly SortKey[];
  /** `rank` and `denseRank` need an order and not a total one: rows that tie share a place, however they are taken (decision 0073). */
  readonly partial?: true;
  readonly kernel?: string;
  readonly node?: Node;
}

const KERNEL: Readonly<Record<string, string>> = { first: "first", last: "last", ewm: "ewm", rowNumber: "rowNumber", rank: "rank", denseRank: "denseRank" };
/** Every order-dependent operation in an expression, with the partition it is evaluated in. A loop, so depth costs no stack (L13). */
function sites(root: Node, partition: readonly string[], out: Site[]): void {
  const todo: (readonly [unknown, readonly string[]])[] = [[root, partition]];
  while (todo.length) {
    const [part, within] = todo.pop()!;
    if (part === null || typeof part !== "object") continue;
    if (Array.isArray(part)) {
      for (const inner of part) todo.push([inner, within]);
      continue;
    }
    const node = part as Node;
    const keys = (by: readonly Node[]): string[] => by.flatMap((key) => columnOf(key) ?? []);
    if (node.kind === "shift") {
      out.push({ what: `shift(${describe(node.arg)})`, partition: keys(node.by), orderBy: node.orderBy });
      todo.push([node.arg, within]);
      continue;
    }
    if (node.kind === "window") {
      const by = keys(node.scope.by);
      if (node.scope.kind === "cum") out.push({ what: `cum() over ${describe(node.body)}`, partition: by, orderBy: node.scope.orderBy });
      if (node.scope.kind === "roll" && node.scope.frame.kind === "rows") out.push({ what: `row-based roll() over ${describe(node.body)}`, partition: by, orderBy: node.scope.frame.orderBy });
      // A reduction inside a window is evaluated in the window's partition.
      todo.push([node.body, by]);
      continue;
    }
    if (node.kind === "subquery") continue;
    if (node.kind === "inSubquery") {
      todo.push([node.arg, within]);
      continue;
    }
    if (node.kind === "agg" && KERNEL[node.kernel] !== undefined) out.push({ what: `${node.kernel}(${node.args[0] ? describe(node.args[0]) : ""})`, partition: within, orderBy: node.options.orderBy ?? [], ...(node.kernel === "rank" || node.kernel === "denseRank" ? { partial: true as const } : {}), kernel: node.kernel, node });
    for (const inner of Object.values(node)) todo.push([inner, within]);
  }
}
const describe = (node: Node): string => (node.kind === "col" ? quote(node.name) : node.kind === "agg" ? `${node.kernel}()` : "an expression");

interface ArgSite {
  readonly what: string;
  readonly partition: readonly string[];
  readonly keys: readonly Node[];
}

function argSites(root: Node, partition: readonly string[], out: ArgSite[]): void {
  const keys = (by: readonly Node[]): string[] => by.flatMap((key) => columnOf(key) ?? []);
  const todo: (readonly [unknown, readonly string[]])[] = [[root, partition]];
  while (todo.length) {
    const [part, within] = todo.pop()!;
    if (part === null || typeof part !== "object") continue;
    if (Array.isArray(part)) {
      for (let i = part.length - 1; i >= 0; i--) todo.push([part[i], within]);
      continue;
    }
    const node = part as Node;
    if (node.kind === "window") {
      todo.push([node.body, keys(node.scope.by)]);
      continue;
    }
    if (node.kind === "subquery") continue;
    if (node.kind === "inSubquery") {
      todo.push([node.arg, within]);
      continue;
    }
    if (node.kind === "agg" && (node.kernel === "argMax" || node.kernel === "argMin")) {
      out.push({ what: `${node.kernel}(${node.args[0] ? describe(node.args[0]) : ""})`, partition: within, keys: node.args.slice(1) });
    } else if (node.kind === "agg" && (node.kernel === "any" || node.kernel === "anyLast")) {
      out.push({ what: `${node.kernel}(${node.args[0] ? describe(node.args[0]) : ""})`, partition: within, keys: [] });
    }
    const values = Object.values(node);
    for (let i = values.length - 1; i >= 0; i--) todo.push([values[i], within]);
  }
}

/** The expressions of a node, each with the partition a reduction at its top is evaluated in. */
function expressions(node: PlanNode): (readonly [Node, readonly string[]])[] {
  switch (node.kind) {
    case "filter": return node.predicates.map((one) => [one, []] as const);
    case "project": return node.exprs.map(([, one]) => [one, []] as const);
    case "sort": return node.keys.map((key) => [key.expr, []] as const);
    case "aggregate": {
      // A reduction is evaluated in its group: the rows that share the keys and the bucket. A bucket is a column's values
      // rounded down, coarser than the column, so it bounds no partition by any column of the input.
      const group = node.keys.map(([, key]) => columnOf(key)).filter((name): name is string => name !== undefined);
      return [...node.keys.map(([, key]) => [key, []] as const), ...node.measures.map(([, one]) => [one, group] as const)];
    }
    default: return [];
  }
}

/** The best key set of `unique` that `columns` cover, or nothing: proved before checked before assumed. */
function cover<T extends { keys: readonly string[] }>(unique: readonly (T & { verdict: Strength })[], columns: ReadonlySet<string>): (T & { verdict: Strength }) | undefined {
  let best: (T & { verdict: Strength }) | undefined;
  for (const one of unique) if (one.keys.every((key) => columns.has(key)) && (!best || RANK[one.verdict] < RANK[best.verdict])) best = one;
  return best;
}

/** Key sets through a verb that keeps or renames columns: a set is kept where each of its columns is, under its new name. */
const through = (unique: readonly Unique[], to: (column: string) => string | undefined): Unique[] =>
  unique.flatMap((one) => {
    const keys = one.keys.map(to);
    return keys.every((key) => key !== undefined) ? [{ keys: keys as string[], verdict: one.verdict }] : [];
  });

function projected(node: Extract<PlanNode, { kind: "project" }>, unique: readonly Unique[]): Unique[] {
  if (node.mode === "assign") {
    // A column given a value that is not itself no longer holds what it held.
    const changed = new Set(node.exprs.filter(([name, value]) => columnOf(value) !== name).map(([name]) => name));
    return through(unique, (column) => (changed.has(column) ? undefined : column));
  }
  // In `select` a column remains where an output is that column: under its own name where one has it, and else the first.
  const to = new Map<string, string>();
  for (const [name, value] of node.exprs) {
    const column = columnOf(value);
    if (column !== undefined && (!to.has(column) || name === column)) to.set(column, name);
  }
  return through(unique, (column) => to.get(column));
}

/**
 * The evidence that the keys of a join tell the rows of its right side apart (S7, §8.4): the strongest key set among its keys
 * that the right side proves, checks or assumes, its roles included. Where there is one, the join repeats no row of its left side.
 */
export function meets(node: Extract<PlanNode, { kind: "join" }>, right: Proof, facts: Facts): (Unique & { source?: RoleSource; what?: string }) | undefined {
  // NULL-safe, every NULL key meets every other: only a set the algebra proves takes NULL as one value (S5); what is assumed or
  // checked says nothing of NULLs.
  const sets = node.nullsEqual ? right.unique.filter((one) => one.verdict === "proved") : [...right.unique, ...declared(facts).map((one) => ({ ...one, verdict: "assumed" as const }))];
  return cover<{ keys: readonly string[]; source?: RoleSource; what?: string }>(sets, new Set([...node.on, ...facts.pinned]));
}

/**
 * The evidence that a `latestBy` pick's key and order columns cover a unique key set of its input (S10, §8.4).
 * When absent, the pick appends the selected columns as a deterministic fallback tie-break and raises `A-NONUNIQUE-ORDER`.
 */
export function picksUnique(node: Extract<PlanNode, { kind: "latestBy" }>, input: Proof, facts: Facts): (Unique & { source?: RoleSource; what?: string }) | undefined {
  const columns = new Set([...node.key.flatMap((k) => columnOf(k) ?? []), ...node.orderBy.flatMap((k) => columnOf(k.expr) ?? []), ...facts.pinned]);
  const sets = [...input.unique, ...declared(facts).map((one) => ({ ...one, verdict: "assumed" as const }))];
  return cover<{ keys: readonly string[]; source?: RoleSource; what?: string }>(sets, columns);
}

/**
 * The evidence that an `asofJoin`'s `(on, rightTime, tieBreak)` covers a unique key set of its right side (S10, S20, §8.4).
 * When absent (and `tieBreak !== "unique"`), right-side deduplication appends all right columns as a deterministic fallback
 * tie-break and raises `A-NONUNIQUE-ORDER`.
 */
export function asofPicksUnique(node: Extract<PlanNode, { kind: "asofJoin" }>, right: Proof, facts: Facts): (Unique & { source?: RoleSource; what?: string }) | undefined {
  if (node.tieBreak === "unique") return { keys: [...node.on, node.time[1]], verdict: "assumed" };
  const columns = new Set([...node.on, node.time[1], ...node.tieBreak.flatMap((k) => columnOf(k.expr) ?? []), ...facts.pinned]);
  const sets = [...right.unique, ...declared(facts).map((one) => ({ ...one, verdict: "assumed" as const }))];
  return cover<{ keys: readonly string[]; source?: RoleSource; what?: string }>(sets, columns);
}

/** Whether a `limitBy` has a total order within each `by` group (S1, §8.4, decision 0093). */
export function limitByTotal(node: Extract<PlanNode, { kind: "limitBy" }>, input: Proof, facts: Facts): boolean {
  if (input.orderCols === undefined) return false;
  const columns = new Set([...node.by, ...input.orderCols, ...facts.pinned]);
  const sets = [...input.unique, ...declared(facts).map((one) => ({ ...one, verdict: "assumed" as const }))];
  return cover(sets, columns) !== undefined;
}

/** Whether a `limit` is deterministic: either an explicit total order holds or pinned columns already cover a unique key set (e.g. keyless agg). */
export function limitTotal(input: Proof, facts: Facts): boolean {
  if (input.totalOrder) return true;
  const roles = declared(facts).map((one) => ({ ...one, verdict: "assumed" as const }));
  return cover([...input.unique, ...roles], facts.pinned) !== undefined;
}

/** Whether `proof` and constant-pinned `facts` statically guarantee at most one output row (spec §8.4). */
export function atMostOneRow(proof: Proof, facts: Facts): boolean {
  return proof.unique.some((u) => u.verdict === "proved" && u.keys.every((k) => facts.pinned.has(k)));
}

/** Audit `argMax`/`argMin` tie-break keys in `node` against uniqueness evidence on `input` (S10). */
export function argByNonUnique(node: PlanNode, input: Proof, facts: Facts): readonly string[] {
  const found: ArgSite[] = [];
  for (const [expr, partition] of expressions(node)) argSites(expr, partition, found);
  if (!found.length || atMostOneRow(input, facts)) return [];
  const roles = declared(facts).map((one) => ({ ...one, verdict: "assumed" as const }));
  const sets = [...input.unique, ...roles];
  const messages: string[] = [];
  for (const site of found) {
    const byCols = site.keys.flatMap((key) => {
      const col = columnOf(key);
      return col !== undefined ? [col] : [];
    });
    const columns = new Set([...site.partition, ...byCols, ...facts.pinned]);
    if (cover(sets, columns)) continue;
    const keyList = site.keys.map((k) => describe(k)).join(", ");
    messages.push(
      site.keys.length === 0
        ? site.partition.length
          ? `${site.what} within ${listed(site.partition)} has no uniqueness proof; arbitrary pick may vary across runs (S10).`
          : `${site.what} has no uniqueness proof; arbitrary pick may vary across runs (S10).`
        : site.partition.length
          ? `${site.what} key ${keyList} within ${listed(site.partition)} has no uniqueness proof; tied extremum rows may resolve arbitrarily (S10).`
          : `${site.what} key ${keyList} has no uniqueness proof; tied extremum rows may resolve arbitrarily (S10).`,
    );
  }
  return messages;
}

/**
 * How surely a join repeats no row of its left side: what its `expect` says, what a validation checks of the right side's keys
 * (§8.4, whatever it expects), or what those keys are, the strongest.
 */
function once(node: Extract<PlanNode, { kind: "join" }>, inputs: readonly Proof[], facts: readonly Facts[]): Strength | undefined {
  const stated: Strength | undefined = node.validate ? "checked" : node.expect === "1:1" || node.expect === "m:1" ? "assumed" : undefined;
  const found = inputs[1] && facts[1] ? meets(node, inputs[1], facts[1])?.verdict : undefined;
  return !stated ? found : !found ? stated : RANK[found] < RANK[stated] ? found : stated;
}

/** What the algebra proves of a node's output, before laws: the key sets that tell its rows apart (§8.4). */
function unique(node: PlanNode, inputs: readonly Proof[], cols: readonly Col[], facts: readonly Facts[]): readonly Unique[] {
  const from = inputs[0]?.unique ?? [];
  const oneRow = Boolean(inputs[0] && facts[0] && atMostOneRow(inputs[0], facts[0]));
  const keepOne = (out: readonly Unique[]): readonly Unique[] =>
    oneRow && !out.some((u) => u.verdict === "proved" && u.keys.length === 0)
      ? [...out, { keys: [], verdict: "proved" }]
      : out;
  switch (node.kind) {
    case "filter": case "sort": case "annotate": case "expect": return keepOne(from);
    case "limit": return keepOne(node.n <= 1 ? [...from, { keys: [], verdict: "proved" }] : from);
    case "limitBy": return keepOne(node.n <= 1 ? [...from, { keys: [...node.by], verdict: "proved" }] : from);
    case "project": return keepOne(projected(node, from));
    case "drop": {
      const gone = new Set(node.names);
      return keepOne(through(from, (column) => (gone.has(column) ? undefined : column)));
    }
    case "rename": {
      const to = new Map(node.pairs);
      return keepOne(through(from, (column) => to.get(column) ?? column));
    }
    // A group is one row: its keys, and its bucket, tell the rows apart. With no key there is one row.
    // Non-bucketed groupBy also preserves upstream unique sets whose columns remain as bare group keys.
    case "aggregate": {
      const groupKeys = [...(node.bucket ? [columnOf(node.bucket.on)!] : []), ...node.keys.map(([name]) => name)];
      const base: Unique = { keys: groupKeys, verdict: "proved" };
      if (node.bucket !== null) return [base];
      const to = new Map<string, string>();
      for (const [name, key] of node.keys) {
        const col = columnOf(key);
        if (col !== undefined && (!to.has(col) || name === col)) to.set(col, name);
      }
      const groupSet = new Set(groupKeys);
      const kept = through(from, (col) => to.get(col)).filter((one) => !(one.keys.length === groupSet.size && one.keys.every((k) => groupSet.has(k))));
      return keepOne([base, ...kept]);
    }
    case "distinct": return keepOne([...from, { keys: cols.map((col) => col.name), verdict: "proved" }]);
    case "latestBy": {
      const keys = node.key.map(columnOf);
      return keepOne(keys.every((key) => key !== undefined) ? [...from, { keys: keys as string[], verdict: "proved" }] : from);
    }
    // A left row that a join cannot repeat is there once still, under its own names: a semi or an anti join and an as-of join
    // give each left row once by what they are. A join that expects 1:1 or m:1 says so, and so do keys that tell the rows of
    // the right side apart; a row is once only as surely as the stronger of the two is (§8.4).
    // A full join keeps uniqueness only on its join keys when both sides are unique on them (and unmatched NULLs cannot collide).
    case "join": {
      if (node.how === "semi" || node.how === "anti") return keepOne(from);
      if (node.how === "full") {
        const rVerdict = once(node, inputs, facts);
        const lStated: Strength | undefined = node.expect === "1:1" || node.expect === "1:m" ? "assumed" : undefined;
        const lFound = inputs[0] && facts[0] ? meets(node, inputs[0], facts[0])?.verdict : undefined;
        const lVerdict = !lStated ? lFound : !lFound ? lStated : RANK[lFound] < RANK[lStated] ? lFound : lStated;
        if (!lVerdict || !rVerdict) return [];
        const noNullDup = node.nullsEqual || node.on.every((k) => cols.find((c) => c.name === k)?.rt.nullable === false);
        return noNullDup ? [{ keys: [...node.on], verdict: weakest(lVerdict, rVerdict) }] : [];
      }
      const verdict = once(node, inputs, facts);
      const out = verdict ? from.map((one) => ({ keys: one.keys, verdict: weakest(one.verdict, verdict) })) : [];
      const rightOne = Boolean(inputs[1] && facts[1] && atMostOneRow(inputs[1], facts[1]));
      return oneRow && (verdict === "proved" || rightOne) && !out.some((u) => u.verdict === "proved" && u.keys.length === 0)
        ? [...out, { keys: [], verdict: "proved" }]
        : out;
    }
    case "asofJoin": return keepOne(from);
    default: return [];
  }
}

function tighterMin(a: BoundProof | undefined, b: BoundProof | undefined): { min?: number; minExclusive?: boolean } {
  if (a?.min === undefined) return b?.min === undefined ? {} : { min: b.min, ...(b.minExclusive ? { minExclusive: true } : {}) };
  if (b?.min === undefined) return { min: a.min, ...(a.minExclusive ? { minExclusive: true } : {}) };
  if (b.min > a.min) return { min: b.min, ...(b.minExclusive ? { minExclusive: true } : {}) };
  if (a.min > b.min) return { min: a.min, ...(a.minExclusive ? { minExclusive: true } : {}) };
  return { min: a.min, ...(a.minExclusive || b.minExclusive ? { minExclusive: true } : {}) };
}

function tighterMax(a: BoundProof | undefined, b: BoundProof | undefined): { max?: number; maxExclusive?: boolean } {
  if (a?.max === undefined) return b?.max === undefined ? {} : { max: b.max, ...(b.maxExclusive ? { maxExclusive: true } : {}) };
  if (b?.max === undefined) return { max: a.max, ...(a.maxExclusive ? { maxExclusive: true } : {}) };
  if (b.max < a.max) return { max: b.max, ...(b.maxExclusive ? { maxExclusive: true } : {}) };
  if (a.max < b.max) return { max: a.max, ...(a.maxExclusive ? { maxExclusive: true } : {}) };
  return { max: a.max, ...(a.maxExclusive || b.maxExclusive ? { maxExclusive: true } : {}) };
}

function intersectBounds(a: BoundProof | undefined, b: BoundProof | undefined): BoundProof | undefined {
  if (!a) return b;
  if (!b) return a;
  const out: BoundProof = { ...tighterMin(a, b), ...tighterMax(a, b) };
  return out.min === undefined && out.max === undefined ? undefined : out;
}

function unionBounds(a: BoundProof | undefined, b: BoundProof | undefined): BoundProof | undefined {
  if (!a || !b) return undefined;
  const minPart =
    a.min !== undefined && b.min !== undefined
      ? a.min < b.min
        ? { min: a.min, ...(a.minExclusive ? { minExclusive: true } : {}) }
        : b.min < a.min
          ? { min: b.min, ...(b.minExclusive ? { minExclusive: true } : {}) }
          : { min: a.min, ...(a.minExclusive && b.minExclusive ? { minExclusive: true } : {}) }
      : {};
  const maxPart =
    a.max !== undefined && b.max !== undefined
      ? a.max > b.max
        ? { max: a.max, ...(a.maxExclusive ? { maxExclusive: true } : {}) }
        : b.max > a.max
          ? { max: b.max, ...(b.maxExclusive ? { maxExclusive: true } : {}) }
          : { max: a.max, ...(a.maxExclusive && b.maxExclusive ? { maxExclusive: true } : {}) }
      : {};
  const out: BoundProof = { ...minPart, ...maxPart };
  return out.min === undefined && out.max === undefined ? undefined : out;
}

export function mergeDomainProof(a: ColumnDomainProof | undefined, b: ColumnDomainProof): ColumnDomainProof {
  if (!a) return b;
  const bounds = intersectBounds(a.bounds, b.bounds);
  const patterns =
    a.patterns && b.patterns
      ? new Set([...a.patterns, ...b.patterns])
      : a.patterns ?? b.patterns;
  return { ...(bounds ? { bounds } : {}), ...(patterns?.size ? { patterns } : {}) };
}

export function unionDomainProof(a: ColumnDomainProof | undefined, b: ColumnDomainProof | undefined): ColumnDomainProof | undefined {
  if (!a || !b) return undefined;
  const bounds = unionBounds(a.bounds, b.bounds);
  const patterns =
    a.patterns && b.patterns
      ? new Set([...a.patterns].filter((p) => b.patterns!.has(p)))
      : undefined;
  if (!bounds && !patterns?.size) return undefined;
  return { ...(bounds ? { bounds } : {}), ...(patterns?.size ? { patterns } : {}) };
}

const FLIP_CMP: Readonly<Record<string, "LT" | "LTE" | "GT" | "GTE" | "EQ">> = { LT: "GT", LTE: "GTE", GT: "LT", GTE: "LTE", EQ: "EQ" };

function numericBoundLit(node: Node): number | undefined {
  if (node.kind !== "lit") return undefined;
  if (typeof node.value === "number" && Number.isFinite(node.value)) return node.value + 0;
  if (typeof node.value === "string" && /^-?\d+(?:\.\d+)?$/.test(node.value)) {
    const n = Number(node.value);
    return Number.isFinite(n) ? n + 0 : undefined;
  }
  return undefined;
}

export function collectPredicateDomainProofs(predicates: readonly Node[], out: Map<string, ColumnDomainProof>): void {
  const addBound = (col: string, bounds: BoundProof) => {
    out.set(col, mergeDomainProof(out.get(col), { bounds }));
  };
  const addPattern = (col: string, pat: string) => {
    out.set(col, mergeDomainProof(out.get(col), { patterns: new Set([pat]) }));
  };
  const isNullCol = (n: Node): string | undefined => (n.kind === "unary" && n.op === "IS_NULL" ? columnOf(n.arg) : undefined);

  const stack: Node[] = [...predicates];
  while (stack.length) {
    const cur = stack.pop()!;
    if (cur.kind === "bin" && cur.op === "AND") {
      stack.push(cur.rhs, cur.lhs);
      continue;
    }
    if (cur.kind === "bin" && cur.op === "OR") {
      const nullA = isNullCol(cur.lhs);
      const nullB = isNullCol(cur.rhs);
      const branch = nullA !== undefined ? [nullA, cur.rhs] as const : nullB !== undefined ? [nullB, cur.lhs] as const : undefined;
      if (branch) {
        const sub = new Map<string, ColumnDomainProof>();
        collectPredicateDomainProofs([branch[1]], sub);
        const proved = sub.get(branch[0]);
        if (proved) out.set(branch[0], mergeDomainProof(out.get(branch[0]), proved));
      }
      continue;
    }
    if (cur.kind === "builtin" && cur.name === "str.match") {
      const col = columnOf(cur.args[0]);
      const pat = cur.args[1];
      if (col !== undefined && pat?.kind === "lit" && typeof pat.value === "string") addPattern(col, pat.value);
      continue;
    }
    if (cur.kind === "bin" && (cur.op === "EQ" || cur.op === "LT" || cur.op === "LTE" || cur.op === "GT" || cur.op === "GTE")) {
      let col = columnOf(cur.lhs);
      let num = numericBoundLit(cur.rhs);
      let op = cur.op;
      if (col === undefined || num === undefined) {
        col = columnOf(cur.rhs);
        num = numericBoundLit(cur.lhs);
        op = FLIP_CMP[cur.op]!;
      }
      if (col !== undefined && num !== undefined) {
        if (op === "EQ") addBound(col, { min: num, max: num });
        else if (op === "GT") addBound(col, { min: num, minExclusive: true });
        else if (op === "GTE") addBound(col, { min: num });
        else if (op === "LT") addBound(col, { max: num, maxExclusive: true });
        else if (op === "LTE") addBound(col, { max: num });
      }
    }
  }
}

export function boundsSatisfy(proved: BoundProof | undefined, req: { readonly min: number; readonly max: number; readonly minExclusive?: boolean; readonly maxExclusive?: boolean }): boolean {
  if (proved?.min === undefined || proved?.max === undefined) return false;
  const loOk = proved.min > req.min || (proved.min === req.min && (!req.minExclusive || proved.minExclusive === true));
  const hiOk = proved.max < req.max || (proved.max === req.max && (!req.maxExclusive || proved.maxExclusive === true));
  return loOk && hiOk;
}

function nextDomainProofs(node: PlanNode, inputs: readonly Proof[], cols: readonly Col[]): ReadonlyMap<string, ColumnDomainProof> | undefined {
  const from = inputs[0]?.domainProofs;
  const copy = (m?: ReadonlyMap<string, ColumnDomainProof>) => (m ? new Map(m) : new Map<string, ColumnDomainProof>());
  switch (node.kind) {
    case "filter": {
      const next = copy(from);
      collectPredicateDomainProofs(node.predicates, next);
      return next.size ? next : undefined;
    }
    case "project": {
      const next = new Map<string, ColumnDomainProof>();
      if (node.mode === "assign") {
        const assigned = new Map<string, Node>(node.exprs);
        if (from) for (const [name, p] of from) if (!assigned.has(name)) next.set(name, p);
        for (const [name, expr] of node.exprs) {
          const src = columnOf(expr);
          const p = src !== undefined ? from?.get(src) : undefined;
          if (p) next.set(name, p);
        }
      } else {
        for (const [name, expr] of node.exprs) {
          const src = columnOf(expr);
          const p = src !== undefined ? from?.get(src) : undefined;
          if (p) next.set(name, p);
        }
      }
      return next.size ? next : undefined;
    }
    case "rename": {
      if (!from?.size) return undefined;
      const to = new Map(node.pairs);
      const next = new Map<string, ColumnDomainProof>();
      for (const [col, p] of from) next.set(to.get(col) ?? col, p);
      return next.size ? next : undefined;
    }
    case "drop": {
      if (!from?.size) return undefined;
      const gone = new Set(node.names);
      const next = new Map<string, ColumnDomainProof>();
      for (const [col, p] of from) if (!gone.has(col)) next.set(col, p);
      return next.size ? next : undefined;
    }
    case "aggregate": {
      if (!from?.size) return undefined;
      const next = new Map<string, ColumnDomainProof>();
      for (const [name, key] of node.keys) {
        const src = columnOf(key);
        const p = src !== undefined ? from.get(src) : undefined;
        if (p) next.set(name, p);
      }
      return next.size ? next : undefined;
    }
    case "explode": {
      if (!from?.size) return undefined;
      const next = copy(from);
      next.delete(node.as);
      return next.size ? next : undefined;
    }
    case "distinct": case "sort": case "limit": case "limitBy": case "latestBy": case "annotate": case "expect":
      return from;
    case "join": {
      if (node.how === "semi" || node.how === "anti") return from;
      const right = inputs[1]?.domainProofs;
      if (!from?.size && !right?.size) return undefined;
      const next = new Map<string, ColumnDomainProof>();
      const onSet = new Set(node.on);
      if (from) for (const [col, p] of from) if (!onSet.has(col)) next.set(col, p);
      if (right) {
        for (const [col, p] of right) {
          if (onSet.has(col)) continue;
          const idxBase = cols.findIndex((c) => c.name === col);
          const idxSuf = cols.findIndex((c) => c.name === col + node.rightSuffix);
          const outName = idxBase >= 0 && idxSuf > idxBase ? col + node.rightSuffix : col;
          next.set(outName, p);
        }
      }
      for (const key of node.on) {
        const lp = from?.get(key);
        const rp = right?.get(key);
        const combined =
          node.how === "inner"
            ? (lp && rp ? mergeDomainProof(lp, rp) : lp ?? rp)
            : node.how === "left"
              ? lp
              : unionDomainProof(lp, rp);
        if (combined) next.set(key, combined);
      }
      return next.size ? next : undefined;
    }
    case "asofJoin": {
      const right = inputs[1]?.domainProofs;
      if (!from?.size && !right?.size) return undefined;
      const next = copy(from);
      const onSet = new Set(node.on);
      if (right) {
        for (const [col, p] of right) {
          if (onSet.has(col)) continue;
          const idxBase = cols.findIndex((c) => c.name === col);
          const idxSuf = cols.findIndex((c) => c.name === col + node.rightSuffix);
          const outName = idxBase >= 0 && idxSuf > idxBase ? col + node.rightSuffix : col;
          next.set(outName, p);
        }
      }
      return next.size ? next : undefined;
    }
    case "union": {
      if (!from?.size) return undefined;
      const next = new Map<string, ColumnDomainProof>();
      for (const [col, p] of from) {
        let merged: ColumnDomainProof | undefined = p;
        for (const inp of inputs.slice(1)) {
          merged = unionDomainProof(merged, inp.domainProofs?.get(col));
          if (!merged) break;
        }
        if (merged) next.set(col, merged);
      }
      return next.size ? next : undefined;
    }
    default:
      return undefined;
  }
}

/** A law, held to what the frame it is stated on proves: proved, or else what its author accepts, or `E-LAW`. */
function hold(
  requirement: LawRequirement,
  unique: readonly Unique[],
  cols: readonly Col[],
  verb: number,
  causal?: (law: Extract<Law, { kind: "causal" }>) => CausalCertificate,
  domainProofs?: ReadonlyMap<string, ColumnDomainProof>,
): { result: Stated; refused?: ChdfError; set?: Unique; entries?: readonly LedgerEntry[] } {
  const { law, atLeast } = requirement;
  const text = lawText(law);
  if (law.kind === "causal") {
    const cert = causal?.(law);
    const policyEntry: LedgerEntry | undefined =
      law.vintagePolicy === "allowBackfill"
        ? {
            verdict: "assumed",
            source: "vintagePolicy",
            what: `${text}: allows historical backfill (recordedAt may exceed asOf while enforcing knownAt <= asOf).`,
            verb,
          }
        : undefined;
    if (cert?.ok) {
      const entries: LedgerEntry[] = [];
      if (law.allowLookahead?.length) {
        entries.push({
          verdict: "assumed",
          source: "law",
          what: `${text}: permits look-ahead on ${listed(law.allowLookahead)}.`,
          verb,
        });
      }
      if (policyEntry) entries.push(policyEntry);
      return {
        result: { law, verdict: "proved", verb },
        ...(entries.length ? { entries } : {}),
      };
    }
    if (atLeast === "assumed") {
      const entries: LedgerEntry[] = [{ verdict: "assumed", source: "law", what: text, verb }];
      if (policyEntry) entries.push(policyEntry);
      return { result: { law, verdict: "assumed", verb }, entries };
    }
    const why = cert
      ? cert.violations.length
        ? cert.violations[0]!.reason
        : `the plan contains ${cert.opaque.length} opaque node(s) that checkCausal cannot verify`
      : "checkCausal could not verify the plan";
    return {
      result: { law, verdict: "assumed", verb },
      refused: new ChdfError(
        "E-LAW",
        `Law ${text} is not proved: ${why}`,
        {
          verb,
          suggestion:
            atLeast === "checked"
              ? "Causality is checked statically against declared roles and has no runtime query check (§8.2, §8.3); fix the findings, exempt hindsight columns with allowLookahead, pass vintagePolicy: \"allowBackfill\" for audited backfills, or pass { assume: true }."
              : "Fix the findings reported by checkCausal(), exempt intentional hindsight columns with law.causal({ allowLookahead: [...] }), pass vintagePolicy: \"allowBackfill\" for audited backfills, or pass { assume: true } for a whole-frame override (recorded in the ledger).",
        },
      ),
    };
  }
  let proved: boolean;
  let why: string;
  if (law.kind === "unique") {
    proved = unique.some((one) => one.verdict === "proved" && one.keys.every((key) => (law.keys as readonly string[]).includes(key)));
    why = "no uniqueness proof covers these keys (aggregation, distinct(), or latestBy() establish uniqueness; joins or unions that can duplicate rows lose it)";
  } else if (law.kind === "notNull") {
    const nullable = law.columns.filter((name) => cols.find((col) => col.name === name)?.rt.nullable !== false);
    proved = !nullable.length;
    why = `${listed(nullable)} can be NULL`;
  } else if (law.kind === "between") {
    proved = boundsSatisfy(domainProofs?.get(law.column)?.bounds, law);
    why = `no filter enforces bounds ${law.minExclusive ? "(" : "["}${law.min}, ${law.max}${law.maxExclusive ? ")" : "]"} on ${quote(law.column)} (ClickHouse CHECK constraints are not verified on pre-existing rows)`;
  } else {
    proved = domainProofs?.get(law.column)?.patterns?.has(law.pattern) === true;
    why = `no filter enforces pattern ${quote(law.pattern)} on ${quote(law.column)} (ClickHouse CHECK constraints are not verified on pre-existing rows)`;
  }
  const set = law.kind === "unique" ? { keys: law.keys, verdict: (proved ? "proved" : atLeast) as Strength } : undefined;
  if (proved) return { result: { law, verdict: "proved", verb }, ...(set ? { set } : {}) };
  if (atLeast === "proved") {
    return {
      result: { law, verdict: "assumed", verb },
      refused: new ChdfError("E-LAW", `Law ${text} is not proved: ${why}.`, { verb, suggestion: "Pass { check: true } to verify it at runtime, or { assume: true } to rely on it unverified (recorded in the ledger)." }),
    };
  }
  if (atLeast === "checked") return { result: { law, verdict: "checked", pending: true, verb }, ...(set ? { set } : {}) };
  return { result: { law, verdict: "assumed", verb }, ...(set ? { set } : {}), entries: [{ verdict: "assumed", source: "law", what: text, verb }] };
}

/**
 * What a node's output proves, from what the frames it reads prove: their facts (roles) beside them, the columns of
 * the output and of its first input, and the verb's position on its chain. For an `expect` that joins the one before
 * it, `inputs[0]` is the proof of the frame that one was stated on.
 */
export function prove(
  node: PlanNode,
  inputs: readonly Proof[],
  facts: readonly Facts[],
  cols: readonly Col[],
  verb: number,
  causal?: (law: Extract<Law, { kind: "causal" }>) => CausalCertificate,
): Proof {
  const from = inputs[0] ?? NO_PROOF;
  const own = facts[0];
  let refused = inputs.find((input) => input.refused)?.refused;
  // What the other inputs relied on is relied on here, without a place on this chain.
  const laws: Stated[] = [...from.laws];
  const entries: LedgerEntry[] = [...from.entries];
  /** An entry, once: what is relied on twice is relied on. */
  const rely = (entry: LedgerEntry): void => {
    if (!entries.some((one) => one.verdict === entry.verdict && one.source === entry.source && one.what === entry.what)) entries.push(entry);
  };
  // What another input relied on is a claim about that frame: listed beside this chain's, once among the other inputs'.
  const others: LedgerEntry[] = [];
  for (const other of inputs.slice(1)) {
    for (const { verb: _verb, ...law } of other.laws) laws.push(law);
    for (const { verb: _verb, ...entry } of other.entries) if (!others.some((one) => one.source === entry.source && one.what === entry.what)) others.push(entry);
  }

  // An order-dependent operation needs an order that is total within its partition (S1, L7).
  const uniqueOrdered = new Set<Node>();
  if (own) {
    const found: Site[] = [];
    for (const [expr, partition] of expressions(node)) sites(expr, partition, found);
    for (const site of found) {
      const roles = declared(own).map((one) => ({ ...one, verdict: "assumed" as const }));
      const evidence = [...from.unique, ...roles];
      const order = site.orderBy.length ? site.orderBy.flatMap((key) => columnOf(key.expr) ?? []) : own.roles.eventTime !== undefined ? [own.roles.eventTime, ...(own.roles.tieBreakSeq !== undefined ? [own.roles.tieBreakSeq] : [])] : undefined;
      if (order === undefined) {
        if (!site.partial && (site.kernel === "first" || site.kernel === "last")) {
          const best = cover<{ keys: readonly string[]; source?: RoleSource; what?: string }>(evidence, new Set([...site.partition, ...own.pinned]));
          if (best) {
            if (best.source) rely({ verdict: "assumed", source: best.source, what: best.what!, verb });
            if (site.node) uniqueOrdered.add(site.node);
            continue;
          }
        }
        refused ??= new ChdfError("E-ORDER", `${capital(site.what)} requires an explicit row order, but no orderBy was given and the frame has no eventTime role (S1).`, { verb, suggestion: "Pass orderBy, or declare eventTime and tieBreakSeq roles." });
        continue;
      }
      if (site.partial) continue;
      if (!site.orderBy.length && (site.kernel === "first" || site.kernel === "last")) {
        const partBest = cover<{ keys: readonly string[]; source?: RoleSource; what?: string }>(evidence, new Set([...site.partition, ...own.pinned]));
        if (partBest) {
          if (partBest.source) rely({ verdict: "assumed", source: partBest.source, what: partBest.what!, verb });
          if (site.node) uniqueOrdered.add(site.node);
          continue;
        }
      }
      const columns = new Set([...site.partition, ...order, ...own.pinned]);
      // The order a builder wrote where none was given is the frame's event time and tie-break (§8.5), and is named so.
      const clock = own.roles.eventTime !== undefined ? [own.roles.eventTime, ...(own.roles.tieBreakSeq !== undefined ? [own.roles.tieBreakSeq] : [])] : [];
      const theirs = clock.length > 0 && site.orderBy.length === clock.length && site.orderBy.every((key, i) => key.expr.kind === "col" && key.expr.name === clock[i] && key.dir === "asc" && key.nulls === "last");
      const named = ` (from the frame's eventTime${clock.length > 1 ? " and tieBreakSeq" : ""}${site.orderBy.length ? "" : ", since no orderBy was given"})`;
      const ordered = !order.length ? "its expression-only orderBy (which references no columns)" : `orderBy ${listed(order)}${!site.orderBy.length || theirs ? named : ""}`;
      const best = cover<{ keys: readonly string[]; source?: RoleSource; what?: string }>(evidence, columns);
      if (!best) {
        const within = site.partition.length ? `partition ${listed(site.partition)} and ${ordered}` : ordered;
        // The key set it comes nearest to, and what it lacks of it: that is what would make it total.
        const near = evidence.map((one) => one.keys.filter((key) => !columns.has(key))).sort((a, b) => a.length - b.length)[0];
        refused ??= new ChdfError("E-ORDER", `${capital(site.what)} requires a total row order, but ${within} do${site.partition.length ? "" : "es"} not cover any unique key set, so ties are non-deterministic (S1).`, {
          verb,
          suggestion: near
            ? `Add ${listed(near)} to the partition or orderBy to cover a unique key set.`
            : "Order by columns that uniquely identify rows within each partition, declare eventTime with tieBreakSeq, or add expect(law.unique(...)) before this step.",
        });
      } else if (best.source) rely({ verdict: "assumed", source: best.source, what: best.what!, verb });
    }
    const argFound: ArgSite[] = [];
    for (const [expr, partition] of expressions(node)) argSites(expr, partition, argFound);
    if (argFound.length && !atMostOneRow(from, own)) {
      const roles = declared(own).map((one) => ({ ...one, verdict: "assumed" as const }));
      const evidence = [...from.unique, ...roles];
      for (const site of argFound) {
        const byCols = site.keys.flatMap((key) => {
          const col = columnOf(key);
          return col !== undefined ? [col] : [];
        });
        const best = cover<{ keys: readonly string[]; source?: RoleSource; what?: string }>(evidence, new Set([...site.partition, ...byCols, ...own.pinned]));
        if (best?.source) rely({ verdict: "assumed", source: best.source, what: best.what!, verb });
      }
    }
  }

  const domainProofs = nextDomainProofs(node, inputs, cols);
  let set = unique(node, inputs, cols, facts);
  let before: Proof | undefined;
  switch (node.kind) {
    case "expect": {
      before = from;
      const more: Unique[] = [];
      for (const requirement of node.laws) {
        const held = hold(requirement, set, cols, verb, causal, domainProofs);
        laws.push(held.result);
        if (held.refused) refused ??= held.refused;
        if (held.set) more.push(held.set);
        for (const entry of held.entries ?? []) rely(entry);
      }
      set = [...set, ...more];
      break;
    }
    case "join": {
      if (node.expect !== "m:m" && !node.validate) rely({ verdict: "assumed", source: "joinExpect", what: `Join on ${listed(node.on)} assumes ${node.expect} cardinality without runtime validation.`, verb });
      // Where the right side's roles are what say its keys tell its rows apart, the join relies on them, as an order does (S7).
      const found = node.how === "inner" || node.how === "left" || node.how === "full" ? (inputs[1] && facts[1] ? meets(node, inputs[1], facts[1]) : undefined) : undefined;
      if (found?.source && node.expect !== "1:1" && node.expect !== "m:1") rely({ verdict: "assumed", source: found.source, what: found.what!, verb });
      break;
    }
    case "asofJoin":
      if (node.tieBreak === "unique") rely({ verdict: "assumed", source: "tieBreak", what: `asofJoin on ${listed(node.on)} assumes right-side rows are unique on join keys and time (tieBreak: "unique").`, verb });
      else if (inputs[1] && facts[1]) {
        const found = asofPicksUnique(node, inputs[1], facts[1]);
        if (found?.source) rely({ verdict: "assumed", source: found.source, what: found.what!, verb });
      }
      break;
    case "latestBy": {
      const found = own ? picksUnique(node, from, own) : undefined;
      if (found?.source) rely({ verdict: "assumed", source: found.source, what: found.what!, verb });
      break;
    }
    case "annotate":
      for (const [col, measure] of node.roles.measures ?? []) {
        if (measure.kind === "none") {
          rely({ verdict: "assumed", source: "role", what: `withRoles() cleared measure role on ${quote(col)} (kind: "none").`, verb });
        }
      }
      for (const claim of node.roles.assumptions ?? []) {
        rely({ verdict: "assumed", source: "model", what: claim, verb });
      }
      break;
    default:
      break;
  }
  // `.as(type)` states a type nothing checks, and a server function or a sql fragment is a node chdf cannot see into (§5.5):
  // wherever a verb holds an expression, named by the output it makes where it makes one.
  for (const [name, expr] of held(node)) {
    const subject = name === undefined ? "An expression" : `Expression for ${quote(name)}`;
    for (const part of typed(expr)) {
      if (part.kind === "as") rely({ verdict: "assumed", source: "as", what: `${subject} asserts type ${part.type} via .as() without verification.`, verb });
      else rely({ verdict: "opaque", source: part.kind === "call" ? "fn" : part.kind === "aggCall" ? "aggFn" : "sql", what: `${subject} uses ${part.kind === "raw" ? "a raw SQL fragment" : `opaque server ${part.kind === "call" ? "function" : "aggregate"} ${part.fn}`}, which chdf cannot analyze.`, verb });
    }
  }
  let totalOrder = false;
  let orderCols: readonly string[] | undefined;
  if (node.kind === "sort") {
    const sortCols = node.keys.flatMap((k) => columnOf(k.expr) ?? []);
    const roles = own ? declared(own).map((one) => ({ ...one, verdict: "assumed" as const })) : [];
    orderCols = Object.freeze(sortCols);
    totalOrder = cover([...from.unique, ...roles], new Set([...sortCols, ...(own?.pinned ?? [])])) !== undefined;
  } else if (node.kind === "filter" || node.kind === "limit" || node.kind === "limitBy" || node.kind === "expect" || node.kind === "annotate") {
    totalOrder = from.totalOrder === true;
    orderCols = from.orderCols;
  } else if (node.kind === "project" || node.kind === "drop" || node.kind === "rename") {
    totalOrder = from.totalOrder === true;
    if (from.orderCols !== undefined) {
      if (node.kind === "drop") {
        const gone = new Set(node.names);
        orderCols = from.orderCols.every((c) => !gone.has(c)) ? from.orderCols : undefined;
      } else if (node.kind === "rename") {
        const to = new Map(node.pairs);
        orderCols = Object.freeze(from.orderCols.map((c) => to.get(c) ?? c));
      } else if (node.mode === "assign") {
        const changed = new Set(node.exprs.filter(([name, value]) => columnOf(value) !== name).map(([name]) => name));
        orderCols = from.orderCols.every((c) => !changed.has(c)) ? from.orderCols : undefined;
      } else {
        const to = new Map<string, string>();
        for (const [name, value] of node.exprs) {
          const col = columnOf(value);
          if (col !== undefined && (!to.has(col) || name === col)) to.set(col, name);
        }
        const mapped = from.orderCols.map((c) => to.get(c));
        orderCols = mapped.every((c) => c !== undefined) ? Object.freeze(mapped as string[]) : undefined;
      }
    }
  }
  if (refused && !refusedNode.has(refused)) refusedNode.set(refused, node);
  return Object.freeze({ unique: Object.freeze(set), laws: Object.freeze(laws), entries: Object.freeze([...entries, ...others]), refused, ...(before ? { before } : {}), totalOrder, ...(orderCols !== undefined ? { orderCols } : {}), ...(uniqueOrdered.size ? { uniqueOrdered } : {}), ...(domainProofs?.size ? { domainProofs } : {}) });
}

const capital = (text: string): string => (/^[a-zA-Z]+\(/.test(text) ? text : text[0]!.toUpperCase() + text.slice(1));

/** Every expression a node holds, with the output it makes where it makes one by name. Plans it reads are not looked into. */
function held(node: PlanNode): (readonly [string | undefined, unknown])[] {
  const out: (readonly [string | undefined, unknown])[] = [];
  for (const [field, value] of Object.entries(node)) {
    if (field === "source" || field === "left" || field === "right" || field === "inputs") continue;
    if ((field === "exprs" || field === "keys" || field === "measures") && Array.isArray(value) && value.every((one) => Array.isArray(one))) for (const [name, expr] of value as unknown as Named[]) out.push([name, expr]);
    else out.push([undefined, value]);
  }
  return out;
}

/** What an expression rests on that nothing checks: the types `.as(type)` states, the server's functions and the sql fragments. */
function typed(root: unknown): Extract<Node, { kind: "as" | "call" | "aggCall" | "raw" }>[] {
  const out: Extract<Node, { kind: "as" | "call" | "aggCall" | "raw" }>[] = [];
  const todo: unknown[] = [root];
  while (todo.length) {
    const part = todo.pop();
    if (part === null || typeof part !== "object") continue;
    if (/^(as|call|aggCall|raw)$/.test((part as Node).kind)) out.push(part as Extract<Node, { kind: "as" | "call" | "aggCall" | "raw" }>);
    // In the order of the keys' names, not of their making: a node a builder made and the same node loaded list them alike (L15).
    for (const inner of Array.isArray(part) ? part : Object.keys(part).sort().map((key) => (part as Record<string, unknown>)[key])) todo.push(inner);
  }
  return out;
}

/** What `ledger()` returns (contracts: `Ledger`): every law with its verdict, and every entry, in the order the chain met them. */
export function ledgerOf(proof: Proof): Ledger {
  return Object.freeze({
    laws: Object.freeze(proof.laws.map(({ verb: _verb, ...law }) => Object.freeze(law))),
    entries: Object.freeze(proof.entries.map((entry) => Object.freeze({ ...entry }))),
  });
}
