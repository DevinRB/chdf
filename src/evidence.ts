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

import type { CausalCertificate, Law, LawBound, LawMember, LawRequirement, LawResult, Ledger, LedgerEntry } from "../spec/contracts.ts";
import { daysFromCivil } from "./dtype.ts";
import { ChdfError, fail } from "./errors.ts";
import type { Node } from "./expr.ts";
import type { Named, PlanNode, SortKey } from "./plan.ts";
import { walkExpr } from "./rewrite.ts";
import { makeAllowTemporalCast, roleDropNote, temporalColOf, type AllowTemporalCast, type Facts } from "./roles.ts";
import type { Col } from "./sql.ts";
import { atMost, given } from "./takes.ts";
import type { RType } from "./types.ts";

/** Plan node that first originated a deferred `E-ORDER` or `E-LAW` refusal (used to resolve exact `NodePath` at compile/throw time). */
export const refusedNode = new WeakMap<ChdfError, PlanNode>();

const nodeCols = new WeakMap<PlanNode, readonly Col[]>();
export function registerNodeCols(node: PlanNode, cols: readonly Col[]): void {
  if (cols.length) nodeCols.set(node, cols);
}

type Strength = "proved" | "checked" | "assumed";
/** A set of columns no two rows share, and how strongly that holds. */
interface Unique {
  readonly keys: readonly string[];
  readonly verdict: Strength;
}
/** A law as the ledger reports it, with the verb that stated it where it is on this frame's own chain. */
type Stated = LawResult & { readonly verb?: number };

export type BoundVal =
  | { readonly k: "num"; readonly n: number }
  | { readonly k: "big"; readonly v: bigint }
  | { readonly k: "dec"; readonly s: string }
  | { readonly k: "date"; readonly days: bigint }
  | { readonly k: "time"; readonly ns: bigint }
  | { readonly k: "str"; readonly v: string }
  | { readonly k: "bool"; readonly v: boolean };

export interface BoundProof {
  readonly min?: BoundVal;
  readonly minExclusive?: boolean;
  readonly max?: BoundVal;
  readonly maxExclusive?: boolean;
}

export interface ColumnDomainProof {
  readonly bounds?: BoundProof;
  readonly patterns?: ReadonlySet<string>;
  readonly notNull?: true;
  readonly allowed?: readonly BoundVal[];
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
  /** Static non-NULL column bounds, membership sets, not-NULL proofs, and regex matches established by upstream filters (§8.3). */
  readonly domainProofs?: ReadonlyMap<string, ColumnDomainProof>;
}

export const NO_PROOF: Proof = Object.freeze({ unique: Object.freeze([]), laws: Object.freeze([]), entries: Object.freeze([]), refused: undefined, totalOrder: false });

const RANK: Readonly<Record<Strength, number>> = { proved: 0, checked: 1, assumed: 2 };
const weakest = (a: Strength, b: Strength): Strength => (RANK[a] >= RANK[b] ? a : b);
const quote = (name: string): string => JSON.stringify(name);
const listed = (names: readonly string[]): string => names.map(quote).join(", ");
const formatBound = (v: LawBound): string => (typeof v === "string" ? quote(v) : String(v));
const formatRange = (law: { readonly min?: LawBound; readonly max?: LawBound; readonly minExclusive?: boolean; readonly maxExclusive?: boolean }): string =>
  `${law.min === undefined ? "(-Inf" : `${law.minExclusive ? "(" : "["}${formatBound(law.min)}`}, ${law.max === undefined ? "+Inf)" : `${formatBound(law.max)}${law.maxExclusive ? ")" : "]"}`}`;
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
      return `between(${quote(law.column)}, ${formatRange(law)})`;
    case "in":
      return `in(${quote(law.column)}, [${law.values.map((v) => JSON.stringify(v)).join(", ")}])`;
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
  /** `rank`, `denseRank`, `percentRank`, and `cumeDist` need an order and not a total one: rows that tie share a place, however they are taken (decisions 0073, 0150, 0203). */
  readonly partial?: true;
  readonly kernel?: string;
  readonly node?: Node;
}

const KERNEL: Readonly<Record<string, string>> = {
  first: "first",
  last: "last",
  ewm: "ewm",
  rowNumber: "rowNumber",
  rank: "rank",
  denseRank: "denseRank",
  ntile: "ntile",
  percentRank: "percentRank",
  cumeDist: "cumeDist",
  nthValue: "nthValue",
};
const PARTIAL_RANK = new Set(["rank", "denseRank", "percentRank", "cumeDist"]);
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
    if (node.kind === "agg" && KERNEL[node.kernel] !== undefined) out.push({ what: `${node.kernel}(${node.args[0] ? describe(node.args[0]) : ""})`, partition: within, orderBy: node.options.orderBy ?? [], ...(PARTIAL_RANK.has(node.kernel) ? { partial: true as const } : {}), kernel: node.kernel, node });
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
      const byKeys = node.options.orderBy?.length ? node.options.orderBy.map((k) => k.expr) : node.args.slice(1);
      out.push({ what: `${node.kernel}(${node.args[0] ? describe(node.args[0]) : ""})`, partition: within, keys: byKeys });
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
      // With ROLLUP/CUBE, subtotal and grand-total rows collapse across keys, so no key column bounds all partitions.
      const group = node.modifier !== undefined ? [] : node.keys.map(([, key]) => columnOf(key)).filter((name): name is string => name !== undefined);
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

function injectiveColOf(node: Node | undefined, allowCast?: AllowTemporalCast): string | undefined {
  if (!node) return undefined;
  if (node.kind === "col") return node.name;
  if (node.kind === "cast" && allowCast) return temporalColOf(node, allowCast);
  return undefined;
}

function projected(node: Extract<PlanNode, { kind: "project" }>, unique: readonly Unique[], allowCast?: AllowTemporalCast): Unique[] {
  if (node.mode === "assign") {
    // A column given a value that is not itself (or a lossless temporal cast of itself) no longer holds what it held.
    const changed = new Set(node.exprs.filter(([name, value]) => injectiveColOf(value, allowCast) !== name).map(([name]) => name));
    return through(unique, (column) => (changed.has(column) ? undefined : column));
  }
  // In `select` a column remains where an output is that column (or a lossless temporal cast of it): under its own name where one has it, and else the first.
  const to = new Map<string, string>();
  for (const [name, value] of node.exprs) {
    const column = injectiveColOf(value, allowCast);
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
  const columns = new Set([
    ...node.on,
    node.time[1],
    ...(node.tieBreak === "unique" ? [] : node.tieBreak.flatMap((k) => columnOf(k.expr) ?? [])),
    ...facts.pinned,
  ]);
  const sets = [...right.unique, ...declared(facts).map((one) => ({ ...one, verdict: "assumed" as const }))];
  const found = cover<{ keys: readonly string[]; source?: RoleSource; what?: string }>(sets, columns);
  if (found) return found;
  return node.tieBreak === "unique" ? { keys: [...node.on, node.time[1]], verdict: "assumed" } : undefined;
}

function limitByCover(node: Extract<PlanNode, { kind: "limitBy" }>, input: Proof, facts: Facts): (Unique & { source?: RoleSource; what?: string }) | undefined {
  const columns = new Set([...node.by, ...(input.orderCols ?? []), ...facts.pinned]);
  const sets = [...input.unique, ...declared(facts).map((one) => ({ ...one, verdict: "assumed" as const }))];
  return cover<{ keys: readonly string[]; source?: RoleSource; what?: string }>(sets, columns);
}

/** Whether a `limitBy` has a total order within each `by` group, or each group already has at most one row (S1, §8.4, decision 0093). */
export function limitByTotal(node: Extract<PlanNode, { kind: "limitBy" }>, input: Proof, facts: Facts): boolean {
  return limitByCover(node, input, facts) !== undefined;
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
 * (§8.4, for every `expect` except `"1:m"`), or what those keys are, the strongest.
 */
function once(node: Extract<PlanNode, { kind: "join" }>, inputs: readonly Proof[], facts: readonly Facts[]): Strength | undefined {
  const stated: Strength | undefined = node.validate && node.expect !== "1:m" ? "checked" : node.expect === "1:1" || node.expect === "m:1" ? "assumed" : undefined;
  const found = inputs[1] && facts[1] ? meets(node, inputs[1], facts[1])?.verdict : undefined;
  return !stated ? found : !found ? stated : RANK[found] < RANK[stated] ? found : stated;
}

/** Map a right-side column of a join / asofJoin to its exact output column name (S9, H-20). */
function mapRightJoinCol(
  col: string,
  onSet: ReadonlySet<string>,
  rightSuffix: string,
  cols: readonly Col[],
  taken?: (name: string) => boolean,
): string | undefined {
  if (onSet.has(col)) return col;
  if (taken) {
    const outName = taken(col) ? col + rightSuffix : col;
    return cols.length === 0 || cols.some((c) => c.name === outName) ? outName : undefined;
  }
  const idxBase = cols.findIndex((c) => c.name === col);
  const idxSuf = cols.findIndex((c) => c.name === col + rightSuffix);
  if (idxBase >= 0 && idxSuf > idxBase) return col + rightSuffix;
  return cols.length === 0 || cols.some((c) => c.name === col) ? col : undefined;
}

/** What the algebra proves of a node's output, before laws: the key sets that tell its rows apart (§8.4). */
function unique(
  node: PlanNode,
  inputs: readonly Proof[],
  cols: readonly Col[],
  facts: readonly Facts[],
  taken?: (name: string) => boolean,
  onLeftRole?: (found: Unique & { source?: RoleSource; what?: string }) => void,
  allowCast?: AllowTemporalCast,
): readonly Unique[] {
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
    case "project": return keepOne(projected(node, from, allowCast));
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
      if (node.modifier !== undefined) return [];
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
        const lStated: Strength | undefined = node.expect === "1:1" || node.expect === "1:m" ? (node.validate ? "checked" : "assumed") : undefined;
        const lFound = inputs[0] && facts[0] ? meets(node, inputs[0], facts[0]) : undefined;
        const lVerdict = !lStated ? lFound?.verdict : !lFound ? lStated : RANK[lFound.verdict] < RANK[lStated] ? lFound.verdict : lStated;
        if (!lVerdict || !rVerdict) return [];
        const noNullDup = node.nullsEqual || node.on.every((k) => cols.find((c) => c.name === k)?.rt.nullable === false);
        if (noNullDup && !lStated && lFound?.source) onLeftRole?.(lFound);
        return noNullDup ? [{ keys: [...node.on], verdict: weakest(lVerdict, rVerdict) }] : [];
      }
      if (node.how === "cross") {
        const rightOne = Boolean(inputs[1] && facts[1] && atMostOneRow(inputs[1], facts[1]));
        const out = rightOne ? from.map((one) => ({ keys: one.keys, verdict: one.verdict })) : [];
        return oneRow && rightOne && !out.some((u) => u.verdict === "proved" && u.keys.length === 0)
          ? [...out, { keys: [], verdict: "proved" }]
          : out;
      }
      const rVerdict = once(node, inputs, facts);
      const out: Unique[] = rVerdict ? from.map((one) => ({ keys: one.keys, verdict: weakest(one.verdict, rVerdict) })) : [];
      const addUnique = (keys: readonly string[], verdict: Strength): boolean => {
        if (!out.some((u) => RANK[u.verdict] <= RANK[verdict] && u.keys.every((k) => keys.includes(k)))) {
          out.push({ keys, verdict });
          return true;
        }
        return false;
      };
      const lStated: Strength | undefined = node.expect === "1:1" || node.expect === "1:m" ? (node.validate ? "checked" : "assumed") : undefined;
      const lFound = inputs[0] && facts[0] ? meets(node, inputs[0], facts[0]) : undefined;
      const lVerdict = !lStated ? lFound?.verdict : !lFound ? lStated : RANK[lFound.verdict] < RANK[lStated] ? lFound.verdict : lStated;
      const usedLeft = !lStated && lFound?.source !== undefined;
      if (node.how === "inner" && lVerdict) {
        const rightUnique = inputs[1]?.unique ?? [];
        const onSet = new Set(node.on);
        const mapRight = (col: string): string | undefined => mapRightJoinCol(col, onSet, node.rightSuffix, cols, taken);
        for (const one of through(rightUnique, mapRight)) {
          if (addUnique(one.keys, weakest(one.verdict, lVerdict)) && usedLeft) onLeftRole?.(lFound!);
        }
      }
      if (lVerdict && rVerdict && node.on.length > 0) {
        const noNullDup =
          node.how === "inner" ||
          node.nullsEqual ||
          node.on.every((k) => cols.find((c) => c.name === k)?.rt.nullable === false);
        if (noNullDup && addUnique([...node.on], weakest(lVerdict, rVerdict)) && usedLeft) onLeftRole?.(lFound!);
      }
      const rightOne = Boolean(inputs[1] && facts[1] && atMostOneRow(inputs[1], facts[1]));
      return oneRow && (rVerdict === "proved" || rightOne) && !out.some((u) => u.verdict === "proved" && u.keys.length === 0)
        ? [...out, { keys: [], verdict: "proved" }]
        : out;
    }
    case "asofJoin": return keepOne(from);
    default: return [];
  }
}

function numToExactDecimal(n: number): string {
  const s = String(n === 0 ? 0 : n);
  const em = /^(-?)(\d+)(?:\.(\d+))?[eE]([+-]?\d+)$/.exec(s);
  if (!em) return s;
  const [, sign = "", whole = "0", frac = "", expStr = "0"] = em;
  const exp = Number(expStr);
  const digits = whole + frac;
  const pos = whole.length + exp;
  if (pos <= 0) return `${sign}0.${"0".repeat(-pos)}${digits}`;
  if (pos >= digits.length) return `${sign}${digits}${"0".repeat(pos - digits.length)}`;
  return `${sign}${digits.slice(0, pos)}.${digits.slice(pos)}`;
}

function compareDecimalText(a: string, b: string): number {
  const norm = (s: string): [boolean, string, string] => {
    const neg = s.startsWith("-");
    const [wRaw = "0", fRaw = ""] = (neg ? s.slice(1) : s).split(".");
    const w = wRaw.replace(/^0+(?=\d)/, "");
    const f = fRaw.replace(/0+$/, "");
    const zero = w === "0" && f === "";
    return [zero ? false : neg, w, f];
  };
  const [negA, aw, af] = norm(a);
  const [negB, bw, bf] = norm(b);
  if (negA !== negB) return negA ? -1 : 1;
  const wCmp = aw.length !== bw.length ? (aw.length < bw.length ? -1 : 1) : aw < bw ? -1 : aw > bw ? 1 : 0;
  const fCmp = af < bf ? -1 : af > bf ? 1 : 0;
  const cmp = wCmp !== 0 ? wCmp : fCmp;
  return negA ? -cmp : cmp;
}

const isNumericVal = (v: BoundVal): v is Extract<BoundVal, { readonly k: "num" | "big" | "dec" }> =>
  v.k === "num" || v.k === "big" || v.k === "dec";

function toDecText(v: Extract<BoundVal, { readonly k: "num" | "big" | "dec" }>): string {
  return v.k === "big" ? v.v.toString() : v.k === "dec" ? v.s : numToExactDecimal(v.n);
}

/** Total comparison between compatible `BoundVal`s; `undefined` when kinds are incompatible. */
export function compareBoundVals(a: BoundVal, b: BoundVal): number | undefined {
  if (isNumericVal(a) && isNumericVal(b)) {
    if (a.k === "big" && b.k === "big") return a.v < b.v ? -1 : a.v > b.v ? 1 : 0;
    if (a.k === "num" && b.k === "num") return a.n < b.n ? -1 : a.n > b.n ? 1 : 0;
    return compareDecimalText(toDecText(a), toDecText(b));
  }
  if (a.k !== b.k) return undefined;
  switch (a.k) {
    case "date": return a.days < (b as typeof a).days ? -1 : a.days > (b as typeof a).days ? 1 : 0;
    case "time": return a.ns < (b as typeof a).ns ? -1 : a.ns > (b as typeof a).ns ? 1 : 0;
    case "str": return a.v < (b as typeof a).v ? -1 : a.v > (b as typeof a).v ? 1 : 0;
    case "bool": return a.v === (b as typeof a).v ? 0 : a.v ? 1 : -1;
  }
}

export function parseIsoDateDays(s: string): bigint | undefined {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:T00:00:00(?:\.0{1,9})?Z)?$/.exec(s);
  if (!m) return undefined;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const utc = new Date(Date.UTC(2000, 0, 1)).setUTCFullYear(y, mo - 1, d);
  if (!Number.isFinite(utc) || new Date(utc).toISOString().slice(0, 10) !== `${m[1]}-${m[2]}-${m[3]}`) return undefined;
  return daysFromCivil(BigInt(y), BigInt(mo), BigInt(d));
}

export function parseIsoTimeNs(s: string): bigint | undefined {
  const m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(Z|[+-]\d{2}:?\d{2})$/.exec(s);
  if (!m) return undefined;
  const [, ys, mos, ds, hs, mis, ss = "00", frac = "", zone] = m;
  const utc = new Date(Date.UTC(2000, 0, 1, +hs!, +mis!, +ss)).setUTCFullYear(+ys!, +mos! - 1, +ds!);
  if (!Number.isFinite(utc) || new Date(utc).toISOString().slice(0, 19) !== `${ys}-${mos}-${ds}T${hs}:${mis}:${ss}`) return undefined;
  const offsetMin = zone === "Z" ? 0 : (zone![0] === "-" ? -1 : 1) * (+zone!.slice(1, 3) * 60 + +zone!.slice(-2));
  const secs = BigInt(utc / 1000) - BigInt(offsetMin * 60);
  return secs * 1_000_000_000n + BigInt(frac.padEnd(9, "0"));
}

/** Convert a literal AST node to a comparable `BoundVal`. */
export function boundValFromLit(node: Node): BoundVal | undefined {
  if (node.kind !== "lit" || typeof node.value !== "string") return undefined;
  const ty = node.type;
  if (/^(?:Int|UInt)(?:8|16|32|64|128|256)$/.test(ty)) {
    return /^-?\d+$/.test(node.value) ? { k: "big", v: BigInt(node.value) } : undefined;
  }
  if (/^Float(?:32|64)$/.test(ty)) {
    const n = Number(node.value);
    return Number.isFinite(n) ? { k: "num", n: n + 0 } : undefined;
  }
  if (/^Decimal\(/.test(ty)) {
    return /^-?\d+(?:\.\d+)?$/.test(node.value) ? { k: "dec", s: node.value } : undefined;
  }
  if (/^Date(?:32)?$/.test(ty)) {
    if (/^-?\d+$/.test(node.value)) return { k: "date", days: BigInt(node.value) };
    const days = parseIsoDateDays(node.value);
    return days !== undefined ? { k: "date", days } : undefined;
  }
  const dt64 = /^DateTime64\((\d+)/.exec(ty);
  if (dt64) {
    const p = Number(dt64[1]);
    if (/^-?\d+$/.test(node.value)) return { k: "time", ns: BigInt(node.value) * 10n ** BigInt(9 - p) };
    const ns = parseIsoTimeNs(node.value);
    return ns !== undefined ? { k: "time", ns } : undefined;
  }
  if (/^DateTime(?:\(|$)/.test(ty)) {
    if (/^-?\d+$/.test(node.value)) return { k: "time", ns: BigInt(node.value) * 1_000_000_000n };
    const ns = parseIsoTimeNs(node.value);
    return ns !== undefined ? { k: "time", ns } : undefined;
  }
  if (ty === "Bool") {
    return node.value === "true" ? { k: "bool", v: true } : node.value === "false" ? { k: "bool", v: false } : undefined;
  }
  if (ty === "String" || /^FixedString\(/.test(ty) || /^Enum(?:8|16)\(/.test(ty) || ty === "UUID" || ty === "IPv4" || ty === "IPv6") {
    return { k: "str", v: node.value };
  }
  return undefined;
}

/** Convert a canonical `LawBound` or `LawMember` against a column's `RType` into a `BoundVal`. */
export function boundValFromLaw(val: LawMember, rt?: RType): BoundVal | undefined {
  if (rt && rt.kind !== "any") {
    switch (rt.kind) {
      case "int":
        if (typeof val === "number" && Number.isFinite(val)) return Number.isSafeInteger(val) ? { k: "big", v: BigInt(val) } : { k: "num", n: val + 0 };
        if (typeof val === "string" && /^-?\d+$/.test(val)) return { k: "big", v: BigInt(val) };
        return undefined;
      case "float":
        if (typeof val === "number" && Number.isFinite(val)) return { k: "num", n: val + 0 };
        if (typeof val === "string" && val.trim() !== "" && Number.isFinite(Number(val))) return { k: "num", n: Number(val) + 0 };
        return undefined;
      case "decimal":
        if (typeof val === "number" && Number.isFinite(val)) return { k: "num", n: val + 0 };
        if (typeof val === "string" && /^-?\d+(?:\.\d+)?$/.test(val)) return { k: "dec", s: val };
        return undefined;
      case "date": {
        if (typeof val !== "string") return undefined;
        const days = parseIsoDateDays(val);
        return days !== undefined ? { k: "date", days } : undefined;
      }
      case "time": {
        if (typeof val !== "string") return undefined;
        const ns = parseIsoTimeNs(val);
        return ns !== undefined ? { k: "time", ns } : undefined;
      }
      case "string":
      case "enum":
      case "uuid":
      case "ip":
        return typeof val === "string" ? { k: "str", v: val } : undefined;
      case "bool":
        return typeof val === "boolean" ? { k: "bool", v: val } : undefined;
      default:
        return undefined;
    }
  }
  if (typeof val === "number" && Number.isFinite(val)) return { k: "num", n: val + 0 };
  if (typeof val === "boolean") return { k: "bool", v: val };
  if (typeof val === "string") return { k: "str", v: val };
  return undefined;
}

function tighterMin(a: BoundProof | undefined, b: BoundProof | undefined): { min?: BoundVal; minExclusive?: boolean } {
  if (a?.min === undefined) return b?.min === undefined ? {} : { min: b.min, ...(b.minExclusive ? { minExclusive: true } : {}) };
  if (b?.min === undefined) return { min: a.min, ...(a.minExclusive ? { minExclusive: true } : {}) };
  const cmp = compareBoundVals(b.min, a.min);
  if (cmp === undefined) return { min: a.min, ...(a.minExclusive ? { minExclusive: true } : {}) };
  if (cmp > 0) return { min: b.min, ...(b.minExclusive ? { minExclusive: true } : {}) };
  if (cmp < 0) return { min: a.min, ...(a.minExclusive ? { minExclusive: true } : {}) };
  return { min: a.min, ...(a.minExclusive || b.minExclusive ? { minExclusive: true } : {}) };
}

function tighterMax(a: BoundProof | undefined, b: BoundProof | undefined): { max?: BoundVal; maxExclusive?: boolean } {
  if (a?.max === undefined) return b?.max === undefined ? {} : { max: b.max, ...(b.maxExclusive ? { maxExclusive: true } : {}) };
  if (b?.max === undefined) return { max: a.max, ...(a.maxExclusive ? { maxExclusive: true } : {}) };
  const cmp = compareBoundVals(b.max, a.max);
  if (cmp === undefined) return { max: a.max, ...(a.maxExclusive ? { maxExclusive: true } : {}) };
  if (cmp < 0) return { max: b.max, ...(b.maxExclusive ? { maxExclusive: true } : {}) };
  if (cmp > 0) return { max: a.max, ...(a.maxExclusive ? { maxExclusive: true } : {}) };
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
  const minCmp = a.min !== undefined && b.min !== undefined ? compareBoundVals(a.min, b.min) : undefined;
  const minPart =
    minCmp !== undefined
      ? minCmp < 0
        ? { min: a.min!, ...(a.minExclusive ? { minExclusive: true } : {}) }
        : minCmp > 0
          ? { min: b.min!, ...(b.minExclusive ? { minExclusive: true } : {}) }
          : { min: a.min!, ...(a.minExclusive && b.minExclusive ? { minExclusive: true } : {}) }
      : {};
  const maxCmp = a.max !== undefined && b.max !== undefined ? compareBoundVals(a.max, b.max) : undefined;
  const maxPart =
    maxCmp !== undefined
      ? maxCmp > 0
        ? { max: a.max!, ...(a.maxExclusive ? { maxExclusive: true } : {}) }
        : maxCmp < 0
          ? { max: b.max!, ...(b.maxExclusive ? { maxExclusive: true } : {}) }
          : { max: a.max!, ...(a.maxExclusive && b.maxExclusive ? { maxExclusive: true } : {}) }
      : {};
  const out: BoundProof = { ...minPart, ...maxPart };
  return out.min === undefined && out.max === undefined ? undefined : out;
}

function dedupeBoundVals(vals: readonly BoundVal[]): BoundVal[] {
  const out: BoundVal[] = [];
  for (const v of vals) {
    if (!out.some((e) => compareBoundVals(e, v) === 0)) out.push(v);
  }
  return out;
}

function intersectAllowed(a: readonly BoundVal[] | undefined, b: readonly BoundVal[] | undefined): readonly BoundVal[] | undefined {
  if (!a) return b;
  if (!b) return a;
  return a.filter((v) => b.some((o) => compareBoundVals(v, o) === 0));
}

function unionAllowed(a: readonly BoundVal[] | undefined, b: readonly BoundVal[] | undefined): readonly BoundVal[] | undefined {
  if (!a || !b) return undefined;
  return dedupeBoundVals([...a, ...b]);
}

export function stripNotNull(p: ColumnDomainProof): ColumnDomainProof | undefined {
  if (!p.notNull) return p;
  if (!p.bounds && !p.patterns?.size && !p.allowed) return undefined;
  return {
    ...(p.bounds ? { bounds: p.bounds } : {}),
    ...(p.patterns?.size ? { patterns: p.patterns } : {}),
    ...(p.allowed ? { allowed: p.allowed } : {}),
  };
}

export function mergeDomainProof(a: ColumnDomainProof | undefined, b: ColumnDomainProof): ColumnDomainProof {
  if (!a) return b;
  const bounds = intersectBounds(a.bounds, b.bounds);
  const patterns =
    a.patterns && b.patterns
      ? new Set([...a.patterns, ...b.patterns])
      : a.patterns ?? b.patterns;
  const notNull = a.notNull || b.notNull ? (true as const) : undefined;
  const allowed = intersectAllowed(a.allowed, b.allowed);
  return {
    ...(bounds ? { bounds } : {}),
    ...(patterns?.size ? { patterns } : {}),
    ...(notNull ? { notNull } : {}),
    ...(allowed ? { allowed } : {}),
  };
}

export function unionDomainProof(a: ColumnDomainProof | undefined, b: ColumnDomainProof | undefined): ColumnDomainProof | undefined {
  if (!a || !b) return undefined;
  const bounds = unionBounds(a.bounds, b.bounds);
  const patterns =
    a.patterns && b.patterns
      ? new Set([...a.patterns].filter((p) => b.patterns!.has(p)))
      : undefined;
  const notNull = a.notNull && b.notNull ? (true as const) : undefined;
  const allowed = unionAllowed(a.allowed, b.allowed);
  if (!bounds && !patterns?.size && !notNull && !allowed) return undefined;
  return {
    ...(bounds ? { bounds } : {}),
    ...(patterns?.size ? { patterns } : {}),
    ...(notNull ? { notNull } : {}),
    ...(allowed ? { allowed } : {}),
  };
}

const FLIP_CMP: Readonly<Record<string, "LT" | "LTE" | "GT" | "GTE" | "EQ">> = { LT: "GT", LTE: "GTE", GT: "LT", GTE: "LTE", EQ: "EQ" };
const STRICT_STR_PREDS = new Set(["str.match", "str.startsWith", "str.contains", "str.endsWith", "str.like", "str.ilike"]);

export function collectPredicateDomainProofs(predicates: readonly Node[], out: Map<string, ColumnDomainProof>): void {
  const add = (col: string, proof: ColumnDomainProof) => {
    out.set(col, mergeDomainProof(out.get(col), proof));
  };
  const isNullCol = (n: Node): string | undefined => (n.kind === "unary" && n.op === "IS_NULL" ? columnOf(n.arg) : undefined);

  const stack: Node[] = [...predicates];
  while (stack.length) {
    const cur = stack.pop()!;
    if (cur.kind === "bin" && cur.op === "AND") {
      stack.push(cur.rhs, cur.lhs);
      continue;
    }
    if (cur.kind === "unary" && cur.op === "NOT" && cur.arg.kind === "unary" && cur.arg.op === "IS_NULL") {
      const col = columnOf(cur.arg.arg);
      if (col !== undefined) add(col, { notNull: true });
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
        // `col.isNull().or(...)` explicitly admits NULL, so strip any notNull proof while retaining non-NULL bounds/patterns/sets.
        const stripped = proved ? stripNotNull(proved) : undefined;
        if (stripped) add(branch[0], stripped);
      } else {
        const subA = new Map<string, ColumnDomainProof>();
        const subB = new Map<string, ColumnDomainProof>();
        collectPredicateDomainProofs([cur.lhs], subA);
        collectPredicateDomainProofs([cur.rhs], subB);
        for (const [col, pa] of subA) {
          const merged = unionDomainProof(pa, subB.get(col));
          if (merged) add(col, merged);
        }
      }
      continue;
    }
    if (cur.kind === "in") {
      const col = columnOf(cur.arg);
      if (col !== undefined) {
        const vals: BoundVal[] = [];
        let allLits = cur.values.length > 0;
        for (const v of cur.values) {
          const bv = boundValFromLit(v);
          if (!bv) { allLits = false; break; }
          vals.push(bv);
        }
        let bounds: BoundProof | undefined;
        if (allLits && vals.length > 0 && vals[0]!.k !== "bool") {
          let lo: BoundVal = vals[0]!;
          let hi: BoundVal = vals[0]!;
          let ok = true;
          for (let i = 1; i < vals.length; i++) {
            const cLo = compareBoundVals(vals[i]!, lo);
            const cHi = compareBoundVals(vals[i]!, hi);
            if (cLo === undefined || cHi === undefined) { ok = false; break; }
            if (cLo < 0) lo = vals[i]!;
            if (cHi > 0) hi = vals[i]!;
          }
          if (ok) bounds = { min: lo, max: hi };
        }
        add(col, { notNull: true, ...(allLits ? { allowed: dedupeBoundVals(vals) } : {}), ...(bounds ? { bounds } : {}) });
      }
      continue;
    }
    if (cur.kind === "inSubquery") {
      const col = columnOf(cur.arg);
      if (col !== undefined) add(col, { notNull: true });
      continue;
    }
    if (cur.kind === "builtin" && STRICT_STR_PREDS.has(cur.name)) {
      const col = columnOf(cur.args[0]);
      if (col !== undefined) {
        if (cur.name === "str.match" && cur.args[1]?.kind === "lit" && typeof cur.args[1].value === "string") {
          add(col, { notNull: true, patterns: new Set([cur.args[1].value]) });
        } else {
          add(col, { notNull: true });
        }
      }
      continue;
    }
    if (cur.kind === "bin" && (cur.op === "EQ" || cur.op === "NEQ" || cur.op === "LT" || cur.op === "LTE" || cur.op === "GT" || cur.op === "GTE")) {
      const lCol = columnOf(cur.lhs);
      const rCol = columnOf(cur.rhs);
      if (lCol !== undefined) add(lCol, { notNull: true });
      if (rCol !== undefined) add(rCol, { notNull: true });
      if (cur.op === "NEQ") continue;
      let col = lCol;
      let val = boundValFromLit(cur.rhs);
      let op: "EQ" | "LT" | "LTE" | "GT" | "GTE" = cur.op;
      if (col === undefined || val === undefined) {
        col = rCol;
        val = boundValFromLit(cur.lhs);
        op = FLIP_CMP[cur.op]!;
      }
      if (col !== undefined && val !== undefined) {
        if (op === "EQ") {
          add(col, { notNull: true, allowed: [val], ...(val.k !== "bool" ? { bounds: { min: val, max: val } } : {}) });
        } else if (val.k !== "bool") {
          if (op === "GT") add(col, { notNull: true, bounds: { min: val, minExclusive: true } });
          else if (op === "GTE") add(col, { notNull: true, bounds: { min: val } });
          else if (op === "LT") add(col, { notNull: true, bounds: { max: val, maxExclusive: true } });
          else if (op === "LTE") add(col, { notNull: true, bounds: { max: val } });
        }
      }
    }
  }
}

export function boundsSatisfy(
  proved: BoundProof | undefined,
  req: { readonly min?: LawBound; readonly max?: LawBound; readonly minExclusive?: boolean; readonly maxExclusive?: boolean },
  rt?: RType,
): boolean {
  if (!proved) return false;
  if (req.min !== undefined) {
    if (proved.min === undefined) return false;
    const reqMin = boundValFromLaw(req.min, rt);
    if (!reqMin) return false;
    const cmp = compareBoundVals(proved.min, reqMin);
    if (cmp === undefined) return false;
    if (!(cmp > 0 || (cmp === 0 && (!req.minExclusive || proved.minExclusive === true)))) return false;
  }
  if (req.max !== undefined) {
    if (proved.max === undefined) return false;
    const reqMax = boundValFromLaw(req.max, rt);
    if (!reqMax) return false;
    const cmp = compareBoundVals(proved.max, reqMax);
    if (cmp === undefined) return false;
    if (!(cmp < 0 || (cmp === 0 && (!req.maxExclusive || proved.maxExclusive === true)))) return false;
  }
  return req.min !== undefined || req.max !== undefined;
}

export function allowedSatisfies(
  provedAllowed: readonly BoundVal[] | undefined,
  reqValues: readonly LawMember[],
  rt?: RType,
): boolean {
  if (!reqValues.length) return false;
  const reqVals: BoundVal[] = [];
  for (const v of reqValues) {
    const bv = boundValFromLaw(v, rt);
    if (!bv) return false;
    reqVals.push(bv);
  }
  const has = (v: BoundVal): boolean => reqVals.some((r) => compareBoundVals(v, r) === 0);
  if (rt?.kind === "enum" && rt.labels?.length && rt.labels.every((l) => has({ k: "str", v: l }))) return true;
  if (rt?.kind === "bool" && has({ k: "bool", v: true }) && has({ k: "bool", v: false })) return true;
  if (!provedAllowed) return false;
  return provedAllowed.every(has);
}

function nextDomainProofs(
  node: PlanNode,
  inputs: readonly Proof[],
  cols: readonly Col[],
  taken?: (name: string) => boolean,
): ReadonlyMap<string, ColumnDomainProof> | undefined {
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
        const kept = p ? (node.modifier !== undefined ? stripNotNull(p) : p) : undefined;
        if (kept) next.set(name, kept);
      }
      return next.size ? next : undefined;
    }
    case "explode": {
      if (!from?.size) return undefined;
      const next = copy(from);
      next.delete(node.as);
      return next.size ? next : undefined;
    }
    case "unpivot": {
      if (!from?.size) return undefined;
      const next = copy(from);
      for (const col of node.columns) next.delete(col);
      next.delete(node.nameAs);
      next.delete(node.valueAs);
      return next.size ? next : undefined;
    }
    case "distinct": case "sort": case "limit": case "limitBy": case "latestBy": case "annotate": case "expect":
      return from;
    case "join": {
      if (node.how === "semi" || node.how === "anti") return from;
      const right = inputs[1]?.domainProofs;
      if (!from?.size && !right?.size && (node.how !== "inner" || node.nullsEqual)) return undefined;
      const next = new Map<string, ColumnDomainProof>();
      const onSet = new Set(node.on);
      if (from) {
        for (const [col, p] of from) {
          if (onSet.has(col)) continue;
          const kept = node.how === "full" ? stripNotNull(p) : p;
          if (kept) next.set(col, kept);
        }
      }
      if (right) {
        for (const [col, p] of right) {
          if (onSet.has(col)) continue;
          const outName = mapRightJoinCol(col, onSet, node.rightSuffix, cols, taken);
          if (outName === undefined) continue;
          const kept = node.how === "left" || node.how === "full" ? stripNotNull(p) : p;
          if (kept) next.set(outName, kept);
        }
      }
      for (const key of node.on) {
        const lp = from?.get(key);
        const rp = right?.get(key);
        let combined =
          node.how === "inner"
            ? (lp && rp ? mergeDomainProof(lp, rp) : lp ?? rp)
            : node.how === "left"
              ? lp
              : unionDomainProof(lp, rp);
        if (node.how === "inner" && !node.nullsEqual) {
          combined = mergeDomainProof(combined, { notNull: true });
        } else if (node.how === "full" && combined) {
          combined = stripNotNull(combined);
        }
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
          const outName = mapRightJoinCol(col, onSet, node.rightSuffix, cols, taken);
          if (outName === undefined) continue;
          const kept = node.how === "left" ? stripNotNull(p) : p;
          if (kept) next.set(outName, kept);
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
    const stillNullable = law.columns.filter((name) => {
      const col = cols.find((c) => c.name === name);
      if (col && col.rt.nullable === false) return false;
      if (domainProofs?.get(name)?.notNull === true) return false;
      return true;
    });
    proved = !stillNullable.length;
    why = `${listed(stillNullable)} can be NULL`;
  } else if (law.kind === "between") {
    const col = cols.find((c) => c.name === law.column);
    proved = boundsSatisfy(domainProofs?.get(law.column)?.bounds, law, col?.rt);
    why = `no filter enforces bounds ${formatRange(law)} on ${quote(law.column)} (ClickHouse CHECK constraints are not verified on pre-existing rows)`;
  } else if (law.kind === "in") {
    const col = cols.find((c) => c.name === law.column);
    proved = allowedSatisfies(domainProofs?.get(law.column)?.allowed, law.values, col?.rt);
    why = `no filter or closed type restricts ${quote(law.column)} to [${law.values.map((v) => JSON.stringify(v)).join(", ")}] (ClickHouse CHECK constraints are not verified on pre-existing rows)`;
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
  taken?: (name: string) => boolean,
  inputCols?: readonly Col[],
): Proof {
  const srcCols = inputCols ?? ("source" in node ? nodeCols.get(node.source) : undefined);
  const allowCast = makeAllowTemporalCast(srcCols);
  if (cols.length) nodeCols.set(node, cols);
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
        const dropNote = roleDropNote(own, ["eventTime"]);
        refused ??= new ChdfError("E-ORDER", `${capital(site.what)} requires an explicit row order, but no orderBy was given and the frame has no eventTime role (S1${dropNote ? `; ${dropNote}` : ""}).`, { verb, suggestion: "Pass orderBy, or declare eventTime and tieBreakSeq roles." });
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
        const dropNote =
          roleDropNote(own, ["tieBreakSeq", "uniqueOrder", "uniqueKeys"]) ??
          roleDropNote(own, ["eventTime", "entityKeys"]);
        refused ??= new ChdfError("E-ORDER", `${capital(site.what)} requires a total row order, but ${within} do${site.partition.length ? "" : "es"} not cover any unique key set, so ties are non-deterministic (S1${dropNote ? `; ${dropNote}` : ""}).`, {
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

  const domainProofs = nextDomainProofs(node, inputs, cols, taken);
  let leftRoleUsed: (Unique & { source?: RoleSource; what?: string }) | undefined;
  let set = unique(
    node,
    inputs,
    cols,
    facts,
    taken,
    (found) => {
      leftRoleUsed ??= found;
    },
    allowCast,
  );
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
      if (found?.source && node.expect !== "1:1" && node.expect !== "m:1" && !(node.validate && node.expect !== "1:m")) rely({ verdict: "assumed", source: found.source, what: found.what!, verb });
      // Where the left side's roles are relied upon (full-join fan-out suppression or derived join uniqueness), record them in the ledger (H-28).
      const leftFound =
        leftRoleUsed ??
        (node.how === "full" && inputs[0] && facts[0] && node.expect !== "1:1" && node.expect !== "1:m"
          ? meets(node, inputs[0], facts[0])
          : undefined);
      if (leftFound?.source) rely({ verdict: "assumed", source: leftFound.source, what: leftFound.what!, verb });
      break;
    }
    case "asofJoin":
      if (node.tieBreak === "unique") {
        const found = inputs[1] && facts[1] ? asofPicksUnique(node, inputs[1], facts[1]) : undefined;
        if (found?.verdict !== "proved" && found?.verdict !== "checked") {
          rely({ verdict: "assumed", source: "tieBreak", what: `asofJoin on ${listed(node.on)} assumes right-side rows are unique on join keys and time (tieBreak: "unique").`, verb });
        }
      } else if (inputs[1] && facts[1]) {
        const found = asofPicksUnique(node, inputs[1], facts[1]);
        if (found?.source) rely({ verdict: "assumed", source: found.source, what: found.what!, verb });
      }
      break;
    case "latestBy": {
      const found = own ? picksUnique(node, from, own) : undefined;
      if (found?.source) rely({ verdict: "assumed", source: found.source, what: found.what!, verb });
      break;
    }
    case "limit":
      if (!from.totalOrder && own) {
        const roles = declared(own).map((one) => ({ ...one, verdict: "assumed" as const }));
        const found = cover<{ keys: readonly string[]; source?: RoleSource; what?: string }>([...from.unique, ...roles], own.pinned);
        if (found?.source) rely({ verdict: "assumed", source: found.source, what: found.what!, verb });
      }
      break;
    case "limitBy":
      if (own) {
        const found = limitByCover(node, from, own);
        if (found?.source) rely({ verdict: "assumed", source: found.source, what: found.what!, verb });
      }
      break;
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
    const sortBest = cover<{ keys: readonly string[]; source?: RoleSource; what?: string }>([...from.unique, ...roles], new Set([...sortCols, ...(own?.pinned ?? [])]));
    totalOrder = sortBest !== undefined;
    if (sortBest?.source) rely({ verdict: "assumed", source: sortBest.source, what: sortBest.what!, verb });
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
        const changed = new Set(node.exprs.filter(([name, value]) => injectiveColOf(value, allowCast) !== name).map(([name]) => name));
        orderCols = from.orderCols.every((c) => !changed.has(c)) ? from.orderCols : undefined;
      } else {
        const to = new Map<string, string>();
        for (const [name, value] of node.exprs) {
          const col = injectiveColOf(value, allowCast);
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

/**
 * Parse single-law, array-of-laws, or variadic arguments to `Frame.expect()` / `LocalFrame.expect()`
 * with optional trailing `ExpectOptions` (`{ check?, assume? }`, decision 0191).
 */
export function parseExpectArgs(args: readonly unknown[]): {
  readonly specs: readonly unknown[];
  readonly options: { readonly check?: unknown; readonly assume?: unknown } | undefined;
} {
  if (args.length === 0) {
    fail("E-TYPE", "expect() requires at least one law.", {
      suggestion: 'Pass a law (e.g. law.unique("id")), an array of laws, or variadic laws.',
    });
  }
  const first = args[0];
  if (Array.isArray(first)) {
    atMost("expect", 2, args.length);
    const options = args.length >= 2 && args[1] !== undefined ? given(args[1], "expect", "check", "assume") : undefined;
    if (first.length === 0) {
      fail("E-TYPE", "expect() requires at least one law.", {
        suggestion: 'Pass a non-empty array of laws, e.g. expect([law.unique("id"), law.notNull("ts")]).',
      });
    }
    return { specs: first, options };
  }
  if (args.length === 1) return { specs: [first], options: undefined };
  const last = args[args.length - 1];
  const isLawSpec = last !== null && typeof last === "object" && !Array.isArray(last) && "law" in last;
  if (isLawSpec) return { specs: args, options: undefined };
  const options = last === undefined ? undefined : given(last, "expect", "check", "assume");
  return { specs: args.slice(0, -1), options };
}

export const exprIsApprox = (root: Node, approxInput: ReadonlySet<string>): boolean =>
  walkExpr(root, (n) => ((n as Node).kind === "agg" && (n as Extract<Node, { kind: "agg" }>).options.approx === true) || (n.kind === "col" && approxInput.has(n.name!)));

/** Names of output columns produced by (or derived from) approximate reductions (L6, #595, M-19). */
export function approximateColumns(
  root: PlanNode,
  cols: readonly Col[],
  lookupCols?: (node: PlanNode) => readonly Col[] | undefined,
): readonly string[] {
  const colsOf = (node: PlanNode): readonly string[] | undefined => {
    const found = lookupCols?.(node) ?? nodeCols.get(node);
    return found?.length ? found.map((c) => c.name) : undefined;
  };
  const isApproxExpr = (expr: Node, approxInput: ReadonlySet<string>): boolean =>
    exprIsApprox(expr, approxInput) ||
    walkExpr(expr, (n) => n.kind === "subquery" && walk((n as Extract<Node, { kind: "subquery" }>).plan).approx.size > 0);
  const walk = (node: PlanNode, knownOutCols?: readonly string[]): { readonly approx: Set<string>; readonly cols: readonly string[] | undefined } => {
    if (node.kind === "inline") {
      return { approx: new Set(), cols: node.columns.map(([n]) => n) };
    }
    if (node.kind === "aggregate") {
      const prev = walk(node.source);
      const outApprox = new Set<string>();
      const outCols: string[] = [];
      if (node.bucket) {
        const bCol = columnOf(node.bucket.on);
        if (bCol !== undefined) {
          outCols.push(bCol);
          if (isApproxExpr(node.bucket.on, prev.approx)) outApprox.add(bCol);
        }
      }
      for (const [n, e] of [...node.keys, ...node.measures]) {
        outCols.push(n);
        if (isApproxExpr(e, prev.approx)) outApprox.add(n);
      }
      return { approx: outApprox, cols: outCols };
    }
    if (node.kind === "project") {
      const prev = walk(node.source);
      if (node.mode !== "assign") {
        return {
          approx: new Set(node.exprs.filter(([, e]) => isApproxExpr(e, prev.approx)).map(([n]) => n)),
          cols: node.exprs.map(([n]) => n),
        };
      }
      const outApprox = new Set(prev.approx);
      for (const [name, expr] of node.exprs) {
        if (isApproxExpr(expr, prev.approx)) outApprox.add(name);
        else outApprox.delete(name);
      }
      const outCols = prev.cols
        ? [...prev.cols, ...node.exprs.map(([n]) => n).filter((n) => !prev.cols!.includes(n))]
        : colsOf(node) ?? knownOutCols;
      return { approx: outApprox, cols: outCols };
    }
    if (node.kind === "drop") {
      const prev = walk(node.source);
      const gone = new Set(node.names);
      const outApprox = new Set(prev.approx);
      for (const n of node.names) outApprox.delete(n);
      const outCols = prev.cols ? prev.cols.filter((c) => !gone.has(c)) : colsOf(node) ?? knownOutCols;
      return { approx: outApprox, cols: outCols };
    }
    if (node.kind === "rename") {
      const prev = walk(node.source);
      const m = new Map(node.pairs);
      return {
        approx: new Set([...prev.approx].map((n) => m.get(n) ?? n)),
        cols: prev.cols ? prev.cols.map((c) => m.get(c) ?? c) : colsOf(node) ?? knownOutCols,
      };
    }
    if (node.kind === "explode") {
      const prev = walk(node.source);
      const outApprox = new Set(prev.approx);
      if (prev.approx.has(node.column)) outApprox.add(node.as);
      else outApprox.delete(node.as);
      const outCols = prev.cols
        ? (prev.cols.includes(node.as) ? prev.cols : [...prev.cols, node.as])
        : colsOf(node) ?? knownOutCols;
      return { approx: outApprox, cols: outCols };
    }
    if (node.kind === "unpivot") {
      const prev = walk(node.source);
      const melted = new Set(node.columns);
      const anyApprox = node.columns.some((c) => prev.approx.has(c));
      const outApprox = new Set(prev.approx);
      for (const c of node.columns) outApprox.delete(c);
      outApprox.delete(node.nameAs);
      if (anyApprox) outApprox.add(node.valueAs);
      else outApprox.delete(node.valueAs);
      const outCols = prev.cols
        ? [...prev.cols.filter((c) => !melted.has(c)), node.nameAs, node.valueAs]
        : colsOf(node) ?? knownOutCols;
      return { approx: outApprox, cols: outCols };
    }
    if (node.kind === "join" || node.kind === "asofJoin") {
      if (node.kind === "join" && (node.how === "semi" || node.how === "anti")) {
        return walk(node.left, colsOf(node) ?? knownOutCols);
      }
      const left = walk(node.left);
      const right = walk(node.right);
      const onSet = new Set(node.on);
      const outApprox = new Set(left.approx);
      if (node.kind === "join" && node.how === "full") {
        for (const k of node.on) if (right.approx.has(k)) outApprox.add(k);
      }
      const leftCols = left.cols ?? colsOf(node.left);
      const rightCols = right.cols ?? colsOf(node.right);
      const leftSet = leftCols ? new Set(leftCols) : undefined;
      const hereOutCols = colsOf(node) ?? knownOutCols;
      if (right.approx.size > 0) {
        if (leftSet !== undefined) {
          for (const n of right.approx) {
            if (!onSet.has(n)) outApprox.add(leftSet.has(n) ? `${n}${node.rightSuffix}` : n);
          }
        } else if (rightCols && hereOutCols) {
          const rightNonOn = rightCols.filter((c) => !onSet.has(c));
          const extraCount = node.kind === "asofJoin" && node.validate ? 1 : 0;
          const leftCount = hereOutCols.length - rightNonOn.length - extraCount;
          for (const n of right.approx) {
            if (onSet.has(n)) continue;
            const idx = rightNonOn.indexOf(n);
            if (leftCount >= 0 && idx >= 0 && leftCount + idx < hereOutCols.length) {
              outApprox.add(hereOutCols[leftCount + idx]!);
            } else {
              outApprox.add(n);
            }
          }
        } else {
          for (const n of right.approx) {
            if (!onSet.has(n)) outApprox.add(n);
          }
        }
      }
      if (node.kind === "asofJoin" && node.validate && isApproxExpr(node.validate.valid, right.approx)) {
        outApprox.add(node.validate.statusAs);
      }
      const outCols =
        leftCols && rightCols
          ? [
              ...leftCols,
              ...rightCols.filter((c) => !onSet.has(c)).map((c) => (leftSet!.has(c) ? `${c}${node.rightSuffix}` : c)),
              ...(node.kind === "asofJoin" && node.validate ? [node.validate.statusAs] : []),
            ]
          : hereOutCols;
      return { approx: outApprox, cols: outCols };
    }
    if (node.kind === "union") {
      const branches = node.inputs.map((inp) => walk(inp));
      const outApprox = new Set(branches.flatMap((b) => [...b.approx]));
      let outCols: readonly string[] | undefined;
      if (node.byName) {
        if (branches.every((b) => b.cols !== undefined)) {
          const seen = new Set<string>();
          const merged: string[] = [];
          for (const b of branches) {
            for (const c of b.cols!) {
              if (!seen.has(c)) {
                seen.add(c);
                merged.push(c);
              }
            }
          }
          outCols = merged;
        } else {
          outCols = colsOf(node) ?? knownOutCols;
        }
      } else {
        outCols = branches[0]?.cols ?? colsOf(node) ?? knownOutCols;
      }
      return { approx: outApprox, cols: outCols };
    }
    if ("source" in node) return walk(node.source, colsOf(node) ?? knownOutCols);
    return { approx: new Set(), cols: colsOf(node) ?? knownOutCols };
  };
  const approx = walk(root, cols.length ? cols.map((c) => c.name) : undefined).approx;
  return Object.freeze(approx.size ? (cols.length ? cols.map((c) => c.name).filter((n) => approx.has(n)) : [...approx]) : []);
}
