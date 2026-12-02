// Roles: what the columns of a frame mean, from the roles of a table through every node of a plan (spec §8, §8.1;
// L12; decisions/0047). A role names columns and lives while they do. A node that cannot keep a role drops it, and
// the frame says so: which role, of which column, at which node of its chain, and why.
//
// Pure. A frame carries what `step` makes of its node, and pass 1 comes to the same by giving a plan to the verbs
// again (bind.ts), so a plan that arrived as data has the roles the chain that wrote it had.

import type { Dimension, FrameRoles, Measure, RoleDrop, Roles, TableRoles } from "../spec/contracts.ts";
import { fail } from "./errors.ts";
import type { Node } from "./expr.ts";
import { canonicalText, type Named, type PlanNode } from "./plan.ts";

type Key = keyof Roles;
type Out = { -readonly [K in Key]?: Roles[K] };
type Listed = "measures" | "dimensions";
/** What was dropped, newest first: a chain, so that a verb adds to it without copying it. */
interface Drops {
  readonly before: Drops | null;
  readonly here: readonly RoleDrop[];
}

/** What a frame knows of its roles. */
export interface Facts {
  /** The roles in force, as the contracts hold them. `false` and a dimension that is not enabled are not in force. */
  readonly roles: Roles;
  /** What rests on inference alone: a role by its key, and a measure or a dimension by its key, a NUL and its column. */
  readonly inferred: ReadonlySet<string>;
  /** A filter beneath holds the `knownAt` column to an instant, so picking the latest row folds no revision after it (§8.1). */
  readonly bounded: boolean;
  /** A pick of the latest row folded the revisions of each key with nothing to hold them to an instant. It is the frame that is folded: a `knownAt` it has, or is given later, is `collapsed`. */
  readonly folded: boolean;
  readonly dropped: Drops | null;
  /** Where this frame's node is on its chain, the scan being 0, as in the source map. */
  readonly verb: number;
}

const NO_ROLES: Roles = Object.freeze({});
/** A frame with no roles: one over `tableRef`, which has no catalog to say any. */
export const NONE: Facts = Object.freeze({ roles: NO_ROLES, inferred: new Set<string>(), bounded: false, folded: false, dropped: null, verb: 0 });

/** The order a frame's roles are written in: the contracts'. */
const ORDER: readonly Key[] = ["entityKeys", "eventTime", "tieBreakSeq", "validInterval", "knownAt", "assumedLag", "measures", "dimensions", "lateness", "appendOnly", "uniqueOrder"];
/** The roles that are about the event time: each goes when it goes. */
const TIMED: readonly Key[] = ["tieBreakSeq", "assumedLag", "lateness", "uniqueOrder"];
/**
 * Of those, the two that say rows can be told apart: by the entity keys and the event time, and by those and the
 * tie-break (§8.4). They go with the entity keys too, and where a row can be there twice.
 */
const IDENTIFY: readonly Key[] = ["tieBreakSeq", "uniqueOrder"];
/** The two that say how rows arrive: that the rows of an event time stop arriving, and that a row that is there stays as it is. */
const ARRIVING = ["lateness", "appendOnly"] as const;
/** The column a value is: a column, or a column with NaN made NULL, which every role takes for the column (§8.1). */
function columnOf(value: Node | undefined): string | undefined {
  const inner = value?.kind === "unary" && value.op === "NAN_TO_NULL" ? value.arg : value;
  return inner?.kind === "col" ? inner.name : undefined;
}
const quote = (name: string): string => JSON.stringify(name);
const mark = (key: Listed, column: string): string => `${key}\0${column}`;
const lost = (role: Key, verb: number, reason: string, column?: string): RoleDrop => Object.freeze(column === undefined ? { role, verb, reason } : { role, column, verb, reason });

/** A list of a frame's roles, from the map it was worked out in. */
const listOf = <T>(list: ReadonlyMap<string, T>): readonly (readonly [string, T])[] => Object.freeze([...list].map((pair) => Object.freeze(pair)));

/** The columns a measure names beside its own. */
const beside = (m: Measure): readonly string[] => (m.kind === "ratio" ? [m.numerator, m.denominator] : m.kind === "snapshot" ? m.entityKey : []);
const moved = (m: Measure, to: readonly string[]): Measure =>
  m.kind === "ratio" ? Object.freeze({ ...m, numerator: to[0]!, denominator: to[1]! }) : m.kind === "snapshot" ? Object.freeze({ ...m, entityKey: Object.freeze([...to]) }) : m;

/** The columns a `validInterval` names: two for `[start, end]`, or one for a resample bucket interval. */
const intervalCols = (v: Roles["validInterval"]): readonly string[] => (v === undefined ? [] : "column" in v ? [v.column] : v);

/** Every column the roles name, for whoever holds them to a schema. */
export function named(roles: Roles): string[] {
  const names = [...(roles.entityKeys ?? []), ...intervalCols(roles.validInterval)];
  for (const one of [roles.eventTime, roles.tieBreakSeq, roles.knownAt?.column]) if (one !== undefined) names.push(one);
  for (const [column, measure] of roles.measures ?? []) names.push(column, ...beside(measure));
  for (const [column] of roles.dimensions ?? []) names.push(column);
  return names;
}

/** Why roles do not hold together, or nothing: a role about the event time where there is none. */
export function incoherent(roles: Roles): string | undefined {
  const about = roles.eventTime === undefined ? TIMED.find((key) => roles[key] !== undefined) : undefined;
  return about && `${about} requires eventTime, but no eventTime role is declared`;
}

/** The roles in force, in their one order, `knownAt` marked as the frame is folded or not, and the one empty value where there are none. */
function settle(out: Out, folded: boolean): Roles {
  const roles: Record<string, unknown> = {};
  for (const key of ORDER) {
    const value = out[key];
    if (value === undefined || value === false || ((key === "measures" || key === "dimensions") && !(value as readonly unknown[]).length)) continue;
    const known = key === "knownAt" ? (value as NonNullable<Roles["knownAt"]>) : undefined;
    roles[key] = !known || !!known.collapsed === folded
      ? value
      : Object.freeze({ column: known.column, ...(known.offset ? { offset: known.offset } : {}), ...(folded ? { collapsed: true as const } : {}) });
  }
  return Object.keys(roles).length ? (Object.freeze(roles) as Roles) : NO_ROLES;
}

const after = (from: Facts, verb: number, out: Out, inferred: ReadonlySet<string>, drops: readonly RoleDrop[], bounded = from.bounded, folded = from.folded): Facts => {
  const roles = settle(out, folded);
  return { roles, inferred, bounded: bounded && roles.knownAt !== undefined && roles.knownAt.offset === undefined, folded, dropped: drops.length ? { before: from.dropped, here: drops } : from.dropped, verb };
};

/**
 * `roles` declared over what `base` has: each role they name replaces the earlier one, a measure or a dimension
 * column by column, and is annotated (§8.1). A role about the event time that is not said again goes when the event
 * time becomes another column, and what says rows can be told apart when the entity keys change: each was a claim
 * about the earlier one. A declaration can say that a frame is folded, and cannot say that a folded one is not.
 */
function declare(base: Facts, roles: Roles, verb: number): Facts {
  const before = base.roles;
  const out: Out = { ...before };
  const inferred = new Set(base.inferred);
  const drops: RoleDrop[] = [];
  for (const key of ORDER) {
    const value = roles[key];
    if (value === undefined) continue;
    if (key === "measures" || key === "dimensions") {
      const list = new Map<string, Measure | Dimension>(before[key] ?? []);
      for (const [column, one] of value as readonly (readonly [string, Measure | Dimension])[]) {
        inferred.delete(mark(key, column));
        if (key === "dimensions" && (one as Dimension).enabled === false) list.delete(column);
        else list.set(column, one);
      }
      (out as Record<string, unknown>)[key] = listOf(list);
    } else {
      (out as Record<string, unknown>)[key] = value;
      inferred.delete(key);
    }
  }
  const again = (key: Key, what: string): void => {
    if (roles[key] !== undefined || out[key] === undefined) return;
    drops.push(lost(key, verb, `Declared for the previous ${what}, which was replaced.`, key === "tieBreakSeq" ? out.tieBreakSeq : undefined));
    delete out[key];
  };
  if (roles.eventTime !== undefined && before.eventTime !== undefined && roles.eventTime !== before.eventTime) for (const key of TIMED) again(key, "eventTime");
  if (roles.entityKeys && before.entityKeys && canonicalText(roles.entityKeys) !== canonicalText(before.entityKeys)) for (const key of IDENTIFY) again(key, "entityKeys");
  return after(base, verb, out, inferred, drops, base.bounded && out.knownAt?.column === before.knownAt?.column && !out.knownAt?.offset, base.folded || roles.knownAt?.collapsed === true);
}

/** The roles of a table of a catalog: the annotated ones over the inferred ones, and each overlay over those, in turn (§8, §8.5). */
export function scanned(table: TableRoles, overlays: readonly Roles[] = []): Facts {
  const inferred = declare(NONE, table.inferred, 0);
  const all = new Set<string>();
  for (const key of ORDER) {
    if (key === "measures" || key === "dimensions") for (const [column] of inferred.roles[key] ?? []) all.add(mark(key, column));
    else if (inferred.roles[key] !== undefined) all.add(key);
  }
  return Object.freeze([table.annotated, ...overlays].reduce<Facts>((facts, roles) => declare(facts, roles, 0), { ...inferred, inferred: all }));
}

/**
 * The roles of `from` in a result where its column `c` is named `to(c, role)`, or is not there. A role is kept where
 * every column it names remains, and dropped where one does not, with that column and with `why` it went. What is
 * about the event time goes with it, and what says rows can be told apart with the entity keys too. `skip` lists roles
 * the caller settles.
 */
function carry(from: Facts, verb: number, to: (column: string, role: Key) => string | undefined, why: (column: string, role: Key) => string, skip: readonly Key[] = []): { out: Out; inferred: Set<string>; drops: RoleDrop[] } {
  const { roles } = from;
  const out: Out = {};
  const inferred = new Set<string>();
  const drops: RoleDrop[] = [];
  /** `names` as the result has them, or nothing once the first that is not there has been reported, against `subject`. */
  const names = (role: Key, columns: readonly string[], subject?: string): string[] | undefined => {
    const made: string[] = [];
    for (const column of columns) {
      const next = to(column, role);
      if (next === undefined) return void drops.push(lost(role, verb, why(column, role), subject ?? column));
      made.push(next);
    }
    return made;
  };
  const one = <K extends Key>(role: K, columns: readonly string[] | undefined, value: (made: string[]) => Roles[K]): void => {
    const made = columns && !skip.includes(role) ? names(role, columns) : undefined;
    if (!made) return;
    out[role] = value(made);
    if (from.inferred.has(role)) inferred.add(role);
  };
  one("entityKeys", roles.entityKeys, (made) => Object.freeze(made));
  one("eventTime", roles.eventTime === undefined ? undefined : [roles.eventTime], ([made]) => made);
  one("tieBreakSeq", roles.tieBreakSeq === undefined ? undefined : [roles.tieBreakSeq], ([made]) => made);
  one(
    "validInterval",
    roles.validInterval ? intervalCols(roles.validInterval) : undefined,
    (made) => (Array.isArray(roles.validInterval) ? Object.freeze([made[0]!, made[1]!] as const) : Object.freeze({ ...(roles.validInterval as Exclude<NonNullable<Roles["validInterval"]>, readonly [string, string]>), column: made[0]! })),
  );
  one("knownAt", roles.knownAt && [roles.knownAt.column], ([made]) => Object.freeze({ ...roles.knownAt!, column: made! }));
  for (const key of ["assumedLag", "lateness", "appendOnly", "uniqueOrder"] as const) if (roles[key] !== undefined && !skip.includes(key)) (out as Record<string, unknown>)[key] = roles[key];
  for (const key of ["measures", "dimensions"] as const) {
    if (skip.includes(key) || !roles[key]) continue;
    const list: (readonly [string, Measure | Dimension])[] = [];
    for (const [column, value] of roles[key] as readonly (readonly [string, Measure | Dimension])[]) {
      const made = names(key, [column, ...(key === "measures" ? beside(value as Measure) : [])], column);
      if (!made) continue;
      list.push(Object.freeze([made[0]!, key === "measures" ? moved(value as Measure, made.slice(1)) : value] as const));
      if (from.inferred.has(mark(key, column))) inferred.add(mark(key, made[0]!));
    }
    (out as Record<string, unknown>)[key] = Object.freeze(list);
  }
  for (const key of TIMED) {
    if (out[key] === undefined) continue;
    const without = out.eventTime === undefined ? "eventTime" : IDENTIFY.includes(key) && roles.entityKeys && !out.entityKeys ? "entityKeys" : undefined;
    if (!without) continue;
    drops.push(lost(key, verb, `Requires ${without}, which is not present in the result.`, key === "tieBreakSeq" ? roles.tieBreakSeq : undefined));
    delete out[key];
  }
  return { out, inferred, drops };
}

/**
 * The additive measure an expression is: a column that is one, or the sum or the difference of expressions that
 * are, of one unit and one currency (§8.1). `leaves` takes the columns it is made of. A loop, so depth costs no stack.
 */
function additive(root: Node, measures: ReadonlyMap<string, Measure>, leaves: string[]): Measure | undefined {
  let found: Extract<Measure, { kind: "additive" }> | undefined;
  const todo: Node[] = [root];
  while (todo.length) {
    const node = todo.pop()!;
    if (node.kind === "bin" && (node.op === "ADD" || node.op === "SUB")) todo.push(node.lhs, node.rhs);
    else {
      const column = columnOf(node);
      const measure = column === undefined ? undefined : measures.get(column);
      if (measure?.kind !== "additive" || (found && (found.unit !== measure.unit || found.currency !== measure.currency))) return undefined;
      found ??= measure;
      leaves.push(column!);
    }
  }
  return found;
}

/** Whether a criterion bounds `column` from above by something no row decides: `column ≤ x`, `<` or `=`, under any number of `and`. */
export function bounds(root: Node, column: string): boolean {
  const todo: Node[] = [root];
  while (todo.length) {
    const node = todo.pop()!;
    if (node.kind !== "bin") continue;
    if (node.op === "AND") todo.push(node.lhs, node.rhs);
    // Written either way round: `column <= x`, or `x >= column`.
    const sides = /^(LTE?|EQ)$/.test(node.op) ? [node.lhs, node.rhs] : /^GTE?$/.test(node.op) ? [node.rhs, node.lhs] : [];
    for (let i = 0; i < sides.length; i++) {
      const [bounded, by] = [sides[i]!, sides[1 - i]!];
      if ((i === 0 || node.op === "EQ") && bounded.kind === "col" && bounded.name === column && fixed(by)) return true;
    }
  }
  return false;
}

/** No column, and no parameter that may be left out (S26): a value that is the same for every row, and is there. */
function fixed(root: Node): boolean {
  const todo: unknown[] = [root];
  while (todo.length) {
    const part = todo.pop();
    if (part === null || typeof part !== "object") continue;
    const node = part as { kind?: string; optional?: boolean };
    if (node.kind === "col" || node.kind === "agg" || node.kind === "window" || node.kind === "shift" || (node.kind === "param" && node.optional)) return false;
    for (const inner of Array.isArray(part) ? part : Object.values(part)) todo.push(inner);
  }
  return true;
}

/** The output that is `max` of `column` over every row of its group: when the group has all happened, and when all of it is known. */
const latest = (measures: readonly Named[], column: string): string | undefined =>
  measures.find(([, m]) => m.kind === "agg" && m.kernel === "max" && !m.where && columnOf(m.args[0]) === column)?.[0];

/** A measure aggregated against its kind does not compile (§8.1, `E-ROLE`). */
function admit(name: string, kernel: string, weight: Node | undefined, column: string, measure: Measure, instant: boolean): void {
  // A level summed at one instant, the event time a group key, is a total across entities, and carries no role (decision 0057).
  if (measure.kind === "snapshot" && kernel === "sum" && !instant) fail("E-ROLE", `Measure ${quote(name)} sums snapshot column ${quote(column)}: snapshots can only be summed at a single instant (with eventTime in the group keys).`);
  if (measure.kind !== "ratio" || !/^(sum|mean|ewm|wavg)$/.test(kernel)) return;
  // Weighted by its denominator, the average of a ratio is the sum of its numerator over the sum of its denominator.
  if (kernel === "wavg" && columnOf(weight) === measure.denominator) return;
  fail("E-ROLE", `Measure ${quote(name)} cannot apply ${kernel}() to ratio column ${quote(column)} (${quote(measure.numerator)} / ${quote(measure.denominator)}).`);
}

/** Check every `agg` leaf inside `root` against `measures` for `E-ROLE` (§8.1, decision 0090). */
function checkAggs(name: string, root: Node, measures: ReadonlyMap<string, Measure>, instant: boolean): void {
  if (!measures.size) return;
  const todo: unknown[] = [root];
  const seen = new WeakSet<object>();
  while (todo.length) {
    const part = todo.pop();
    if (part === null || typeof part !== "object" || seen.has(part)) continue;
    seen.add(part);
    const n = part as Node;
    if (n.kind === "lambda" || n.kind === "window") continue;
    if (n.kind === "agg") {
      const [arg, weight] = n.args;
      const column = columnOf(arg);
      const of = column === undefined ? undefined : measures.get(column);
      if (of) admit(name, n.kernel, weight, column!, of, instant);
      continue;
    }
    for (const inner of Array.isArray(part) ? part : Object.values(part)) todo.push(inner);
  }
}

/** Check every `window` expression inside a projection for `E-ROLE` (§8.1, decision 0090). */
function checkWindowRoles(name: string, root: Node, measures: ReadonlyMap<string, Measure>, eventTime: string | undefined): void {
  if (!measures.size) return;
  const todo: unknown[] = [root];
  const seen = new WeakSet<object>();
  while (todo.length) {
    const part = todo.pop();
    if (part === null || typeof part !== "object" || seen.has(part)) continue;
    seen.add(part);
    const n = part as Node;
    if (n.kind === "lambda") continue;
    if (n.kind === "window") {
      // Snapshot sum is admitted at one instant only: over({ by }) partitioned on eventTime (decision 0057, 0090).
      const instant = n.scope.kind === "over" && eventTime !== undefined && n.scope.by.some((b) => columnOf(b) === eventTime);
      checkAggs(name, n.body, measures, instant);
      continue;
    }
    for (const inner of Array.isArray(part) ? part : Object.values(part)) todo.push(inner);
  }
}

function aggregate(node: Extract<PlanNode, { kind: "aggregate" }>, from: Facts, verb: number): Facts {
  const { roles } = from;
  // A key that is a column and nothing else is that column, under the key's name.
  const kept = new Map<string, string>();
  for (const [name, key] of node.keys) {
    const column = columnOf(key);
    if (column !== undefined && (!kept.has(column) || name === column)) kept.set(column, name);
  }
  const bucket = node.bucket?.on.kind === "col" ? node.bucket.on.name : undefined;
  const { out, inferred, drops } = carry(
    from,
    verb,
    (column, role) => (role === "eventTime" && bucket !== undefined ? bucket : kept.get(column) ?? (role === "eventTime" || role === "knownAt" ? latest(node.measures, column) : undefined)),
    (column, role) => (role === "eventTime" || role === "knownAt" ? `${quote(column)} is neither a group key nor aggregated with max().` : `${quote(column)} is not a group key.`),
    bucket !== undefined ? ["measures", "validInterval"] : ["measures"],
  );
  // A resample makes its bucket the event time and validInterval, and the bucket end its knownAt where the input had none (decision 0085, §8.1).
  if (bucket !== undefined) {
    const b = node.bucket!;
    out.eventTime = bucket;
    inferred.delete("eventTime");
    out.validInterval = Object.freeze({ column: bucket, step: b.every, label: b.label });
    inferred.delete("validInterval");
    if (!roles.knownAt && !roles.assumedLag) {
      out.knownAt = Object.freeze({
        column: bucket,
        ...(b.label === "left" ? { offset: b.every } : {}),
        ...(from.folded ? { collapsed: true as const } : {}),
      });
      inferred.delete("knownAt");
    }
  }
  // Only as a key is the event time the time of every row of the group: what is about it holds of the group then, and not else.
  const asKey = bucket === undefined && roles.eventTime !== undefined && kept.has(roles.eventTime);
  for (const key of TIMED) {
    if (out[key] === undefined || asKey) continue;
    drops.push(lost(key, verb, "Requires eventTime to be a group key.", key === "tieBreakSeq" ? roles.tieBreakSeq : undefined));
    delete out[key];
  }
  if (out.appendOnly) {
    delete out.appendOnly;
    drops.push(lost("appendOnly", verb, "Aggregated groups can change as new rows arrive."));
  }
  const before = new Map(roles.measures ?? []);
  const carried = new Set<string>();
  const measures: (readonly [string, Measure])[] = [];
  for (const [name, m] of node.measures) {
    checkAggs(name, m, before, asKey);
    if (m.kind !== "agg") continue;
    const [arg] = m.args;
    const column = columnOf(arg);
    const of = column === undefined ? undefined : before.get(column);
    const leaves: string[] = [];
    const sum = m.kernel === "sum" && !m.distinct && arg ? additive(arg, before, leaves) : undefined;
    const level = of?.kind === "snapshot" && /^(mean|first|last)$/.test(m.kernel) && !m.distinct && of.entityKey.every((key) => kept.has(key)) ? moved(of, of.entityKey.map((key) => kept.get(key)!)) : undefined;
    if (level) leaves.push(column!);
    if (!sum && !level) continue;
    measures.push(Object.freeze([name, (sum ?? level)!] as const));
    // It rests on inference alone where everything it is made of does.
    if (leaves.every((leaf) => from.inferred.has(mark("measures", leaf)))) inferred.add(mark("measures", name));
    for (const leaf of leaves) carried.add(leaf);
  }
  for (const [column] of roles.measures ?? []) if (!carried.has(column)) drops.push(lost("measures", verb, "Not preserved by any output measure (additive measures require sum(); snapshots require mean(), first(), or last() grouped by their entityKey).", column));
  out.measures = Object.freeze(measures);
  return after(from, verb, out, inferred, drops);
}

function project(node: Extract<PlanNode, { kind: "project" }>, from: Facts, verb: number): Facts {
  const select = node.mode === "select";
  // In `select`, a column remains where an output is that column and nothing else: under its own name if one is, and else the
  // first. In `assign`, unless it is given a value that is not its own.
  const kept = new Map<string, string>();
  const assigned = new Set<string>();
  const before = new Map(from.roles.measures ?? []);
  for (const [name, value] of node.exprs) {
    checkWindowRoles(name, value, before, from.roles.eventTime);
    const column = columnOf(value);
    if (!select) {
      if (column !== name) assigned.add(name);
    } else if (column !== undefined && (!kept.has(column) || name === column)) kept.set(column, name);
  }
  const { out, inferred, drops } = carry(
    from,
    verb,
    (column) => (select ? kept.get(column) : assigned.has(column) ? undefined : column),
    (column) => (select ? `${quote(column)} is not selected.` : `${quote(column)} is assigned a new value.`),
  );
  // A new column that is a sum or a difference of additive measures is one (§8.1). Everything else new has no role.
  const measures = new Map(out.measures ?? []);
  for (const [name, value] of node.exprs) {
    const leaves: string[] = [];
    const sum = value.kind === "bin" ? additive(value, before, leaves) : undefined;
    if (!sum) continue;
    measures.set(name, sum);
    if (leaves.every((leaf) => from.inferred.has(mark("measures", leaf)))) inferred.add(mark("measures", name));
    // A column that was that measure and is assigned one again lost nothing.
    const at = drops.findIndex((drop) => drop.role === "measures" && drop.column === name && canonicalText(before.get(name)) === canonicalText(sum));
    if (at >= 0) drops.splice(at, 1);
  }
  if (measures.size) out.measures = listOf(measures);
  return after(from, verb, out, inferred, drops);
}

const sameVal = (a: unknown, b: unknown): boolean => canonicalText(a ?? null) === canonicalText(b ?? null);
const knownKey = (k: Roles["knownAt"]): unknown => (k ? [k.column, k.offset ?? null] : undefined);
const clockCol = (k: Key, r: Roles): string | undefined =>
  k === "knownAt" ? r.knownAt?.column : k === "eventTime" || k === "tieBreakSeq" ? (r[k] as string | undefined) : k === "validInterval" && r.validInterval && !Array.isArray(r.validInterval) ? (r.validInterval as { readonly column: string }).column : undefined;
const clockCols = (k: Key, r: Roles): readonly string[] => {
  const v = r[k];
  if (v === undefined) return [];
  if (k === "entityKeys") return v as readonly string[];
  if (k === "validInterval" && Array.isArray(v)) return v as readonly string[];
  const c = clockCol(k, r);
  return c === undefined ? [] : [c];
};

/**
 * The roles of a join: the clocks of the left side, and the measures and dimensions of each (§8.1). `taken` says whether the
 * left has a column of a name; `once`, that the right side's keys tell its rows apart or the join validates that they do (S7,
 * §8.4), so no left row meets two.
 */
function join(node: Extract<PlanNode, { kind: "join" | "asofJoin" }>, left: Facts, right: Facts, verb: number, taken: (name: string) => boolean, once: boolean): Facts {
  const out: Out = { ...left.roles };
  const inferred = new Set(left.inferred);
  const drops: RoleDrop[] = [];
  const asof = node.kind === "asofJoin";
  const none = node.how === "semi" || node.how === "anti";
  const go = (key: Key, reason: string): void => {
    if (out[key] === undefined) return;
    delete out[key];
    drops.push(lost(key, verb, reason, key === "knownAt" ? left.roles.knownAt!.column : key === "tieBreakSeq" ? left.roles.tieBreakSeq : undefined));
  };
  const later = node.kind === "join" && node.knownAt !== undefined;
  const again = { left: !asof && !none && !once && node.expect !== "1:1" && node.expect !== "m:1", right: asof || (node.expect !== "1:1" && node.expect !== "1:m") };
  if (!asof && node.how === "full") {
    const onSet = new Set(node.on);
    const fOut: Out = {};
    const fInf = new Set<string>();
    const fDrops: RoleDrop[] = [];
    const rTo = (c: string): string => (onSet.has(c) ? c : taken(c) ? c + node.rightSuffix : c);
    for (const k of ORDER) {
      if (k === "measures" || k === "dimensions") continue;
      const [lv, rv] = [left.roles[k], right.roles[k]];
      if (lv === undefined && rv === undefined) continue;
      const agree = k === "knownAt" ? sameVal(knownKey(left.roles.knownAt), knownKey(right.roles.knownAt)) : sameVal(lv, rv);
      if (!IDENTIFY.includes(k) && !(ARRIVING as readonly Key[]).includes(k) && lv !== undefined && rv !== undefined && agree && clockCols(k, left.roles).every((c) => onSet.has(c)) && (k !== "assumedLag" || fOut.eventTime !== undefined)) {
        (fOut as Record<string, unknown>)[k] = lv;
        if (left.inferred.has(k) && right.inferred.has(k)) fInf.add(k);
      } else {
        fDrops.push(lost(k, verb, "Full join keeps clock roles only when both sides declare the same role on join keys, and drops tieBreakSeq, uniqueOrder, appendOnly, and lateness.", clockCol(k, left.roles) ?? clockCol(k, right.roles)));
      }
    }
    for (const kind of ["measures", "dimensions"] as const) {
      const [lm, rm] = [new Map<string, Measure | Dimension>(left.roles[kind] ?? []), new Map<string, Measure | Dimension>(right.roles[kind] ?? [])];
      const kept = new Map<string, Measure | Dimension>();
      for (const [src, side, facts] of [[lm, "left", left], [rm, "right", right]] as const) {
        for (const [col, val] of src) {
          if (onSet.has(col)) continue;
          if (kind === "measures" && again[side] && (val as Measure).kind === "additive") {
            fDrops.push(lost("measures", verb, `Join may duplicate ${side}-side rows, invalidating additive aggregation.`, col));
            continue;
          }
          const name = side === "left" ? col : rTo(col);
          const remap = (c: string): string => (side === "left" ? c : rTo(c));
          const m = val as Measure;
          kept.set(
            name,
            kind !== "measures" ? val
            : m.kind === "ratio" ? Object.freeze({ ...m, numerator: remap(m.numerator), denominator: remap(m.denominator) })
            : m.kind === "snapshot" ? Object.freeze({ ...m, entityKey: Object.freeze(m.entityKey.map(remap)) })
            : val,
          );
          if (facts.inferred.has(mark(kind, col))) fInf.add(mark(kind, name));
        }
      }
      for (const key of node.on) {
        const [lv, rv] = [lm.get(key), rm.get(key)];
        if (lv === undefined && rv === undefined) continue;
        const addDrop = kind === "measures" && (lv as Measure | undefined)?.kind === "additive" && (again.left || again.right);
        if (lv !== undefined && rv !== undefined && sameVal(lv, rv) && !addDrop) {
          kept.set(key, lv);
          if (left.inferred.has(mark(kind, key)) && right.inferred.has(mark(kind, key))) fInf.add(mark(kind, key));
        } else {
          fDrops.push(lost(kind, verb, addDrop ? "Join may duplicate rows, invalidating additive aggregation." : "Full join keeps a role on a join key only when both sides agree.", key));
        }
      }
      (fOut as Record<string, unknown>)[kind] = listOf(kept);
    }
    return after(left, verb, fOut, fInf, fDrops, left.bounded && right.bounded, left.folded || right.folded);
  }
  if ((right.roles.knownAt || right.roles.assumedLag) && node.how !== "anti") for (const key of ["knownAt", "assumedLag"] as const) if (!(later && key === "knownAt")) go(key, "Both sides declare row availability; the joined row is available at the later of the two timestamps, which neither single column represents.");
  go("lateness", "New rows arriving on the right side can add or modify joined rows for any eventTime.");
  if (again.left) for (const key of IDENTIFY) go(key, "Join may duplicate left-side rows.");
  const counted = (side: "left" | "right", list: Roles["measures"]): readonly (readonly [string, Measure])[] | undefined =>
    list?.filter(([column, measure]) => {
      if (!again[side] || measure.kind !== "additive") return true;
      drops.push(lost("measures", verb, `Join may duplicate ${side}-side rows, invalidating additive aggregation.`, column));
      return false;
    });
  out.measures = counted("left", out.measures);
  const append = !asof && (node.how === "inner" || node.how === "semi") && left.roles.appendOnly === true && right.roles.appendOnly === true;
  if (!append && (left.roles.appendOnly || right.roles.appendOnly)) {
    delete out.appendOnly;
    const why = asof ? "Late-arriving right-side rows can change which row matches in an asofJoin." : node.how === "left" || node.how === "anti" ? `Late-arriving right-side rows can modify or remove rows in ${node.how === "anti" ? "an anti" : "a left"} join.` : "Both sides of the join must be append-only.";
    drops.push(lost("appendOnly", verb, why));
  }
  const there = (column: string): string | undefined => (none || node.on.includes(column) ? undefined : taken(column) ? column + node.rightSuffix : column);
  const clocks = "Right-side clock roles are not carried across a join (only left-side clocks are kept).";
  const mine = carry(
    none ? right : { ...right, roles: { ...right.roles, measures: counted("right", right.roles.measures) } },
    verb,
    (column, role) => (role === "measures" || role === "dimensions" ? there(column) : undefined),
    (column, role) => (role !== "measures" && role !== "dimensions" ? clocks : none ? `Right-side columns are not included in ${node.how === "anti" ? "an anti" : "a semi"} join.` : `Right-side join key ${quote(column)} is replaced by the left-side column.`),
  );
  for (const drop of mine.drops) drops.push(TIMED.includes(drop.role) ? lost(drop.role, verb, clocks, drop.column) : drop);
  for (const key of ["measures", "dimensions"] as const) {
    const list = new Map<string, Measure | Dimension>(out[key] ?? []);
    for (const [column, value] of (mine.out[key] ?? []) as readonly (readonly [string, Measure | Dimension])[]) {
      list.set(column, value);
      if (mine.inferred.has(mark(key, column))) inferred.add(mark(key, column));
    }
    (out as Record<string, unknown>)[key] = listOf(list);
  }
  return after(left, verb, out, inferred, drops, left.bounded && (!later || right.bounded), left.folded || right.folded);
}

/** The roles of a union: each where every input has it, and the same (§8.1). */
function union(inputs: readonly Facts[], verb: number): Facts {
  const [first, ...rest] = inputs as [Facts, ...Facts[]];
  const out: Out = {};
  const inferred = new Set<string>();
  const drops: RoleDrop[] = [];
  const differ = "Union inputs do not declare the same role.";
  for (const key of ORDER) {
    if (key === "measures" || key === "dimensions") {
      const lists = inputs.map((input) => new Map<string, Measure | Dimension>(input.roles[key] ?? []));
      const list: (readonly [string, Measure | Dimension])[] = [];
      for (const column of new Set(lists.flatMap((one) => [...one.keys()]))) {
        if (!lists.every((one) => one.has(column) && sameVal(one.get(column), lists[0]!.get(column)))) drops.push(lost(key, verb, differ, column));
        else {
          list.push(Object.freeze([column, lists[0]!.get(column)!] as const));
          if (inputs.every((input) => input.inferred.has(mark(key, column)))) inferred.add(mark(key, column));
        }
      }
      (out as Record<string, unknown>)[key] = Object.freeze(list);
      continue;
    }
    if (inputs.every((input) => input.roles[key] === undefined)) continue;
    const value = key === "knownAt" ? knownKey(first.roles.knownAt) : first.roles[key];
    const twice = IDENTIFY.includes(key);
    if (twice || !rest.every((input) => sameVal(key === "knownAt" ? knownKey(input.roles.knownAt) : input.roles[key], value))) {
      const held = inputs.find((input) => input.roles[key] !== undefined)!.roles;
      drops.push(lost(key, verb, twice ? "Union inputs may contain duplicate rows across branches." : differ, clockCol(key, held)));
    } else {
      (out as Record<string, unknown>)[key] = first.roles[key];
      if (inputs.every((input) => input.inferred.has(key))) inferred.add(key);
    }
  }
  for (const key of TIMED) {
    if (out[key] === undefined || out.eventTime !== undefined) continue;
    drops.push(lost(key, verb, "Requires eventTime, which is not present in the union result.", key === "tieBreakSeq" ? out.tieBreakSeq : undefined));
    delete out[key];
  }
  return after(first, verb, out, inferred, drops, inputs.every((input) => input.bounded), inputs.some((input) => input.folded));
}

/**
 * The roles of the frame a node makes, from those of the frames it reads: its source, the two sides of a join, the
 * inputs of a union. `taken` says whether the left side of a join has a column of a name, which decides what the
 * right side's columns are called (S9), and `once` that the right side's keys tell its rows apart (S7). Throws `E-ROLE` for a
 * measure aggregated against its kind.
 */
export function step(node: PlanNode, inputs: readonly Facts[], taken: (name: string) => boolean = () => false, once = false): Facts {
  const from = inputs[0]!;
  const verb = from.verb + 1;
  // Nothing in, nothing out: only a declaration and a bucket make a role where there was none. A frame with no role is
  // folded all the same by a pick of the latest row, for the `knownAt` it may be given later.
  if (inputs.every((input) => input.roles === NO_ROLES) && node.kind !== "annotate" && !(node.kind === "aggregate" && node.bucket)) {
    return { ...from, folded: node.kind === "latestBy" || inputs.some((input) => input.folded), verb };
  }
  /** Without `appendOnly` and `lateness`, where a verb can change or remove a row of any event time as rows arrive; folded too, where it folds. */
  const without = (reason: string, folded = from.folded): Facts => {
    const out: Out = { ...from.roles };
    const drops = ARRIVING.filter((key) => out[key]).map((key) => lost(key, verb, reason));
    for (const key of ARRIVING) delete out[key];
    return after(from, verb, out, from.inferred, drops, from.bounded, folded);
  };
  switch (node.kind) {
    case "filter": {
      const known = from.roles.knownAt && !from.roles.knownAt.offset ? from.roles.knownAt.column : undefined;
      return { ...from, bounded: from.bounded || (known !== undefined && node.predicates.some((predicate) => bounds(predicate, known))), verb };
    }
    case "project":
      return project(node, from, verb);
    case "drop": {
      const gone = new Set(node.names);
      const made = carry(from, verb, (column) => (gone.has(column) ? undefined : column), (column) => `${quote(column)} is dropped.`);
      return after(from, verb, made.out, made.inferred, made.drops);
    }
    case "rename": {
      const to = new Map(node.pairs);
      const made = carry(from, verb, (column) => to.get(column) ?? column, () => "");
      return after(from, verb, made.out, made.inferred, made.drops);
    }
    case "aggregate":
      return aggregate(node, from, verb);
    case "limit":
    case "limitBy":
      return without("limit()/limitBy() can evict existing rows as new rows arrive.");
    case "latestBy":
      // The latest row of each key, and so of every revision of it, unless a filter beneath held them to an instant (§8.1).
      return without("latestBy() replaces the selected row for a key as newer rows arrive.", from.folded || !(from.roles.knownAt && from.bounded));
    case "distinct": {
      // A row of the result stands for every row equal to it, so a column that added up no longer does. A level and a ratio are what they were.
      const measures = from.roles.measures ?? [];
      const sums = measures.filter(([, measure]) => measure.kind === "additive");
      if (!sums.length) return { ...from, verb };
      const inferred = new Set(from.inferred);
      for (const [column] of sums) inferred.delete(mark("measures", column));
      const drops = sums.map(([column]) => lost("measures", verb, "distinct() collapses duplicate rows, invalidating additive aggregation.", column));
      return after(from, verb, { ...from.roles, measures: Object.freeze(measures.filter(([, measure]) => measure.kind !== "additive")) }, inferred, drops);
    }
    case "join":
    case "asofJoin":
      return join(node, from, inputs[1]!, verb, taken, once);
    case "union":
      return union(inputs, verb);
    case "annotate":
      return declare(from, node.roles, verb);
    default:
      // `sort` and `expect` keep the rows they are given, and say nothing of a column.
      return { ...from, verb };
  }
}

/** What `roles()` returns (contracts: `FrameRoles`): the roles, which of them rest on inference alone, and every drop on the way, oldest first. */
export function report(facts: Facts): FrameRoles {
  const { roles } = facts;
  const inferred = ORDER.filter((key) => (key === "measures" || key === "dimensions" ? roles[key]?.every(([column]) => facts.inferred.has(mark(key, column))) : roles[key] !== undefined && facts.inferred.has(key)));
  const dropped: RoleDrop[] = [];
  for (let at = facts.dropped; at; at = at.before) for (let i = at.here.length - 1; i >= 0; i--) dropped.push(at.here[i]!);
  return Object.freeze({ roles, inferred: Object.freeze(inferred), dropped: Object.freeze(dropped.reverse()) });
}
