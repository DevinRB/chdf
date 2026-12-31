// The oracle of L12, and what draws its cases (spec §8.1, decisions/0047).
//
// What a verb does to roles is written twice: in src/roles.ts, by plan node, and here, by verb, from the rules of spec
// §8.1 as decisions/0047 made them applicable. The two share no code. Here a set of roles is a list of claims, each
// with the columns it names; a verb says where each column goes, and a claim is kept exactly where every column it
// names went somewhere. test/roles.test.ts holds `frame.roles()` to this for every row of spec/data/verbs.json.
//
// A case is data: the roles of two tables, and a chain of steps over the first. So a case that fails can be shrunk and
// printed, and the same case always builds the same frame.

import type { CatalogSnapshot, Dimension, Duration, FixedDuration, FrameRoles, Measure, RoleDrop, Roles, TableRoles } from "../spec/contracts.ts";
import { ChdfError } from "../src/errors.ts";
import { count, desc, fn, lit, param, sql, t } from "../src/index.ts";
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
  ["tags", "Array(String)"],
];
/** What a join reads beside the trades: it shares `sym`, `ts`, `t2`, `seq` and `px` with them. */
export const QUOTES: Columns = [
  ["sym", "LowCardinality(String)"], ["ts", "DateTime64(3, 'UTC')"], ["t2", "DateTime64(3, 'UTC')"], ["seq", "UInt64"],
  ["px", "Float64"], ["bid", "Float64"], ["size", "UInt32"], ["src", "String"],
];
const kindOf = (type: string): "string" | "time" | "number" | "array" => (type.startsWith("Array(") ? "array" : type.includes("String") ? "string" : type.includes("DateTime") ? "time" : "number");

/** The snapshot of the two tables with the roles given. */
export function snapshot(trades: TableRoles, quotes: TableRoles): CatalogSnapshot {
  // With the one server function the cases call, so that `fn.*` is held to a list (§5.5).
  return { ...snapshotOf([{ ...table("m", "trades", TRADES), roles: trades }, { ...table("m", "quotes", QUOTES), roles: quotes }]), functions: { scalar: ["identity"], aggregate: [], combinators: [] } as never };
}

// ---- a case, as data -----------------------------------------------------------------------------

/**
 * A value in a projection: a column as it is, a sum or a difference of two, a float with NaN made NULL, or something of no role:
 * twice a number, or a column through a server function or a sql fragment, with its type stated (spec §5.5, verbs.json `fn.*`, `sql`).
 */
export type Value = { readonly c: string } | { readonly sum: readonly [string, string] } | { readonly diff: readonly [string, string] } | { readonly nan: string } | { readonly twice: string } | { readonly fn: string } | { readonly raw: string };
export interface Reduction {
  readonly name: string;
  readonly kernel: "sum" | "mean" | "first" | "last" | "argMax" | "argMin" | "min" | "max" | "count" | "quantile" | "std" | "wavg" | "ewm";
  readonly of: Value;
  readonly by?: string;
  readonly weight?: string;
  /** The weight with NaN made NULL: the column still, to every role. */
  readonly weightNan?: true;
  readonly where?: true;
  readonly distinct?: true;
}
/** How a filter holds a column: the forms that bound it from above by what no row decides, and those that do not. */
export type Hold = "le" | "lt" | "eq" | "turned" | "same" | "and" | "param" | "ge" | "optional" | "or" | "column" | "not";
export const BOUNDING: readonly Hold[] = ["le", "lt", "eq", "turned", "same", "and", "param"];

export type BucketStep = "5m" | "1h" | "1d" | "1mo";
const STEP_DURATION: Readonly<Record<BucketStep, Duration>> = {
  "5m": { kind: "fixed", ns: "300000000000" },
  "1h": { kind: "fixed", ns: "3600000000000" },
  "1d": { kind: "fixed", ns: "86400000000000" },
  "1mo": { kind: "calendar", months: 1 },
};

export type Step =
  | { readonly verb: "filter" | "qualify"; readonly on: string; readonly hold: Hold }
  | { readonly verb: "select" | "selectMatching"; readonly names: readonly string[] }
  | { readonly verb: "selectAs" | "assign"; readonly exprs: readonly (readonly [string, Value])[] }
  | { readonly verb: "assignEach"; readonly names: readonly string[]; readonly op: "same" | "nan" | "twice" }
  | { readonly verb: "fillNull"; readonly column: string }
  | { readonly verb: "dropNull"; readonly names: readonly string[] }
  | { readonly verb: "cast"; readonly column: string }
  | { readonly verb: "explode"; readonly column: string; readonly as?: string; readonly outer?: boolean }
  | { readonly verb: "unpivot"; readonly columns: readonly string[]; readonly nameAs: string; readonly valueAs: string }
  | { readonly verb: "drop" | "dropMatching"; readonly names: readonly string[] }
  | { readonly verb: "rename" | "renameWith"; readonly pairs: readonly (readonly [string, string])[] }
  | { readonly verb: "sortBy"; readonly by: string; readonly desc?: boolean }
  | { readonly verb: "after"; readonly by: string; readonly desc?: boolean }
  | { readonly verb: "final" | "sample" | "limit" | "distinct" | "nanToNull" | "tap" | "untyped" | "typed" | "cached" | "bind" }
  | { readonly verb: "limitBy" | "dedup"; readonly by: readonly string[] }
  | { readonly verb: "topN"; readonly orderBy: string; readonly by?: readonly string[]; readonly ties: boolean }
  | { readonly verb: "last"; readonly on?: string }
  | { readonly verb: "distinctValues"; readonly column: string; readonly dropNull: boolean }
  | { readonly verb: "valueCounts"; readonly column: string }
  | { readonly verb: "countBy"; readonly keys: readonly string[]; readonly as: string; readonly sort: boolean; readonly dropNull: boolean }
  | { readonly verb: "groupBy"; readonly keys: readonly string[]; readonly measures: readonly Reduction[] }
  | { readonly verb: "agg"; readonly measures: readonly Reduction[] }
  | { readonly verb: "withTotals" | "withRollup" | "withCube"; readonly keys: readonly string[]; readonly measures: readonly Reduction[] }
  | { readonly verb: "pivot"; readonly by: readonly string[]; readonly on: string; readonly values: readonly (string | number)[]; readonly measure: Reduction; readonly total?: string }
  | { readonly verb: "resample"; readonly on?: string; readonly every: BucketStep; readonly label: "left" | "right"; readonly by: readonly string[]; readonly measures: readonly Reduction[] }
  | { readonly verb: "join"; readonly how: "inner" | "left" | "full" | "semi" | "anti"; readonly expect: "1:1" | "m:1" | "1:m" | "m:m"; readonly on: readonly string[]; readonly suffix: string; readonly knownAt?: true; readonly recordedAt?: true }
  | { readonly verb: "asofJoin"; readonly how: "left" | "inner"; readonly on: readonly string[]; readonly suffix: string; readonly time?: readonly [string, string]; readonly direction?: "backward" | "forward"; readonly recordedAt?: readonly [string, string] }
  | { readonly verb: "union" | "unionByName"; readonly others: readonly Roles[] }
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

/** What a server function or a fragment gives, stated to be the type of the column it was given. */
const stated = (made: any, like: any): any => made.as({ rt: like.rt, text: like.rt.nullable ? `Nullable(${like.rt.text})` : like.rt.text });
const value = (r: Row, v: Value): any =>
  "c" in v ? r[v.c] : "sum" in v ? r[v.sum[0]].add(r[v.sum[1]]) : "diff" in v ? r[v.diff[0]].sub(r[v.diff[1]]) : "nan" in v ? r[v.nan].nanToNull()
  : "fn" in v ? stated(fn.identity!(r[v.fn]), r[v.fn]) : "raw" in v ? stated(sql`${r[v.raw]}`, r[v.raw]) : r[v.twice].mul(2);
const record = (r: Row, exprs: readonly (readonly [string, Value])[]): Row => Object.fromEntries(exprs.map(([name, v]) => [name, value(r, v)]));
function reduction(r: Row, m: Reduction): any {
  const of = value(r, m.of);
  let made = m.kernel === "count" ? count() : m.kernel === "quantile" ? of.quantile(0.5) : m.kernel === "wavg" ? of.wavg(m.weightNan ? r[m.weight!].nanToNull() : r[m.weight!]) : m.kernel === "ewm" ? of.ewm({ halflife: "1h" }) : m.kernel === "argMax" || m.kernel === "argMin" ? of[m.kernel](r[m.by!]) : of[m.kernel]();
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
    case "same": return (lit as any)(bound, type).eq(column);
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
    case "qualify": return f.qualify((r: Row) => criterion(r, step.on, step.hold));
    case "select": return f.select(...step.names);
    case "selectMatching": return f.selectMatching((col: string) => step.names.includes(col));
    case "selectAs": return f.select((r: Row) => record(r, step.exprs));
    case "assign": return f.assign((r: Row) => record(r, step.exprs));
    case "assignEach": return f.assignEach(step.names, (c: any) => (step.op === "same" ? c : step.op === "nan" ? c.nanToNull() : c.mul(2)));
    case "fillNull": {
      const [bound] = BOUND[f.c[step.column].rt.kind as string] ?? [5];
      return f.fillNull({ [step.column]: bound });
    }
    case "dropNull": return f.dropNull(...step.names);
    case "cast": return f.cast({ [step.column]: t.String });
    case "explode": return f.explode(step.column, { ...(step.as ? { as: step.as } : {}), ...(step.outer ? { outer: true } : {}) });
    case "unpivot": return f.unpivot({ columns: step.columns, nameAs: step.nameAs, valueAs: step.valueAs });
    case "drop": return f.drop(...step.names);
    case "dropMatching": return f.dropMatching((col: string) => step.names.includes(col));
    case "rename": return f.rename(Object.fromEntries(step.pairs));
    case "renameWith": return f.renameWith((col: string) => step.pairs.find(([from]) => from === col)?.[1] ?? col);
    case "sortBy": return f.sortBy(step.desc ? desc(step.by) : step.by);
    case "after": {
      const [bound] = BOUND[f.c[step.by].rt.kind as string] ?? [5];
      return f.after({ [step.by]: bound });
    }
    case "final": return f.final();
    case "sample": return f.sample(0.5);
    case "limit": return f.limit(3);
    case "limitBy": return f.limitBy(2, { by: step.by });
    case "dedup": return f.dedup(step.by);
    case "topN": return f.topN(2, step.orderBy, { ...(step.by ? { by: step.by } : {}), ...(step.ties ? { ties: true } : {}) });
    case "distinct": return f.distinct();
    case "nanToNull": return f.nanToNull();
    case "tap": return f.tap(() => {});
    case "untyped": return f.untyped();
    case "typed": return f.typed();
    case "cached": return f.cached("1m");
    case "bind": return f.bind({});
    case "last": return step.on === undefined ? f.last("1h") : f.last("1h", { on: step.on });
    case "distinctValues": return f.distinctValues(step.column, { dropNull: step.dropNull });
    case "valueCounts": return f.valueCounts(step.column);
    case "countBy": return f.countBy(...step.keys, { as: step.as, sort: step.sort, dropNull: step.dropNull });
    case "groupBy": return f.groupBy(step.keys).agg((r: Row) => Object.fromEntries(step.measures.map((m) => [m.name, reduction(r, m)])));
    case "agg": return f.agg((r: Row) => Object.fromEntries(step.measures.map((m) => [m.name, reduction(r, m)])));
    case "withTotals": return f.groupBy(step.keys).withTotals().agg((r: Row) => Object.fromEntries(step.measures.map((m) => [m.name, reduction(r, m)])));
    case "withRollup": return f.groupBy(step.keys).withRollup().agg((r: Row) => Object.fromEntries(step.measures.map((m) => [m.name, reduction(r, m)])));
    case "withCube": return f.groupBy(step.keys).withCube().agg((r: Row) => Object.fromEntries(step.measures.map((m) => [m.name, reduction(r, m)])));
    case "pivot": return f.pivot({ ...(step.by.length ? { by: step.by } : {}), on: step.on, values: step.values, agg: (r: Row) => reduction(r, step.measure), ...(step.total !== undefined ? { total: step.total } : {}) });
    case "resample": return f.resample(step.every, { ...(step.on !== undefined ? { on: step.on } : {}), ...(step.by.length ? { by: step.by } : {}), tz: "UTC", label: step.label }).agg((r: Row) => Object.fromEntries(step.measures.map((m) => [m.name, reduction(r, m)])));
    case "join": return f.join(quotes, { on: step.on, how: step.how, expect: step.expect, suffix: step.suffix, ...(step.knownAt ? { knownAt: "later" as const } : {}), ...(step.recordedAt ? { recordedAt: "later" as const } : {}) });
    case "asofJoin": return f.asofJoin(quotes, { on: step.on, time: step.time ?? ["ts", "ts"], ...(step.direction ? { direction: step.direction } : {}), ...(step.recordedAt ? { recordedAt: step.recordedAt } : {}), how: step.how, tieBreak: "unique", suffix: step.suffix });
    // The other inputs are the first table again, with the columns this frame has, and roles of their own.
    case "union": return f.union(...step.others.map((roles) => (Object.keys(roles).length ? (base as any).withRoles(roles) : base)));
    case "unionByName": return f.unionByName(...step.others.map((roles) => (Object.keys(roles).length ? (base as any).withRoles(roles) : base)));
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
  /** It rests on inference alone. */
  readonly inferred: boolean;
}

/** What the oracle knows of a frame. */
export interface Model {
  readonly claims: readonly Claim[];
  /** A filter holds the `knownAt` column to an instant. */
  readonly bounded: boolean;
  /** A pick of the latest row folded revisions that nothing held to an instant: whatever `knownAt` the frame has is `collapsed`. */
  readonly folded: boolean;
  /** A filter holds the `recordedAt` column to an instant. */
  readonly boundedRecorded: boolean;
  /** A pick of the latest row folded revisions along `recordedAt` without an upper bound on it. */
  readonly foldedRecorded: boolean;
  /** Columns upper-bounded by upstream filters. */
  readonly boundedCols: ReadonlySet<string>;
  /** Where the frame is on its chain, the scan being 0. */
  readonly verb: number;
  /** Every drop so far: the role, its column, the verb. */
  readonly dropped: readonly (readonly [Key, string | undefined, number])[];
  /** The frame's node is an `expect`: one more law is that node again, and no verb more (spec §3.1 rule 4). */
  readonly expects?: boolean;
}

/** About the event time: each goes when it goes. */
const ABOUT_TIME: readonly Key[] = ["tieBreakSeq", "assumedLag", "lateness", "uniqueOrder"];
/** They say how rows arrive: what can change or remove a row of any event time as rows arrive keeps neither (spec §8.1). */
const ARRIVING: readonly Key[] = ["lateness", "appendOnly"];
/** They say that rows can be told apart: they go with the entity keys too, and where a row can be there twice (spec §8.1, §8.4). */
const TELL_APART: readonly Key[] = ["tieBreakSeq", "uniqueOrder", "uniqueKeys"];

function measureClaim(column: string, m: Measure, inferred: boolean): Claim {
  const beside = m.kind === "ratio" ? [m.numerator, m.denominator] : m.kind === "snapshot" ? [...m.entityKey] : [];
  const say = ([own, ...rest]: readonly string[]): unknown => [own, m.kind === "ratio" ? { ...m, numerator: rest[0], denominator: rest[1] } : m.kind === "snapshot" ? { ...m, entityKey: rest } : m];
  return { role: "measures", column, names: [column, ...beside], say, inferred };
}
const dimensionClaim = (column: string, d: Dimension, inferred: boolean): Claim => ({ role: "dimensions", column, names: [column], say: ([own]) => [own, d], inferred });
const measureIn = (claim: Claim): Measure | undefined => (claim.role === "measures" ? (claim.say(claim.names) as [string, Measure])[1] : undefined);

/** Whether a `knownAt`/`recordedAt` claim carries a bucket offset (`column + offset`, decision 0085). */
const hasOffset = (claim: Claim | undefined): boolean => claim !== undefined && "offset" in (claim.say(claim.names) as Record<string, unknown>);

/** The claims roles make, all resting on inference or none. Whether `knownAt` is folded is the frame's to say, not the claim's. */
function claimsOf(roles: Roles, inferred: boolean): Claim[] {
  const out: Claim[] = [];
  if (roles.entityKeys) out.push({ role: "entityKeys", names: roles.entityKeys, say: (n) => n, inferred });
  if (roles.eventTime !== undefined) out.push({ role: "eventTime", names: [roles.eventTime], say: ([n]) => n, inferred });
  if (roles.tieBreakSeq !== undefined) out.push({ role: "tieBreakSeq", names: [roles.tieBreakSeq], say: ([n]) => n, inferred });
  if (roles.validInterval) {
    if ("column" in roles.validInterval) {
      const { step, label } = roles.validInterval;
      out.push({ role: "validInterval", names: [roles.validInterval.column], say: ([n]) => ({ column: n, step, label }), inferred });
    } else {
      out.push({ role: "validInterval", names: roles.validInterval, say: (n) => n, inferred });
    }
  }
  if (roles.knownAt) {
    const offset = roles.knownAt.offset;
    out.push({ role: "knownAt", names: [roles.knownAt.column], say: ([n]) => (offset ? { column: n, offset } : { column: n }), inferred });
  }
  if (roles.recordedAt) {
    const offset = roles.recordedAt.offset;
    out.push({ role: "recordedAt", names: [roles.recordedAt.column], say: ([n]) => (offset ? { column: n, offset } : { column: n }), inferred });
  }
  for (const key of ["assumedLag", "lateness", "appendOnly", "uniqueOrder", "uniqueKeys"] as const) if (roles[key] !== undefined) out.push({ role: key, names: [], say: () => roles[key], inferred });
  for (const [column, m] of roles.measures ?? []) out.push(measureClaim(column, m, inferred));
  for (const [column, d] of roles.dimensions ?? []) out.push(dimensionClaim(column, d, inferred));
  return out;
}

const sameClaim = (a: Claim, b: Claim): boolean => a.role === b.role && a.column === b.column;
/** A flag that is false, and a dimension that is not enabled, is no claim. */
const inForce = (c: Claim): boolean => !(c.say(c.names) === false || (c.role === "dimensions" && (c.say(c.names) as [string, Dimension])[1].enabled === false));

/** `more` declared over `claims`: each replaces the claim of its role, a measure or a dimension that of its column. */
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
  const folded = [roles.inferred, roles.annotated].some((said) => said.knownAt?.collapsed === true);
  const foldedRecorded = [roles.inferred, roles.annotated].some((said) => said.recordedAt?.collapsed === true);
  return { claims: over(claimsOf(roles.inferred, true), claimsOf(roles.annotated, false)), bounded: false, folded, boundedRecorded: false, foldedRecorded, boundedCols: new Set(), verb: 0, dropped: [] };
}

/** What a step did, as the oracle expects it: the model after it, or the refusal. */
export type Outcome = { readonly model: Model } | { readonly error: "E-ROLE" | "E-TYPE" };

/**
 * The claims of `m` in a result where a column is named `to(column, claim)`, or is not there: kept where every column a
 * claim names is there, lost where one is not. Then what is about the event time is lost with it, and what tells rows
 * apart with the entity keys too, where there were any (spec §8.1).
 */
function through(m: Pick<Model, "claims">, to: (column: string, claim: Claim) => string | undefined): { kept: Claim[]; lost: Claim[] } {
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
  const has = (role: Key): boolean => kept.some((claim) => claim.role === role);
  const hadKeys = m.claims.some((claim) => claim.role === "entityKeys");
  for (const claim of [...kept]) {
    if (claim.role === "uniqueKeys") {
      if (!has("entityKeys")) {
        kept = kept.filter((one) => one !== claim);
        lost.push(was.get(claim) ?? claim);
      }
      continue;
    }
    if (!ABOUT_TIME.includes(claim.role)) continue;
    if (has("eventTime") && !(TELL_APART.includes(claim.role) && hadKeys && !has("entityKeys"))) continue;
    kept = kept.filter((one) => one !== claim);
    lost.push(was.get(claim) ?? claim);
  }
  return { kept, lost };
}

/** The model after a verb: one further along the chain, with what was lost there added to what was lost before. */
function next(
  m: Model,
  kept: readonly Claim[],
  lost: readonly Claim[],
  bounded = m.bounded,
  folded = m.folded,
  boundedRecorded = m.boundedRecorded,
  foldedRecorded = m.foldedRecorded,
  boundedCols: ReadonlySet<string> = m.boundedCols,
): Outcome {
  const verb = m.verb + 1;
  // The column of a claim that names one alone, or of a measure or a dimension, is reported. Which column of several went is the implementation's to say.
  const dropped = lost.map((claim) => [claim.role, claim.column ?? (claim.names.length === 1 ? claim.names[0] : undefined), verb] as const);
  const knownClaim = kept.find((claim) => claim.role === "knownAt");
  const recClaim = kept.find((claim) => claim.role === "recordedAt");
  return {
    model: {
      claims: kept,
      bounded: bounded && knownClaim !== undefined && !hasOffset(knownClaim),
      folded,
      boundedRecorded: boundedRecorded && recClaim !== undefined && !hasOffset(recClaim),
      foldedRecorded,
      boundedCols,
      verb,
      dropped: [...m.dropped, ...dropped],
    },
  };
}
const same = (m: Model): Outcome => next(m, m.claims, []);
const losing = (
  m: Model,
  goes: (claim: Claim) => boolean,
  bounded = m.bounded,
  folded = m.folded,
  boundedRecorded = m.boundedRecorded,
  foldedRecorded = m.foldedRecorded,
  boundedCols: ReadonlySet<string> = m.boundedCols,
): Outcome => next(m, m.claims.filter((claim) => !goes(claim)), m.claims.filter(goes), bounded, folded, boundedRecorded, foldedRecorded, boundedCols);

const measureOf = (m: Model, column: string): { m: Measure; inferred: boolean } | undefined => {
  const claim = m.claims.find((one) => one.role === "measures" && one.column === column);
  return claim && { m: measureIn(claim)!, inferred: claim.inferred };
};
/** A sum or a difference of two additive measures of one unit and one currency is one, and rests on inference alone where both do (spec §8.1). */
function summed(m: Model, name: string, [a, b]: readonly [string, string]): Claim | undefined {
  const [x, y] = [measureOf(m, a), measureOf(m, b)];
  if (x?.m.kind !== "additive" || y?.m.kind !== "additive" || x.m.unit !== y.m.unit || x.m.currency !== y.m.currency) return undefined;
  return measureClaim(name, x.m, x.inferred && y.inferred);
}
type ProjValue = Value | { readonly temporalCast: string };
const CLOCK_ROLE_KEYS: ReadonlySet<Key> = new Set(["eventTime", "knownAt", "recordedAt", "tieBreakSeq", "validInterval"]);
const pair = (v: ProjValue): readonly [string, string] | undefined => ("sum" in v ? v.sum : "diff" in v ? v.diff : undefined);
/** The column a value is, to every role: the column as it is, or the column with NaN made NULL (spec §8.1). */
const plain = (v: ProjValue): string | undefined => ("c" in v ? v.c : "nan" in v ? v.nan : undefined);
const plainClock = (v: ProjValue): string | undefined => ("temporalCast" in v ? v.temporalCast : plain(v));

/** A projection: `select` with a function, or `assign`. */
function projected(m: Model, exprs: readonly (readonly [string, ProjValue])[], select: boolean): Outcome {
  const sums = exprs.flatMap(([name, v]) => (pair(v) ? [summed(m, name, pair(v)!)].filter((claim): claim is Claim => claim !== undefined) : []));
  // In `select` a column remains where an output is that column and nothing else: under its own name if an output has it, and else the first.
  // In `assign` it goes when it is given a value that is not its own. Lossless temporal casts preserve clock roles (decision 0226).
  const mapCol = (column: string, match: (v: ProjValue) => string | undefined): string | undefined =>
    select ? (exprs.find(([name, v]) => match(v) === column && name === column) ?? exprs.find(([, v]) => match(v) === column))?.[0] : exprs.some(([name, v]) => name === column && match(v) !== name) ? undefined : column;
  const to = (column: string, claim: Claim): string | undefined => mapCol(column, CLOCK_ROLE_KEYS.has(claim.role) ? plainClock : plain);
  const { kept, lost } = through(m, to);
  // A column that was a measure and is one again, the same, lost nothing.
  const again = (claim: Claim): boolean => claim.role === "measures" && sums.some((sum) => sum.column === claim.column && JSON.stringify(canon(sum.say(sum.names))) === JSON.stringify(canon(claim.say(claim.names))));
  const nextBounded = new Set<string>();
  for (const col of m.boundedCols) {
    const mapped = mapCol(col, plain);
    if (mapped !== undefined) nextBounded.add(mapped);
  }
  for (const [name, v] of exprs) {
    const src = plainClock(v);
    if (src !== undefined && m.boundedCols.has(src)) nextBounded.add(name);
  }
  return next(m, over(kept, sums), lost.filter((claim) => !again(claim)), m.bounded, m.folded, m.boundedRecorded, m.foldedRecorded, nextBounded);
}

/** An aggregation by `keys`, each a column of the frame: `groupBy().agg()`, `agg`, `withRollup`, `withCube`, and `resample().agg()` (spec §8.1, decision 0085, 0193). */
function aggregated(m: Model, keys: readonly string[], measures: readonly Reduction[], bucket?: { readonly on: string; readonly step: Duration; readonly label: "left" | "right" }, modifier?: "rollup" | "cube"): Outcome {
  const hasModifier = modifier !== undefined;
  const key = (column: string): boolean => !hasModifier && keys.includes(column);
  const maxOf = (column: string): string | undefined => measures.find((r) => r.kernel === "max" && plain(r.of) === column && !r.where)?.name;
  // A measure rolled up against its kind: the sum of a level, and the sum, mean or ewm of a ratio, or its wavg by anything but its denominator.
  const clock = m.claims.find((claim) => claim.role === "eventTime")?.names[0];
  const timeIsKey = !hasModifier && bucket === undefined && clock !== undefined && key(clock);
  for (const r of measures) {
    const column = plain(r.of);
    const of = column === undefined ? undefined : measureOf(m, column)?.m;
    // A level is summed only at one instant: with the event time a group key (decision 0057). Never under resample or rollup/cube.
    if (of?.kind === "snapshot" && r.kernel === "sum" && !timeIsKey) return { error: "E-ROLE" };
    if (of?.kind === "ratio" && (/^(sum|mean|ewm)$/.test(r.kernel) || (r.kernel === "wavg" && r.weight !== of.denominator))) return { error: "E-ROLE" };
  }
  // What the outputs carry: the sum of an additive measure, and the mean, first or last of a snapshot whose entity key is among the keys.
  // Under withRollup/withCube, overlapping subtotal rows drop all output measures (spec §8.1, decision 0193).
  const carried: Claim[] = [];
  const carriers = new Set<string>();
  if (!hasModifier) {
    for (const r of measures) {
      if (r.distinct) continue;
      const columns = plain(r.of) !== undefined ? [plain(r.of)!] : pair(r.of) ? [...pair(r.of)!] : [];
      const first = columns[0] === undefined ? undefined : measureOf(m, columns[0]);
      let made: Claim | undefined;
      let synthesized = false;
      if (r.kernel === "sum") made = columns.length === 2 ? summed(m, r.name, columns as [string, string]) : first?.m.kind === "additive" ? measureClaim(r.name, first.m, first.inferred) : undefined;
      else if (/^(mean|first|last|argMax|argMin)$/.test(r.kernel) && columns.length === 1 && first?.m.kind === "snapshot" && first.m.entityKey.every(key)) made = measureClaim(r.name, first.m, first.inferred);
      if (!made && (r.kernel === "count" || (r.kernel === "sum" && columns.every((col) => measureOf(m, col) === undefined)))) {
        made = measureClaim(r.name, { kind: "additive" }, true);
        synthesized = true;
      }
      if (!made) continue;
      carried.push(made);
      if (!synthesized) for (const column of columns) carriers.add(column);
    }
  }
  // A measure follows no key: it is carried by an output, or it is lost. Under resample, eventTime and validInterval are set by the bucket.
  const { kept, lost } = through(
    { claims: m.claims.filter((claim) => claim.role !== "measures" && !(bucket && claim.role === "validInterval")) },
    (column, claim) => (bucket && claim.role === "eventTime" ? bucket.on : key(column) ? column : claim.role === "eventTime" || claim.role === "knownAt" || claim.role === "recordedAt" ? maxOf(column) : undefined),
  );
  // What is about the event time holds of a group only where the event time is a key, and a group changes as rows arrive.
  const gone = (claim: Claim): boolean => claim.role === "appendOnly" || (ABOUT_TIME.includes(claim.role) && !timeIsKey);
  const measuresLost = m.claims.filter((claim) => claim.role === "measures" && !carriers.has(claim.column!));
  let finalKept = [...kept.filter((claim) => !gone(claim)), ...carried];
  if (bucket) {
    const hadKnownOrLag = m.claims.some((claim) => claim.role === "knownAt" || claim.role === "assumedLag");
    const bucketClaims: Claim[] = [
      { role: "eventTime", names: [bucket.on], say: ([n]) => n, inferred: false },
      { role: "validInterval", names: [bucket.on], say: ([n]) => ({ column: n, step: bucket.step, label: bucket.label }), inferred: false },
    ];
    if (!hadKnownOrLag) {
      bucketClaims.push({
        role: "knownAt",
        names: [bucket.on],
        say: ([n]) => (bucket.label === "left" ? { column: n, offset: bucket.step } : { column: n }),
        inferred: false,
      });
    }
    finalKept = over(finalKept, bucketClaims);
  }
  const nextBounded = new Set<string>();
  for (const col of m.boundedCols) {
    if (key(col)) nextBounded.add(col);
  }
  return next(m, finalKept, [...lost, ...kept.filter(gone), ...measuresLost], m.bounded, m.folded, m.boundedRecorded, m.foldedRecorded, nextBounded);
}

/**
 * Whether the join's keys tell the rows of the right side apart (S7, §8.4): they hold the right side's entity keys and its event
 * time, each annotated, which `uniqueOrder` says no two rows share, or those and its annotated tie-break. An inferred role is
 * never evidence (§8.5). The quotes the generator joins prove no key set of their own.
 */
function tellsApart(right: Model, on: readonly string[]): boolean {
  const claim = (role: Key): Claim | undefined => right.claims.find((one) => one.role === role);
  const [time, entity, unique, uniqueKeys, tie] = [claim("eventTime"), claim("entityKeys"), claim("uniqueOrder"), claim("uniqueKeys"), claim("tieBreakSeq")];
  const covered = (names: readonly string[]): boolean => names.every((name) => on.includes(name));
  if (uniqueKeys?.say(uniqueKeys.names) === true && !uniqueKeys.inferred && entity && !entity.inferred && covered(entity.names)) return true;
  if (!time || time.inferred || entity?.inferred) return false;
  const keys = [...(entity?.names ?? []), ...time.names];
  return (unique?.say(unique.names) === true && covered(keys)) || (tie !== undefined && !tie.inferred && covered([...keys, ...tie.names]));
}

/** A join or an as-of join with the quotes: the clocks of the left side, the measures and dimensions of each (spec §8.1). */
function joined(m: Model, right: Model, step: Extract<Step, { verb: "join" | "asofJoin" }>, leftColumns: readonly string[]): Outcome {
  const asof = step.verb === "asofJoin";
  const none = step.how === "semi" || step.how === "anti";
  // `knownAt: "later"` / `recordedAt: "later"`: an inner or a left join of two sides that each have that plain clock column keeps the role
  // on the left side's column, which holds the later of the two (decisions 0062, 0085, 0159). Anything else that asks for it is refused.
  const later = step.verb === "join" && step.knownAt === true;
  const leftKnown = m.claims.find((claim) => claim.role === "knownAt");
  const rightKnown = right.claims.find((claim) => claim.role === "knownAt");
  if (later && (none || step.how === "full" || !leftKnown || !rightKnown || hasOffset(leftKnown) || hasOffset(rightKnown))) return { error: "E-ROLE" };
  const recLater = step.verb === "join" && step.recordedAt === true;
  const leftRec = m.claims.find((claim) => claim.role === "recordedAt");
  const rightRec = right.claims.find((claim) => claim.role === "recordedAt");
  if (recLater && (none || step.how === "full" || !leftRec || !rightRec || hasOffset(leftRec) || hasOffset(rightRec))) return { error: "E-ROLE" };
  const rightLag = right.claims.find((claim) => claim.role === "assumedLag");
  const asofTime = step.verb === "asofJoin" ? (step.time ?? (["ts", "ts"] as const)) : undefined;
  const asofDir = step.verb === "asofJoin" ? (step.direction ?? "backward") : undefined;
  const asofKeepKnownAt =
    asof &&
    asofDir === "backward" &&
    !rightLag &&
    leftKnown !== undefined &&
    !hasOffset(leftKnown) &&
    rightKnown !== undefined &&
    !hasOffset(rightKnown) &&
    asofTime![0] === leftKnown.names[0] &&
    asofTime![1] === rightKnown.names[0];
  const asofKeepRecordedAt =
    asof &&
    leftRec !== undefined &&
    !hasOffset(leftRec) &&
    rightRec !== undefined &&
    !hasOffset(rightRec) &&
    ((step.verb === "asofJoin" &&
      step.recordedAt !== undefined &&
      step.recordedAt[0] === leftRec.names[0] &&
      step.recordedAt[1] === rightRec.names[0]) ||
      (asofDir === "backward" &&
        asofTime![0] === leftRec.names[0] &&
        asofTime![1] === rightRec.names[0]));
  const has = (model: Model, role: Key): boolean => model.claims.some((claim) => claim.role === role);
  const expect = step.verb === "join" ? step.expect : undefined;
  // A join can repeat a left row unless it gives it one match at most, and a right row unless one left row at most meets it.
  // A left row meets one right row at most where the join expects as much, or where the right side's keys tell its rows apart.
  const repeats = !asof && !none && expect !== "1:1" && expect !== "m:1" && !tellsApart(right, step.on);
  const repeatsRight = asof || (expect !== "1:1" && expect !== "1:m");
  /** A row that is there twice is counted twice: what its side said adds up no longer does. */
  const counted = (claim: Claim, twice: boolean): boolean => twice && measureIn(claim)?.kind === "additive";
  if (!asof && step.how === "full") {
    const onSet = new Set(step.on);
    const kept: Claim[] = [];
    const lost: Claim[] = [];
    const clockRoles: readonly Key[] = ["entityKeys", "eventTime", "validInterval", "knownAt", "recordedAt", "assumedLag", "tieBreakSeq", "uniqueOrder", "uniqueKeys", "appendOnly", "lateness"];
    const alwaysDrop = new Set<Key>(["tieBreakSeq", "uniqueOrder", "uniqueKeys", "appendOnly", "lateness"]);
    for (const role of clockRoles) {
      const lc = m.claims.find((c) => c.role === role);
      const rc = right.claims.find((c) => c.role === role);
      if (!lc && !rc) continue;
      const onOnly = lc !== undefined && lc.names.every((n) => onSet.has(n));
      const sameVal = lc !== undefined && rc !== undefined && said(lc) === said(rc);
      if (!alwaysDrop.has(role) && onOnly && sameVal && (role !== "assumedLag" || kept.some((c) => c.role === "eventTime"))) {
        kept.push({ ...lc, inferred: lc.inferred && rc.inferred });
      } else {
        lost.push(lc ?? rc!);
      }
    }
    const rTo = (col: string): string => (onSet.has(col) ? col : leftColumns.includes(col) ? col + step.suffix : col);
    for (const kind of ["measures", "dimensions"] as const) {
      const lList = m.claims.filter((c) => c.role === kind);
      const rList = right.claims.filter((c) => c.role === kind);
      for (const c of lList) {
        if (onSet.has(c.column!)) continue;
        if (counted(c, repeats)) lost.push(c);
        else kept.push(c);
      }
      for (const c of rList) {
        if (onSet.has(c.column!)) continue;
        if (counted(c, repeatsRight)) lost.push(c);
        else kept.push({ ...c, column: rTo(c.column!), names: c.names.map(rTo) });
      }
      for (const key of step.on) {
        const lc = lList.find((c) => c.column === key);
        const rc = rList.find((c) => c.column === key);
        if (!lc && !rc) continue;
        const addDrop = kind === "measures" && measureIn(lc ?? rc!)?.kind === "additive" && (repeats || repeatsRight);
        if (lc && rc && said(lc) === said(rc) && !addDrop) kept.push({ ...lc, inferred: lc.inferred && rc.inferred });
        else lost.push(lc ?? rc!);
      }
    }
    return next(m, kept, lost, m.bounded && right.bounded, m.folded || right.folded, m.boundedRecorded && right.boundedRecorded, m.foldedRecorded || right.foldedRecorded, new Set());
  }
  const append = !asof && (step.how === "inner" || step.how === "semi") && has(m, "appendOnly") && has(right, "appendOnly");
  // A row is known when both halves are, and a row of a semi join when a match is: no column says when. An anti join's rows have nothing beside them.
  // When a row is known: its `knownAt`, or the `assumedLag` that stands in for one. Where both sides say, the joined row is known at the later.
  const knows = (model: Model): boolean => has(model, "knownAt") || has(model, "assumedLag");
  const known = (claim: Claim): boolean => (claim.role === "knownAt" || claim.role === "assumedLag") && knows(right) && step.how !== "anti" && !((later || asofKeepKnownAt) && claim.role === "knownAt");
  const recorded = (claim: Claim): boolean => claim.role === "recordedAt" && has(right, "recordedAt") && step.how !== "anti" && !recLater && !asofKeepRecordedAt;
  // A row of the right side that arrives adds to the rows of any event time or changes them: no join keeps `lateness`.
  const goes = (claim: Claim): boolean => known(claim) || recorded(claim) || claim.role === "lateness" || (TELL_APART.includes(claim.role) && repeats) || (claim.role === "appendOnly" && !append) || counted(claim, repeats);
  // The right side's columns as the join names them (S9): one the left has too takes the suffix. A key is the left side's column, with the left side's roles.
  const there = (column: string): string | undefined => (none || step.on.includes(column) ? undefined : leftColumns.includes(column) ? column + step.suffix : column);
  const twice = right.claims.filter((claim) => counted(claim, repeatsRight));
  const mine = through({ claims: right.claims.filter((claim) => (claim.role === "measures" || claim.role === "dimensions") && !twice.includes(claim)) }, there);
  // The right side's clocks are lost, each reported, and `appendOnly` once for the two sides.
  const clocks = right.claims.filter((claim) => claim.role !== "measures" && claim.role !== "dimensions" && claim.role !== "appendOnly");
  const appendLost = !append && !has(m, "appendOnly") ? right.claims.filter((claim) => claim.role === "appendOnly") : [];
  const nextBounded = new Set<string>(m.boundedCols);
  if (!asof && step.how === "inner") {
    for (const c of right.boundedCols) {
      nextBounded.add(step.on.includes(c) ? c : leftColumns.includes(c) ? c + step.suffix : c);
    }
  }
  if (later && !right.bounded && !(rightKnown && !hasOffset(rightKnown) && right.boundedCols.has(rightKnown.names[0]!))) {
    nextBounded.delete(leftKnown!.names[0]!);
  }
  if (recLater && !right.boundedRecorded && !(rightRec && !hasOffset(rightRec) && right.boundedCols.has(rightRec.names[0]!))) {
    nextBounded.delete(leftRec!.names[0]!);
  }
  // What either side folded is folded in what is joined of them.
  return next(
    m,
    [...m.claims.filter((claim) => !goes(claim)), ...mine.kept],
    [...m.claims.filter(goes), ...clocks, ...twice, ...mine.lost, ...appendLost],
    m.bounded && (!later || right.bounded),
    m.folded || right.folded,
    m.boundedRecorded && (!recLater || right.boundedRecorded),
    m.foldedRecorded || right.foldedRecorded,
    nextBounded,
  );
}

const canon = (value: unknown): unknown => (Array.isArray(value) ? value.map(canon) : value !== null && typeof value === "object" ? Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => [k, canon(v)])) : value);
const said = (claim: Claim): string => JSON.stringify(canon(claim.say(claim.names)));

/** A union: a role is kept where every input has it, and the same; what tells rows apart never, and a fold in one input is a fold in all (spec §8.1). */
function united(m: Model, others: readonly Model[], totals = false): Outcome {
  const inputs = [m, ...others];
  const agreed = (claim: Claim): boolean =>
    !TELL_APART.includes(claim.role) &&
    !(totals && claim.role === "measures" && (measureIn(claim)?.kind === "additive" || measureIn(claim)?.kind === "snapshot")) &&
    inputs.every((input) => input.claims.some((other) => sameClaim(other, claim) && said(other) === said(claim)));
  const kept: Claim[] = [];
  const lost: Claim[] = [];
  for (const claim of inputs.flatMap((input) => input.claims)) {
    if ([...kept, ...lost].some((seen) => sameClaim(seen, claim))) continue;
    if (!agreed(claim)) lost.push(claim);
    // It rests on inference alone where it does in every input.
    else kept.push({ ...claim, inferred: inputs.every((input) => input.claims.find((other) => sameClaim(other, claim))!.inferred) });
  }
  const settled = through({ claims: kept }, (column) => column);
  const nextBounded = new Set<string>();
  for (const c of m.boundedCols) {
    if (inputs.every((inp) => inp.boundedCols.has(c))) nextBounded.add(c);
  }
  return next(
    m,
    settled.kept,
    [...lost, ...settled.lost],
    inputs.every((input) => input.bounded),
    inputs.some((input) => input.folded),
    inputs.every((input) => input.boundedRecorded),
    inputs.some((input) => input.foldedRecorded),
    nextBounded,
  );
}

/**
 * `withRoles`: what it names replaces what was there, and what was declared of an earlier event time, or of earlier
 * entity keys, goes unless it is said again. What is about the event time cannot be declared where there is none
 * (spec §8.1).
 */
function declared(m: Model, roles: Roles): Outcome {
  const more = claimsOf(roles, false);
  const names = (model: readonly Claim[], role: Key): string | undefined => {
    const claim = model.find((one) => one.role === role);
    return claim && JSON.stringify(claim.names);
  };
  const says = (role: Key): boolean => more.some((claim) => claim.role === role);
  const timeMoved = says("eventTime") && names(m.claims, "eventTime") !== undefined && names(more, "eventTime") !== names(m.claims, "eventTime");
  const keysMoved = says("entityKeys") && names(m.claims, "entityKeys") !== undefined && names(more, "entityKeys") !== names(m.claims, "entityKeys");
  const stale = (claim: Claim): boolean => !says(claim.role) && ((timeMoved && ABOUT_TIME.includes(claim.role)) || (keysMoved && TELL_APART.includes(claim.role)));
  const kept = over(m.claims.filter((claim) => !stale(claim)), more);
  if (!kept.some((claim) => claim.role === "eventTime") && kept.some((claim) => ABOUT_TIME.includes(claim.role))) return { error: "E-TYPE" };
  if (!kept.some((claim) => claim.role === "entityKeys") && kept.some((claim) => claim.role === "uniqueKeys")) return { error: "E-TYPE" };
  const knownAfter = kept.find((c) => c.role === "knownAt");
  const recAfter = kept.find((c) => c.role === "recordedAt");
  // A declaration can say that a frame is folded, and cannot say that a folded one is not.
  return next(
    m,
    kept,
    m.claims.filter(stale),
    (m.bounded && names(kept, "knownAt") === names(m.claims, "knownAt") && !hasOffset(knownAfter)) ||
      (knownAfter !== undefined && !hasOffset(knownAfter) && m.boundedCols.has(knownAfter.names[0]!)),
    m.folded || roles.knownAt?.collapsed === true,
    (m.boundedRecorded && names(kept, "recordedAt") === names(m.claims, "recordedAt") && !hasOffset(recAfter)) ||
      (recAfter !== undefined && !hasOffset(recAfter) && m.boundedCols.has(recAfter.names[0]!)),
    m.foldedRecorded || roles.recordedAt?.collapsed === true,
    m.boundedCols,
  );
}

/**
 * What a verb makes of a model, by the row of spec §8.1 for it. `kinds` are the frame's columns, each with the kind of
 * its type, `right` is the model of the quotes, and `base` that of the table the chain began from.
 */
export function expected(m: Model, step: Step, kinds: ReadonlyMap<string, string>, right: Model, base: Model, nullableCols: ReadonlySet<string> = new Set()): Outcome {
  // `pipe(fn)` is `fn(frame)`.
  if (step.verb === "pipe") return expected(m, step.inner, kinds, right, base, nullableCols);
  // A law stated of a frame that is an `expect` joins that node. Every other verb that makes a node makes one more.
  if (step.verb === "expect") return m.expects ? { model: m } : { model: { ...(same(m) as { model: Model }).model, expects: true } };
  const made = rowOf(m, step, kinds, right, base, nullableCols);
  return "model" in made && made.model !== m ? { model: { ...made.model, expects: false } } : made;
}
function rowOf(m: Model, step: Exclude<Step, { verb: "pipe" | "expect" }>, kinds: ReadonlyMap<string, string>, right: Model, base: Model, nullableCols: ReadonlySet<string>): Outcome {
  const columns = [...kinds.keys()];
  const knownClaim = m.claims.find((claim) => claim.role === "knownAt");
  const known = knownClaim && !hasOffset(knownClaim) ? knownClaim.names[0] : undefined;
  const recClaim = m.claims.find((claim) => claim.role === "recordedAt");
  const rec = recClaim && !hasOffset(recClaim) ? recClaim.names[0] : undefined;
  const eventTime = m.claims.find((claim) => claim.role === "eventTime")?.names[0];
  switch (step.verb) {
    // Kept for columns that remain. A filter that holds `knownAt`/`recordedAt` (without bucket offset) to an instant is remembered for `latestBy`.
    case "filter":
    case "qualify": {
      const nextBounded = new Set(m.boundedCols);
      if (BOUNDING.includes(step.hold)) nextBounded.add(step.on);
      return next(
        m,
        m.claims,
        [],
        m.bounded || (known === step.on && BOUNDING.includes(step.hold)),
        m.folded,
        m.boundedRecorded || (rec === step.on && BOUNDING.includes(step.hold)),
        m.foldedRecorded,
        nextBounded,
      );
    }
    // The filter `now − back ≤ t < now`, on the column given or else on the event time, which it needs. Holds `knownAt`/`recordedAt` when matched.
    case "last": {
      const on = step.on ?? eventTime;
      if (on === undefined) return { error: "E-ROLE" };
      const nextBounded = new Set(m.boundedCols);
      nextBounded.add(on);
      return next(
        m,
        m.claims,
        [],
        m.bounded || (known !== undefined && known === on),
        m.folded,
        m.boundedRecorded || (rec !== undefined && rec === on),
        m.foldedRecorded,
        nextBounded,
      );
    }
    case "sortBy":
      return same(m);
    case "after": {
      const upper = Boolean(step.desc) && !nullableCols.has(step.by);
      const nextBounded = new Set(m.boundedCols);
      if (upper) nextBounded.add(step.by);
      return next(
        m,
        m.claims,
        [],
        m.bounded || (known === step.by && upper),
        m.folded,
        m.boundedRecorded || (rec === step.by && upper),
        m.foldedRecorded,
        nextBounded,
      );
    }
    // `final` modifies the scan node in place (verb 0): drops appendOnly/lateness and marks knownAt/recordedAt collapsed.
    case "final": {
      const kept = m.claims.filter((claim) => !ARRIVING.includes(claim.role));
      const lost = m.claims.filter((claim) => ARRIVING.includes(claim.role));
      const dropped = lost.map((claim) => [claim.role, claim.column ?? (claim.names.length === 1 ? claim.names[0] : undefined), 0] as const);
      const knownAfter = kept.find((claim) => claim.role === "knownAt");
      const recAfter = kept.find((claim) => claim.role === "recordedAt");
      return {
        model: {
          claims: kept,
          bounded: m.bounded && knownAfter !== undefined && !hasOffset(knownAfter),
          folded: true,
          boundedRecorded: m.boundedRecorded && recAfter !== undefined && !hasOffset(recAfter),
          foldedRecorded: true,
          boundedCols: m.boundedCols,
          verb: m.verb,
          dropped: [...m.dropped, ...dropped],
        },
      };
    }
    // `sample` modifies the scan node in place (verb 0) and preserves all roles.
    case "sample":
    // `tap`, `untyped`, `typed`, `cached` and `bind` add no node, so the frame is where it was on its chain.
    case "tap": case "untyped": case "typed": case "cached": case "bind":
      return { model: m };
    // One assignment a float column, each its own value with NaN made NULL: with no float column, no node.
    case "nanToNull": {
      const floats = columns.filter((name) => kinds.get(name) === "float");
      return floats.length ? projected(m, floats.map((name) => [name, { nan: name }] as const), false) : { model: m };
    }
    // A limit lets a row go as rows arrive, of whatever event time; limitBy/dedup fold revisions per key like latestBy unless held by a filter.
    case "limit":
      return losing(m, (claim) => ARRIVING.includes(claim.role));
    case "limitBy":
    case "dedup":
      return losing(
        m,
        (claim) => ARRIVING.includes(claim.role),
        m.bounded,
        m.folded || !(known !== undefined && m.bounded),
        m.boundedRecorded,
        m.foldedRecorded || !(rec !== undefined && m.boundedRecorded),
      );
    case "topN":
      return step.ties
        ? same(m)
        : chain(m, [{ verb: "sortBy", by: step.orderBy }, step.by ? { verb: "limitBy", by: step.by } : { verb: "limit" }], kinds, right, base, nullableCols);
    // A row of the result stands for every row equal to it: a column that added up no longer does. A level and a ratio are what they were.
    case "distinct":
      return losing(m, (claim) => measureIn(claim)?.kind === "additive");
    case "select":
    case "selectMatching": {
      const { kept, lost } = through(m, (column) => (step.names.includes(column) ? column : undefined));
      const nextBounded = new Set([...m.boundedCols].filter((c) => step.names.includes(c)));
      return next(m, kept, lost, m.bounded, m.folded, m.boundedRecorded, m.foldedRecorded, nextBounded);
    }
    case "selectAs": return projected(m, step.exprs, true);
    case "assign": return projected(m, step.exprs, false);
    case "assignEach":
      return projected(m, step.names.map((name) => [name, step.op === "same" ? { c: name } : step.op === "nan" ? { nan: name } : { twice: name }] as const), false);
    case "fillNull":
      return projected(m, [[step.column, { twice: step.column }]], false);
    case "dropNull":
      return same(m);
    case "cast":
      return projected(m, [[step.column, { twice: step.column }]], false);
    case "explode": {
      const target = step.as ?? step.column;
      const { kept, lost } = through(m, (column) => (column === target ? undefined : column));
      const goes = (claim: Claim): boolean => TELL_APART.includes(claim.role) || measureIn(claim)?.kind === "additive";
      const nextBounded = new Set(m.boundedCols);
      nextBounded.delete(target);
      return next(m, kept.filter((claim) => !goes(claim)), [...lost, ...kept.filter(goes)], m.bounded, m.folded, m.boundedRecorded, m.foldedRecorded, nextBounded);
    }
    case "unpivot": {
      const removed = new Set<string>([...step.columns, step.nameAs, step.valueAs]);
      const { kept, lost } = through(m, (column) => (removed.has(column) ? undefined : column));
      const goes = (claim: Claim): boolean => TELL_APART.includes(claim.role) || measureIn(claim)?.kind === "additive";
      const nextBounded = new Set([...m.boundedCols].filter((c) => !removed.has(c)));
      return next(m, kept.filter((claim) => !goes(claim)), [...lost, ...kept.filter(goes)], m.bounded, m.folded, m.boundedRecorded, m.foldedRecorded, nextBounded);
    }
    case "drop":
    case "dropMatching": {
      const { kept, lost } = through(m, (column) => (step.names.includes(column) ? undefined : column));
      const nextBounded = new Set([...m.boundedCols].filter((c) => !step.names.includes(c)));
      return next(m, kept, lost, m.bounded, m.folded, m.boundedRecorded, m.foldedRecorded, nextBounded);
    }
    case "rename":
    case "renameWith": {
      const { kept, lost } = through(m, (column) => step.pairs.find(([from]) => from === column)?.[1] ?? column);
      const nextBounded = new Set([...m.boundedCols].map((c) => step.pairs.find(([from]) => from === c)?.[1] ?? c));
      return next(m, kept, lost, m.bounded, m.folded, m.boundedRecorded, m.foldedRecorded, nextBounded);
    }
    case "groupBy": return aggregated(m, step.keys, step.measures);
    case "agg": return aggregated(m, [], step.measures);
    case "withRollup": return aggregated(m, step.keys, step.measures, undefined, "rollup");
    case "withCube": return aggregated(m, step.keys, step.measures, undefined, "cube");
    case "withTotals": {
      const detail = aggregated(m, step.keys, step.measures);
      if (!("model" in detail)) return detail;
      const grand = aggregated(m, [], step.measures);
      if (!("model" in grand)) return grand;
      const detailExprs: [string, ProjValue][] = [
        ...step.keys.map((k): [string, ProjValue] => [k, nullableCols.has(k) ? { c: k } : kinds.get(k) === "time" ? { temporalCast: k } : { twice: k }]),
        ...step.measures.map((r): [string, ProjValue] => [r.name, { c: r.name }]),
      ];
      const grandExprs: [string, ProjValue][] = [
        ...step.keys.map((k): [string, ProjValue] => [k, { twice: k }]),
        ...step.measures.map((r): [string, ProjValue] => [r.name, { c: r.name }]),
      ];
      const detailSel = projected(detail.model, detailExprs, true);
      if (!("model" in detailSel)) return detailSel;
      const grandSel = projected(grand.model, grandExprs, true);
      if (!("model" in grandSel)) return grandSel;
      const un = united(detailSel.model, [grandSel.model], true);
      if (!("model" in un)) return un;
      const sorted = same(un.model);
      if (!("model" in sorted)) return sorted;
      const outNames = [...step.keys, ...step.measures.map((r) => r.name)];
      return expected(sorted.model, { verb: "select", names: outNames }, kinds, right, base, nullableCols);
    }
    case "pivot": {
      const measures: Reduction[] = [
        ...step.values.map((v): Reduction => ({ ...step.measure, name: String(v), where: true })),
        ...(step.total !== undefined ? [{ ...step.measure, name: step.total }] : []),
      ];
      return aggregated(m, step.by, measures);
    }
    case "resample": {
      const on = step.on ?? eventTime;
      if (on === undefined) return { error: "E-ROLE" };
      return aggregated(m, step.by, step.measures, { on, step: STEP_DURATION[step.every], label: step.label });
    }
    // What they expand to (spec §3.1 rule 7): a filter where NULLs are dropped, the column selected as `value`, then `distinct` and a sort,
    // or an aggregation by it with a count, and a sort.
    case "distinctValues": {
      const steps: Step[] = [...(step.dropNull ? [{ verb: "filter", on: step.column, hold: "not" } as const] : []), { verb: "selectAs", exprs: [["value", { c: step.column }]] }, { verb: "distinct" }, { verb: "sortBy", by: "value" }];
      return chain(m, steps, kinds, right, base, nullableCols);
    }
    case "valueCounts":
      return chain(m, [{ verb: "selectAs", exprs: [["value", { c: step.column }]] }, { verb: "groupBy", keys: ["value"], measures: [{ name: "count", kernel: "count", of: { twice: "value" } }] }, { verb: "sortBy", by: "count" }], kinds, right, base, nullableCols);
    case "countBy": {
      const steps: Step[] = [
        { verb: "groupBy", keys: step.keys, measures: [{ name: step.as, kernel: "count", of: { twice: step.keys[0]! } }] },
        ...(step.sort ? [{ verb: "sortBy", by: step.as } as const] : []),
      ];
      return chain(m, steps, kinds, right, base, nullableCols);
    }
    case "join": case "asofJoin": return joined(m, right, step, columns);
    case "union":
    case "unionByName": {
      const others: Model[] = [];
      for (const roles of step.others) {
        const other = Object.keys(roles).length ? declared(base, roles) : { model: base };
        // An input whose own declaration is refused is no input: the builders refuse it where it is declared.
        if (!("model" in other)) return other;
        others.push(other.model);
      }
      return united(m, others);
    }
    // The latest row of a key is replaced as rows arrive, and folds every revision unless a filter held them to an instant.
    case "latestBy":
      return losing(
        m,
        (claim) => ARRIVING.includes(claim.role),
        m.bounded,
        m.folded || !(known !== undefined && m.bounded),
        m.boundedRecorded,
        m.foldedRecorded || !(rec !== undefined && m.boundedRecorded),
      );
    case "withRoles": return declared(m, step.roles);
  }
}
function chain(m: Model, steps: readonly Step[], kinds: ReadonlyMap<string, string>, right: Model, base: Model, nullableCols: ReadonlySet<string> = new Set()): Outcome {
  let at: Outcome = { model: m };
  for (const step of steps) if ("model" in at) at = expected(at.model, step, kinds, right, base, nullableCols);
  return at;
}

// ---- holding a frame to a model --------------------------------------------------------------------

/** Roles as the contracts hold them, from claims: the lists by column, everything else as it is said, and `knownAt`/`recordedAt` as folded or not. */
function rolesOf(model: Model): { roles: Record<string, unknown>; inferred: string[] } {
  const { claims } = model;
  const roles: Record<string, unknown> = {};
  for (const claim of claims) {
    if (claim.role === "measures" || claim.role === "dimensions") ((roles[claim.role] ??= []) as unknown[]).push(claim.say(claim.names));
    else if (claim.role === "knownAt" && model.folded) roles[claim.role] = { ...(claim.say(claim.names) as Record<string, unknown>), collapsed: true };
    else if (claim.role === "recordedAt" && model.foldedRecorded) roles[claim.role] = { ...(claim.say(claim.names) as Record<string, unknown>), collapsed: true };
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
  const want = rolesOf(model);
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
  if (chance(0.6)) {
    put("entityKeys", [...new Set([pick(strings), pick(strings)])].slice(0, next() < 0.5 ? 1 : 2), true);
    if (chance(0.4)) put("uniqueKeys", true);
  }
  if (chance(0.25)) {
    const start = pick(times);
    put("validInterval", [start, pick(times.filter((time) => time !== start))]);
  }
  if (chance(0.45)) put("knownAt", next() < 0.1 ? { column: pick(times), collapsed: true } : { column: pick(times) });
  if (chance(0.35)) put("recordedAt", next() < 0.1 ? { column: pick(times), collapsed: true } : { column: pick(times) });
  if (chance(0.3)) put("appendOnly", true);
  const measures: { inferred: [string, Measure][]; annotated: [string, Measure][] } = { inferred: [], annotated: [] };
  for (const column of numbers) {
    const roll = next();
    if (roll > 0.75 * plenty) continue;
    const others = numbers.filter((name) => name !== column);
    if (roll < 0.12 && others.length > 1) measures.annotated.push([column, { kind: "ratio", numerator: others[0]!, denominator: pick(others.slice(1)) }]);
    else if (roll < 0.26) measures.annotated.push([column, { kind: "snapshot", entityKey: next() < 0.6 ? [pick(strings)] : strings.slice(0, 2) }]);
    else measures[next() < 0.3 ? "inferred" : "annotated"].push([column, { kind: "additive", ...(next() < 0.7 ? { unit: pick(["shares", "usd"]) } : {}), ...(next() < 0.3 ? { currency: pick(["USD", "EUR"]) } : {}) }]);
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
  filter: "filter", qualify: "qualify", select: "select", selectAs: "select", selectMatching: "selectMatching", assign: "assign", assignEach: "assignEach", fillNull: "fillNull", dropNull: "dropNull", cast: "cast", explode: "explode", unpivot: "unpivot", drop: "drop", dropMatching: "dropMatching", rename: "rename", renameWith: "renameWith", sortBy: "sortBy", after: "after", final: "final", sample: "sample", limit: "limit", limitBy: "limitBy", dedup: "dedup", topN: "topN", distinct: "distinct",
  nanToNull: "nanToNull", tap: "tap", untyped: "untyped", typed: "typed", cached: "cached", bind: "bind", last: "last", distinctValues: "distinctValues", valueCounts: "valueCounts", countBy: "countBy",
  groupBy: "groupBy().agg()", agg: "agg", withTotals: "withTotals", withRollup: "withRollup", withCube: "withCube", pivot: "pivot", resample: "resample().agg()", join: "join", asofJoin: "asofJoin", union: "union", unionByName: "unionByName", latestBy: "latestBy", pipe: "pipe(fn)", withRoles: "withRoles", expect: "expect",
};

/**
 * One step for a frame with these columns: `kinds` gives each column's kind, and `model` what the oracle knows of the
 * frame. `prefer` is a verb to draw where the frame can take it: what a filter does to `knownAt`/`recordedAt` shows only in the
 * `latestBy` after it. `plain` draws each verb with nothing to steer it towards the rules that need steering, which is
 * what experiments/A7 measures them against.
 */
export function drawStep(next: () => number, kinds: ReadonlyMap<string, string>, model: Model, fresh: () => string, inner = false, prefer?: Step["verb"], plain = false): Step {
  const pick = <T>(from: readonly T[]): T => from[Math.floor(next() * from.length)]!;
  const names = [...kinds.keys()];
  const of = (kind: string): string[] => names.filter((name) => kinds.get(name) === kind);
  const [times, numbers, floats, arrays] = [of("time"), [...of("int"), ...of("float")], of("float"), of("array")];
  const scalars = names.filter((name) => kinds.get(name) !== "array");
  const pivotCols = [...of("string"), ...numbers];
  const some = (from: readonly string[], most: number): string[] => [...new Set(Array.from({ length: 1 + Math.floor(next() * most) }, () => pick(from)))];
  /** A column a role names, half the time where there is one: what a verb does to roles shows on the columns that have them. */
  const roled = model.claims.flatMap((claim) => claim.names).filter((name) => kinds.has(name));
  const column = (from: readonly string[] = names): string => {
    const both = roled.filter((name) => from.includes(name));
    return both.length && next() < 0.6 ? pick(both) : pick(from);
  };
  // What the frame has that a rule is about: a ratio, a level, a measure held by inference, a clock. A value or a
  // reduction of one is drawn now and then, where a draw of any column would meet its rule too rarely.
  type Held = Model["claims"][number];
  const whole = (claim: Held): boolean => claim.names.every((name) => kinds.has(name));
  const held = (is: (claim: Held) => boolean): Held[] => (plain ? [] : model.claims.filter((claim) => is(claim) && whole(claim)));
  const [ratios, levels] = [held((claim) => measureIn(claim)?.kind === "ratio"), held((claim) => measureIn(claim)?.kind === "snapshot")];
  const guesses = held((claim) => claim.role === "measures" && claim.inferred);
  const clocks = held((claim) => claim.role === "eventTime" || claim.role === "knownAt" || claim.role === "recordedAt").map((claim) => claim.names[0]!);
  const measured = plain ? [] : floats.filter((name) => model.claims.some((claim) => claim.role === "measures" && claim.column === name));
  /** A measure held by inference: by itself, or added to one of its unit and currency. The sum rests on inference only where both do. */
  const guessed = (): Value => {
    const guess = pick(guesses);
    const unit = (claim: Held): string => {
      const m = measureIn(claim) as { kind: string; unit?: string; currency?: string } | undefined;
      return JSON.stringify([m?.kind, m?.unit, m?.currency]);
    };
    const beside = model.claims.filter((claim) => claim !== guess && claim.role === "measures" && whole(claim) && unit(claim) === unit(guess));
    // One that someone declared, where there is one: that is the sum that is not inferred.
    const declared = beside.filter((claim) => !claim.inferred);
    return beside.length && next() < 0.6 ? { sum: [guess.column!, pick(declared.length ? declared : beside).column!] } : { c: guess.column! };
  };
  const value = (name: string): Value => {
    const roll = next();
    const two = (): readonly [string, string] => [column(numbers), column(numbers)];
    if (guesses.length && roll < 0.12) return guessed();
    if (roll >= 0.75) return next() < 0.5 ? { fn: column() } : { raw: column() };
    if (roll < 0.36 || !numbers.length) return { c: next() < 0.5 && names.includes(name) ? name : column() };
    if (roll < 0.56) return { sum: two() };
    if (roll < 0.68) return { diff: two() };
    if (roll < 0.73 && floats.length) return { nan: names.includes(name) && floats.includes(name) ? name : pick(floats) };
    return { twice: column(numbers) };
  };
  const reductions = (): Reduction[] =>
    Array.from({ length: 1 + Math.floor(next() * 3) }, (): Reduction => {
      const roll = next();
      const name = fresh();
      const steer = next();
      // A ratio under what rolls it up, and its average by its denominator and by something else.
      if (ratios.length && steer < 0.3) {
        const ratio = pick(ratios);
        const kernel = pick(["wavg", "wavg", "wavg", "sum", "mean", "ewm"] as const);
        const m = measureIn(ratio) as Extract<Measure, { kind: "ratio" }>;
        const weight = next() < 0.5 ? m.denominator : column(numbers);
        return kernel === "wavg" ? { name, kernel, of: { c: ratio.column! }, weight, ...(floats.includes(weight) && next() < 0.5 ? { weightNan: true as const } : {}) } : { name, kernel, of: { c: ratio.column! } };
      }
      // A level under each reduction that keeps it one, and under those that do not: its sum, its max, and its distinct values.
      if (levels.length && steer < 0.4) {
        const lk = pick(scalars.length ? (["sum", "mean", "last", "first", "argMax", "argMin", "max"] as const) : (["sum", "mean", "last", "first", "max"] as const));
        if (lk === "argMax" || lk === "argMin") return { name, kernel: lk, of: { c: pick(levels).column! }, by: column(scalars) };
        return { name, kernel: lk, of: { c: pick(levels).column! }, ...(next() < 0.2 ? { distinct: true as const } : {}) };
      }
      if (guesses.length && steer < 0.55) return { name, kernel: "sum", of: guessed() };
      // A clock under what carries it, the max of every row of a group, and under what does not: its min, and its max over some.
      if (clocks.length && steer < 0.68) return { name, kernel: pick(["max", "max", "min"] as const), of: { c: pick(clocks) }, ...(next() < 0.3 ? { where: true as const } : {}) };
      const extra = { ...(next() < 0.15 ? { where: true as const } : {}), ...(next() < 0.1 ? { distinct: true as const } : {}) };
      if (roll < 0.1 || !numbers.length) return { name, kernel: "count", of: { c: column() } };
      if (roll < 0.25 && times.length) return { name, kernel: next() < 0.75 ? "max" : "min", of: { c: column(times) }, ...(next() < 0.1 ? { where: true as const } : {}) };
      if (roll < 0.33) return { name, kernel: "sum", of: { sum: [column(numbers), column(numbers)] }, ...extra };
      if (roll < 0.4 && numbers.length > 1) {
        const weight = column(numbers);
        return { name, kernel: "wavg", of: { c: column(numbers) }, weight, ...(!plain && floats.includes(weight) && next() < 0.3 ? { weightNan: true as const } : {}) };
      }
      // A float with NaN made NULL is the column still, to every role: one that is a measure, more often than not.
      const of: Value = measured.length && next() < 0.3 ? { nan: pick(measured) } : floats.length && next() < 0.15 ? { nan: pick(floats) } : { c: column(numbers) };
      const gk = pick(scalars.length ? (["sum", "sum", "sum", "mean", "mean", "first", "last", "argMax", "argMin", "min", "max", "quantile", "std", "ewm"] as const) : (["sum", "sum", "sum", "mean", "mean", "first", "last", "min", "max", "quantile", "std", "ewm"] as const));
      if (gk === "argMax" || gk === "argMin") return { name, kernel: gk, of, by: column(scalars), ...(next() < 0.15 ? { where: true as const } : {}) };
      return { name, kernel: gk, of, ...extra };
    });
  const verbs: Step["verb"][] = ["select", "selectAs", "selectMatching", "assign", "assignEach", "dropNull", "drop", "dropMatching", "rename", "renameWith", "sortBy", "limit", "limitBy", "dedup", "distinct", "nanToNull", "untyped", "typed", "cached", "bind", "distinctValues", "valueCounts", "countBy", "groupBy", "groupBy", "agg", "latestBy", "withRoles", "expect", "union", "unionByName", "tap"];
  if (scalars.length) verbs.push("filter", "qualify", "fillNull", "cast", "topN", "withTotals", "withRollup", "withCube");
  if (numbers.length || of("string").length) verbs.push("unpivot", "unpivot");
  if (pivotCols.length) verbs.push("pivot");
  if (arrays.length) verbs.push("explode", "explode");
  if (times.length) verbs.push("last", "resample", "resample");
  // Where there is a `knownAt` or `recordedAt`, more filters: one may hold it.
  if (!plain && scalars.length && model.claims.some((claim) => claim.role === "knownAt" || claim.role === "recordedAt")) verbs.push("filter", "filter");
  if (!inner) verbs.push("pipe");
  // A join needs its keys on both sides, and names of the result that do not collide.
  if (["sym", "ts"].every((name) => kinds.has(name)) && !names.some((name) => /_q$|^(bid|size|src)$/.test(name))) {
    verbs.push("join", "join", ...(!plain && model.claims.some((claim) => claim.role === "knownAt") ? (["join", "join"] as const) : []), "asofJoin");
  }
  const verb = prefer && verbs.includes(prefer) ? prefer : pick(verbs);
  const known = model.claims.find((claim) => claim.role === "knownAt")?.names[0];
  const recorded = model.claims.find((claim) => claim.role === "recordedAt")?.names[0];
  switch (verb) {
    // The `knownAt`/`recordedAt` column often, where there is one: a filter holds it to an instant, or does not.
    case "filter":
    case "qualify": {
      const clockTarget = !plain && known !== undefined && kinds.has(known) && recorded !== undefined && kinds.has(recorded)
        ? next() < 0.5 ? known : recorded
        : !plain && known !== undefined && kinds.has(known)
          ? known
          : !plain && recorded !== undefined && kinds.has(recorded)
            ? recorded
            : undefined;
      return { verb, on: clockTarget !== undefined && next() < 0.45 ? clockTarget : column(scalars), hold: pick(HOLDS) };
    }
    case "select":
    case "selectMatching":
      return { verb, names: some(names, Math.min(names.length, 5)).map((name) => (next() < 0.5 ? column() : name)).filter((name, i, all) => all.indexOf(name) === i) };
    case "selectAs": {
      // A measure held by inference, or its sum with a declared one, and no other measure beside it: the list of
      // measures rests on inference only where each of them does, so only alone does the sum show how it stands.
      if (guesses.length && next() < 0.15) return { verb, exprs: [[fresh(), guessed()], ...(next() < 0.5 ? [[fresh(), { c: pick(names) }] as const] : [])] };
      const out = new Map<string, Value>();
      // A column under another name first and then under its own: its roles are under its own.
      if (!plain && roled.length && next() < 0.15) {
        const twice = pick(roled);
        out.set(fresh(), { c: twice });
        out.set(twice, { c: twice });
      }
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
    case "assignEach": {
      if (floats.length && next() < 0.3) return { verb, names: some(floats, Math.min(2, floats.length)), op: "nan" };
      if (numbers.length && next() < 0.6) return { verb, names: some(numbers, Math.min(2, numbers.length)), op: "twice" };
      return { verb, names: some(names, Math.min(2, names.length)), op: "same" };
    }
    case "fillNull": return { verb, column: column(scalars) };
    case "dropNull": return { verb, names: some(names, Math.min(2, names.length)) };
    case "cast": return { verb, column: column(scalars) };
    case "explode": return { verb, column: pick(arrays), ...(next() < 0.5 ? { as: next() < 0.5 ? column() : fresh() } : {}), ...(next() < 0.5 ? { outer: true } : {}) };
    case "unpivot": {
      const strs = of("string");
      const pool = numbers.length && (!strs.length || next() < 0.6) ? numbers : strs;
      const cols = some(pool, Math.min(2, pool.length));
      return { verb, columns: cols, nameAs: fresh(), valueAs: fresh() };
    }
    case "drop":
    case "dropMatching": return names.length > 1 ? { verb, names: some(names, 2).map((name) => (next() < 0.6 ? column() : name)).filter((name, i, all) => all.indexOf(name) === i).slice(0, names.length - 1) } : { verb: "distinct" };
    case "rename":
    case "renameWith": {
      const from = some(names, 2).map((name) => (next() < 0.7 ? column() : name)).filter((name, i, all) => all.indexOf(name) === i);
      return { verb, pairs: from.map((name) => [name, fresh()] as const) };
    }
    case "sortBy": return { verb, by: column(), ...(next() < 0.4 ? { desc: true as const } : {}) };
    case "after": return { verb, by: column(scalars.length ? scalars : names) };
    case "topN": return { verb, orderBy: column(scalars), ...(next() < 0.5 ? { by: some(names, 2) } : {}), ties: next() < 0.5 };
    // With no column given it takes the event time, and now and then it is asked that of a frame with none.
    case "last": return next() < (model.claims.some((claim) => claim.role === "eventTime") ? 0.6 : plain ? 0.08 : 0.2) ? { verb } : { verb, on: column(times) };
    case "distinctValues": return { verb, column: column(), dropNull: next() < 0.3 };
    case "valueCounts": return { verb, column: column() };
    case "countBy": {
      const keys = some(names, Math.min(2, names.length)).map((name) => (next() < 0.6 ? column() : name)).filter((name, i, all) => all.indexOf(name) === i);
      return { verb, keys, as: keys.includes("count") ? fresh() : "count", sort: next() < 0.7, dropNull: next() < 0.3 };
    }
    case "groupBy": {
      const keys = some(names, 3).map((name) => (next() < 0.6 ? column() : name));
      // The entity key of a level among them, now and then: only then is its mean, first or last a level still.
      if (levels.length && next() < 0.4) keys.push(...(measureIn(pick(levels)) as Extract<Measure, { kind: "snapshot" }>).entityKey);
      return { verb, keys: keys.filter((name, i, all) => all.indexOf(name) === i), measures: reductions() };
    }
    case "agg": return { verb, measures: reductions() };
    case "withTotals":
    case "withRollup":
    case "withCube": {
      const keys = some(scalars, Math.min(2, scalars.length)).map((name) => (next() < 0.6 ? column(scalars) : name)).filter((name, i, all) => all.indexOf(name) === i);
      return { verb, keys, measures: reductions() };
    }
    case "pivot": {
      const on = column(pivotCols);
      const values = kinds.get(on) === "string" ? (["v1", "v2"] as const) : ([1, 2] as const);
      const byCandidates = names.filter((n) => n !== on && !values.some((v) => String(v) === n));
      const by: string[] = byCandidates.length && next() < 0.7 ? some(byCandidates, Math.min(2, byCandidates.length)) : [];
      if (levels.length && next() < 0.4) {
        for (const k of (measureIn(pick(levels)) as Extract<Measure, { kind: "snapshot" }>).entityKey) {
          if (k !== on && !values.some((v) => String(v) === k)) by.push(k);
        }
      }
      const [measure] = reductions();
      return {
        verb,
        by: by.filter((name, i, all) => all.indexOf(name) === i),
        on,
        values,
        measure: measure!,
        ...(next() < 0.5 ? { total: fresh() } : {}),
      };
    }
    case "resample": {
      const eventTimeCol = model.claims.find((claim) => claim.role === "eventTime")?.names[0];
      const omitOn = next() < (eventTimeCol !== undefined ? 0.35 : plain ? 0.05 : 0.15);
      const on = omitOn ? undefined : column(times);
      const resolvedOn = on ?? eventTimeCol;
      const other = names.filter((name) => name !== resolvedOn);
      const by: string[] = other.length && next() < 0.65 ? some(other, Math.min(2, other.length)) : [];
      if (levels.length && next() < 0.4) for (const k of (measureIn(pick(levels)) as Extract<Measure, { kind: "snapshot" }>).entityKey) if (k !== resolvedOn) by.push(k);
      return {
        verb,
        ...(on !== undefined ? { on } : {}),
        every: pick(["5m", "1h", "1d", "1mo"] as const),
        label: pick(["left", "right"] as const),
        by: by.filter((name, i, all) => all.indexOf(name) === i),
        measures: reductions(),
      };
    }
    case "limitBy":
    case "dedup": return { verb, by: some(names, 2) };
    case "join": return { verb, how: pick(arrays.length ? (known !== undefined ? (["inner", "left", "inner", "left", "semi", "anti"] as const) : (["inner", "left", "semi", "anti"] as const)) : (known !== undefined ? (["inner", "left", "inner", "left", "full", "semi", "anti"] as const) : (["inner", "left", "full", "semi", "anti"] as const))), expect: pick(["1:1", "m:1", "1:m", "m:m"] as const), on: next() < 0.5 ? ["sym"] : ["sym", "ts"], suffix: "_q", ...(next() < (known !== undefined ? 0.85 : 0.25) ? { knownAt: true as const } : {}), ...(next() < (recorded !== undefined ? 0.45 : 0.15) ? { recordedAt: true as const } : {}) };
    case "asofJoin": {
      const timePairs = known !== undefined ? ([known, pick(["ts", "t2"])] as const) : undefined;
      const recPairs = recorded !== undefined ? ([recorded, pick(["ts", "t2"])] as const) : undefined;
      return {
        verb,
        how: pick(["left", "inner"] as const),
        on: ["sym"],
        suffix: "_q",
        ...(timePairs && next() < 0.5 ? { time: timePairs, direction: pick(["backward", "backward", "backward", "forward"] as const) } : {}),
        ...(recPairs && next() < 0.5 ? { recordedAt: recPairs } : {}),
      };
    }
    // The other inputs: the table as it is, the table with its revisions folded, and the table with roles of its own.
    case "union":
    case "unionByName": return { verb, others: Array.from({ length: 1 + Math.floor(next() * 2) }, () => (next() < 0.25 ? {} : !plain && known !== undefined && next() < 0.25 ? { knownAt: { column: known, collapsed: true as const } } : !plain && recorded !== undefined && next() < 0.25 ? { recordedAt: { column: recorded, collapsed: true as const } } : drawDeclared(next, kinds, model, 0.5, plain))) };
    case "latestBy": return { verb, key: some(names, 2), orderBy: some(names, 2) };
    case "pipe": return { verb, inner: drawStep(next, kinds, model, fresh, true, prefer, plain) };
    case "withRoles": return { verb, roles: drawDeclared(next, kinds, model, 1, plain) };
    case "expect": return { verb, column: pick(names) };
    default: return { verb };
  }
}

/** Roles a `withRoles` may declare on a frame: over its columns, and nearly always coherent with what the frame has, so that the verb takes them. */
function drawDeclared(next: () => number, kinds: ReadonlyMap<string, string>, model: Model, plenty: number, plain = false): Roles {
  const pick = <T>(from: readonly T[]): T => from[Math.floor(next() * from.length)]!;
  const names = [...kinds.keys()];
  const of = (kind: string): string[] => names.filter((name) => kinds.get(name) === kind);
  const [strings, times, numbers] = [of("string"), of("time"), [...of("int"), ...of("float")]];
  const roles: Record<string, unknown> = {};
  const chance = (p: number): boolean => next() < p * plenty;
  const hasTime = model.claims.some((claim) => claim.role === "eventTime");
  if (times.length && chance(0.45)) roles["eventTime"] = pick(times);
  // Now and then what is about the event time is declared where there is none, which the verb refuses.
  const timed = roles["eventTime"] !== undefined || hasTime || next() < (plain ? 0.04 : 0.2);
  if (timed && numbers.length && chance(0.25)) roles["tieBreakSeq"] = pick(numbers);
  if (timed && chance(0.2)) roles["uniqueOrder"] = next() < 0.85;
  if (timed && chance(0.15)) roles["lateness"] = length(60e9);
  if (timed && chance(0.1)) roles["assumedLag"] = length(1e9);
  if (strings.length && chance(0.35)) roles["entityKeys"] = [...new Set([pick(strings), pick(strings)])];
  const hasKeys = roles["entityKeys"] !== undefined || model.claims.some((claim) => claim.role === "entityKeys") || next() < (plain ? 0.04 : 0.2);
  if (hasKeys && chance(0.25)) roles["uniqueKeys"] = next() < 0.85;
  if (times.length && chance(0.3)) roles["knownAt"] = next() < 0.15 ? { column: pick(times), collapsed: true } : { column: pick(times) };
  if (times.length && chance(0.25)) roles["recordedAt"] = next() < 0.15 ? { column: pick(times), collapsed: true } : { column: pick(times) };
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
  if (!plain && inferred.length && chance(0.25)) {
    const claim = pick(inferred);
    roles[claim.role] = claim.role === "measures" || claim.role === "dimensions" ? [claim.say(claim.names)] : claim.say(claim.names);
  }
  // `withRoles` takes at least one role.
  if (!Object.keys(roles).length) roles["appendOnly"] = true;
  return roles as Roles;
}

const HOLDS: readonly Hold[] = ["le", "lt", "eq", "turned", "same", "and", "param", "ge", "optional", "or", "column", "not"];

/**
 * A chain whose verbs only show together, which a draw of one verb at a time meets too rarely. Each is a rule of spec
 * §8.1 that reaches across verbs:
 *
 *   - a filter on the `knownAt` column, another filter or none, and then the pick of the latest row;
 *   - a role annotated in one input of a union and inferred in another: said again on the chain, with the table as it
 *     was beside it, or said on an input beside it;
 *   - a filter that holds `knownAt`, then a declaration of `knownAt`, on that column or another, then the pick;
 *   - a filter that holds `knownAt`, then a union with inputs nothing holds, then the pick;
 *   - a table with no role at all, the pick of its latest rows, and a `knownAt` declared of what was picked;
 *   - quotes whose revisions are folded, a join with them, and a `knownAt` declared of what was joined.
 *
 * It gives the steps, and the roles of a table where the chain needs them to be other than drawn.
 */
function scripted(next: () => number, trades: TableRoles, quotes: TableRoles): Partial<Case> | undefined {
  const pick = <T>(from: readonly T[]): T => from[Math.floor(next() * from.length)]!;
  const roll = next();
  const known = (trades.annotated.knownAt ?? trades.inferred.knownAt)?.column;
  const latest: Step = { verb: "latestBy", key: ["sym"], orderBy: ["seq"] };
  if (roll < 0.07 && known !== undefined) {
    const between: Step[] = next() < 0.5 ? [{ verb: "filter", on: next() < 0.5 ? known : pick(["qty", "sym", "ts"]), hold: pick(HOLDS) }] : [];
    return { steps: [{ verb: "filter", on: known, hold: pick(HOLDS) }, ...between, latest] };
  }
  const inferred = (["eventTime", "entityKeys"] as const).filter((key) => trades.inferred[key] !== undefined && trades.annotated[key] === undefined);
  if (roll < 0.11 && inferred.length) {
    const said = { [pick(inferred)]: undefined } as Record<string, unknown>;
    for (const key of Object.keys(said)) said[key] = trades.inferred[key as "eventTime"];
    // Said on the chain or on another input: whichever says it, and wherever it stands among the inputs.
    if (next() < 0.5) return { steps: [{ verb: "withRoles", roles: said as Roles }, { verb: "union", others: next() < 0.5 ? [{}] : [{}, {}] }] };
    return { steps: [{ verb: "union", others: pick([[said], [{}, said], [said, {}]]) as Roles[] }] };
  }
  if (roll < 0.13 && known !== undefined) {
    const again = next() < 0.5 ? known : pick(["ts", "t2", "t3"].filter((time) => time !== known));
    return { steps: [{ verb: "filter", on: known, hold: pick(BOUNDING) }, { verb: "withRoles", roles: { knownAt: { column: again } } }, latest] };
  }
  if (roll < 0.15 && known !== undefined) return { steps: [{ verb: "filter", on: known, hold: pick(BOUNDING) }, { verb: "union", others: next() < 0.5 ? [{}] : [{}, {}] }, latest] };
  const declared: Step = { verb: "withRoles", roles: { knownAt: { column: pick(["ts", "t2", "t3"]) } } };
  if (roll < 0.165) return { trades: { inferred: {}, annotated: {} }, steps: [...(next() < 0.3 ? [{ verb: "sortBy", by: "ts" } as const] : []), latest, declared] };
  if (roll < 0.18) {
    const folded: TableRoles = quotes.annotated.knownAt?.collapsed ? quotes : { inferred: quotes.inferred, annotated: { ...quotes.annotated, knownAt: { column: "t2", collapsed: true } } };
    const join: Step = { verb: "join", how: pick(["inner", "left", "semi", "anti"] as const), expect: pick(["1:1", "m:1", "1:m", "m:m"] as const), on: ["sym"], suffix: "_q" };
    return { quotes: folded, steps: [join, declared] };
  }
  if (roll < 0.195) {
    const col = pick(["t2", "t3"]);
    const hold = pick(BOUNDING);
    const rename = next() < 0.5 ? [{ verb: "rename" as const, pairs: [[col, "kcol"] as const] }] : [];
    const target = rename.length ? "kcol" : col;
    return {
      trades: { inferred: {}, annotated: {} },
      steps: [{ verb: "filter", on: col, hold }, ...rename, { verb: "withRoles", roles: { knownAt: { column: target }, recordedAt: { column: target } } }, latest],
    };
  }
  if (roll < 0.21 && known !== undefined) {
    const lRec = (trades.annotated.recordedAt ?? trades.inferred.recordedAt)?.column ?? known;
    const rKnown = (quotes.annotated.knownAt ?? quotes.inferred.knownAt)?.column ?? "t2";
    const rRec = (quotes.annotated.recordedAt ?? quotes.inferred.recordedAt)?.column ?? "t2";
    return {
      trades: { inferred: trades.inferred, annotated: { ...trades.annotated, knownAt: { column: known }, recordedAt: { column: lRec } } },
      quotes: { inferred: {}, annotated: { eventTime: "ts", knownAt: { column: rKnown }, recordedAt: { column: rRec } } },
      steps: [{ verb: "asofJoin", how: pick(["left", "inner"] as const), on: ["sym"], suffix: "_q", time: [known, rKnown], direction: "backward", recordedAt: [lRec, rRec] }],
    };
  }
  if (roll < 0.225) {
    const col = known !== undefined && next() < 0.5 ? known : pick(["ts", "seq", "qty", "sym", "note"] as const);
    const isDesc = next() < 0.5;
    const tail: Step = next() < 0.5 ? latest : { verb: "drop", names: [col] };
    return {
      steps: [
        { verb: "sortBy", by: col, ...(isDesc ? { desc: true as const } : {}) },
        { verb: "after", by: col, ...(isDesc ? { desc: true as const } : {}) },
        tail,
      ],
    };
  }
  return undefined;
}

/** What a refusal is about, where it is about roles: a measure/clock role error (E-ROLE) or an inconsistent role declaration (E-TYPE). */
function about(error: ChdfError): "E-ROLE" | "E-TYPE" | undefined {
  return error.code === "E-ROLE" ? "E-ROLE" : error.code === "E-TYPE" && /^E-TYPE: Inconsistent roles:/.test(error.message) ? "E-TYPE" : undefined;
}

/** A case: roles for the two tables, and a chain of one to four steps the builders take. `plain` draws it one verb at a time and nothing more. */
export function drawCase(next: () => number, plain = false): Case {
  const trades = drawRoles(next, TRADES);
  const quotes = drawRoles(next, QUOTES, 0.8);
  const script = plain ? undefined : scripted(next, trades, quotes);
  if (script) return { trades, quotes, steps: [], ...script };
  const tables = tablesOf({ trades, quotes });
  let frame = tables.trades;
  let model = scanned(trades);
  const right = scanned(quotes);
  const steps: Step[] = [];
  let made = 0;
  const fresh = (): string => `n${++made}`;
  // After a filter on the `knownAt`/`recordedAt` column, the pick of the latest row that shows what the filter held: at once, or a step later.
  let pending = 0;
  for (let wanted = 1 + Math.floor(next() * 4), tries = 0; steps.length < wanted && tries < 50; tries++) {
    const kinds = new Map(frame.cols.map((col) => [col.name, col.rt.kind]));
    const hint = next();
    const singleSortCol =
      frame.node.kind === "sort" &&
      frame.node.keys.length === 1 &&
      frame.node.keys[0]!.expr.kind === "col" &&
      kinds.get(frame.node.keys[0]!.expr.name) !== "array"
        ? { by: frame.node.keys[0]!.expr.name, desc: frame.node.keys[0]!.dir === "desc" }
        : undefined;
    const step: Step =
      steps.length === 0 && frame.node.kind === "scan" && !frame.node.final && hint < 0.04
        ? { verb: "final" }
        : steps.length === 0 && frame.node.kind === "scan" && !frame.node.sample && hint >= 0.04 && hint < 0.08
          ? { verb: "sample" }
          : singleSortCol && hint < 0.65
            ? { verb: "after", by: singleSortCol.by, ...(singleSortCol.desc ? { desc: true as const } : {}) }
            : drawStep(next, kinds, model, fresh, false, pending > 0 && !plain ? (hint < 0.5 ? "latestBy" : hint < 0.75 ? "filter" : undefined) : undefined, plain);
    const want = expected(model, step, kinds, right, scanned(trades), new Set(frame.cols.filter((col) => col.rt.nullable).map((col) => col.name)));
    let after: Fr;
    try {
      after = apply(frame, step, tables.quotes, tables.trades);
    } catch (error) {
      // A step the builders do not take is drawn again, but for a refusal that is about roles: that one ends the case, and
      // is held to what the oracle says of the step.
      if (!(error instanceof ChdfError)) throw error;
      if (!about(error)) continue;
      steps.push(step);
      break;
    }
    steps.push(step);
    if (!("model" in want)) break;
    const known = model.claims.find((claim) => claim.role === "knownAt")?.names[0];
    const recorded = model.claims.find((claim) => claim.role === "recordedAt")?.names[0];
    pending = step.verb === "filter" && (step.on === known || step.on === recorded) ? 2 : pending - 1;
    frame = after;
    model = want.model;
  }
  return { trades, quotes, steps };
}

/**
 * Why a case does not hold, or nothing: after each step, what the frame says of its roles is what the oracle says, and
 * a refusal about roles falls where it says and nowhere else. `observe` is told of each step that held: the roles before
 * it, and after it where it built, or the refusal; and the frame the step made, or the one it was refused on.
 */
export function violates(c: Case, observe?: (step: Step, before: FrameRoles, after: FrameRoles | undefined, refused: ChdfError | undefined, frame: Fr) => void): string | undefined {
  const tables = tablesOf(c);
  const right = scanned(c.quotes);
  const base = scanned(c.trades);
  let frame = tables.trades;
  let model = base;
  const scan = differs(frame.roles(), model);
  if (scan) return `the table: ${scan}`;
  for (const [i, step] of c.steps.entries()) {
    const want = expected(model, step, new Map(frame.cols.map((col) => [col.name, col.rt.kind])), right, base, new Set(frame.cols.filter((col) => col.rt.nullable).map((col) => col.name)));
    let after: Fr | undefined;
    let refused: ChdfError | undefined;
    try {
      after = apply(frame, step, tables.quotes, tables.trades);
    } catch (error) {
      if (!(error instanceof ChdfError)) throw error;
      refused = error;
    }
    const what = `step ${i + 1}, ${step.verb}`;
    const why = refused && about(refused);
    if (!("model" in want)) {
      if (why !== want.error) return `${what}: ${refused ? refused.message.slice(0, 90) : "no error"}, where ${want.error} belongs`;
      observe?.(step, frame.roles(), undefined, refused, frame);
      return undefined;
    }
    // A refusal that is about roles, where the row gives the step roles, is wrong. One the builders make for a reason of
    // their own is not a case: a shrunk case may name a column that is gone.
    if (!after) return why ? `${what}: ${refused!.message.slice(0, 90)}, where the row gives it roles` : undefined;
    const wrong = differs(after.roles(), want.model);
    if (wrong) return `${what}: ${wrong}`;
    observe?.(step, frame.roles(), after.roles(), undefined, after);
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
