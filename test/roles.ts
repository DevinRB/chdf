// The oracle of L12, and what draws its cases (spec §8.1, decisions/0047).
//
// What a verb does to roles is written twice: in src/roles.ts, by plan node, and here, by verb, from the rules of spec
// §8.1 as decisions/0047 made them applicable. The two share no code. Here a set of roles is a list of claims, each
// with the columns it names; a verb says where each column goes, and a claim is kept exactly where every column it
// names went somewhere. test/roles.test.ts holds `frame.roles()` to this for every row of spec/data/verbs.json.
//
// A case is data: the roles of two tables, and a chain of steps over the first. So a case that fails can be shrunk and
// printed, and the same case always builds the same frame.

import type { CatalogSnapshot, Dimension, FixedDuration, FrameRoles, Measure, RoleDrop, Roles, TableRoles } from "../spec/contracts.ts";
import { ChdfError } from "../src/errors.ts";
import { count, lit, param, t } from "../src/index.ts";
import { catalog } from "../src/catalog.ts";
import type { Fr } from "../src/frame.ts";
import { snapshotOf, table, type Columns } from "./snapshots.ts";

type Key = keyof Roles;
type Row = Record<string, any>;

// ---- the tables ----------------------------------------------------------------------------------

export const TRADES: Columns = [
  ["sym", "LowCardinality(String)"], ["venue", "String"], ["acct", "String"],
  ["ts", "DateTime64(3, 'UTC')"], ["t2", "DateTime64(3, 'UTC')"], ["t3", "DateTime64(3, 'UTC')"], ["seq", "UInt64"],
  ["qty", "UInt32"], ["fee", "UInt32"], ["px", "Float64"], ["bal", "Float64"], ["note", "Nullable(String)"],
];
/** What a join reads beside the trades: it shares `sym`, `ts`, `t2`, `seq` and `px` with them. */
export const QUOTES: Columns = [
  ["sym", "LowCardinality(String)"], ["ts", "DateTime64(3, 'UTC')"], ["t2", "DateTime64(3, 'UTC')"], ["seq", "UInt64"],
  ["px", "Float64"], ["bid", "Float64"], ["size", "UInt32"], ["src", "String"],
];
const kindOf = (type: string): "string" | "time" | "number" => (type.includes("String") ? "string" : type.includes("DateTime") ? "time" : "number");

/** The snapshot of the two tables with the roles given. */
export function snapshot(trades: TableRoles, quotes: TableRoles): CatalogSnapshot {
  return snapshotOf([{ ...table("m", "trades", TRADES), roles: trades }, { ...table("m", "quotes", QUOTES), roles: quotes }]);
}

// ---- a case, as data -----------------------------------------------------------------------------

/** A value in a projection: a column as it is, a sum or a difference of two, a float with NaN made NULL, or something of no role. */
export type Value = { readonly c: string } | { readonly sum: readonly [string, string] } | { readonly diff: readonly [string, string] } | { readonly nan: string } | { readonly twice: string };
export interface Reduction {
  readonly name: string;
  readonly kernel: "sum" | "mean" | "first" | "last" | "min" | "max" | "count" | "quantile" | "std" | "wavg" | "ewm";
  readonly of: Value;
  readonly weight?: string;
  readonly where?: true;
  readonly distinct?: true;
}
/** How a filter holds a column: the forms that bound it from above by what no row decides, and those that do not. */
export type Hold = "le" | "lt" | "eq" | "turned" | "and" | "param" | "ge" | "optional" | "or" | "column" | "not";
export const BOUNDING: readonly Hold[] = ["le", "lt", "eq", "turned", "and", "param"];

export type Step =
  | { readonly verb: "filter"; readonly on: string; readonly hold: Hold }
  | { readonly verb: "select"; readonly names: readonly string[] }
  | { readonly verb: "selectAs" | "assign"; readonly exprs: readonly (readonly [string, Value])[] }
  | { readonly verb: "drop"; readonly names: readonly string[] }
  | { readonly verb: "rename"; readonly pairs: readonly (readonly [string, string])[] }
  | { readonly verb: "sortBy"; readonly by: string }
  | { readonly verb: "limit" | "distinct" | "nanToNull" | "untyped" | "typed" | "cached" | "bind" }
  | { readonly verb: "last"; readonly on?: string }
  | { readonly verb: "distinctValues"; readonly column: string; readonly dropNull: boolean }
  | { readonly verb: "valueCounts"; readonly column: string }
  | { readonly verb: "groupBy"; readonly keys: readonly string[]; readonly measures: readonly Reduction[] }
  | { readonly verb: "agg"; readonly measures: readonly Reduction[] }
  | { readonly verb: "join"; readonly how: "inner" | "left" | "semi" | "anti"; readonly expect: "1:1" | "m:1" | "1:m" | "m:m"; readonly on: readonly string[]; readonly suffix: string }
  | { readonly verb: "asofJoin"; readonly how: "left" | "inner"; readonly on: readonly string[]; readonly suffix: string }
  | { readonly verb: "union"; readonly others: readonly Roles[] }
  | { readonly verb: "latestBy"; readonly key: readonly string[]; readonly orderBy: readonly string[] }
  | { readonly verb: "pipe"; readonly inner: Step }
  | { readonly verb: "withRoles"; readonly roles: Roles }
  | { readonly verb: "expect"; readonly column: string };

export interface Case {
  readonly trades: TableRoles;
  readonly quotes: TableRoles;
  readonly steps: readonly Step[];
}

// ---- the case as a frame ------------------------------------------------------------------------

const value = (r: Row, v: Value): any => ("c" in v ? r[v.c] : "sum" in v ? r[v.sum[0]].add(r[v.sum[1]]) : "diff" in v ? r[v.diff[0]].sub(r[v.diff[1]]) : "nan" in v ? r[v.nan].nanToNull() : r[v.twice].mul(2));
const record = (r: Row, exprs: readonly (readonly [string, Value])[]): Row => Object.fromEntries(exprs.map(([name, v]) => [name, value(r, v)]));
function reduction(r: Row, m: Reduction): any {
  const of = value(r, m.of);
  let made = m.kernel === "count" ? count() : m.kernel === "quantile" ? of.quantile(0.5) : m.kernel === "wavg" ? of.wavg(r[m.weight!]) : m.kernel === "ewm" ? of.ewm({ halflife: "1h" }) : of[m.kernel]();
  if (m.where) made = made.where(r[Object.keys(r)[0]!].notNull());
  return m.distinct ? made.distinct() : made;
}
const AT = "2026-01-01T00:00:00Z";
/** A value a column of each kind is held to, and the type of a literal of it. */
const BOUND: Readonly<Record<string, readonly [unknown, unknown]>> = { time: [AT, t.DateTime64(3, "UTC")], string: ["m", t.String], int: [5, t.UInt64], float: [5, t.Float64] };
function criterion(r: Row, on: string, hold: Hold): any {
  const column = r[on];
  const [bound, type] = BOUND[column.rt.kind as string] ?? [5, t.UInt64];
  const other = (): any => Object.values(r).find((one: any) => one !== column && one.rt.kind === column.rt.kind);
  switch (hold) {
    case "le": return column.le(bound);
    case "lt": return column.lt(bound);
    case "eq": return column.eq(bound);
    // The bound on the left: `x >= column`.
    case "turned": return (lit as any)(bound, type).ge(column);
    case "and": return column.le(bound).and(column.notNull());
    case "param": return column.le(param("asOf"));
    case "ge": return column.ge(bound);
    case "optional": return column.le(param.optional("asOf"));
    case "or": return column.le(bound).or(column.isNull());
    case "column": return other() ? column.le(other()) : column.ge(bound);
    case "not": return column.le(bound).not();
  }
}

/** The trades and the quotes of a case, with its roles, and the trades as a plain table for a union's other inputs. */
export function tablesOf(c: Pick<Case, "trades" | "quotes">): { trades: Fr; quotes: Fr } {
  const db = (catalog(snapshot(c.trades, c.quotes)) as { db: { m: { trades: Fr; quotes: Fr } } }).db.m;
  return { trades: db.trades, quotes: db.quotes };
}

/** One step, called as a caller would. `base` is the table the chain started from, which the other inputs of a union are made of. */
export function apply(frame: Fr, step: Step, quotes: Fr, base: Fr): Fr {
  const f = frame as any;
  switch (step.verb) {
    case "filter": return f.filter((r: Row) => criterion(r, step.on, step.hold));
    case "select": return f.select(...step.names);
    case "selectAs": return f.select((r: Row) => record(r, step.exprs));
    case "assign": return f.assign((r: Row) => record(r, step.exprs));
    case "drop": return f.drop(...step.names);
    case "rename": return f.rename(Object.fromEntries(step.pairs));
    case "sortBy": return f.sortBy(step.by);
    case "limit": return f.limit(3);
    case "distinct": return f.distinct();
    case "nanToNull": return f.nanToNull();
    case "untyped": return f.untyped();
    case "typed": return f.typed();
    case "cached": return f.cached("1m");
    case "bind": return f.bind({});
    case "last": return step.on === undefined ? f.last("1h") : f.last("1h", { on: step.on });
    case "distinctValues": return f.distinctValues(step.column, { dropNull: step.dropNull });
    case "valueCounts": return f.valueCounts(step.column);
    case "groupBy": return f.groupBy(step.keys).agg((r: Row) => Object.fromEntries(step.measures.map((m) => [m.name, reduction(r, m)])));
    case "agg": return f.agg((r: Row) => Object.fromEntries(step.measures.map((m) => [m.name, reduction(r, m)])));
    case "join": return f.join(quotes, { on: step.on, how: step.how, expect: step.expect, suffix: step.suffix });
    case "asofJoin": return f.asofJoin(quotes, { on: step.on, time: ["ts", "ts"], how: step.how, tieBreak: "unique", suffix: step.suffix });
    // The other inputs are the first table again, with the columns this frame has, and roles of their own.
    case "union": return f.union(...step.others.map((roles) => (Object.keys(roles).length ? (base as any).withRoles(roles) : base)));
    case "latestBy": return f.latestBy({ key: step.key, orderBy: step.orderBy });
    case "pipe": return f.pipe((inner: Fr) => apply(inner, step.inner, quotes, base));
    case "withRoles": return f.withRoles(step.roles);
    case "expect": return f.expect({ law: { kind: "notNull", columns: [step.column] } });
  }
}

// ---- the oracle: roles as claims ------------------------------------------------------------------

/** One role as the oracle holds it: the columns it names, in the order it names them, and how to say it of other names. */
interface Claim {
  readonly role: Key;
  /** Of a measure or a dimension: its own column. */
  readonly column?: string;
  readonly names: readonly string[];
  readonly say: (names: readonly string[]) => unknown;
  readonly inferred: boolean;
}

/** What the oracle knows of a frame: its claims, whether a filter holds the `knownAt` column to an instant, and where it is on its chain. */
export interface Model {
  readonly claims: readonly Claim[];
  readonly bounded: boolean;
  readonly verb: number;
  /** Every drop so far: the role, its column, the verb. */
  readonly dropped: readonly (readonly [Key, string | undefined, number])[];
  /** The frame's node is an `expect`: one more law is that node again, and no verb more (spec §3.1 rule 4). */
  readonly expects?: boolean;
}

const ABOUT_TIME: readonly Key[] = ["tieBreakSeq", "assumedLag", "lateness", "uniqueOrder"];
const flag = (role: Key, held: unknown): Claim => ({ role, names: [], say: () => held, inferred: false });

function measureClaim(column: string, m: Measure, inferred: boolean): Claim {
  const beside = m.kind === "ratio" ? [m.numerator, m.denominator] : m.kind === "snapshot" ? [...m.entityKey] : [];
  const say = ([own, ...rest]: readonly string[]): unknown => [own, m.kind === "ratio" ? { ...m, numerator: rest[0], denominator: rest[1] } : m.kind === "snapshot" ? { ...m, entityKey: rest } : m];
  return { role: "measures", column, names: [column, ...beside], say, inferred };
}
const dimensionClaim = (column: string, d: Dimension, inferred: boolean): Claim => ({ role: "dimensions", column, names: [column], say: ([own]) => [own, d], inferred });

/** The claims roles make. `inferred` says which rest on inference: all of them, none, or those a set names. */
function claimsOf(roles: Roles, inferred: boolean): Claim[] {
  const out: Claim[] = [];
  if (roles.entityKeys) out.push({ role: "entityKeys", names: roles.entityKeys, say: (n) => n, inferred });
  if (roles.eventTime !== undefined) out.push({ role: "eventTime", names: [roles.eventTime], say: ([n]) => n, inferred });
  if (roles.tieBreakSeq !== undefined) out.push({ role: "tieBreakSeq", names: [roles.tieBreakSeq], say: ([n]) => n, inferred });
  if (roles.validInterval) out.push({ role: "validInterval", names: roles.validInterval, say: (n) => n, inferred });
  if (roles.knownAt) out.push({ role: "knownAt", names: [roles.knownAt.column], say: ([n]) => ({ ...roles.knownAt, column: n }), inferred });
  for (const key of ["assumedLag", "lateness", "appendOnly", "uniqueOrder"] as const) if (roles[key] !== undefined) out.push({ ...flag(key, roles[key]), inferred });
  for (const [column, m] of roles.measures ?? []) out.push(measureClaim(column, m, inferred));
  for (const [column, d] of roles.dimensions ?? []) out.push(dimensionClaim(column, d, inferred));
  return out;
}

const sameClaim = (a: Claim, b: Claim): boolean => a.role === b.role && a.column === b.column;
/** A flag that is false, and a dimension that is not enabled, is no claim. */
const inForce = (c: Claim): boolean => !(c.say(c.names) === false || (c.role === "dimensions" && (c.say(c.names) as [string, Dimension])[1].enabled === false));

/** `more` declared over `claims`: each replaces the claim of its role, a measure or a dimension that of its column, and is not inferred. */
function over(claims: readonly Claim[], more: readonly Claim[]): Claim[] {
  const out = [...claims];
  for (const claim of more) {
    const at = out.findIndex((old) => sameClaim(old, claim));
    if (at < 0) out.push(claim);
    else out[at] = claim;
  }
  return out.filter(inForce);
}

/** The model of a table of a catalog: what is annotated over what is inferred (spec §8, §8.5). */
export function scanned(roles: TableRoles): Model {
  return { claims: over(claimsOf(roles.inferred, true), claimsOf(roles.annotated, false)), bounded: false, verb: 0, dropped: [] };
}

/** What a step did, as the oracle expects it: the model after it, or the error. */
export type Outcome = { readonly model: Model } | { readonly error: "E-ROLE" };

/**
 * The claims of `m` in a result where a column is named `to(column, claim)`, or is not there: kept where every column a
 * claim names is there, lost where one is not. Then what is about the event time is lost with it, and `uniqueOrder`
 * with the entity keys, where there were any (spec §8.1).
 */
function through(m: Model, to: (column: string, claim: Claim) => string | undefined, also: readonly Claim[] = []): { kept: Claim[]; lost: Claim[] } {
  let kept: Claim[] = [];
  const lost: Claim[] = [];
  /** A claim that was kept, as the frame before the verb named it: a drop names the columns the caller knows. */
  const was = new Map<Claim, Claim>();
  for (const claim of m.claims) {
    const names = claim.names.map((name) => to(name, claim));
    if (names.some((name) => name === undefined)) lost.push(claim);
    else {
      kept.push({ ...claim, column: claim.column === undefined ? undefined : (names[0] as string), names: names as string[] });
      was.set(kept.at(-1)!, claim);
    }
  }
  kept = [...kept, ...also];
  const has = (role: Key): boolean => kept.some((claim) => claim.role === role);
  const hadKeys = m.claims.some((claim) => claim.role === "entityKeys");
  for (const claim of [...kept]) {
    if (!ABOUT_TIME.includes(claim.role)) continue;
    if (has("eventTime") && !(claim.role === "uniqueOrder" && hadKeys && !has("entityKeys"))) continue;
    kept = kept.filter((one) => one !== claim);
    lost.push(was.get(claim) ?? claim);
  }
  return { kept, lost };
}

/** The model after a verb: one further along the chain, with what was lost there added to what was lost before. */
function next(m: Model, kept: readonly Claim[], lost: readonly Claim[], bounded = m.bounded): Outcome {
  const verb = m.verb + 1;
  // A column of a claim that names one alone, or of a measure or a dimension, is reported. Which column of several went is the implementation's to say.
  const dropped = lost.map((claim) => [claim.role, claim.column ?? (claim.names.length === 1 ? claim.names[0] : undefined), verb] as const);
  return { model: { claims: kept, bounded: bounded && kept.some((claim) => claim.role === "knownAt"), verb, dropped: [...m.dropped, ...dropped] } };
}
const same = (m: Model): Outcome => next(m, m.claims, []);
const without = (m: Model, role: Key): Outcome => next(m, m.claims.filter((claim) => claim.role !== role), m.claims.filter((claim) => claim.role === role));

const measureOf = (m: Model, column: string): { m: Measure; inferred: boolean } | undefined => {
  const claim = m.claims.find((one) => one.role === "measures" && one.column === column);
  return claim && { m: (claim.say(claim.names) as [string, Measure])[1], inferred: claim.inferred };
};
/** A sum or a difference of two additive measures of one unit and one currency is one (spec §8.1). */
function summed(m: Model, name: string, [a, b]: readonly [string, string]): Claim | undefined {
  const [x, y] = [measureOf(m, a), measureOf(m, b)];
  if (x?.m.kind !== "additive" || y?.m.kind !== "additive" || x.m.unit !== y.m.unit || x.m.currency !== y.m.currency) return undefined;
  return measureClaim(name, x.m, x.inferred || y.inferred);
}
const pair = (v: Value): readonly [string, string] | undefined => ("sum" in v ? v.sum : "diff" in v ? v.diff : undefined);

/** A projection: `select` with a function, or `assign`. */
function projected(m: Model, exprs: readonly (readonly [string, Value])[], select: boolean): Outcome {
  const sums = exprs.flatMap(([name, v]) => (pair(v) ? [summed(m, name, pair(v)!)].filter((claim): claim is Claim => claim !== undefined) : []));
  let to: (column: string) => string | undefined;
  if (select) {
    // A column remains where an output is that column and nothing else: under its own name if an output has it, and else the first.
    const plain = exprs.filter(([, v]) => "c" in v) as [string, { c: string }][];
    to = (column) => (plain.find(([name, v]) => v.c === column && name === column) ?? plain.find(([, v]) => v.c === column))?.[0];
  } else {
    // A column goes when it is given a value that is not itself, or itself with NaN made NULL.
    const replaced = new Set(exprs.filter(([name, v]) => !(("c" in v && v.c === name) || ("nan" in v && v.nan === name))).map(([name]) => name));
    to = (column) => (replaced.has(column) ? undefined : column);
  }
  const { kept, lost } = through(m, to);
  const now = over(kept, sums);
  // A column that was a measure and is one again, the same, lost nothing.
  const again = (claim: Claim): boolean => claim.role === "measures" && sums.some((sum) => sum.column === claim.column && JSON.stringify(canon(sum.say(sum.names))) === JSON.stringify(canon(claim.say(claim.names))));
  return next(m, now, lost.filter((claim) => !again(claim)));
}

/** An aggregation by `keys`, each a column of the frame: `groupBy().agg()`, and `agg` with none (spec §8.1). */
function aggregated(m: Model, keys: readonly string[], measures: readonly Reduction[]): Outcome {
  const key = (column: string): boolean => keys.includes(column);
  const maxOf = (column: string): string | undefined => measures.find((r) => r.kernel === "max" && "c" in r.of && r.of.c === column && !r.where)?.name;
  for (const r of measures) {
    const of = "c" in r.of ? measureOf(m, r.of.c)?.m : undefined;
    if (of?.kind === "snapshot" && r.kernel === "sum") return { error: "E-ROLE" };
    if (of?.kind === "ratio" && (/^(sum|mean|ewm)$/.test(r.kernel) || (r.kernel === "wavg" && r.weight !== of.denominator))) return { error: "E-ROLE" };
  }
  const eventTime = m.claims.find((claim) => claim.role === "eventTime")?.names[0];
  const timeIsKey = eventTime !== undefined && key(eventTime);
  // What the outputs carry: the sum of an additive measure, and the mean, first or last of a snapshot whose entity key is among the keys.
  const carried: Claim[] = [];
  const carriers = new Set<string>();
  for (const r of measures) {
    if (r.distinct) continue;
    const columns = "c" in r.of ? [r.of.c] : pair(r.of) ? [...pair(r.of)!] : [];
    const first = columns[0] === undefined ? undefined : measureOf(m, columns[0]);
    let made: Claim | undefined;
    if (r.kernel === "sum") made = columns.length === 2 ? summed(m, r.name, columns as [string, string]) : first?.m.kind === "additive" ? measureClaim(r.name, first.m, first.inferred) : undefined;
    else if (/^(mean|first|last)$/.test(r.kernel) && columns.length === 1 && first?.m.kind === "snapshot" && first.m.entityKey.every(key)) made = measureClaim(r.name, first.m, first.inferred);
    if (!made) continue;
    carried.push(made);
    for (const column of columns) carriers.add(column);
  }
  const { kept, lost } = through(
    {
      ...m,
      // A measure follows no key: it is carried by an output, or it is lost.
      claims: m.claims.filter((claim) => claim.role !== "measures"),
    },
    (column, claim) => (key(column) ? column : claim.role === "eventTime" || claim.role === "knownAt" ? maxOf(column) : undefined),
  );
  // What is about the event time holds of a group only where the event time is a key, and a group changes as rows arrive.
  const gone = (claim: Claim): boolean => claim.role === "appendOnly" || (ABOUT_TIME.includes(claim.role) && !timeIsKey);
  const measuresLost = m.claims.filter((claim) => claim.role === "measures" && !carriers.has(claim.column!));
  return next(m, [...kept.filter((claim) => !gone(claim)), ...carried], [...lost, ...kept.filter(gone), ...measuresLost]);
}

/** A join or an as-of join with the quotes: the clocks of the left side, the measures and dimensions of each (spec §8.1). */
function joined(m: Model, right: Model, step: Extract<Step, { verb: "join" | "asofJoin" }>, leftColumns: readonly string[]): Outcome {
  const asof = step.verb === "asofJoin";
  const none = step.how === "semi" || step.how === "anti";
  const has = (model: Model, role: Key): boolean => model.claims.some((claim) => claim.role === role);
  const repeats = !asof && !none && step.expect !== "1:1" && step.expect !== "m:1";
  const append = !asof && (step.how === "inner" || step.how === "semi") && has(m, "appendOnly") && has(right, "appendOnly");
  const goes = (claim: Claim): boolean => (claim.role === "knownAt" && has(right, "knownAt") && !none) || (claim.role === "uniqueOrder" && repeats) || (claim.role === "appendOnly" && !append);
  // The right side's columns as the join names them (S9): a key is the left's column, and another name the left has takes the suffix.
  const there = (column: string): string | undefined => (none ? undefined : step.on.includes(column) ? column : leftColumns.includes(column) ? column + step.suffix : column);
  const mine = through({ ...right, claims: right.claims.filter((claim) => claim.role === "measures" || claim.role === "dimensions") }, there);
  const kept = m.claims.filter((claim) => !goes(claim));
  // A key is one column of the result, and the left side's role for it stands.
  const added = mine.kept.filter((claim) => !kept.some((old) => sameClaim(old, claim)));
  // The right side's clocks are lost, each reported, and `appendOnly` once for the two sides.
  const clocks = right.claims.filter((claim) => claim.role !== "measures" && claim.role !== "dimensions" && claim.role !== "appendOnly");
  const appendLost = !append && !has(m, "appendOnly") && has(right, "appendOnly") ? right.claims.filter((claim) => claim.role === "appendOnly") : [];
  return next(m, [...kept, ...added], [...m.claims.filter(goes), ...clocks, ...mine.lost, ...appendLost]);
}

const canon = (value: unknown): unknown => (Array.isArray(value) ? value.map(canon) : value !== null && typeof value === "object" ? Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => [k, canon(v)])) : value);
const said = (claim: Claim): string => JSON.stringify(canon(claim.role === "knownAt" ? { column: claim.names[0] } : claim.say(claim.names)));

/** A union: a role is kept where every input has it, and the same; `uniqueOrder` never, and a fold in one input is a fold in all (spec §8.1). */
function united(m: Model, others: readonly Model[]): Outcome {
  const inputs = [m, ...others];
  const all = inputs.flatMap((input) => input.claims);
  const agreed = (claim: Claim): boolean => claim.role !== "uniqueOrder" && inputs.every((input) => input.claims.some((other) => sameClaim(other, claim) && said(other) === said(claim)));
  const kept: Claim[] = [];
  const lost: Claim[] = [];
  for (const claim of all) {
    if ([...kept, ...lost].some((seen) => sameClaim(seen, claim))) continue;
    if (!agreed(claim)) lost.push(claim);
    else {
      const each = inputs.map((input) => input.claims.find((other) => sameClaim(other, claim))!);
      const collapsed = claim.role === "knownAt" && each.some((one) => (one.say(one.names) as { collapsed?: true }).collapsed);
      kept.push({ ...claim, say: collapsed ? (n) => ({ column: n[0], collapsed: true }) : claim.role === "knownAt" ? (n) => ({ column: n[0] }) : claim.say, inferred: each.some((one) => one.inferred) });
    }
  }
  const settled = through({ ...m, claims: kept }, (column) => column);
  return next(m, settled.kept, [...lost, ...settled.lost], inputs.every((input) => input.bounded));
}

/** `withRoles`: what it names replaces what was there, and what was declared of an earlier event time or of earlier entity keys goes unless it is said again (spec §8.1). */
function declared(m: Model, roles: Roles): Outcome {
  const more = claimsOf(roles, false);
  const names = (model: readonly Claim[], role: Key): string | undefined => {
    const claim = model.find((one) => one.role === role);
    return claim && JSON.stringify(claim.names);
  };
  const says = (role: Key): boolean => more.some((claim) => claim.role === role);
  const timeMoved = says("eventTime") && names(m.claims, "eventTime") !== undefined && names(more, "eventTime") !== names(m.claims, "eventTime");
  const keysMoved = says("entityKeys") && names(m.claims, "entityKeys") !== undefined && names(more, "entityKeys") !== names(m.claims, "entityKeys");
  const stale = (claim: Claim): boolean => !says(claim.role) && ((timeMoved && ABOUT_TIME.includes(claim.role)) || (keysMoved && claim.role === "uniqueOrder"));
  const kept = over(m.claims.filter((claim) => !stale(claim)), more);
  return next(m, kept, m.claims.filter(stale), m.bounded && names(kept, "knownAt") === names(m.claims, "knownAt"));
}

/**
 * What a verb makes of a model, by the row of spec §8.1 for it. `kinds` are the frame's columns, each with the kind of
 * its type, `right` is the model of the quotes, and `base` that of the table the chain began from.
 */
export function expected(m: Model, step: Step, kinds: ReadonlyMap<string, string>, right: Model, base: Model): Outcome {
  // `pipe(fn)` is `fn(frame)`.
  if (step.verb === "pipe") return expected(m, step.inner, kinds, right, base);
  // A law stated of a frame that is an `expect` joins that node. Every other verb that makes a node makes one more.
  if (step.verb === "expect") return m.expects ? { model: m } : { model: { ...(same(m) as { model: Model }).model, expects: true } };
  const made = rowOf(m, step, kinds, right, base);
  return "model" in made && made.model !== m ? { model: { ...made.model, expects: false } } : made;
}
function rowOf(m: Model, step: Step, kinds: ReadonlyMap<string, string>, right: Model, base: Model): Outcome {
  const columns = [...kinds.keys()];
  switch (step.verb) {
    // Kept for columns that remain. A filter that holds the `knownAt` column to an instant is remembered for `latestBy`.
    case "filter": {
      const known = m.claims.find((claim) => claim.role === "knownAt")?.names[0];
      return next(m, m.claims, [], m.bounded || (known === step.on && BOUNDING.includes(step.hold)));
    }
    case "sortBy": case "distinct": case "expect":
      return same(m);
    // The filter `now − back ≤ t < now`: on the `knownAt` column it holds it to now, which is an instant no row decides.
    case "last": {
      const known = m.claims.find((claim) => claim.role === "knownAt")?.names[0];
      const on = step.on ?? m.claims.find((claim) => claim.role === "eventTime")?.names[0];
      return next(m, m.claims, [], m.bounded || (known !== undefined && known === on));
    }
    // `untyped`, `typed`, `cached` and `bind` add no node, so the frame is where it was on its chain.
    case "untyped": case "typed": case "cached": case "bind":
      return { model: m };
    // One assignment a float column, each its own value with NaN made NULL: with no float column, no node.
    case "nanToNull": {
      const floats = columns.filter((name) => kinds.get(name) === "float");
      return floats.length ? projected(m, floats.map((name) => [name, { nan: name }] as const), false) : { model: m };
    }
    // A limit lets a row go as rows arrive.
    case "limit": return without(m, "appendOnly");
    case "select": {
      const { kept, lost } = through(m, (column) => (step.names.includes(column) ? column : undefined));
      return next(m, kept, lost);
    }
    case "selectAs": return projected(m, step.exprs, true);
    case "assign": return projected(m, step.exprs, false);
    case "drop": {
      const { kept, lost } = through(m, (column) => (step.names.includes(column) ? undefined : column));
      return next(m, kept, lost);
    }
    case "rename": {
      const { kept, lost } = through(m, (column) => step.pairs.find(([from]) => from === column)?.[1] ?? column);
      return next(m, kept, lost);
    }
    case "groupBy": return aggregated(m, step.keys, step.measures);
    case "agg": return aggregated(m, [], step.measures);
    // What they expand to (spec §3.1 rule 7): a filter where NULLs are dropped, the column selected as `value`, then `distinct` and a sort,
    // or an aggregation by it with a count, and a sort.
    case "distinctValues": {
      const steps: Step[] = [...(step.dropNull ? [{ verb: "filter", on: step.column, hold: "not" } as const] : []), { verb: "selectAs", exprs: [["value", { c: step.column }]] }, { verb: "distinct" }, { verb: "sortBy", by: "value" }];
      return chain(m, steps, kinds, right, base);
    }
    case "valueCounts":
      return chain(m, [{ verb: "selectAs", exprs: [["value", { c: step.column }]] }, { verb: "groupBy", keys: ["value"], measures: [{ name: "count", kernel: "count", of: { c: "value" } }] }, { verb: "sortBy", by: "count" }], kinds, right, base);
    case "join": case "asofJoin": return joined(m, right, step, columns);
    case "union": return united(m, step.others.map((roles) => (Object.keys(roles).length ? (declared(base, roles) as { model: Model }).model : base)));
    case "latestBy": {
      // The latest row of a key is replaced as rows arrive, and folds every revision unless a filter held them to an instant.
      const picked = (without(m, "appendOnly") as { model: Model }).model;
      const fold = (claim: Claim): Claim => (claim.role !== "knownAt" || m.bounded ? claim : { ...claim, say: (n) => ({ column: n[0], collapsed: true }) });
      return { model: { ...picked, claims: picked.claims.map(fold) } };
    }
    case "pipe": return expected(m, step.inner, kinds, right, base);
    case "withRoles": return declared(m, step.roles);
  }
}
function chain(m: Model, steps: readonly Step[], kinds: ReadonlyMap<string, string>, right: Model, base: Model): Outcome {
  let at: Outcome = { model: m };
  for (const step of steps) if ("model" in at) at = expected(at.model, step, kinds, right, base);
  return at;
}

// ---- holding a frame to a model --------------------------------------------------------------------

/** Roles as the contracts hold them, from claims: the lists by column, everything else as it is said. */
function rolesOf(claims: readonly Claim[]): { roles: Record<string, unknown>; inferred: string[] } {
  const roles: Record<string, unknown> = {};
  for (const claim of claims) {
    if (claim.role === "measures" || claim.role === "dimensions") ((roles[claim.role] ??= []) as unknown[]).push(claim.say(claim.names));
    else roles[claim.role] = claim.say(claim.names);
  }
  for (const key of ["measures", "dimensions"]) if (roles[key]) (roles[key] as [string, unknown][]).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const keys = [...new Set(claims.map((claim) => claim.role))];
  // A role is listed as inferred when all of it is: a list, when every column of it is.
  return { roles, inferred: keys.filter((key) => claims.filter((claim) => claim.role === key).every((claim) => claim.inferred)).sort() };
}

const byColumn = (roles: Roles): Record<string, unknown> => {
  const out: Record<string, unknown> = { ...roles };
  for (const key of ["measures", "dimensions"] as const) if (roles[key]) out[key] = [...roles[key]!].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return out;
};

/** Why what a frame says of its roles is not what the model says, or nothing. */
export function differs(actual: FrameRoles, model: Model): string | undefined {
  const want = rolesOf(model.claims);
  const got = JSON.stringify(canon(byColumn(actual.roles)));
  if (got !== JSON.stringify(canon(want.roles))) return `the roles are ${got}, and spec §8.1 gives ${JSON.stringify(canon(want.roles))}`;
  if (JSON.stringify([...actual.inferred].sort()) !== JSON.stringify(want.inferred)) return `inferred is ${JSON.stringify([...actual.inferred].sort())}, and ${JSON.stringify(want.inferred)} rest on inference alone`;
  // Every role that was not kept is reported once, at the verb that could not keep it; nothing that was kept is.
  const line = (role: string, column: string | undefined, verb: number): string => `${role}${column === undefined ? "" : ` of ${column}`} at verb ${verb}`;
  const reported = actual.dropped.map((drop: RoleDrop) => line(drop.role, drop.column, drop.verb));
  const lost = model.dropped.map(([role, column, verb]) => line(role, column, verb));
  // Of a role that names several columns, which one went is the implementation's to say: the role and the verb are held.
  const loose = (text: string): string => text.replace(/^(entityKeys|validInterval) of \S+/, "$1");
  if (JSON.stringify(reported.map(loose).sort()) !== JSON.stringify(lost.map(loose).sort())) return `dropped is [${reported.join("; ")}], and what was lost is [${lost.join("; ")}]`;
  const silent = actual.dropped.find((drop) => typeof drop.reason !== "string" || !drop.reason.length);
  return silent ? `the drop of ${silent.role} gives no reason` : undefined;
}

// ---- drawing a case --------------------------------------------------------------------------------

const length = (ns: number): FixedDuration => ({ kind: "fixed", ns: String(ns) });

/** Roles for a table with these columns, as a catalog holds them: some inferred, some annotated, and coherent. */
export function drawRoles(next: () => number, columns: Columns, plenty = 1): TableRoles {
  const chance = (p: number): boolean => next() < p * plenty;
  const pick = <T>(from: readonly T[]): T => from[Math.floor(next() * from.length)]!;
  const of = (kind: string): string[] => columns.filter(([, type]) => kindOf(type) === kind).map(([name]) => name);
  const [strings, times, numbers] = [of("string"), of("time"), of("number").filter((name) => name !== "seq")];
  const inferred: Record<string, unknown> = {};
  const annotated: Record<string, unknown> = {};
  const put = (key: string, held: unknown, mayInfer = false): void => void ((mayInfer && next() < 0.4 ? inferred : annotated)[key] = held);
  if (chance(0.7)) {
    put("eventTime", pick(times), true);
    if (chance(0.4)) put("tieBreakSeq", "seq");
    if (chance(0.2)) put("assumedLag", length(60e9));
    if (chance(0.3)) put("lateness", length(3600e9));
    if (chance(0.4)) put("uniqueOrder", true);
  }
  if (chance(0.6)) put("entityKeys", [...new Set([pick(strings), pick(strings)])].slice(0, next() < 0.5 ? 1 : 2), true);
  if (chance(0.25)) {
    const start = pick(times);
    put("validInterval", [start, pick(times.filter((time) => time !== start))]);
  }
  if (chance(0.45)) put("knownAt", next() < 0.1 ? { column: pick(times), collapsed: true } : { column: pick(times) });
  if (chance(0.3)) put("appendOnly", true);
  const measures: { inferred: [string, Measure][]; annotated: [string, Measure][] } = { inferred: [], annotated: [] };
  for (const column of numbers) {
    const roll = next();
    if (roll > 0.75 * plenty) continue;
    const others = numbers.filter((name) => name !== column);
    if (roll < 0.12 && others.length > 1) measures.annotated.push([column, { kind: "ratio", numerator: others[0]!, denominator: pick(others.slice(1)) }]);
    else if (roll < 0.26) measures.annotated.push([column, { kind: "snapshot", entityKey: next() < 0.6 ? [pick(strings)] : strings.slice(0, 2) }]);
    else measures[next() < 0.3 ? "inferred" : "annotated"].push([column, { kind: "additive", ...(next() < 0.7 ? { unit: pick(["shares", "usd"]) } : {}), ...(next() < 0.15 ? { currency: "USD" } : {}) }]);
  }
  const dimensions: { inferred: [string, Dimension][]; annotated: [string, Dimension][] } = { inferred: [], annotated: [] };
  for (const column of strings) {
    if (!chance(0.5)) continue;
    const where = next() < 0.5 ? "inferred" : "annotated";
    dimensions[where].push([column, next() < 0.3 ? { values: ["a", "b"] } : {}]);
    // An annotation that takes an inferred dimension away.
    if (where === "inferred" && next() < 0.15) dimensions.annotated.push([column, { enabled: false }]);
  }
  for (const [key, lists] of [["measures", measures], ["dimensions", dimensions]] as const) {
    if (lists.inferred.length) inferred[key] = lists.inferred;
    if (lists.annotated.length) annotated[key] = lists.annotated;
  }
  return { inferred: inferred as Roles, annotated: annotated as Roles };
}

/** The rows of spec/data/verbs.json a step of this file exercises, by the verb a step is. */
export const ROW_OF: Readonly<Record<Step["verb"], string>> = {
  filter: "filter", select: "select", selectAs: "select", assign: "assign", drop: "drop", rename: "rename", sortBy: "sortBy", limit: "limit", distinct: "distinct",
  nanToNull: "nanToNull", untyped: "untyped", typed: "typed", cached: "cached", bind: "bind", last: "last", distinctValues: "distinctValues", valueCounts: "valueCounts",
  groupBy: "groupBy().agg()", agg: "agg", join: "join", asofJoin: "asofJoin", union: "union", latestBy: "latestBy", pipe: "pipe(fn)", withRoles: "withRoles", expect: "expect",
};

/**
 * One step for a frame with these columns: `kinds` gives each column's kind, and `model` what the oracle knows of the
 * frame. `prefer` is a verb to draw where the frame can take it: what a filter does to `knownAt` shows only in the
 * `latestBy` after it.
 */
export function drawStep(next: () => number, kinds: ReadonlyMap<string, string>, model: Model, fresh: () => string, inner = false, prefer?: Step["verb"]): Step {
  const pick = <T>(from: readonly T[]): T => from[Math.floor(next() * from.length)]!;
  const names = [...kinds.keys()];
  const of = (kind: string): string[] => names.filter((name) => kinds.get(name) === kind);
  const [times, numbers, floats] = [of("time"), [...of("int"), ...of("float")], of("float")];
  const some = (from: readonly string[], most: number): string[] => [...new Set(Array.from({ length: 1 + Math.floor(next() * most) }, () => pick(from)))];
  /** A column a role names, half the time where there is one: what a verb does to roles shows on the columns that have them. */
  const roled = model.claims.flatMap((claim) => claim.names).filter((name) => kinds.has(name));
  const column = (from: readonly string[] = names): string => {
    const both = roled.filter((name) => from.includes(name));
    return both.length && next() < 0.6 ? pick(both) : pick(from);
  };
  const value = (name: string): Value => {
    const roll = next();
    const two = (): readonly [string, string] => [column(numbers), column(numbers)];
    if (roll < 0.4 || !numbers.length) return { c: next() < 0.5 && names.includes(name) ? name : column() };
    if (roll < 0.62) return { sum: two() };
    if (roll < 0.75) return { diff: two() };
    if (roll < 0.85 && floats.length) return { nan: names.includes(name) && floats.includes(name) ? name : pick(floats) };
    return { twice: column(numbers) };
  };
  const reductions = (): Reduction[] =>
    Array.from({ length: 1 + Math.floor(next() * 3) }, (): Reduction => {
      const roll = next();
      const name = fresh();
      const extra = { ...(next() < 0.15 ? { where: true as const } : {}), ...(next() < 0.1 ? { distinct: true as const } : {}) };
      if (roll < 0.1 || !numbers.length) return { name, kernel: "count", of: { c: column() } };
      if (roll < 0.25 && times.length) return { name, kernel: next() < 0.75 ? "max" : "min", of: { c: column(times) }, ...(next() < 0.1 ? { where: true as const } : {}) };
      if (roll < 0.33) return { name, kernel: "sum", of: { sum: [column(numbers), column(numbers)] }, ...extra };
      if (roll < 0.4 && numbers.length > 1) return { name, kernel: "wavg", of: { c: column(numbers) }, weight: column(numbers) };
      return { name, kernel: pick(["sum", "sum", "sum", "mean", "mean", "first", "last", "min", "max", "quantile", "std", "ewm"] as const), of: { c: column(numbers) }, ...extra };
    });
  const verbs: Step["verb"][] = ["filter", "select", "selectAs", "assign", "drop", "rename", "sortBy", "limit", "distinct", "nanToNull", "untyped", "typed", "cached", "bind", "distinctValues", "valueCounts", "groupBy", "groupBy", "agg", "latestBy", "withRoles", "expect", "union"];
  if (times.length) verbs.push("last");
  // Where there is a `knownAt`, more filters: one may hold it.
  if (model.claims.some((claim) => claim.role === "knownAt")) verbs.push("filter", "filter");
  if (!inner) verbs.push("pipe");
  // A join needs its keys on both sides, and names of the result that do not collide.
  if (["sym", "ts"].every((name) => kinds.has(name)) && !names.some((name) => /_q$|^(bid|size|src)$/.test(name))) verbs.push("join", "join", "asofJoin");
  const verb = prefer && verbs.includes(prefer) ? prefer : pick(verbs);
  const known = model.claims.find((claim) => claim.role === "knownAt")?.names[0];
  switch (verb) {
    // The `knownAt` column often, where there is one: a filter holds it to an instant, or does not.
    case "filter": return { verb, on: known !== undefined && kinds.has(known) && next() < 0.4 ? known : column(), hold: pick(HOLDS) };
    case "select": return { verb, names: some(names, Math.min(names.length, 5)).map((name) => (next() < 0.5 ? column() : name)).filter((name, i, all) => all.indexOf(name) === i) };
    case "selectAs": {
      const out = new Map<string, Value>();
      for (let i = 1 + Math.floor(next() * 4); i > 0; i--) {
        const name = next() < 0.5 ? column() : fresh();
        out.set(name, value(name));
      }
      return { verb, exprs: [...out] };
    }
    case "assign": {
      const out = new Map<string, Value>();
      for (let i = 1 + Math.floor(next() * 3); i > 0; i--) {
        const name = next() < 0.65 ? column() : fresh();
        out.set(name, value(name));
      }
      return { verb, exprs: [...out] };
    }
    case "drop": return names.length > 1 ? { verb, names: some(names, 2).map((name) => (next() < 0.6 ? column() : name)).filter((name, i, all) => all.indexOf(name) === i).slice(0, names.length - 1) } : { verb: "distinct" };
    case "rename": {
      const from = some(names, 2).map((name) => (next() < 0.7 ? column() : name)).filter((name, i, all) => all.indexOf(name) === i);
      return { verb, pairs: from.map((name) => [name, fresh()] as const) };
    }
    case "sortBy": return { verb, by: column() };
    case "last": return model.claims.some((claim) => claim.role === "eventTime") && next() < 0.6 ? { verb } : { verb, on: column(times) };
    case "distinctValues": return { verb, column: column(), dropNull: next() < 0.3 };
    case "valueCounts": return { verb, column: column() };
    case "groupBy": return { verb, keys: some(names, 3).map((name) => (next() < 0.6 ? column() : name)).filter((name, i, all) => all.indexOf(name) === i), measures: reductions() };
    case "agg": return { verb, measures: reductions() };
    case "join": return { verb, how: pick(["inner", "left", "semi", "anti"] as const), expect: pick(["1:1", "m:1", "1:m", "m:m"] as const), on: next() < 0.5 ? ["sym"] : ["sym", "ts"], suffix: "_q" };
    case "asofJoin": return { verb, how: pick(["left", "inner"] as const), on: ["sym"], suffix: "_q" };
    // The other inputs: the table as it is, the table with its revisions folded, and the table with roles of its own.
    case "union": return { verb, others: Array.from({ length: 1 + Math.floor(next() * 2) }, () => (next() < 0.25 ? {} : known !== undefined && next() < 0.3 ? { knownAt: { column: known, collapsed: true as const } } : drawDeclared(next, kinds, model, 0.5))) };
    case "latestBy": return { verb, key: some(names, 2), orderBy: some(names, 2) };
    case "pipe": return { verb, inner: drawStep(next, kinds, model, fresh, true, prefer) };
    case "withRoles": return { verb, roles: drawDeclared(next, kinds, model, 1) };
    case "expect": return { verb, column: pick(names) };
    default: return { verb };
  }
}

/** Roles a `withRoles` may declare on a frame: over its columns, and coherent with what the frame has, so that the verb takes them. */
function drawDeclared(next: () => number, kinds: ReadonlyMap<string, string>, model: Model, plenty: number): Roles {
  const pick = <T>(from: readonly T[]): T => from[Math.floor(next() * from.length)]!;
  const names = [...kinds.keys()];
  const of = (kind: string): string[] => names.filter((name) => kinds.get(name) === kind);
  const [strings, times, numbers] = [of("string"), of("time"), [...of("int"), ...of("float")]];
  const roles: Record<string, unknown> = {};
  const chance = (p: number): boolean => next() < p * plenty;
  const hasTime = model.claims.some((claim) => claim.role === "eventTime");
  if (times.length && chance(0.45)) roles["eventTime"] = pick(times);
  const timed = roles["eventTime"] !== undefined || hasTime;
  if (timed && numbers.length && chance(0.25)) roles["tieBreakSeq"] = pick(numbers);
  if (timed && chance(0.2)) roles["uniqueOrder"] = next() < 0.85;
  if (timed && chance(0.15)) roles["lateness"] = length(60e9);
  if (timed && chance(0.1)) roles["assumedLag"] = length(1e9);
  if (strings.length && chance(0.35)) roles["entityKeys"] = [...new Set([pick(strings), pick(strings)])];
  if (times.length && chance(0.3)) roles["knownAt"] = next() < 0.15 ? { column: pick(times), collapsed: true } : { column: pick(times) };
  if (times.length > 1 && chance(0.15)) roles["validInterval"] = [times[0], times[1]];
  if (chance(0.2)) roles["appendOnly"] = next() < 0.8;
  if (numbers.length && chance(0.4)) {
    const column = pick(numbers);
    const others = numbers.filter((name) => name !== column);
    const roll = next();
    roles["measures"] = [[column, roll < 0.2 && others.length > 1 ? { kind: "ratio", numerator: others[0], denominator: others[1] } : roll < 0.4 && strings.length ? { kind: "snapshot", entityKey: [pick(strings)] } : { kind: "additive", ...(next() < 0.6 ? { unit: pick(["shares", "usd"]) } : {}) }]];
  }
  if (strings.length && chance(0.35)) roles["dimensions"] = [[pick(strings), next() < 0.25 ? { enabled: false } : next() < 0.3 ? { values: ["a", "b"] } : {}]];
  // A role the frame has by inference, said again as it is: the same role, and annotated from here on.
  const inferred = model.claims.filter((claim) => claim.inferred && claim.names.every((name) => kinds.has(name)));
  if (inferred.length && chance(0.25)) {
    const claim = pick(inferred);
    roles[claim.role] = claim.role === "measures" || claim.role === "dimensions" ? [claim.say(claim.names)] : claim.say(claim.names);
  }
  // `withRoles` takes at least one role.
  if (!Object.keys(roles).length) roles["appendOnly"] = true;
  return roles as Roles;
}

const HOLDS: readonly Hold[] = ["le", "lt", "eq", "turned", "and", "param", "ge", "optional", "or", "column", "not"];

/**
 * A chain whose verbs only show together, which a draw of one verb at a time meets too rarely: a filter on the `knownAt`
 * column, another filter or none, and then the pick of the latest row; and an inferred role said again, then a union
 * with the table as it was, where the role is annotated in one input and inferred in the other.
 */
function scripted(next: () => number, trades: TableRoles): Case["steps"] | undefined {
  const pick = <T>(from: readonly T[]): T => from[Math.floor(next() * from.length)]!;
  const roll = next();
  const known = (trades.annotated.knownAt ?? trades.inferred.knownAt)?.column;
  if (roll < 0.07 && known !== undefined) {
    const between: Step[] = next() < 0.5 ? [{ verb: "filter", on: next() < 0.5 ? known : pick(["qty", "sym", "ts"]), hold: pick(HOLDS) }] : [];
    return [{ verb: "filter", on: known, hold: pick(HOLDS) }, ...between, { verb: "latestBy", key: ["sym"], orderBy: ["seq"] }];
  }
  const inferred = (["eventTime", "entityKeys"] as const).filter((key) => trades.inferred[key] !== undefined && trades.annotated[key] === undefined);
  if (roll < 0.11 && inferred.length) {
    const key = pick(inferred);
    return [{ verb: "withRoles", roles: { [key]: trades.inferred[key] } }, { verb: "union", others: next() < 0.5 ? [{}] : [{}, {}] }];
  }
  return undefined;
}

/** A case: roles for the two tables, and a chain of one to four steps the builders take. */
export function drawCase(next: () => number): Case {
  const trades = drawRoles(next, TRADES);
  const quotes = drawRoles(next, QUOTES, 0.8);
  const script = scripted(next, trades);
  if (script) return { trades, quotes, steps: script };
  const tables = tablesOf({ trades, quotes });
  let frame = tables.trades;
  let model = scanned(trades);
  const right = scanned(quotes);
  const steps: Step[] = [];
  let made = 0;
  const fresh = (): string => `n${++made}`;
  // After a filter on the `knownAt` column, the pick of the latest row that shows what the filter held: at once, or a step later.
  let pending = 0;
  for (let wanted = 1 + Math.floor(next() * 4), tries = 0; steps.length < wanted && tries < 50; tries++) {
    const kinds = new Map(frame.cols.map((col) => [col.name, col.rt.kind]));
    const hint = next();
    const step = drawStep(next, kinds, model, fresh, false, pending > 0 ? (hint < 0.5 ? "latestBy" : hint < 0.75 ? "filter" : undefined) : undefined);
    const want = expected(model, step, kinds, right, scanned(trades));
    let after: Fr;
    try {
      after = apply(frame, step, tables.quotes, tables.trades);
    } catch (error) {
      // A step the builders do not take is drawn again, but for the one refusal this is about: that one ends the case.
      if (!(error instanceof ChdfError)) throw error;
      if (error.code !== "E-ROLE") continue;
      steps.push(step);
      break;
    }
    steps.push(step);
    if (!("model" in want)) break;
    const known = model.claims.find((claim) => claim.role === "knownAt")?.names[0];
    pending = step.verb === "filter" && step.on === known ? 2 : pending - 1;
    frame = after;
    model = want.model;
  }
  return { trades, quotes, steps };
}

/**
 * Why a case does not hold, or nothing: after each step, what the frame says of its roles is what the oracle says, and
 * `E-ROLE` falls where it says. `observe` is told of each step that held: the roles before it, and after it where it built.
 */
export function violates(c: Case, observe?: (step: Step, before: FrameRoles, after: FrameRoles | undefined) => void): string | undefined {
  const tables = tablesOf(c);
  const right = scanned(c.quotes);
  const base = scanned(c.trades);
  let frame = tables.trades;
  let model = base;
  const scan = differs(frame.roles(), model);
  if (scan) return `the table: ${scan}`;
  for (const [i, step] of c.steps.entries()) {
    const want = expected(model, step, new Map(frame.cols.map((col) => [col.name, col.rt.kind])), right, base);
    let after: Fr | undefined;
    let code: string | undefined;
    try {
      after = apply(frame, step, tables.quotes, tables.trades);
    } catch (error) {
      if (!(error instanceof ChdfError)) throw error;
      code = error.code;
    }
    const what = `step ${i + 1}, ${step.verb}`;
    if (!("model" in want)) {
      if (code !== want.error) return `${what}: ${code ?? "no error"}, where ${want.error} belongs`;
      observe?.(step, frame.roles(), undefined);
      return undefined;
    }
    // A step the builders refuse for a reason of their own is not a case: a shrunk case may name a column that is gone.
    if (!after) return code === "E-ROLE" ? `${what}: E-ROLE, and no measure is aggregated against its kind` : undefined;
    const wrong = differs(after.roles(), want.model);
    if (wrong) return `${what}: ${wrong}`;
    observe?.(step, frame.roles(), after.roles());
    frame = after;
    model = want.model;
  }
  return undefined;
}

/** Smaller cases: a step fewer, a role fewer. */
export function* smaller(c: Case): Generator<Case> {
  for (let i = c.steps.length - 1; i >= 0; i--) yield { ...c, steps: c.steps.filter((_, at) => at !== i) };
  for (const side of ["trades", "quotes"] as const) {
    for (const standing of ["inferred", "annotated"] as const) {
      const roles = c[side][standing] as Record<string, unknown>;
      for (const key of Object.keys(roles)) {
        const rest = { ...roles };
        delete rest[key];
        yield { ...c, [side]: { ...c[side], [standing]: rest } };
        const list = roles[key];
        if ((key === "measures" || key === "dimensions") && Array.isArray(list) && list.length > 1) for (let i = 0; i < list.length; i++) yield { ...c, [side]: { ...c[side], [standing]: { ...roles, [key]: list.filter((_, at) => at !== i) } } };
      }
    }
  }
}

/** The least case that still fails, by steps and roles taken away one at a time. A case the catalog refuses is not one. */
export function shrink(start: Case, fails: (c: Case) => boolean, budget = 300): Case {
  let least = start;
  for (let moved = true; moved && budget > 0; ) {
    moved = false;
    for (const candidate of smaller(least)) {
      if (budget-- <= 0) break;
      let failing = false;
      try {
        failing = fails(candidate);
      } catch {
        // Roles that do not hold together, or a step with nothing to stand on.
      }
      if (failing) {
        least = candidate;
        moved = true;
        break;
      }
    }
  }
  return least;
}
