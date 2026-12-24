// The plan generator (spec §14, "Property-based"): schemas, rows and chains of verbs, drawn from
// a seed, each chain built through the real builders so that it type-checks as a caller's would.
// A case is plain data: it is replayed from its columns, rows and steps, printed when it fails,
// and shrunk by removing steps, simplifying expressions and dropping rows and columns.
//
// Nothing here reads a clock or Math.random, and nothing loads the engine: `test/ways.ts` runs
// it in a child process. What it draws is decided by the seed alone.

import { ChdfError } from "../src/errors.ts";
import { Ex, ago, coalesce, count, greatest, law, least, literal, now, nthValue, param, ranking, when } from "../src/expr.ts";
import { formula, within } from "../src/formula.ts";
import { proofOf, tableRef, type Fr } from "../src/frame.ts";
import { canonicalize } from "../src/plan.ts";
import { comparable, t, type RType, type TypeSpecImpl } from "../src/types.ts";
import { stagesOf } from "./sourcemap.ts";

/** mulberry32: a small generator with a fixed sequence for each seed. */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let x = Math.imul(a ^ (a >>> 15), 1 | a);
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}

// ---- a case, as data ---------------------------------------------------------------------

/** A value as a caller writes it. */
export type V = number | bigint | string | boolean | readonly (V | null)[] | readonly (readonly [V, V | null])[];

/** An expression: which builders to call, on what. */
export type X =
  /** A column; in a join's condition, of the right side, or of the left where `left` is set. */
  | { readonly x: "col"; readonly name: string; readonly left?: true }
  /** Lambda element parameter inside `arr.map` or `arr.filter`. */
  | { readonly x: "var" }
  /** `lit(value, type)`. */
  | { readonly x: "lit"; readonly value: V; readonly type: string }
  /** `param(name, type)`, or `param.optional`. */
  | { readonly x: "param"; readonly name: string; readonly type: string; readonly optional: boolean }
  /** The free `count()`. */
  | { readonly x: "count" }
  /** Ranking or positional window kernel under `over` (decisions 0073, 0150). */
  | { readonly x: "rank"; readonly kernel: "rowNumber" | "rank" | "denseRank" | "ntile" | "percentRank" | "cumeDist" | "nthValue"; readonly orderBy: readonly SortSpec[]; readonly n?: number; readonly arg?: X }
  /** Free-function multi-argument built-ins (`coalesce`, `greatest`, `least`). */
  | { readonly x: "multi"; readonly op: "coalesce" | "greatest" | "least"; readonly args: readonly Arg[] }
  /** `ago(back)`: now minus a length, measured from `REFERENCE_NOW` (§11.3). */
  | { readonly x: "ago"; readonly back: string }
  /** `now()`: current instant measured from `REFERENCE_NOW` (§11.3, decision 0107). */
  | { readonly x: "now" }
  /** `when([[c, v], ...], otherwise?)`. */
  | { readonly x: "when"; readonly branches: readonly (readonly [X, X])[]; readonly otherwise?: X }
  /** `arr.map`, `arr.filter`, `arr.exists`, or `arr.all`. */
  | { readonly x: "lambda"; readonly op: "map" | "filter" | "exists" | "all"; readonly on: X; readonly body: X }
  /** `column.is.label`. */
  | { readonly x: "is"; readonly on: X; readonly label: string }
  | { readonly x: "call"; readonly method: string; readonly on: X; readonly args: readonly Arg[] };

/** An argument: an expression, a plain value or list of values, `param(name)` with no type, or an options object (`{ ddof: 0 }`). */
/** An option's value: a value, or a record of them, as a halflife in rows is, or a list of records, as an order is. */
export type OptionValue = V | readonly string[] | Readonly<Record<string, V>> | readonly Readonly<Record<string, V>>[];
export type Arg = X | { readonly tuple: readonly X[] } | { readonly v: V | readonly V[] } | { readonly p: string; readonly optional: boolean } | { readonly o: Readonly<Record<string, OptionValue>> } | { readonly t: string };

export interface SortSpec { readonly by: string | X; readonly dir?: "asc" | "desc"; readonly nulls?: "first" | "last" }
type NamedX = readonly [name: string, value: X];

/** A value list's search (spec §4.4): the text, or a parameter written without a type, and how it matches. */
interface Search { readonly search?: string | { readonly p: string; readonly optional: boolean }; readonly match?: "contains"; readonly ignoreCase?: false }

/** One verb. A plan is replayed from its steps. */
export type Step =
  | { readonly verb: "filter"; readonly predicates: readonly X[] }
  | { readonly verb: "select"; readonly names: readonly string[] }
  | { readonly verb: "selectAs"; readonly exprs: readonly NamedX[] }
  | { readonly verb: "assign"; readonly exprs: readonly NamedX[] }
  | { readonly verb: "drop"; readonly names: readonly string[] }
  | { readonly verb: "rename"; readonly pairs: readonly (readonly [from: string, to: string])[] }
  | { readonly verb: "sortBy"; readonly keys: readonly SortSpec[] }
  | { readonly verb: "limit"; readonly n: number; readonly offset: number }
  | { readonly verb: "limitBy"; readonly n: number; readonly by: readonly string[]; readonly offset: number }
  | { readonly verb: "distinct" }
  /** `groupBy(keys).agg(...)`, or `agg(...)` when `keys` is null. */
  | { readonly verb: "agg"; readonly keys: readonly string[] | null; readonly dropNull: boolean; readonly measures: readonly NamedX[] }
  | ({ readonly verb: "valueCounts"; readonly column: string; readonly order: "count" | "value"; readonly dropNull: boolean } & Search)
  | ({ readonly verb: "distinctValues"; readonly column: string; readonly dropNull: boolean } & Search)
  /** `pipe((f) => f.untyped().typed())`: three verbs that change nothing. */
  | { readonly verb: "pipe" }
  /** `nanToNull(...columns)`: turns Float NaN into NULL across float columns (A18). */
  | { readonly verb: "nanToNull"; readonly columns?: readonly string[] }
  /** `withRoles({ knownAt: { column } })`: when each row is known, which a join may keep (§8.1). It writes no SQL. */
  | { readonly verb: "knownAt"; readonly column: string }
  /** `last(back, { on })`: the rows of the last `back` of time on a time column, measured from `REFERENCE_NOW` (§11.3). */
  | { readonly verb: "last"; readonly back: string; readonly on: string }
  /** A law about the frame: proved, where the algebra or the types prove it, or else assumed (spec §8.3). It writes no SQL. */
  | { readonly verb: "expect"; readonly law: "unique" | "notNull" | "causal"; readonly columns: readonly string[]; readonly granularity?: "time" | "sequence"; readonly assume: boolean }
  /**
   * Follows the step whose parameters it binds. `undefined` omits an optional one (S26). The optional ones named in
   * `late` are not bound where the plan is compiled: whoever runs it sends each, set to its value or omitted, behind
   * its presence flag (spec §10).
   */
  | { readonly verb: "bind"; readonly values: Readonly<Record<string, V | readonly V[] | undefined>>; readonly late?: readonly string[] }
  /**
   * A join with the table the chain began with, read through the chain `right`; `where` reads the right side, and the left where a
   * column says so. The table is the case's: a join of the table with itself, each side as a chain draws it.
   */
  /** `cached(ttl)`: sets the plan's quantize grid (§11.3). */
  | { readonly verb: "cached"; readonly ttl: string }
  /** `resample(every, { on, by, tz, label, fill }).agg(measures)`: time bucketing and gap filling (T2, S15/buckets, S16). */
  | {
      readonly verb: "resample";
      readonly every: string;
      readonly on: string;
      readonly by?: readonly string[];
      readonly tz?: string;
      readonly label?: "left" | "right";
      readonly fill?: "none" | "zero" | "locf" | "linear" | { readonly policy: "zero" | "locf" | "linear"; readonly stalenessCap: string };
      readonly measures: readonly NamedX[];
    }
  /** `latestBy({ key, orderBy })`: one whole row per key, last in `orderBy` (T4, S10). */
  | {
      readonly verb: "latestBy";
      readonly key: readonly string[];
      readonly orderBy: readonly SortSpec[];
    }
  /** `withRoles({ entityKey, eventTime, tieBreakSeq })`: sets frame roles for §8.5 defaults. It writes no SQL. */
  | {
      readonly verb: "setRoles";
      readonly entityKey?: readonly string[];
      readonly eventTime?: string;
      readonly tieBreakSeq?: string;
    }
  | {
      readonly verb: "join";
      readonly how: "inner" | "left" | "full" | "semi" | "anti";
      readonly on: readonly string[];
      readonly right: readonly Step[];
      readonly where: readonly X[];
      readonly nullsEqual: boolean;
      readonly expect: "1:1" | "m:1" | "1:m" | "m:m";
      readonly suffix: string;
      /** `knownAt: "later"`, where both sides say when a row is known (decision 0062). */
      readonly knownAt?: true;
    }
  /** `union(...others)`: concatenate frames of identical schema in the first frame's column order (J3, §5.2). */
  | {
      readonly verb: "union";
      readonly others: readonly (readonly Step[])[];
    }
  /** `asofJoin(right, opts)`: as-of time join with exact/strict direction, tolerance, S10 tieBreak, and validateMatch (J2, S20). */
  | {
      readonly verb: "asofJoin";
      readonly how: "inner" | "left";
      readonly on: readonly string[];
      readonly time: readonly [string, string];
      readonly direction: "backward" | "forward";
      readonly allowExact: boolean;
      readonly tolerance?: string;
      readonly tieBreak: "unique" | readonly string[];
      readonly validateMatch?: { readonly valid: X; readonly as: string };
      readonly suffix: string;
      readonly right: readonly Step[];
    };

export interface Case {
  readonly table: string;
  /** Name and type text, in order. */
  readonly columns: readonly (readonly [name: string, type: string])[];
  readonly rows: readonly (readonly (V | null)[])[];
  readonly steps: readonly Step[];
}

/** The database every generated table is in. */
export const DATABASE = "ref";

/**
 * The instant every generated plan is compiled and interpreted as of (§11.3): one of the pool's times, so that a relative time of no
 * length, the upper bound of `last`, falls on a value a table holds.
 */
export const REFERENCE_NOW = "2026-01-01T00:00:00Z";
export const REFERENCE_NOW_NS = BigInt(Date.parse(REFERENCE_NOW)) * 1_000_000n;
/**
 * How far back a relative time goes: a tick of each precision, and lengths that land on values of the pool, 1999-12-31 23:59:59 and
 * the epoch, so that both sides of a bound are drawn. None reaches before 1677, where a relative time cannot be sent.
 */
const BACKS = ["1ns", "1ms", "1s", "1h", "1d", "820540801s", "820540800999ms", "20454d", "56d"];

// ---- types ------------------------------------------------------------------------------

const BASE: readonly TypeSpecImpl[] = [
  t.Int8, t.Int16, t.Int32, t.Int64, t.Int128, t.Int256, t.UInt8, t.UInt16, t.UInt32, t.UInt64, t.UInt128, t.UInt256,
  t.Float32, t.Float64, t.Decimal(9, 2), t.Decimal(18, 4), t.Decimal(38, 10),
  t.Bool, t.String, t.FixedString(3), t.Enum("open", "paid", "it's"),
  t.Date, t.Date32, t.DateTime("UTC"), t.DateTime64(3, "UTC"), t.DateTime64(6, "UTC"), t.UUID, t.IPv4, t.IPv6,
];
const REGISTRY = new Map<string, TypeSpecImpl>();
for (const spec of BASE) for (const made of [spec, t.Nullable(spec)]) REGISTRY.set(made.text, made);
for (const made of [t.LowCardinality(t.String), t.LowCardinality(t.Nullable(t.String))]) REGISTRY.set(made.text, made);

/** The types a generated column may have, by their text (unchanged so existing seeds stay identical). */
export const TYPES: readonly string[] = [...REGISTRY.keys()];

// Composite types registered for `exprCase` (A18) without altering `TYPES` for existing seeds.
for (const made of [
  t.Array(t.Int32),
  t.Array(t.Nullable(t.Int32)),
  t.Array(t.String),
  t.Array(t.Float64),
  t.Array(t.LowCardinality(t.String)),
  t.Map(t.String, t.Int32),
  t.Map(t.String, t.Nullable(t.String)),
  t.Map(t.String, t.Float64),
  // Additional temporal types for `temporalCase` (T5) without altering `TYPES` for existing seeds.
  t.DateTime("America/New_York"),
  t.DateTime64(3, "America/New_York"),
  t.DateTime64(3, "Asia/Kolkata"),
  t.DateTime64(9, "UTC"),
  t.Nullable(t.DateTime64(9, "UTC")),
  // Additional partner types for A11c/#222 join pairs without altering `TYPES` for existing seeds.
  t.FixedString(4),
  t.Nullable(t.FixedString(4)),
  t.FixedString(5),
  t.Nullable(t.FixedString(5)),
  t.Enum("paid", "open", "other"),
  t.Nullable(t.Enum("paid", "open", "other")),
  // Numbered Enum16 with negative and >127 codes (#211, decision 0108).
  t.Enum16({ neg: -10, high: 300 }),
]) REGISTRY.set(made.text, made);
/** Drawn more often than the rest: most of what is built is arithmetic and reductions. */
const FAVOURED = ["Int32", "Nullable(Int32)", "UInt8", "Int64", "UInt32", "Float64", "Nullable(Float64)", "String", "Nullable(String)", "Int8", "UInt64", "Bool"];

export function spec(text: string): TypeSpecImpl {
  const found = REGISTRY.get(text);
  if (!found) throw new Error(`the generator has no type ${text}`);
  return found;
}

// ---- values -----------------------------------------------------------------------------

const STRINGS = ["", "a", "b", "SPY", "aa", "A", "a ", "été 日本", "x'; DROP TABLE ref.canary; --", "a\0b", "2024", "tab\there", "\\N", "￥", "\u{1f600}", "NaN"];
const NAMES = ["a", "b", "c", "d", "n", "total", "2024", "0", "x y", "né", "__proto__", "constructor", "`q`", "then", "it's"];

/** What a column of this type may hold: the everyday values, drawn three times in four, and the edges. */
export function pool(rt: RType, strings: readonly string[] = STRINGS): { readonly common: readonly V[]; readonly edge: readonly V[] } {
  switch (rt.kind) {
    case "int": {
      const bits = BigInt(rt.bits ?? 64);
      const [min, max] = rt.signed === false ? [0n, (1n << bits) - 1n] : [-(1n << (bits - 1n)), (1n << (bits - 1n)) - 1n];
      return { common: [0, 1, 2, 3, 7, 100, ...(rt.signed === false ? [] : [-1, -3])], edge: [max, max - 1n, min, ...(rt.signed === false ? [] : [min + 1n])] };
    }
    case "float":
      return rt.bits === 32
        ? { common: [0, 0.5, 1.5, -2.25, 3, 100, 1], edge: [-0, NaN, Infinity, -Infinity, 0.1, 16777216, 3.4028234663852886e38, 1e-45] }
        : { common: [0, 0.5, 1.5, -2.25, 3, 100, 1, -7.75], edge: [-0, NaN, Infinity, -Infinity, 0.1, 1e21, -2.5e-7, 5e-324, 1.7976931348623157e308] };
    case "decimal": {
      const [digits, scale] = [rt.bits ?? 38, rt.scale ?? 0];
      const most = `${"9".repeat(digits - scale)}.${"9".repeat(scale)}`;
      return { common: ["0", "1.5", "3", "-12.25", "1.50"], edge: [most, `-${most}`, `0.${"0".repeat(scale - 1)}1`] };
    }
    case "string": return rt.text.startsWith("FixedString") ? { common: ["", "a", "ab", "abc"], edge: ["é", "a\0"] } : { common: strings.slice(0, 5), edge: strings.slice(5) };
    case "enum": return { common: rt.labels ?? [], edge: [] };
    case "bool": return { common: [true, false], edge: [] };
    case "date": return { common: ["2026-01-01", "2024-02-29"], edge: rt.text === "Date" ? ["1970-01-01", "2149-06-06"] : ["1900-01-01", "1969-12-31", "2149-06-07"] };
    case "time":
      return rt.text.startsWith("DateTime64")
        ? { common: ["2026-01-01T00:00:00Z", "2026-01-01T00:00:00.001Z"], edge: ["1999-12-31T23:59:59.999Z", "1969-07-20T20:17:40Z", "1970-01-01T00:00:00Z"] }
        : { common: ["2026-01-01T00:00:00Z", "1999-12-31T23:59:59Z"], edge: ["1970-01-01T00:00:00Z", "2106-02-07T06:28:15Z"] };
    case "uuid": return { common: ["61f0c404-5cb3-11e7-907b-a6006ad3dba0", "0189abcd-0000-7000-8000-00000000000f"], edge: ["00000000-0000-0000-0000-000000000000", "ffffffff-ffff-ffff-ffff-ffffffffffff"] };
    case "ip": return rt.text === "IPv4" ? { common: ["192.168.0.1", "10.0.0.2"], edge: ["0.0.0.0", "255.255.255.255"] } : { common: ["2001:db8::1", "::1"], edge: ["::", "::ffff:1.2.3.4"] };
    case "array": {
      const inner = pool(rt.item!, strings);
      const [c0, c1, c2] = [inner.common[0]!, inner.common[1] ?? inner.common[0]!, inner.common[2] ?? inner.common[0]!];
      const common: V[] = [[], [c0], [c0, c1], [c1, c2, c0]];
      const edge: V[] = rt.item!.nullable ? [[null], [c0, null, c1]] : inner.edge.length ? [[inner.edge[0]!], [c0, inner.edge[0]!]] : [];
      return { common, edge };
    }
    case "map": {
      const vals = pool(rt.item!, strings);
      const [v0, v1] = [vals.common[0]!, vals.common[1] ?? vals.common[0]!];
      const common: V[] = [[], [["a", v0]], [["a", v0], ["b", v1]], [["SPY", v1], ["", v0]]];
      const edge: V[] = rt.item!.nullable ? [[["a", null]], [["a", null], ["b", v0]]] : [[["été", v0], ["b", v1]]];
      return { common, edge };
    }
    default: return { common: [], edge: [] };
  }
}

// ---- replaying a case ---------------------------------------------------------------------

/** What replaying has called since the last `reached.clear()`: `Frame.<verb>`, `<grain>:<kind>:<method>`, and the constructors. */
export const reached = new Set<string>();

type Row = Record<string, any>;

export function build(x: X, row: Row, left?: Row, lam?: Ex): any {
  switch (x.x) {
    case "col": {
      const found = (x.left ? left ?? {} : row)[x.name];
      if (!(found instanceof Ex)) throw new ChdfError("E-NAME", `There is no column ${JSON.stringify(x.name)}.`);
      return found;
    }
    case "var":
      if (!lam) throw new ChdfError("E-IR", "var outside lambda");
      return lam;
    case "lit":
      reached.add("lit");
      return literal(x.value, spec(x.type));
    case "param":
      reached.add(x.optional ? "param.optional" : "param");
      return (x.optional ? param.optional : param)(x.name, spec(x.type));
    case "count":
      reached.add("count");
      return count();
    case "rank": {
      reached.add(x.kernel);
      const ord = { orderBy: x.orderBy.map((key) => ({ ...key, by: typeof key.by === "string" ? key.by : build(key.by, row, left, lam) })) };
      if (x.kernel === "ntile") return ranking("ntile", ord, x.n ?? 2);
      if (x.kernel === "nthValue") return nthValue(build(x.arg!, row, left, lam), x.n ?? 1, ord);
      return ranking(x.kernel, ord);
    }
    case "multi":
      reached.add(x.op);
      return (x.op === "coalesce" ? coalesce : x.op === "greatest" ? greatest : least)(...(x.args.map((arg) => argument(arg, row, left, lam)) as [never, never]));
    case "ago":
      reached.add("ago");
      return ago(x.back);
    case "now":
      reached.add("now");
      return now();
    case "when": {
      reached.add("when");
      const branches = x.branches.map(([c, v]) => [build(c, row, left, lam), build(v, row, left, lam)] as const);
      return x.otherwise ? when(branches as never, build(x.otherwise, row, left, lam)) : when(branches as never);
    }
    case "lambda": {
      const on = build(x.on, row, left, lam) as Ex & { arr: { map(f: (e: Ex) => Ex): Ex; filter(f: (e: Ex) => Ex): Ex; exists(f: (e: Ex) => Ex): Ex; all(f: (e: Ex) => Ex): Ex } };
      const made = on.arr[x.op]((el: Ex) => build(x.body, row, left, el));
      reached.add(`${on.grain}:${on.rt.kind}:arr.${x.op}`);
      return made;
    }
    case "is": {
      const made = build(x.on, row, left, lam).is?.[x.label];
      if (!(made instanceof Ex)) throw new ChdfError("E-NAME", `There is no label ${JSON.stringify(x.label)}.`);
      reached.add("is");
      return made;
    }
    case "call": {
      if (x.method === "expr") return written(x.on, row, left);
      const on = build(x.on, row, left, lam) as Ex & Record<string, (...args: unknown[]) => unknown>;
      // A built-in is a method of a namespace: `str.lower` is `on.str.lower`.
      const [space, method] = x.method.includes(".") ? (x.method.split(".") as [string, string]) : [undefined, x.method];
      const target = (space ? (on as unknown as Record<string, Record<string, (...args: unknown[]) => unknown>>)[space] : on)!;
      const args = x.args.map((arg) => argument(arg, row, left, lam));
      const made = target[method]!(...args);
      if (before0045 && refusedBefore(x.method, on, args[0])) throw new ChdfError("E-CAPABILITY", `${x.method} with a decimal was specified and not built before decision 0045`);
      reached.add(`${on.grain}:${on.rt.kind}:${x.method}`);
      return made;
    }
  }
}

/** What an argument is given to its method as. */
function argument(arg: Arg, row: Row, left?: Row, lam?: Ex): unknown {
  if ("x" in arg) return build(arg, row, left, lam);
  if ("tuple" in arg) return arg.tuple.map((item) => build(item, row, left, lam));
  if ("v" in arg) return arg.v;
  if ("o" in arg) return arg.o;
  if ("t" in arg) return spec(arg.t);
  reached.add(arg.optional ? "param.optional" : "param");
  return (arg.optional ? param.optional : param)(arg.p);
}

/** The methods a formula writes as operators (spec §5.4). */
const OPERATORS: Readonly<Record<string, string>> = { add: "+", sub: "-", mul: "*", div: "/", mod: "%", pow: "^", eq: "=", ne: "!=", lt: "<", le: "<=", gt: ">", ge: ">=", and: "and", or: "or" };
/** The built-ins a formula calls with their receiver first, where their arguments are values. */
const CALLED = new Set(["unbrand", "str.len", "str.lower", "str.upper", "str.slice", "str.contains", "str.startsWith", "str.endsWith", "str.like", "str.concat", "str.replace", "str.trim", "str.trimLeft", "str.trimRight", "str.split", "str.match", "str.extract", "str.replaceRegex", "str.padLeft", "str.padRight", "str.position", "bytes.len", "bytes.slice", "dt.floorDate", "dt.dayOfWeek", "dt.week", "dt.quarter", "dt.format", "dt.parse", "arr.len", "arr.at", "arr.contains", "arr.distinct", "arr.sort", "arr.sum", "keys", "plus", "minus", "lastDayOfMonth", "isEndOfMonth", "addMonths", "addDays", "addYears", "addWeeks", "startOfWeek", "startOfMonth", "startOfQuarter", "startOfYear", "endOfQuarter", "endOfYear", "round", "floor", "ceil", "sign", "ln", "log2", "log10", "exp", "sqrt", "erf", "erfc", "coalesce", "greatest", "least"]);

/**
 * `x` written as a formula and read by `expr` (spec §5.4, decision 0059), held to the tree its fluent form builds: an operator
 * for each method that is one, a call for each built-in, a name for each column, a literal for a plain value the formula spells
 * exactly as the method is given it, and an interpolation for everything else, the subtree built fluently. In a join's condition
 * a name says no side, so there each column is interpolated.
 */
function written(x: X, row: Row, left?: Row): Ex {
  reached.add("expr");
  const strings: string[] = [""];
  const values: unknown[] = [];
  const text = (more: string): void => {
    strings[strings.length - 1] += more;
  };
  const value = (made: unknown): void => {
    values.push(made);
    strings.push("");
  };
  const literal = (v: V | readonly V[]): void => {
    if (typeof v === "number" && Number.isSafeInteger(v) && v >= 0 && !Object.is(v, -0)) text(String(v));
    else if (typeof v === "string") text(`'${v.replace(/'/g, "''")}'`);
    else if (typeof v === "boolean") text(String(v));
    else value(v);
  };
  const plain = (arg: Arg): boolean => "x" in arg || ("v" in arg && !Array.isArray(arg.v));
  const write = (part: X): void => {
    if (part.x === "col" && left === undefined) return text(`"${part.name.replace(/"/g, '""')}"`);
    if (part.x === "call" && OPERATORS[part.method] && part.args.length === 1 && plain(part.args[0]!)) {
      text("(");
      write(part.on);
      text(` ${OPERATORS[part.method]} `);
      const [arg] = part.args as [Arg];
      "x" in arg ? write(arg) : literal((arg as { v: V }).v);
      return text(")");
    }
    if (part.x === "call" && (part.method === "neg" || part.method === "not") && part.args.length === 0) {
      text(part.method === "neg" ? "(-" : "(not ");
      write(part.on);
      return text(")");
    }
    if (part.x === "call" && CALLED.has(part.method) && part.args.every((arg) => "v" in arg && !Array.isArray(arg.v))) {
      text(`${part.method}(`);
      write(part.on);
      for (const arg of part.args) text(", "), literal((arg as { v: V }).v);
      return text(")");
    }
    value(build(part, row, left));
  };
  write(x);
  const shown = JSON.stringify(strings.join("${}"));
  let made: Ex;
  try {
    made = within(left === undefined ? [row] : [left, row], () => formula(strings, ...values));
  } catch (error) {
    if (!(error instanceof ChdfError)) throw error;
    // What the formula refuses, its fluent form refuses with the same code; anything else is a defect of one of them.
    try {
      build(x, row, left);
    } catch (fluent) {
      if (fluent instanceof ChdfError && fluent.code === error.code) throw fluent;
    }
    throw new Error(`The formula ${shown} is refused (${error.message}), and its fluent form is not refused so`);
  }
  const fluent = build(x, row, left) as Ex;
  const [a, b] = [made, fluent].map((one) => canonicalize({ irVersion: "0", root: { kind: "project", source: { kind: "scan", database: "d", table: "t", final: false }, mode: "select", exprs: [["v", one.node]] } } as never));
  if (a !== b) throw new Error(`The formula ${shown} builds another tree than its fluent form:\n  ${a}\n  ${b}`);
  return made;
}

/**
 * Set while a case is drawn without what decision 0045 built (`Options.numerics` false). Until that decision the builders refused
 * by name the arithmetic and the quotient of a decimal, a decimal widened, its mean, and wavg with a decimal on either side, and a
 * drawing kept what stood or drew again. There the same calls are refused again, so that a seed draws the case it drew before.
 */
let before0045 = false;
function refusedBefore(method: string, on: Ex, first: unknown): boolean {
  const other = first instanceof Ex ? first.rt.kind : on.rt.kind;
  const decimal = on.rt.kind === "decimal" || other === "decimal";
  const float = on.rt.kind === "float" || other === "float";
  switch (method) {
    case "add": case "sub": case "mul": case "div": return decimal && !float;
    case "widen": case "mean": return on.rt.kind === "decimal";
    case "wavg": return decimal;
    default: return false;
  }
}
/** `draw`, with decimals as the builders took them before decision 0045 where `options.numerics` is false. */
function drawn<T>(options: Pick<Options, "numerics">, draw: () => T): T {
  const was = before0045;
  before0045 = options.numerics === false;
  try {
    return draw();
  } finally {
    before0045 = was;
  }
}

/** The type of an expression built on a frame as it stands: what the builders give it. */
export const typeOf = (x: X, frame: Fr): RType => (build(x, frame.c) as Ex).rt;

const record = (row: Row, exprs: readonly NamedX[]): Row => Object.fromEntries(exprs.map(([name, x]) => [name, build(x, row)]));

/** One verb, called as a caller would. Throws, as the verb does, where the step is not valid for this frame. */
export function applyStep(frame: Fr, step: Step): Fr {
  reached.add(`Frame.${step.verb === "selectAs" ? "select" : step.verb === "agg" && step.keys ? "groupBy" : step.verb}`);
  switch (step.verb) {
    case "filter": return frame.filter(...step.predicates.map((p) => (r: Row) => build(p, r)));
    case "select": return frame.select(...step.names);
    case "selectAs": return frame.select((r: Row) => record(r, step.exprs));
    case "assign": return frame.assign((r: Row) => record(r, step.exprs));
    case "drop": return frame.drop(...step.names);
    case "rename": return frame.rename(Object.fromEntries(step.pairs));
    case "sortBy":
      return frame.sortBy(
        ...step.keys.map((key) => {
          if (typeof key.by !== "string") return { by: build(key.by, frame.c), ...(key.dir ? { dir: key.dir } : {}), ...(key.nulls ? { nulls: key.nulls } : {}) };
          if (!key.dir && !key.nulls) return key.by;
          reached.add("Frame.col").add("Frame.c");
          return { by: frame.col(key.by), ...(key.dir ? { dir: key.dir } : {}), ...(key.nulls ? { nulls: key.nulls } : {}) };
        }),
      );
    case "limit": return frame.limit(step.n, { offset: step.offset });
    case "limitBy": return frame.limitBy(step.n, { by: step.by.length === 1 ? step.by[0]! : [...step.by], ...(step.offset ? { offset: step.offset } : {}) });
    case "distinct": return frame.distinct();
    case "agg": {
      reached.add("Grouped.agg");
      const measures = (r: Row): Row => record(r, step.measures);
      return step.keys ? frame.groupBy(step.keys, { dropNull: step.dropNull }).agg(measures) : frame.agg(measures);
    }
    case "valueCounts": return frame.valueCounts(step.column, { order: step.order, dropNull: step.dropNull, ...searchOf(step) });
    case "distinctValues": return frame.distinctValues(step.column, { dropNull: step.dropNull, ...searchOf(step) });
    case "pipe":
      reached.add("Frame.untyped").add("Frame.typed").add("Frame.tap");
      return frame.pipe((f) => f.tap(() => {}).untyped().typed());
    case "nanToNull":
      return frame.nanToNull();
    case "knownAt": return frame.withRoles({ knownAt: { column: step.column } });
    case "last": return frame.last(step.back, { on: step.on });
    case "expect":
      reached.add(`law.${step.law}`);
      return frame.expect(
        step.law === "causal"
          ? law.causal(step.granularity ? { granularity: step.granularity } : undefined)
          : step.law === "unique"
            ? law.unique(...(step.columns as [string]))
            : law.notNull(...(step.columns as [string])),
        step.assume ? { assume: true } : undefined,
      );
    case "bind": return frame.bind(Object.fromEntries(Object.entries(step.values).filter(([name]) => !step.late?.includes(name))));
    case "cached": return frame.cached(step.ttl);
    case "resample": {
      reached.add("Resampled.agg");
      const measures = (r: Row): Row => record(r, step.measures);
      return frame.resample(step.every, {
        on: step.on,
        ...(step.by?.length ? { by: step.by } : {}),
        ...(step.tz !== undefined ? { tz: step.tz } : {}),
        ...(step.label !== undefined ? { label: step.label } : {}),
        ...(step.fill !== undefined ? { fill: step.fill } : {}),
      }).agg(measures);
    }
    case "latestBy":
      return frame.latestBy({
        key: step.key.length === 1 ? step.key[0]! : [...step.key],
        orderBy: step.orderBy.map((key) =>
          typeof key.by !== "string"
            ? { by: build(key.by, frame.c), ...(key.dir ? { dir: key.dir } : {}), ...(key.nulls ? { nulls: key.nulls } : {}) }
            : !key.dir && !key.nulls
              ? key.by
              : { by: key.by, ...(key.dir ? { dir: key.dir } : {}), ...(key.nulls ? { nulls: key.nulls } : {}) },
        ),
      });
    case "setRoles":
      return frame.withRoles({
        ...(step.entityKey ? { entityKeys: [...step.entityKey] } : {}),
        ...(step.eventTime ? { eventTime: step.eventTime } : {}),
        ...(step.tieBreakSeq ? { tieBreakSeq: step.tieBreakSeq } : {}),
      });
    case "join": {
      const base = beneath(frame);
      return frame.join(applySteps(tableOf(base, base.database), step.right), {
        on: [...step.on],
        how: step.how,
        ...(step.where.length ? { where: (l: Row, r: Row) => step.where.map((x) => build(x, r, l)) } : {}),
        ...(step.nullsEqual ? { nullsEqual: true } : {}),
        ...(step.expect !== "m:m" ? { expect: step.expect } : {}),
        ...(step.suffix !== "_right" ? { suffix: step.suffix } : {}),
        ...(step.knownAt ? { knownAt: "later" as const } : {}),
      });
    }
    case "union": {
      const b = beneath(frame);
      const base = tableOf(b, b.database);
      return frame.union(...step.others.map((branch) => applySteps(base, branch)));
    }
    case "asofJoin": {
      const base = beneath(frame);
      return frame.asofJoin(applySteps(tableOf(base, base.database), step.right), {
        ...(step.on.length ? { on: [...step.on] } : {}),
        time: [...step.time],
        how: step.how,
        direction: step.direction,
        allowExact: step.allowExact,
        ...(step.tolerance !== undefined ? { tolerance: step.tolerance } : {}),
        tieBreak: step.tieBreak === "unique" ? "unique" : [...step.tieBreak],
        ...(step.validateMatch ? { validateMatch: { valid: (r: Row) => build(step.validateMatch!.valid, r), as: step.validateMatch.as } } : {}),
        ...(step.suffix !== "_right" ? { suffix: step.suffix } : {}),
      });
    }
  }
}

/** The columns of each table `tableOf` made, by name: what a join or union reads its other inputs from. */
const TABLES = new Map<string, Case["columns"]>();

/** The table a frame's chain began with: down its sources, down the left side of a join, and down the first input of a union. */
function beneath(frame: Fr): Pick<Case, "table" | "columns"> & { readonly database: string } {
  let node = frame.toIR().root as { kind: string; source?: unknown; left?: unknown; inputs?: readonly unknown[]; database?: string; table?: string };
  while (node.kind !== "scan") node = (node.source ?? node.left ?? node.inputs?.[0]) as typeof node;
  return { database: node.database!, table: node.table!, columns: TABLES.get(`${node.database!}.${node.table!}`) ?? TABLES.get(node.table!)! };
}

export const applySteps = (frame: Fr, steps: readonly Step[]): Fr => steps.reduce(applyStep, frame);

/** The frame a case's table is: an offline `tableRef` with its columns. */
export function tableOf(c: Pick<Case, "table" | "columns">, database: string = DATABASE): Fr {
  TABLES.set(`${database}.${c.table}`, c.columns);
  TABLES.set(c.table, c.columns);
  return tableRef(database, c.table, Object.fromEntries(c.columns.map(([name, type]) => [name, spec(type)])));
}

/** The search options of a value list's step, as the builders take them. */
function searchOf(step: Search): { search?: string | ReturnType<typeof param>; match?: "contains"; ignoreCase?: false } {
  if (step.search === undefined) return {};
  const search = typeof step.search === "string" ? step.search : (step.search.optional ? param.optional : param)(step.search.p);
  if (typeof step.search !== "string") reached.add(step.search.optional ? "param.optional" : "param");
  return { search, ...(step.match ? { match: step.match } : {}), ...(step.ignoreCase === false ? { ignoreCase: false } : {}) };
}

/** The case as a frame. Throws where it is not one: a step that names a column an earlier step no longer makes. */
export const frameOf = (c: Case, database: string = DATABASE): Fr => applySteps(tableOf(c, database), c.steps);

/** Every value a case binds where its plan is compiled, by parameter name; with `late`, what is sent when it runs instead. */
export function bindingsOf(c: Pick<Case, "steps">, late = false): Map<string, unknown> {
  const bound = new Map<string, unknown>();
  for (const step of c.steps) if (step.verb === "bind") for (const [name, value] of Object.entries(step.values)) if ((step.late?.includes(name) ?? false) === late) bound.set(name, value);
  return bound;
}

/** The parameters a case leaves for whoever runs it and sets, with the value of each. One it omits is not here. */
export const sentOf = (c: Pick<Case, "steps">): Record<string, unknown> => Object.fromEntries([...bindingsOf(c, true)].filter(([, value]) => value !== undefined));

/** A case as text a person can read and paste: bigints as `1n`, and the rest as JSON. */
export function show(value: unknown): string {
  return JSON.stringify(value, (_, v: unknown) => (typeof v === "bigint" ? `${v}n` : typeof v === "number" && !Number.isFinite(v) ? String(v) : Object.is(v, -0) ? "-0" : v === undefined ? "undefined" : v));
}

// ---- drawing ------------------------------------------------------------------------------

export interface Options {
  /** Column and alias names. */
  readonly names?: readonly string[];
  /** What String columns and literals hold. */
  readonly strings?: readonly string[];
  /** Whether to draw parameters. Default true. */
  readonly params?: boolean;
  /** What the names of the parameters drawn begin with, so that two drawings of one case name none twice. Default "p". */
  readonly prefix?: string;
  /** Whether to leave optional parameters unbound where the plan is compiled, for whoever runs it to send. Default true. */
  readonly late?: boolean;
  /** Whether to draw a tail after the chain (`tailSteps`). Default true. The chain before it is what the generator draws without one. */
  readonly tails?: boolean;
  /**
   * Whether to draw what decision 0041 added: the reductions it lowered, distinct, and copies of rows with the other zero. Default
   * true. Without them a seed draws what it drew before, from the same streams.
   */
  readonly reductions?: boolean;
  /**
   * Whether to draw what decision 0045 added: the arithmetic and the quotient of a decimal, a decimal widened and its mean, which
   * the main stream draws once the builders take them, and floordiv, mod and a decimal's wavg, from a stream of their own. Default
   * true. Without them a seed draws what it drew before, from the same streams.
   */
  readonly numerics?: boolean;
  /**
   * Whether to draw what decision 0058 lowered: first, last and ewm, ordered by a key set the frame proves unique, from a stream of its
   * own. Default true. Without them a seed draws what it drew before.
   */
  readonly orders?: boolean;
  /**
   * Whether to write an expression now and then as a formula, read by expr and held to its fluent form (decision 0059), from a
   * stream of its own. Default true. Without it a seed draws what it drew before.
   */
  readonly formulas?: boolean;
  /** Draw relative times, `ago()` and `last`, from a stream of their own (#229). Default: yes. */
  readonly relatives?: boolean;
  /** Draw windows, reductions `over` a partition, running or rolling over rows in an order, from a stream of their own (#253–#255). Default: yes. */
  readonly windows?: boolean;
  /** The types a generated column may have, in place of the generator's own: a table made for one kind of expression. */
  readonly types?: readonly string[];
  /** Prefix for the generated table name. Default `"t"`. */
  readonly tablePrefix?: string;
  /** Asked of the steps so far after each draw. A step it refuses is drawn again: the differential test refuses what the spec leaves open. */
  readonly accept?: (steps: readonly Step[]) => boolean;
}

/** A table: 1 to 6 columns and 0 to 8 rows, with NULLs, edge values and repeated rows. One table in ten is empty. */
export function generateData(seed: number, table: string, options: Options = {}): Pick<Case, "table" | "columns" | "rows"> {
  const next = rng(seed ^ 0x5bd1e995);
  const pick = <T>(from: readonly T[]): T => from[Math.floor(next() * from.length)]!;
  const names = [...(options.names ?? NAMES)];
  const columns: [string, string][] = [];
  for (let i = 1 + Math.floor(next() * 6); i > 0 && names.length; i--) {
    const name = names.splice(Math.floor(next() * names.length), 1)[0]!;
    columns.push([name, options.types ? pick(options.types) : next() < 0.6 ? pick(FAVOURED) : pick(TYPES)]);
  }
  // A column is tame or wild: a tame one holds no edge value, so that sums and orders over it are decided.
  const drawn = columns.map(([, type]) => ({ rt: spec(type).rt, values: pool(spec(type).rt, options.strings), wild: next() < 0.5 }));
  const rows: (V | null)[][] = [];
  const count = next() < 0.1 ? 0 : 1 + Math.floor(next() * 8);
  while (rows.length < count) {
    if (rows.length && next() < 0.25) {
      rows.push([...pick(rows)]);
      continue;
    }
    rows.push(drawn.map(({ rt, values, wild }) => (rt.nullable && next() < 0.25 ? null : wild && values.edge.length && next() < 0.35 ? pick(values.edge) : pick(values.common))));
  }
  // From a stream of its own, so that a seed still draws the rows it drew before: now and then a copy of a row with a zero of a float
  // column, with the other zero there. -0 and 0 are one value under distinct and two by their bits (S5, decision 0041).
  const side = rng(seed ^ 0x3c6ef372);
  if (options.reductions !== false) drawn.forEach(({ rt }, j) => {
    if (rt.kind !== "float" || side() >= 0.8) return;
    const zero = rows.find((row) => row[j] === 0);
    if (zero) rows.push(zero.map((v, i) => (i === j ? -0 : v)));
  });
  return { table, columns, rows };
}

const numericKind = (rt: RType): boolean => rt.kind === "int" || rt.kind === "float" || rt.kind === "decimal";
/** Whether two types compare (contracts: `Peer`): an integer with every number, but a decimal not with a float, nor a date with a time (S27). */
const peers = (a: RType, b: RType): boolean => a.kind === b.kind || /^(int (float|decimal)|(float|decimal) int|string enum|enum string)$/.test(`${a.kind} ${b.kind}`);
/** The kinds a sort, a min and a max order, and the comparisons lt to ge: an Enum, a UUID and an address have none of these but the sort (S2). */
const ranked = (rt: RType): boolean => /^(int|float|decimal|string|date|time)$/.test(rt.kind);
const call = (method: string, on: X, ...args: Arg[]): X => ({ x: "call", method, on, args });

class Drawing {
  next: () => number;
  /** A stream of its own for what was added to the draw later, so that a seed still draws what it drew before. */
  readonly side: () => number;
  /** A stream of its own for the reductions decision 0041 lowered, so that they move nothing the other streams draw. */
  readonly reductions: () => number;
  /** And one for what decision 0045 lowered and no stream drew before: floordiv, mod, and a decimal's wavg. */
  readonly numerics: () => number;
  /** And one for the text built-ins and a value list's search (A14), which no stream drew before. None, unless given. */
  readonly texts: () => number;
  /** And one for first, last and ewm (decision 0058). None, unless given. */
  readonly orders: () => number;
  /** And one for the expressions written as formulas (decision 0059). None, unless given. */
  readonly formulas: () => number;
  /** And one for the keys of an order that go against its first key (#210). None, unless given. */
  readonly turns: () => number;
  /** And one for relative times, `ago()` beside a time and the verb `last` (#229). None, unless given. */
  readonly relatives: () => number;
  /** And one for windows, a reduction `over` a partition in an assignment (#253). None, unless given. */
  readonly windows: () => number;
  /** What draws the windows, over their stream alone. */
  #windowing: Drawing | undefined;
  readonly options: Options;
  frame: Fr;
  /** The parameters the step being drawn has made, with what each is bound to. */
  bound: Record<string, V | readonly V[] | undefined> = {};
  /** Those of them that the plan is compiled without. */
  late: string[] = [];
  #params = 0;

  constructor(next: () => number, side: () => number, frame: Fr, options: Options, reductions: () => number = side, numerics: () => number = side, texts: () => number = () => 1, orders: () => number = () => 1, formulas: () => number = () => 1, turns: () => number = () => 1, relatives: () => number = () => 1, windows: () => number = () => 1) {
    this.next = next;
    this.side = side;
    this.reductions = reductions;
    this.numerics = numerics;
    this.texts = texts;
    this.orders = orders;
    this.formulas = formulas;
    this.turns = turns;
    this.relatives = relatives;
    this.windows = windows;
    this.frame = frame;
    this.options = options;
  }

  pick<T>(from: readonly T[]): T {
    if (from.length === 0) throw new ChdfError("E-TYPE", "nothing to draw from");
    return from[Math.floor(this.next() * from.length)]!;
  }
  chance(p: number): boolean { return this.next() < p; }
  /** A value for a column of type `rt`. `compared`: one a comparison or a list holds, which is never NaN (S27). */
  value(rt: RType, compared = false): V {
    const { common, edge } = pool(rt, this.options.strings);
    const edges = compared ? edge.filter((v) => !Number.isNaN(v)) : edge;
    return edges.length && this.chance(0.25) ? this.pick(edges) : this.pick(common);
  }
  name(): string { return this.pick(this.options.names ?? NAMES); }
  /** The expression, built on the frame as it stands. Throws where it does not type-check. */
  ex(x: X): Ex { return build(x, this.frame.c) as Ex; }
  col(test: (rt: RType) => boolean = () => true): X { return { x: "col", name: this.pick(this.frame.cols.filter((c) => test(c.rt))).name }; }

  #param(value: V | readonly V[], optional: boolean): string {
    const name = `${this.options.prefix ?? "p"}${this.#params++}`;
    this.bound[name] = optional && this.chance(0.5) ? undefined : value;
    // Two optional parameters in three, so that both sides of an or can be, are left to whoever runs the plan. Nothing is drawn for it, so a seed gives the plan it gave before.
    if (optional && this.options.late !== false && this.#params % 3) this.late.push(name);
    return name;
  }

  /** What stands beside an expression of type `rt` in a comparison. `ordered`: in `lt` to `ge`, where an Enum has no order (S2). */
  operand(rt: RType, ordered = false): Arg {
    // Beside a time, now and then, a relative time, from a stream of its own: a seed that draws none draws what it drew before.
    if (rt.kind === "time" && this.relatives() < 0.4) return { x: "ago", back: BACKS[Math.floor(this.relatives() * BACKS.length)]! };
    const roll = this.next();
    const beside = this.frame.cols.filter((c) => peers(c.rt, rt) && !(ordered && c.rt.kind === "enum"));
    if (roll < 0.15 && beside.length) return { x: "col", name: this.pick(beside).name };
    if (roll < 0.3 && this.options.params !== false) {
      const optional = this.chance(0.5);
      return { p: this.#param(this.value(rt, true), optional), optional };
    }
    if (roll < 0.4 && REGISTRY.has(rt.text)) return { x: "lit", value: this.value(rt, true), type: rt.text };
    return { v: this.value(rt, true) };
  }

  /** A number: a column, a typed literal, or arithmetic over them. */
  number(depth: number): X {
    const base = this.frame.cols.filter((c) => numericKind(c.rt));
    let x: X = this.col(numericKind);
    const typed = base.filter((c) => REGISTRY.has(c.rt.text));
    if (typed.length && this.chance(0.1)) {
      const rt = this.pick(typed).rt;
      x = { x: "lit", value: this.value(rt), type: rt.text };
    }
    for (let i = 0; i < depth && this.chance(0.7); i++) {
      const rt = this.ex(x).rt;
      const op = this.pick(["add", "sub", "mul", "div", "pow", "neg", "abs", "widen"]);
      let made: X;
      if (op === "widen" && this.chance(0.7)) {
        // What widen is for (S14): arithmetic that would leave the type it started in.
        made = call(this.pick(["add", "mul", "sub"]), call(op, x), this.chance(0.5) ? x : { v: this.pick(pool(rt).common) });
      } else if (op === "neg" || op === "abs" || op === "widen") made = call(op, x);
      else {
        const roll = this.next();
        let arg: Arg;
        if (roll < 0.45) arg = { v: op === "pow" ? this.pick([0, 1, 2, 0.5, -1, 3]) : this.value(rt) };
        else if (roll < 0.75) arg = this.col(numericKind);
        else if (roll < 0.87 && this.options.params !== false && rt.kind !== "decimal" && REGISTRY.has(rt.text)) arg = { x: "param", name: this.#param(this.value(rt), false), type: rt.text, optional: false };
        else arg = this.number(depth - 1);
        made = call(op, x, arg);
      }
      try {
        this.ex(made);
        x = made;
      } catch (error) {
        // Not valid here: a signed 64-bit operand beside an unsigned one, or something specified and not built. Keep what stands.
        if (!(error instanceof ChdfError)) throw error;
      }
    }
    return this.options.numerics === false ? x : this.whole(x);
  }

  /**
   * Now and then, the whole part of a number's quotient or what it leaves (S14), from the stream of the numerics: of an integer by
   * a value or a column of its own type, of a float by a value or any column of numbers. The values are the type's own, its ends
   * and zero among them: a zero divisor, and the least value by -1, are NULL.
   */
  whole(x: X): X {
    if (this.numerics() >= 0.15) return x;
    const pick = <T>(from: readonly T[]): T => from[Math.floor(this.numerics() * from.length)]!;
    const rt = this.ex(x).rt;
    if (rt.kind !== "int" && rt.kind !== "float") return x;
    const beside = this.frame.cols.filter((c) => (rt.kind === "float" ? numericKind(c.rt) : c.rt.text === rt.text));
    const { common, edge } = pool(rt);
    const arg: Arg = beside.length && this.numerics() < 0.4 ? { x: "col", name: pick(beside).name } : { v: pick(this.numerics() < 0.25 ? edge : common) };
    const made = call(pick(["floordiv", "mod"]), x, arg);
    try {
      this.ex(made);
      return made;
    } catch (error) {
      if (!(error instanceof ChdfError)) throw error;
      return x;
    }
  }

  /**
   * Now and then, in place of a reduction of a decimal column, its weighted average (S13), from the stream of the numerics: by an
   * integer or a decimal column, which the average stays a decimal beside.
   */
  decimalAverage(x: X, on: X): X {
    if (on.x !== "col" || this.ex(on).rt.kind !== "decimal" || this.numerics() >= 0.4) return x;
    const weights = this.frame.cols.filter((c) => c.rt.kind === "int" || c.rt.kind === "decimal");
    if (!weights.length) return x;
    const made = call("wavg", on, { x: "col", name: weights[Math.floor(this.numerics() * weights.length)]!.name });
    try {
      this.ex(made);
      return made;
    } catch (error) {
      if (!(error instanceof ChdfError)) throw error;
      return x;
    }
  }

  /** A boolean: a comparison, a NULL test, a membership, a Bool column, or and/or/not over those. */
  predicate(depth: number): X {
    // One criterion in ten, where there is text, is a test of it: from the stream of its own, so the other draws are as they were.
    const text = this.frame.cols.filter((c) => c.rt.kind === "string");
    if (text.length && this.texts() < 0.1) return this.textTest(text);
    // Now and then a criterion with its own type stated, which `.as` does without converting (§5.5): a type a test can state truly.
    if (this.texts() < 0.06) {
      const stated = this.predicate(depth);
      return { x: "call", method: "as", on: stated, args: [{ t: this.ex(stated).rt.nullable ? "Nullable(Bool)" : "Bool" }] };
    }
    if (depth > 0 && this.chance(0.3)) {
      const how = this.pick(["and", "or", "not"]);
      const first = this.predicate(depth - 1);
      return how === "not" ? call("not", first) : call(how, first, this.predicate(depth - 1));
    }
    const on: X = this.chance(0.15) && this.frame.cols.some((c) => numericKind(c.rt)) ? this.number(1) : this.col();
    const rt = this.ex(on).rt;
    const roll = this.next();
    if (roll < 0.12) return call(this.pick(["isNull", "notNull"]), on);
    if (rt.kind === "bool" && roll < 0.5) return this.chance(0.5) ? on : call("not", on);
    if (rt.kind === "enum" && roll < 0.4) return { x: "is", on, label: this.pick(rt.labels ?? []) };
    const ops = ["eq", "ne", "isIn", ...(ranked(rt) ? ["lt", "le", "gt", "ge", "between"] : []), ...(rt.kind === "date" || rt.kind === "time" ? ["inRange"] : [])];
    // A range over time is half the reason a date is there (S15).
    const op = (rt.kind === "date" || rt.kind === "time") && this.chance(0.3) ? "inRange" : this.pick(ops);
    if (op === "isIn") {
      const list = Array.from({ length: Math.floor(this.next() * 4) }, () => this.value(rt, true));
      if (this.options.params !== false && this.chance(0.3)) {
        const optional = this.chance(0.5);
        return call(op, on, { p: this.#param(list, optional), optional });
      }
      return call(op, on, { v: list });
    }
    if (op === "between" || op === "inRange") return call(op, on, this.operand(rt, true), this.operand(rt, true));
    return call(op, on, this.operand(rt, op !== "eq" && op !== "ne"));
  }

  /**
   * `str.startsWith` or `str.contains` of a string column, or of its lower case, with a value of the pool or a piece of one: what a
   * value list's search writes, and the built-ins themselves (S19). From the texts stream alone.
   */
  textTest(text: readonly { readonly name: string }[]): X {
    const draw = this.texts;
    const pick = <T>(from: readonly T[]): T => from[Math.floor(draw() * from.length)]!;
    const column: X = { x: "col", name: pick(text).name };
    const hay: X = draw() < 0.5 ? { x: "call", method: "str.lower", on: column, args: [] } : column;
    const whole = [...String(pick(this.options.strings ?? STRINGS))];
    const start = Math.floor(draw() * (whole.length + 1));
    const needle = whole.slice(start, start + Math.floor(draw() * 3)).join("");
    return { x: "call", method: draw() < 0.5 ? "str.startsWith" : "str.contains", on: hay, args: [{ v: needle }] };
  }

  /** A value list's search (spec §4.4), for a column of text or an Enum: a piece of a value or a label, or a parameter for it. */
  search(column: string): Pick<Extract<Step, { verb: "distinctValues" }>, "search" | "match" | "ignoreCase"> {
    const draw = this.texts;
    const rt = this.frame.cols.find((c) => c.name === column)!.rt;
    if ((rt.kind !== "string" && rt.kind !== "enum") || draw() >= 0.8) return {};
    const from = rt.kind === "enum" ? rt.labels ?? [] : this.options.strings ?? STRINGS;
    const whole = [...String(from[Math.floor(draw() * from.length)] ?? "")];
    const start = Math.floor(draw() * 2);
    const piece = whole.slice(start, start + 1 + Math.floor(draw() * 3)).join("");
    const cased = draw() < 0.5 ? piece.toUpperCase() : piece;
    const optional = draw() < 0.5;
    const search = this.options.params !== false && draw() < 0.3 ? { p: this.#param(cased, optional), optional } : cased;
    return { search, ...(draw() < 0.5 ? { match: "contains" as const } : {}), ...(draw() < 0.3 ? { ignoreCase: false } : {}) };
  }

  /**
   * An `and` or an `or` of two or three comparisons, perhaps under a `not`, where each comparison holds an optional
   * parameter left to whoever runs the plan. Every operand may then go, which is where a presence flag needs a guard
   * (decision 0032), and `predicate` draws that too rarely to meet: two parameters, both optional and both left for
   * later, on both sides of one operator. Drawn from the side stream alone.
   */
  everyOperandOptional(): X {
    const main = this.next;
    this.next = this.side;
    try {
      const criterion = (): X => {
        const on = this.col();
        const rt = this.ex(on).rt;
        const name = `${this.options.prefix ?? "p"}${this.#params++}`;
        this.bound[name] = this.chance(0.5) ? undefined : this.value(rt, true);
        if (this.options.late !== false) this.late.push(name);
        return call(this.pick(["eq", "ne", ...(ranked(rt) ? ["lt", "ge"] : [])]), on, { p: name, optional: true });
      };
      let x = call(this.pick(["and", "or"]), criterion(), criterion());
      if (this.chance(0.4)) x = call(this.pick(["and", "or"]), x, criterion());
      return this.chance(0.3) ? call("not", x) : x;
    } finally {
      this.next = main;
    }
  }

  /** A reduction: a kernel over a column or a number, perhaps restricted by `where`, perhaps combined with another. */
  measure(depth: number): X {
    let x: X;
    if (this.chance(0.15)) x = { x: "count" };
    else {
      const kernel = this.pick(["count", "nunique", "sum", "sum", "mean", "mean", "min", "max", "quantile", "median"]);
      const numbers = this.frame.cols.some((c) => numericKind(c.rt));
      const on = numbers && this.chance(0.25) ? this.number(1) : kernel === "count" || kernel === "nunique" ? this.col() : kernel === "min" || kernel === "max" ? this.col(ranked) : this.col((rt) => numericKind(rt) || rt.kind === "bool");
      x = kernel === "quantile" ? call(kernel, on, { v: this.pick([0, 0.25, 0.5, 0.95, 1]) }) : call(kernel, on);
      const plain = x;
      if (this.options.reductions !== false) x = this.reduction(x, kernel, on);
      // Where the reduction stands as it was drawn: what decision 0041 put in its place stays.
      if (this.options.numerics !== false && x === plain) x = this.decimalAverage(x, on);
      if (this.options.orders !== false && x === plain) x = this.ordered(x, on);
    }
    // A decimal's wavg has no lowering under distinct (decision 0045): it is drawn, and not given it.
    const exactAverage = x.x === "call" && x.method === "wavg" && this.ex(x).rt.kind === "decimal";
    if (this.chance(0.3)) x = call("where", x, this.predicate(1));
    // Under distinct (decision 0041), from the stream of the reductions: count() has no argument, and is not given it.
    const pair = x.x === "call" && /^(cov|corr|wavg)$/.test(x.method);
    if (x.x === "call" && this.options.reductions !== false && this.reductions() < (pair ? 0.45 : x.on.x === "col" && this.ex(x.on).rt.kind === "float" ? 0.35 : 0.15) && !exactAverage) x = call("distinct", x);
    if (depth > 0 && this.chance(0.15)) x = call(this.pick(["add", "sub", "mul", "div"]), x, this.chance(0.6) ? this.measure(0) : { v: this.value(this.ex(x).rt) });
    this.ex(x);
    return x;
  }

  /**
   * The kernels and options decision 0041 lowers, drawn from a stream of their own in place of a kernel the main stream drew, so that a
   * seed still draws what it drew before up to here: a sum with minCount or sumOrNull; var and std with each ddof; cov with each
   * ddof, corr and wavg, over a second column of numbers.
   */
  reduction(x: X, kernel: string, on: X): X {
    const roll = this.reductions();
    const pick = <T>(from: readonly T[]): T => from[Math.floor(this.reductions() * from.length)]!;
    const rt = this.ex(on).rt;
    // A mean is never replaced, so that a mean over no rows is met as often as before.
    if (kernel === "mean" || roll >= 0.7 || !numericKind(rt) || rt.kind === "bool") return x;
    if (kernel === "sum") return roll < 0.25 ? call("sum", on, { o: { minCount: pick([0, 1, 2, 3]) } }) : call("sumOrNull", on);
    // A second column of numbers, another than the first where there is one, and one that can be NULL where there is one: the
    // sample of two arguments is joint (S21).
    const numeric = this.frame.cols.filter((c) => (c.rt.kind === "int" || c.rt.kind === "float") && !(on.x === "col" && on.name === c.name));
    const others = numeric.some((c) => c.rt.nullable) && this.reductions() < 0.7 ? numeric.filter((c) => c.rt.nullable) : numeric;
    const ddof = (): Arg => ({ o: { ddof: pick([0, 1]) } });
    const choice = pick(kernel === "median" || kernel === "quantile" ? (["var", "std", "var", "std", "cov", "corr", "wavg", "wavg"] as const) : (["var", "std", "cov", "corr", "wavg", "wavg"] as const));
    if (choice === "var" || choice === "std") return call(choice, on, ddof());
    // Where both can be NULL the joint sample differs from either argument's: a column that can be NULL first, where there is one.
    const nullable = this.frame.cols.filter((c) => (c.rt.kind === "int" || c.rt.kind === "float") && c.rt.nullable);
    // And a float column half the time, where one is: its rows may hold both zeros, which distinct takes as one (S5).
    const floats = this.frame.cols.filter((c) => c.rt.kind === "float");
    const first: X = floats.length && this.reductions() < 0.5 ? { x: "col", name: pick(floats).name } : !rt.nullable && nullable.length > 1 && this.reductions() < 0.5 ? { x: "col", name: pick(nullable).name } : on;
    const second = others.filter((c) => !(first.x === "col" && first.name === c.name));
    if (!second.length || (choice === "wavg" && this.ex(first).rt.kind === "decimal")) return x;
    const other: X = { x: "col", name: pick(second).name };
    return choice === "cov" ? call("cov", first, other, ddof()) : call(choice, first, other);
  }

  /**
   * In place of a reduction now and then, from a stream of its own: first, last or ewm, ordered by a key set the frame proves unique,
   * which makes the order total whatever the partition (S1, decision 0058). Each key with its NULLs placed, and now and then, from a
   * stream of its own, a key after the first that goes the other way where its type can (#210); an ewm of a number, with a halflife
   * in rows, or in time where the first key is a time.
   */
  ordered(x: X, on: X): X {
    const roll = this.orders();
    if (roll >= 0.3) return x;
    const pick = <T>(from: readonly T[]): T => from[Math.floor(this.orders() * from.length)]!;
    const sortable = (name: string): boolean => this.frame.cols.some((c) => c.name === name && /^(int|float|decimal|string|date|time|bool|enum|uuid|ipv4|ipv6)$/.test(c.rt.kind));
    const sets = proofOf(this.frame).unique.filter((set) => set.verdict === "proved" && set.keys.length > 0 && set.keys.every(sortable));
    if (!sets.length) return x;
    const keys = pick(sets).keys;
    const dir = pick(["asc", "desc"] as const);
    const turns = (name: string): boolean => this.frame.cols.some((c) => c.name === name && /^(int|float|decimal|date|time|bool|enum)$/.test(c.rt.kind));
    const orderBy = keys.map((by, i) => {
      const nulls = pick(["first", "last"] as const);
      const turned = i > 0 && turns(by) && this.turns() < 0.4;
      return { by, dir: turned ? (dir === "asc" ? "desc" as const : "asc" as const) : dir, nulls };
    });
    const kernel = pick(["first", "last", "ewm"] as const);
    const rt = this.ex(on).rt;
    if (kernel !== "ewm") return call(kernel, on, { o: { orderBy } });
    if (!numericKind(rt)) return call(pick(["first", "last"] as const), on, { o: { orderBy } });
    const time = this.frame.cols.find((c) => c.name === keys[0])?.rt.kind === "time";
    const halflife = time && this.orders() < 0.5 ? pick(["1s", "90s", "1h", "1d"]) : { rows: 1 + Math.floor(this.orders() * 3) };
    return call("ewm", on, { o: { halflife, orderBy } });
  }

  named(make: () => X, replace: boolean): NamedX[] {
    const out = new Map<string, X>();
    for (let i = 1 + Math.floor(this.next() * 3); i > 0; i--) out.set(replace && this.chance(0.3) ? this.pick(this.frame.cols).name : this.name(), this.written(make()));
    return [...out];
  }

  /** Now and then, from a stream of its own, an expression written as a formula (decision 0059). */
  written(x: X): X {
    return this.formulas() < 0.25 ? call("expr", x) : x;
  }

  /** One verb for the frame as it stands, with the `bind` that goes with it. A limit usually brings the sort that decides it. */
  step(): Step[] {
    const cols = this.frame.cols;
    const names = cols.map((c) => c.name);
    // Now and then, from the stream of windows, an assignment of reductions over a partition, before what this step draws: a key or
    // two, or none, and a composite's sample joint or leaf by leaf (S17, S21). Drawn by a drawing of its own, over that stream
    // alone, so that a seed draws from every other stream what it drew before, and under new names, so that the columns the rest of
    // the step reads are there as they were.
    const windowed: Step[] = [];
    if (this.windows() < 0.12) {
      const sub = (this.#windowing ??= new Drawing(this.windows, this.windows, this.frame, { ...this.options, prefix: `${this.options.prefix ?? "p"}w` }, this.windows, this.windows));
      sub.frame = this.frame;
      sub.bound = {};
      sub.late = [];
      const draw = <T>(from: readonly T[]): T => from[Math.floor(this.windows() * from.length)]!;
      const over = (): X => {
        const by = [...new Set(Array.from({ length: Math.floor(this.windows() * 3) }, () => draw(names)))];
        const support: Readonly<Record<string, OptionValue>> = this.windows() < 0.2 ? { support: "perLeaf" } : {};
        // Now and then a running or a rolling one, in the order of a key set the frame proves unique, each key with its NULLs placed
        // and a direction of its own: the order is total whatever the partition (S1, #254, #255).
        const sets = proofOf(this.frame).unique.filter((set) => set.verdict === "proved" && set.keys.length > 0 && set.keys.every((name) => this.frame.cols.some((c) => c.name === name && /^(int|float|decimal|string|date|time|bool|enum|uuid|ipv4|ipv6)$/.test(c.rt.kind))));
        // Now and then a rank: rank and denseRank in the order of a column or two, any, and rowNumber in the order of a key set (#256).
        const sortable = this.frame.cols.filter((c) => /^(int|float|decimal|string|date|time|bool|enum|uuid|ipv4|ipv6)$/.test(c.rt.kind)).map((c) => c.name);
        if (sortable.length && this.windows() < 0.25) {
          const kernel = sets.length && this.windows() < 0.4
            ? (this.options.numerics === false ? "rowNumber" : draw(["rowNumber", "ntile", "nthValue"] as const))
            : (this.options.numerics === false ? draw(["rank", "denseRank"] as const) : draw(["rank", "denseRank", "percentRank", "cumeDist"] as const));
          const needTotal = kernel === "rowNumber" || kernel === "ntile" || kernel === "nthValue";
          const keys = needTotal ? draw(sets).keys : [...new Set(Array.from({ length: 1 + Math.floor(this.windows() * 2) }, () => draw(sortable)))];
          const orderBy = keys.map((key) => ({ by: key, dir: draw(["asc", "desc"] as const), nulls: draw(["first", "last"] as const) }));
          const n = kernel === "ntile" ? 1 + Math.floor(this.windows() * 4) : kernel === "nthValue" ? 1 + Math.floor(this.windows() * 3) : undefined;
          const arg = kernel === "nthValue" ? { x: "col" as const, name: draw(sortable) } : undefined;
          return call("over", { x: "rank", kernel, orderBy, ...(n === undefined ? {} : { n }), ...(arg === undefined ? {} : { arg }) }, { o: by.length ? { by } : {} });
        }
        if (sets.length && this.windows() < 0.6) {
          const orderBy = draw(sets).keys.map((key) => ({ by: key, dir: draw(["asc", "desc"] as const), nulls: draw(["first", "last"] as const) }));
          // Running, or rolling over a few rows, NULL below a count of them now and then (S21, #255).
          if (this.windows() < 0.5) return call("cum", sub.measure(1), { o: { by, orderBy, ...support } });
          const minPeriods: Readonly<Record<string, OptionValue>> = this.windows() < 0.4 ? { minPeriods: Math.floor(this.windows() * 4) } : {};
          return call("roll", sub.measure(1), { o: { rows: 1 + Math.floor(this.windows() * 3), by, orderBy, ...minPeriods, ...support } });
        }
        return call("over", sub.measure(1), { o: { ...(by.length ? { by } : {}), ...support } });
      };
      windowed.push({ verb: "assign", exprs: sub.named(over, false) });
      if (Object.keys(sub.bound).length) windowed.push({ verb: "bind", values: sub.bound, ...(sub.late.length ? { late: sub.late } : {}) });
    }
    // Now and then, from the stream of relative times, the last stretch of time on a time column, or on a date, where a date
    // stands for the instant it begins at in UTC (§11.3, decision 0069).
    const times = cols.filter((c) => c.rt.kind === "time" || c.rt.kind === "date");
    if (times.length && this.relatives() < 0.12) {
      const draw = <T>(from: readonly T[]): T => from[Math.floor(this.relatives() * from.length)]!;
      return [...windowed, { verb: "last", back: draw(BACKS), on: draw(times).name }];
    }
    const roll = this.next();
    this.bound = {};
    this.late = [];
    let steps: Step[];
    if (roll < 0.2) {
      const predicates = Array.from({ length: this.chance(0.75) ? 1 : 2 }, () => this.written(this.predicate(2)));
      // One filter in three has a predicate more, whose every operand may be omitted.
      if (this.options.params !== false && this.side() < 1 / 3) predicates.push(this.everyOperandOptional());
      steps = [{ verb: "filter", predicates }];
    }
    else if (roll < 0.33) steps = [{ verb: "assign", exprs: this.named(() => (this.chance(0.7) ? this.number(2) : this.predicate(1)), true) }];
    else if (roll < 0.4) steps = [{ verb: "selectAs", exprs: this.named(() => (this.chance(0.5) ? this.col() : this.chance(0.7) ? this.number(2) : this.predicate(1)), false) }];
    else if (roll < 0.46) steps = [{ verb: "select", names: [...new Set(Array.from({ length: 1 + Math.floor(this.next() * 3) }, () => this.pick(names)))] }];
    else if (roll < 0.5 && cols.length > 1) steps = [{ verb: "drop", names: [this.pick(names)] }];
    else if (roll < 0.55) steps = [{ verb: "rename", pairs: [[this.pick(names), this.name()]] }];
    else if (roll < 0.67) {
      const key = (): SortSpec => ({
        by: this.chance(0.15) && cols.some((c) => numericKind(c.rt)) ? this.number(1) : this.pick(names),
        ...(this.chance(0.5) ? { dir: this.pick(["asc", "desc"] as const) } : {}),
        ...(this.chance(0.5) ? { nulls: this.pick(["first", "last"] as const) } : {}),
      });
      steps = [{ verb: "sortBy", keys: Array.from({ length: 1 + Math.floor(this.next() * 2) }, key) }];
    } else if (roll < 0.75) {
      const limit: Step = { verb: "limit", n: Math.floor(this.next() * 6), offset: this.chance(0.6) ? 0 : Math.floor(this.next() * 3) };
      // Every column as a key: the order is total up to rows that are the same row, so the limit is decided.
      steps = this.chance(0.8) ? [{ verb: "sortBy", keys: names.map((by) => ({ by, ...(this.chance(0.3) ? { dir: "desc" as const } : {}) })) }, limit] : [limit];
    } else if (roll < 0.79) steps = [{ verb: "distinct" }];
    else if (roll < 0.92) {
      const keys = this.chance(0.4) ? null : [...new Set(Array.from({ length: 1 + Math.floor(this.next() * 2) }, () => this.pick(names)))];
      steps = [{ verb: "agg", keys, dropNull: keys !== null && this.chance(0.3), measures: this.named(() => this.measure(1), false) }];
    } else if (roll < 0.95) {
      const column = this.pick(names);
      steps = [{ verb: "valueCounts", column, order: this.pick(["count", "value"] as const), dropNull: this.chance(0.3), ...this.search(column) }];
    } else if (roll < 0.98) {
      const column = this.pick(names);
      steps = [{ verb: "distinctValues", column, dropNull: this.chance(0.3), ...this.search(column) }];
    }
    else if (roll < 0.99) {
      // Of every column, or one, or two. Where nothing proves it and it is not assumed it is E-LAW, and drawn again.
      const columns = this.chance(0.3) ? names : [...new Set(Array.from({ length: 1 + Math.floor(this.next() * 2) }, () => this.pick(names)))];
      const kind = this.chance(0.35) ? "causal" : this.chance(0.5) ? "unique" : "notNull";
      steps = [{ verb: "expect", law: kind, columns, ...(kind === "causal" ? { granularity: this.pick(["time", "sequence"] as const) } : {}), assume: this.chance(0.3) }];
    } else steps = [{ verb: "pipe" }];
    return [...windowed, ...(Object.keys(this.bound).length ? [...steps, { verb: "bind" as const, values: this.bound, ...(this.late.length ? { late: this.late } : {}) }] : steps)];
  }
}

/**
 * A chain of about `length` verbs over a table, each valid for the frame the ones before it made:
 * every step is applied through the builders and compiled, and one that is refused is drawn again.
 */
export function generateSteps(seed: number, start: Fr, length: number, options: Options = {}): Step[] {
  return drawn(options, () => stepsOf(seed, start, length, options));
}
function stepsOf(seed: number, start: Fr, length: number, options: Options): Step[] {
  const drawing = new Drawing(rng(seed), rng(seed ^ 0x2545f491), start, options, rng(seed ^ 0x9e3779b9), rng(seed ^ 0xc2b2ae35), rng(seed ^ 0x7f4a7c15), rng(seed ^ 0x85ebca6b), options.formulas === false ? () => 1 : rng(seed ^ 0x27d4eb2f), rng(seed ^ 0x165667b1), options.relatives === false ? () => 1 : rng(seed ^ 0xd3a2646c), options.windows === false ? () => 1 : rng(seed ^ 0xfd7046c5));
  const steps: Step[] = [];
  for (let made = 0, tries = 0; made < length && tries < length * 20; tries++) {
    let drawn: Step[];
    let frame: Fr;
    try {
      drawn = drawing.step();
      frame = applySteps(drawing.frame, drawn);
      // It compiles, or it is not a plan anyone could run: a name that is taken, an operator that is specified and not built.
      frame.sql();
      // And with every parameter bound here, none left for later: a bind of a name the plan does not use is refused wherever it is made.
      if (drawn.some((step) => step.verb === "bind" && step.late && step.late.length > 0)) {
        applySteps(drawing.frame, drawn.map((step) => (step.verb === "bind" ? { verb: "bind", values: step.values } : step))).sql();
      }
      reached.add("Frame.sql");
    } catch (error) {
      if (!(error instanceof ChdfError)) throw error;
      continue;
    }
    if (options.accept && !options.accept([...steps, ...drawn])) continue;
    drawing.frame = frame;
    steps.push(...drawn);
    made++;
  }
  return steps;
}

/** A whole case: a table from the seed, and a chain of 1 to 6 verbs over it. `accept` is asked of the case after each step. */
/**
 * A case whose one step is a reduction of the generated table, measured by what decision 0041 lowered: var and std, cov, corr and
 * wavg over two columns of numbers (a float first where there is one, one that can be NULL second where there is one), sum with
 * minCount, and the others under distinct. From a stream of its own. What a property compares, seed by seed, as the compiler writes
 * it, and what the mutant search asks of each seed besides the cases the generator draws (test/reference.test.ts), where these meet
 * what shows a bug in their lowering too rarely.
 */
export function reductionCase(seed: number, options: Omit<Options, "accept"> = {}): Case {
  const data = generateData(seed, `t${seed}`, options);
  const next = rng(seed ^ 0x85ebca6b);
  const pick = <T>(from: readonly T[]): T => from[Math.floor(next() * from.length)]!;
  const frame = tableOf(data);
  const numbers = frame.cols.filter((c) => c.rt.kind === "int" || c.rt.kind === "float");
  if (!numbers.length) return { ...data, steps: [] };
  const floats = numbers.filter((c) => c.rt.kind === "float");
  const col = (from: readonly { readonly name: string }[]): X => ({ x: "col", name: pick(from).name });
  const measure = (): X => {
    const nullable = numbers.filter((c) => c.rt.nullable);
    const first = nullable.length > 1 && next() < 0.5 ? col(nullable) : floats.length && next() < 0.7 ? col(floats) : col(numbers);
    const rest = numbers.filter((c) => !(first.x === "col" && c.name === first.name));
    const second = rest.length ? col(rest.some((c) => c.rt.nullable) && next() < 0.7 ? rest.filter((c) => c.rt.nullable) : rest) : first;
    const ddof: Arg = { o: { ddof: pick([0, 1]) } };
    const kernel = pick(["var", "std", "cov", "corr", "wavg", "wavg", "mean", "quantile", "sum", "count"] as const);
    const made =
      kernel === "var" || kernel === "std" ? call(kernel, first, ddof)
      : kernel === "cov" ? call("cov", first, second, ddof)
      : kernel === "corr" || kernel === "wavg" ? call(kernel, first, second)
      : kernel === "quantile" ? call("quantile", first, { v: pick([0.25, 0.5]) })
      : kernel === "sum" ? call("sum", first, { o: { minCount: pick([1, 2, 3]) } })
      : call(kernel, first);
    return next() < 0.6 ? call("distinct", made) : made;
  };
  const keys = next() < 0.4 ? [pick(frame.cols).name] : null;
  const measures: [string, X][] = Array.from({ length: 1 + Math.floor(next() * 3) }, (_, i) => [`zz${i}`, measure()]);
  const c: Case = { ...data, steps: [{ verb: "agg", keys, dropNull: false, measures }] };
  try {
    frameOf(c).sql();
    return c;
  } catch (error) {
    if (!(error instanceof ChdfError)) throw error;
    return { ...data, steps: [] };
  }
}

/** The types of a table made for the numerics: decimals of each size, integers of each width and sign, and a float. */
/** The types of a table made for relative times (#229): instants of every precision the pool has and dates, NULL or not, and two others. */
export const TIME_TYPES: readonly string[] = ["DateTime('UTC')", "DateTime64(3, 'UTC')", "DateTime64(6, 'UTC')", "Nullable(DateTime('UTC'))", "Nullable(DateTime64(3, 'UTC'))", "Date", "Date32", "Nullable(Date)", "UInt8", "String"];

const NUMERIC_TYPES = [
  "Decimal(9, 2)", "Decimal(18, 4)", "Decimal(38, 10)", "Nullable(Decimal(9, 2))", "Nullable(Decimal(18, 4))", "Nullable(Decimal(38, 10))", "Decimal(18, 4)", "Decimal(9, 2)",
  "Int32", "Int64", "UInt8", "UInt64", "Nullable(Int32)", "Int8", "Int128", "UInt128", "Int256", "UInt256", "Float64", "Nullable(Float64)", "Float32",
] as const;

/**
 * A case whose one step is over a table of numbers, measured by what decision 0045 lowered: a projection of the sums, differences,
 * products and quotients of a decimal beside a decimal, an integer or a value, of floordiv and mod, and of a decimal compared with
 * an integer or with a decimal of other places; or an aggregation by the mean and the wavg of a decimal. From a stream of its own.
 * What a property compares, seed by seed, and what the mutant search asks of each seed besides the cases the generator draws,
 * where these meet what shows a bug in their lowering too rarely: one column in twenty there is a decimal.
 */
export function numericCase(seed: number, options: Omit<Options, "accept" | "types"> = {}): Case {
  const data = generateData(seed, `n_${seed}`, { ...options, types: NUMERIC_TYPES });
  const next = rng(seed ^ 0x27d4eb2f);
  const pick = <T>(from: readonly T[]): T => from[Math.floor(next() * from.length)]!;
  const frame = tableOf(data);
  const of = (...kinds: readonly string[]): readonly { readonly name: string; readonly rt: RType }[] => frame.cols.filter((c) => kinds.includes(c.rt.kind));
  const col = (from: readonly { readonly name: string }[]): X => ({ x: "col", name: pick(from).name });
  const [decimals, ints, floats] = [of("decimal"), of("int"), of("float")];
  const empty: Case = { ...data, steps: [] };
  const valid = (x: X): X | undefined => {
    try {
      build(x, frame.c);
      return x;
    } catch (error) {
      if (!(error instanceof ChdfError)) throw error;
      return undefined;
    }
  };
  const value = (rt: RType): Arg => ((values) => ({ v: pick(next() < 0.3 ? values.edge.filter((v) => !Number.isNaN(v)) : values.common) }))(pool(rt));
  /** A decimal, or an integer beside one: a column, or arithmetic over two of them. */
  const exact = (depth: number): X | undefined => {
    if (!decimals.length) return undefined;
    const first = next() < 0.7 || !ints.length ? col(decimals) : col(ints);
    const firstType = (build(first, frame.c) as Ex).rt;
    const second: Arg = next() < 0.3 ? value(firstType) : firstType.kind === "int" || next() < 0.5 || !ints.length ? col(decimals) : col(ints);
    const made = valid(call(pick(["add", "sub", "mul", "div", "div"]), first, second));
    if (!made || depth === 0 || next() < 0.6) return made;
    // Once more over the result, which has the 38 digits of its size: the next operation is one of two 128-bit operands.
    return valid(call(pick(["add", "sub", "mul", "div"]), next() < 0.3 ? call("widen", made) : made, next() < 0.5 ? col(decimals) : value((build(made, frame.c) as Ex).rt))) ?? made;
  };
  const whole = (): X | undefined => {
    const from = [...ints, ...floats];
    if (!from.length) return undefined;
    const first = col(from);
    const rt = (build(first, frame.c) as Ex).rt;
    const same = frame.cols.filter((c) => (rt.kind === "float" ? numericKind(c.rt) : c.rt.text === rt.text));
    return valid(call(pick(["floordiv", "mod"]), first, same.length && next() < 0.5 ? col(same) : value(rt)));
  };
  const compared = (): X | undefined => {
    if (!decimals.length) return undefined;
    const first = col(decimals);
    // Beside a column, or now and then an integer at an end of its type: what the server's own comparison cannot bring to the
    // decimal's scale (#160).
    const other: X = next() < 0.3 ? ((type) => ({ x: "lit", value: pick(pool(spec(type).rt).edge), type }))(pick(["Int64", "UInt64", "Int128", "Int256"] as const)) : col([...ints, ...decimals]);
    return valid(call(pick(["eq", "ne", "lt", "le", "gt", "ge"]), ...(next() < 0.5 ? [first, other] : [other, first]) as [X, X]));
  };
  const reduced = (): X | undefined => {
    if (!decimals.length) return undefined;
    const first = col(decimals);
    const weights = [...ints, ...decimals];
    const made = next() < 0.5 ? call("mean", first) : call("wavg", first, col(weights));
    const restricted = next() < 0.3 && ints.length ? call("where", made, call("gt", col(ints), { v: 0 })) : made;
    return valid(made.x === "call" && made.method === "mean" && next() < 0.3 ? call("distinct", restricted) : restricted);
  };
  const some = (make: () => X | undefined): [string, X][] => Array.from({ length: 1 + Math.floor(next() * 3) }, make).flatMap((x, i) => (x ? [[`zz${i}`, x] as [string, X]] : []));
  const roll = next();
  let step: Step;
  if (roll < 0.3) {
    const measures = some(reduced);
    if (!measures.length) return empty;
    step = { verb: "agg", keys: next() < 0.4 ? [pick(frame.cols).name] : null, dropNull: false, measures };
  } else {
    const exprs = some(() => (roll < 0.65 ? exact(1) : roll < 0.85 ? whole() : compared()));
    if (!exprs.length) return empty;
    step = { verb: "selectAs", exprs: [...frame.cols.map((c) => [c.name, { x: "col", name: c.name }] as [string, X]).filter(([name]) => !name.startsWith("zz")), ...exprs] };
  }
  const c: Case = { ...data, steps: [step] };
  try {
    frameOf(c).sql();
    return c;
  } catch (error) {
    if (!(error instanceof ChdfError)) throw error;
    return empty;
  }
}

/** Types drawn for `exprCase` (A18): strings, FixedString, floats, ints, decimals, bool, dates, arrays and maps. */
const EXPR_TYPES: readonly string[] = [
  "Int32", "Nullable(Int32)", "UInt8", "Int64", "Float64", "Nullable(Float64)", "Float32",
  "Decimal(9, 2)", "String", "Nullable(String)", "FixedString(3)", "Bool", "Date",
  "Enum16('neg' = -10, 'high' = 300)",
  "Array(Int32)", "Array(Nullable(Int32))", "Array(String)", "Map(String, Int32)", "Map(String, Nullable(String))",
];

/**
 * A case exercising A18 expressions over a mixed scalar + Array + Map table: string/byte built-ins,
 * array built-ins (incl. map/filter lambdas), map at/keys, when/fillNull, isNaN/nanToNull + Frame.nanToNull,
 * checked narrowing/conversion casts, and approximate nunique/quantile reductions.
 */
export function exprCase(seed: number, options: Omit<Options, "accept" | "types"> = {}): Case {
  const next = rng(seed ^ 0xa18e7b31);
  const pick = <T>(from: readonly T[]): T => from[Math.floor(next() * from.length)]!;
  // Guarantee rich coverage across string, float, int, array and map columns in every batch of seeds.
  const fixedTypes: [string, string][] = [
    ["s", pick(["String", "Nullable(String)", "FixedString(3)"])],
    ["f", pick(["Float64", "Nullable(Float64)", "Float32"])],
    ["n", pick(["Int32", "Nullable(Int32)", "Int64", "UInt8"])],
    ["a", pick(["Array(Int32)", "Array(Nullable(Int32))", "Array(String)"])],
    ["m", pick(["Map(String, Int32)", "Map(String, Nullable(String))"])],
    ["x", pick(EXPR_TYPES)],
  ];
  const ascii = ["", "a", "b", "SPY", "aa", "A", "2024", "127", "-5", "1.5", "true", "false"];
  const strings = next() < 0.4 ? ascii : STRINGS;
  const colsSpec = fixedTypes.map(([, ty]) => ({ rt: spec(ty).rt, values: pool(spec(ty).rt, strings), wild: next() < 0.4 }));
  const rowCount = next() < 0.08 ? 0 : 1 + Math.floor(next() * 7);
  const rows: (V | null)[][] = [];
  for (let i = 0; i < rowCount; i++) {
    rows.push(colsSpec.map(({ rt, values, wild }) => (rt.nullable && next() < 0.25 ? null : wild && values.edge.length && next() < 0.3 ? pick(values.edge) : pick(values.common))));
  }
  const data: Pick<Case, "table" | "columns" | "rows"> = { table: `e${seed}`, columns: fixedTypes, rows };
  const frame = tableOf(data);
  const empty: Case = { ...data, steps: [] };
  const valid = (x: X): X | undefined => {
    try {
      build(x, frame.c);
      return x;
    } catch (error) {
      if (!(error instanceof ChdfError)) throw error;
      return undefined;
    }
  };
  const col = (name: string): X => ({ x: "col", name });
  const sRt = frame.cols.find((c) => c.name === "s")!.rt;
  const aRt = frame.cols.find((c) => c.name === "a")!.rt;
  const nRt = frame.cols.find((c) => c.name === "n")!.rt;
  const xRt = frame.cols.find((c) => c.name === "x")!.rt;

  const strExpr = (): X | undefined => {
    const k = Math.floor(next() * 21);
    if (k === 0) return valid(call("str.len", col("s")));
    if (k === 1) return valid(call("str.upper", col("s")));
    if (k === 2) {
      const start = pick([-2, 0, 1, 2, 5]);
      return valid(next() < 0.5 ? call("str.slice", col("s"), { v: start }) : call("str.slice", col("s"), { v: start }, { v: pick([0, 1, 2, 4]) }));
    }
    if (k === 3) return valid(call("str.endsWith", col("s"), { v: pick(["a", "b", "Y", "日本", "", "\0"]) }));
    if (k === 4) return valid(call("str.like", col("s"), { v: pick(["a%", "%a", "_a%", "S_Y", "a\\_%", "a\\%%", "%"]) }));
    if (k === 5) return valid(call("bytes.len", col("s")));
    if (k === 6) return valid(next() < 0.5 ? call("str.concat", col("s"), { v: "-" }, { v: pick(["ok", "日本", ""]) }) : call("str.concat", col("s"), col("s")));
    if (k === 7) return valid(call("str.replace", col("s"), { v: pick(["a", "A", ""]) }, { v: pick(["z", "_"]) }));
    if (k === 8) return valid(call("str.trim", col("s")));
    if (k === 9) return valid(call("str.trimLeft", col("s")));
    if (k === 10) return valid(call("str.trimRight", col("s")));
    if (k === 11) return valid(call("str.split", col("s"), { v: pick([",", "-", ""]) }));
    if (k === 12) return valid(call("str.match", col("s"), { v: pick(["^[a-z]", "a+", "NOMATCH"]) }));
    if (k === 13) return valid(call("str.extract", col("s"), { v: pick(["([a-z])", "a+"]) }));
    if (k === 14) return valid(call("str.padLeft", col("s"), { v: pick([0, 3, 6]) }, { v: pick(["0", " "]) }));
    if (k === 15) return valid(call("str.padRight", col("s"), { v: pick([0, 3, 6]) }, { v: "_" }));
    if (k === 16) return valid(call("str.position", col("s"), { v: pick(["a", "b", "日本", ""]) }));
    if (k === 17) return valid(call("dt.parse", col("s"), { o: { tz: "UTC" } }));
    if (k === 18) return valid(call("str.replaceRegex", col("s"), { v: pick(["([a-z])", "[^A-Za-z0-9]", "a+", ""]) }, { v: pick(["[\\1]", "", "$1"]) }));
    if (k === 19) return valid(call("unbrand", col("s")));
    // Keep bytes.slice on valid UTF-8 boundaries (ASCII strings or FixedString).
    if (strings === ascii || sRt.text.startsWith("FixedString")) {
      const start = pick([1, 2, -1, 0]);
      return valid(next() < 0.5 ? call("bytes.slice", col("s"), { v: start }) : call("bytes.slice", col("s"), { v: start }, { v: pick([1, 2, 3]) }));
    }
    return valid(call("bytes.len", col("s")));
  };

  const arrExpr = (): X | undefined => {
    const canSum = aRt.item!.kind === "int" || aRt.item!.kind === "float" || aRt.item!.kind === "decimal" || aRt.item!.kind === "bool";
    const k = Math.floor(next() * (canSum ? 10 : 9));
    if (k === 9) return valid(call("arr.sum", col("a")));
    if (k === 0) return valid(call("arr.len", col("a")));
    if (k === 1) return valid(call("arr.at", col("a"), { v: pick([-2, -1, 0, 1, 2, 5]) }));
    if (k === 2) {
      const needle = aRt.item!.kind === "string" ? pick(["a", "b", "SPY", "missing"]) : pick([0, 1, 2, 99]);
      return valid(call("arr.contains", col("a"), { v: needle }));
    }
    if (k === 3) {
      const body: X =
        aRt.item!.kind === "string"
          ? call("str.upper", { x: "var" })
          : aRt.item!.nullable
            ? call("fillNull", { x: "var" }, { v: 0 })
            : call("add", { x: "var" }, { v: 1 });
      return valid({ x: "lambda", op: "map", on: col("a"), body });
    }
    if (k === 4) return valid(call("arr.distinct", col("a")));
    if (k === 5) return valid(call("arr.sort", col("a")));
    const pred: X =
      aRt.item!.kind === "string"
        ? call("ne", { x: "var" }, { v: "" })
        : call("gt", { x: "var" }, { v: 0 });
    const op = k === 6 ? "filter" : k === 7 ? "exists" : "all";
    return valid({ x: "lambda", op, on: col("a"), body: pred });
  };

  const mapExpr = (): X | undefined => {
    if (next() < 0.45) return valid(call("keys", col("m")));
    return valid(call("at", col("m"), { v: pick(["a", "b", "SPY", "été", "missing", ""]) }));
  };

  let mathCursor = 0;
  const condNanExpr = (): X | undefined => {
    const k = Math.floor(next() * 11);
    if (k === 0) return valid(call("isNaN", col("f")));
    if (k === 1) return valid(call("nanToNull", col("f")));
    if (k === 2) {
      const target = next() < 0.5 ? col("n") : col("s");
      const fill = target.x === "col" && target.name === "n" ? { v: 0 } : { v: "fallback" };
      return valid(call("fillNull", target, fill));
    }
    if (k === 3) {
      if (xRt.kind === "decimal") return valid(call("round", col("x"), { v: pick([0, 1, 2]) }));
      if (next() < 0.35) return valid(call("round", col("n"), { v: 0 }));
      return valid(next() < 0.5 ? call("round", col("f")) : call("round", col("f"), { v: pick([0, -1, -2]) }));
    }
    if (k === 4 || k === 10 && next() < 0.5) {
      const ops = ["ln", "log2", "log10", "exp", "sqrt", "erf", "erfc"] as const;
      const op = ops[(seed + mathCursor++) % ops.length]!;
      const target = next() < 0.5 ? col("f") : col("n");
      return valid(call(op, target));
    }
    if (k === 5) {
      const op = pick(["floor", "ceil", "sign"] as const);
      const target = xRt.kind === "decimal" ? col("x") : next() < 0.5 ? col("f") : col("n");
      return valid(call(op, target));
    }
    if (k === 6) {
      const fill = next() < 0.5 ? { v: 1.5 } : { v: 0 };
      return valid(call("coalesce", col("f"), fill, { v: -1 }));
    }
    if (k === 7) {
      const op = next() < 0.5 ? "greatest" : "least";
      return valid(call(op, col("f"), { v: 0.5 }, { v: -2 }));
    }
    if (k === 8) {
      const op = pick(["coalesce", "greatest", "least"] as const);
      const args: Arg[] = op === "coalesce" ? [col("s"), { v: "fb" }] : [col("s"), { v: "m" }, { v: "z" }];
      return valid({ x: "multi", op, args });
    }
    if (k === 9) {
      const op = pick(["coalesce", "greatest", "least"] as const);
      return valid({ x: "multi", op, args: [col("f"), { v: 1.25 }, { v: -0.5 }] });
    }
    const c1 = call("gt", col("n"), { v: 2 });
    const c2 = call("eq", col("n"), { v: 0 });
    const branches: (readonly [X, X])[] = [
      [c1, { x: "lit", value: "high", type: "String" }],
      [c2, { x: "lit", value: "zero", type: "String" }],
    ];
    return valid(
      next() < 0.5
        ? { x: "when", branches, otherwise: { x: "lit", value: "other", type: "String" } }
        : { x: "when", branches },
    );
  };

  const castExpr = (): X | undefined => {
    const k = Math.floor(next() * 6);
    if (k === 0) return valid(call("cast", col("f"), { t: "Float32" }));
    if (k === 1) return valid(call("cast", col("n"), { t: pick(["Int8", "UInt16", "Int32", "Float64", "Bool", "String"]) }));
    if (k === 2 && !sRt.text.startsWith("FixedString")) return valid(call("cast", col("s"), { t: pick(["Int32", "Float64", "Decimal(9, 2)", "Bool"]) }));
    if (k === 3 && xRt.kind === "decimal") return valid(call("cast", col("x"), { t: pick(["Int32", "Float64", "Decimal(18, 4)", "String"]) }));
    if (k === 4 && xRt.kind === "date") return valid(call("cast", col("x"), { t: pick(["Date32", "DateTime64(3, 'UTC')"]) }));
    if (k === 5 && xRt.kind === "bool") return valid(call("cast", col("x"), { t: pick(["Int32", "Float64", "String"]) }));
    return valid(call("cast", col("n"), { t: nRt.bits === 8 ? "Int32" : "Int8" }));
  };

  const roll = next();
  let steps: Step[];
  if (roll < 0.14) {
    // Frame.nanToNull (converts NaN to NULL across every float column).
    steps = [
      { verb: "nanToNull" },
      { verb: "selectAs", exprs: [["f", col("f")], ["was_nan", call("isNaN", col("f"))]] },
    ];
  } else if (roll < 0.30) {
    // Approximate reductions: nunique({ approx: true }), quantile(p, { approx: true }), median({ approx: true }).
    const measures: [string, X][] = [
      ["u", call("nunique", pick([col("n"), col("s"), col("f")]), { o: { approx: true } })],
      ["q", next() < 0.5
        ? call("quantile", pick([col("n"), col("f")]), { v: pick([0.25, 0.5, 0.95]) }, { o: { approx: true } })
        : call("median", pick([col("n"), col("f")]), { o: { approx: true } })],
    ];
    steps = [{ verb: "agg", keys: next() < 0.4 ? [pick(["n", "s"])] : null, dropNull: false, measures }];
  } else {
    const makers = [strExpr, arrExpr, mapExpr, condNanExpr, castExpr];
    const exprs: [string, X][] = [];
    for (let i = 0; i < 3; i++) {
      const made = pick(makers)();
      if (made) exprs.push([`z${i}`, made]);
    }
    if (!exprs.length) return empty;
    steps = [{ verb: "selectAs", exprs }];
  }
  const c: Case = { ...data, steps };
  try {
    frameOf(c).sql();
    return c;
  } catch (error) {
    if (!(error instanceof ChdfError)) throw error;
    return empty;
  }
}

/**
 * A case exercising T5 temporal built-ins over dates and zoned times across precisions and zones:
 * `dt.year`..`dt.second` (with and without explicit `{ tz }`), `dt.floor` (sub-second, fixed sub-day,
 * whole-day/week, and calendar steps), and `plus`/`minus` (fixed with precision promotion and calendar),
 * both in projections and as grouping keys.
 */
export function temporalCase(seed: number): Case {
  const next = rng(seed ^ 0x75a1e901);
  const pick = <T>(from: readonly T[]): T => from[Math.floor(next() * from.length)]!;
  const fixedTypes: [string, string][] = [
    ["ts", pick(["DateTime('UTC')", "Nullable(DateTime('UTC'))", "DateTime('America/New_York')"])],
    ["ts64", pick(["DateTime64(3, 'UTC')", "DateTime64(6, 'UTC')", "DateTime64(9, 'UTC')", "DateTime64(3, 'America/New_York')", "DateTime64(3, 'Asia/Kolkata')", "Nullable(DateTime64(3, 'UTC'))"])],
    ["d", pick(["Date", "Date32", "Nullable(Date)", "Nullable(Date32)"])],
    ["n", "Int32"],
  ];
  const datePool = (rt: RType): readonly V[] =>
    rt.text === "Date"
      ? ["2024-01-31", "2024-02-29", "2025-03-31", "2026-01-01", "2026-07-15"]
      : ["1969-12-31", "1970-01-01", "2024-01-31", "2024-02-29", "2026-01-01", "2026-07-15"];
  const timePool = (rt: RType): readonly V[] =>
    rt.text.startsWith("DateTime64")
      ? ["1969-12-31T23:59:59.250Z", "1970-01-01T00:00:00Z", "2024-01-31T14:35:45.750Z", "2026-03-08T08:30:15.125Z", "2026-07-01T05:45:30.500Z", "2026-11-01T05:30:00.250Z", "2026-11-01T06:30:00.250Z"]
      : ["1975-06-15T12:00:00Z", "2024-01-31T14:35:45Z", "2026-03-08T08:30:15Z", "2026-07-01T05:45:30Z", "2026-11-01T05:30:00Z", "2026-11-01T06:30:00Z"];
  const rowCount = next() < 0.08 ? 0 : 1 + Math.floor(next() * 6);
  const rows: (V | null)[][] = [];
  for (let i = 0; i < rowCount; i++) {
    rows.push(
      fixedTypes.map(([, ty]) => {
        const rt = spec(ty).rt;
        if (rt.nullable && next() < 0.25) return null;
        if (rt.kind === "date") return pick(datePool(rt));
        if (rt.kind === "time") return pick(timePool(rt));
        return pick([1, 2, 3, 5, 10]);
      }),
    );
  }
  const data: Pick<Case, "table" | "columns" | "rows"> = { table: `tm${seed}`, columns: fixedTypes, rows };
  const frame = tableOf(data);
  const empty: Case = { ...data, steps: [] };
  const valid = (x: X): X | undefined => {
    try {
      build(x, frame.c);
      return x;
    } catch (error) {
      if (!(error instanceof ChdfError)) throw error;
      return undefined;
    }
  };
  const col = (name: string): X => ({ x: "col", name });
  const zones = ["UTC", "America/New_York", "Asia/Kolkata", "Europe/Paris"] as const;

  const datePartExpr = (): X | undefined => {
    const k = Math.floor(next() * 17);
    if (k === 0) return valid(call("dt.year", col("d")));
    if (k === 1) return valid(call("dt.month", col("d")));
    if (k === 2) return valid(call("dt.day", col("d")));
    if (k === 3) return valid(call("plus", col("d"), { v: pick(["1d", "7d", "1mo", "1q", "1y"]) }));
    if (k === 4) return valid(call("minus", col("d"), { v: pick(["1d", "7d", "1mo", "1q", "1y"]) }));
    if (k === 5) return valid(call("dt.diff", col("d"), { v: "2026-01-01" }, { v: pick(["d", "w", "mo", "q", "y"]) }));
    if (k === 6) return valid(call("dt.dayOfWeek", col("d")));
    if (k === 7) return valid(call("dt.week", col("d")));
    if (k === 8) return valid(call("dt.quarter", col("d")));
    if (k === 9) return valid(call("dt.format", col("d"), { v: pick(["%Y-%m-%d", "%Y/%m/%e"]) }));
    if (k === 10) return valid(call("dt.floorDate", col("d"), { v: pick(["1d", "1w", "1mo", "1q", "1y"] as const) }));
    if (k === 11) return valid(call("lastDayOfMonth", col("d")));
    if (k === 12) return valid(call("isEndOfMonth", col("d")));
    if (k === 13) return valid(call("startOfQuarter", col("d")));
    if (k === 14) return valid(call("addMonths", col("d"), { v: pick([-12, -1, 0, 1, 3, 12] as const) }));
    if (k === 15) return valid(call("addDays", col("d"), { v: pick([-35, -1, 0, 1, 35] as const) }));
    const step = pick(["1d", "1w", "1mo", "1q", "1y", "1h"] as const);
    return valid(next() < 0.5 ? call("dt.floor", col("d"), { v: step }) : call("dt.floor", col("d"), { v: step }, { o: { tz: pick(zones) } }));
  };

  const timePartExpr = (): X | undefined => {
    const target = next() < 0.5 ? col("ts") : col("ts64");
    const method = pick(["dt.year", "dt.month", "dt.day", "dt.dayOfWeek", "dt.week", "dt.quarter", "dt.hour", "dt.minute", "dt.second", "dt.format", "lastDayOfMonth", "isEndOfMonth", "startOfQuarter", "addMonths", "addDays"] as const);
    if (method === "addMonths" || method === "addDays") {
      return valid(call(method, target, next() < 0.35 ? col("n") : { v: pick([-35, -1, 0, 1, 12] as const) }));
    }
    if (method === "dt.format") {
      const fmt = pick(["%Y-%m-%d %H:%i:%S", "%Y/%m/%e"]);
      return valid(next() < 0.5 ? call("dt.format", target, { v: fmt }) : call("dt.format", target, { v: fmt }, { o: { tz: pick(zones) } }));
    }
    if (method === "dt.minute" || method === "dt.second") return valid(call(method, target));
    return valid(next() < 0.5 ? call(method, target) : call(method, target, { o: { tz: pick(zones) } }));
  };

  const floorExpr = (): X | undefined => {
    const target = next() < 0.35 ? col("ts") : col("ts64");
    const is64 = target.x === "col" && target.name === "ts64";
    const step = is64
      ? pick(["500ms", "5s", "15m", "1h", "90m", "6h", "1d", "1w", "1mo", "2mo", "1q", "1y"] as const)
      : pick(["500ms", "5s", "15m", "1h", "6h", "1d", "1w", "1mo", "3mo", "1y"] as const);
    return valid(next() < 0.5 ? call("dt.floor", target, { v: step }) : call("dt.floor", target, { v: step }, { o: { tz: pick(zones) } }));
  };

  const shiftExpr = (): X | undefined => {
    const target = next() < 0.45 ? col("ts") : col("ts64");
    if (next() < 0.35) {
      const unit = pick(["ns", "us", "ms", "s", "m", "h", "d", "w"] as const);
      return valid(next() < 0.5 ? call("dt.diff", { x: "now" }, target, { v: unit }) : call("dt.diff", target, col("ts"), { v: unit }));
    }
    const op = next() < 0.5 ? "plus" : "minus";
    const len = pick(["500ms", "1.5s", "5ms", "250us", "10ns", "30s", "2h", "1d", "1mo", "1q", "1y"] as const);
    return valid(call(op, target, { v: len }));
  };

  const roll = next();
  let steps: Step[];
  if (roll < 0.2) {
    // Grouping by a floored time bucket or extracted hour (mirrors dogfood `ci-hours` and `resample`).
    const keyExpr = next() < 0.5 ? floorExpr() : valid(call("dt.hour", col("ts64"), { o: { tz: pick(zones) } }));
    if (!keyExpr) return empty;
    steps = [
      { verb: "assign", exprs: [["bucket", keyExpr]] },
      { verb: "agg", keys: ["bucket"], dropNull: false, measures: [["rows", { x: "count" }], ["total", call("sum", col("n"))]] },
    ];
  } else {
    const calZones = ["UTC", "America/New_York", "Asia/Tokyo"] as const;
    const cal529Expr = (): X | undefined => {
      const pickTz = pick(calZones);
      const timeTarget = next() < 0.5 ? col("ts") : col("ts64");
      const anyTarget = (seed + Math.floor(next() * 2)) % 2 === 0 ? col("d") : timeTarget;
      const tzArg = anyTarget.x === "col" && anyTarget.name !== "d" && next() < 0.65 ? [{ o: { tz: pickTz } }] : [];
      const c = Math.floor(next() * 14);
      if (c === 0) return valid(call("startOfWeek", anyTarget, ...tzArg));
      if (c === 1) return valid(call("startOfMonth", anyTarget, ...tzArg));
      if (c === 2) return valid(call("startOfYear", anyTarget, ...tzArg));
      if (c === 3) return valid(call("endOfQuarter", anyTarget, ...tzArg));
      if (c === 4) return valid(call("endOfYear", anyTarget, ...tzArg));
      if (c === 5) return valid(call("addYears", anyTarget, { v: pick([-1, 0, 1, 2] as const) }, ...tzArg));
      if (c === 6) return valid(call("addWeeks", anyTarget, { v: pick([-2, 1, 3] as const) }, ...tzArg));
      if (c === 7) return valid(call("addMonths", timeTarget, { v: pick([-1, 1, 3] as const) }, { o: { tz: pickTz } }));
      if (c === 8) return valid(call("addDays", timeTarget, { v: pick([-3, 1, 7] as const) }, { o: { tz: pickTz } }));
      if (c === 9) return valid(call("dt.diff", col("ts64"), col("ts"), { v: pick(["mo", "q", "y"] as const) }, { o: { tz: pickTz } }));
      if (c === 10) return valid(call("cast", col("ts"), { t: "Date32" }));
      if (c === 11) return valid(call("cast", col("ts64"), { t: "Date32" }));
      if (c === 12) return valid(call("cast", col("d"), { t: "DateTime64(3, 'UTC')" }));
      return valid(call("cast", col("ts"), { t: "DateTime64(6, 'UTC')" }));
    };
    const makers = [datePartExpr, timePartExpr, floorExpr, shiftExpr, cal529Expr];
    const exprs: [string, X][] = [];
    for (let i = 0; i < makers.length; i++) {
      const made = makers[i]!();
      if (made) exprs.push([`z${i}`, made]);
    }
    if (!exprs.length) return empty;
    steps = [{ verb: "selectAs", exprs }];
  }
  const c: Case = { ...data, steps };
  try {
    frameOf(c).sql();
    return c;
  } catch (error) {
    if (!(error instanceof ChdfError)) throw error;
    return empty;
  }
}

/**
 * A case exercising T2 `resample` buckets across Date/Date32/DateTime/DateTime64 (zoned & nullable),
 * left & right labels, all four fill policies (`none`, `zero`, `locf`, `linear`), `stalenessCap`,
 * `by` partitions (including Nullable and Float64 NaN/-0), `cached`, and downstream composition.
 */
export function resampleCase(seed: number): Case {
  const next = rng(seed ^ 0x52e5a9b1);
  const pick = <T>(from: readonly T[]): T => from[Math.floor(next() * from.length)]!;
  const zones = ["UTC", "America/New_York", "Asia/Kolkata", "Europe/Paris"] as const;
  const onKind = pick([
    "DateTime('UTC')",
    "Nullable(DateTime('UTC'))",
    "DateTime('America/New_York')",
    "DateTime64(3, 'UTC')",
    "Nullable(DateTime64(3, 'UTC'))",
    "DateTime64(3, 'America/New_York')",
    "DateTime64(3, 'Asia/Kolkata')",
    "Date",
    "Date32",
    "Nullable(Date)",
  ] as const);
  const isDate = onKind === "Date" || onKind === "Date32" || onKind === "Nullable(Date)";
  const byType = pick(["String", "Nullable(String)", "Nullable(Float64)", "Int32"] as const);
  const columns: [string, string][] = [
    ["ts", onKind],
    ["g", byType],
    ["n", "Int32"],
    ["v", "Nullable(Float64)"],
    ["d", "Decimal(9, 2)"],
    ["tag", "Nullable(String)"],
  ];

  // Pick step + matching tight value pool (2..8 buckets wide) so fill grids stay compact and exercise gaps & DST.
  const stepChoice = isDate
    ? pick([
        { every: "1d", cap: "2d", pool: ["2026-03-06", "2026-03-07", "2026-03-08", "2026-03-10", "2026-03-12"] },
        { every: "1w", cap: "14d", pool: ["2026-02-26", "2026-03-01", "2026-03-12", "2026-03-27", "2026-04-02"] },
        { every: "1mo", cap: "40d", pool: ["2024-01-15", "2024-02-29", "2024-04-10", "2024-06-01"] },
        { every: "1q", cap: "100d", pool: ["2024-01-10", "2024-04-15", "2024-10-20"] },
        { every: "1y", cap: "400d", pool: onKind === "Date32" ? ["1968-06-01", "1970-01-01", "1972-05-05"] : ["2023-03-01", "2024-07-01", "2026-02-01"] },
      ])
    : pick([
        {
          every: "500ms",
          cap: "1s",
          pool: onKind.includes("DateTime64")
            ? ["2026-03-08T07:00:00.100Z", "2026-03-08T07:00:00.600Z", "2026-03-08T07:00:02.200Z", "2026-03-08T07:00:03.700Z"]
            : ["2026-03-08T07:00:00Z", "2026-03-08T07:00:01Z", "2026-03-08T07:00:03Z"],
        },
        {
          every: "15m",
          cap: "30m",
          pool: ["2026-03-08T06:50:00Z", "2026-03-08T07:05:00Z", "2026-03-08T07:40:00Z", "2026-03-08T08:10:00Z"],
        },
        {
          every: "1h",
          cap: "2h",
          pool: ["2026-11-01T04:15:00Z", "2026-11-01T05:30:00Z", "2026-11-01T06:45:00Z", "2026-11-01T09:10:00Z"],
        },
        {
          every: "1d",
          cap: "2d",
          pool: ["2026-03-07T02:00:00Z", "2026-03-08T10:00:00Z", "2026-03-10T18:00:00Z", "2026-03-12T04:00:00Z"],
        },
        {
          every: "1w",
          cap: "14d",
          pool: ["2026-02-26T00:00:00Z", "2026-03-03T12:00:00Z", "2026-03-19T06:00:00Z", "2026-04-02T01:00:00Z"],
        },
        {
          every: "1mo",
          cap: "40d",
          pool: ["2024-01-15T05:00:00Z", "2024-02-29T23:00:00Z", "2024-04-10T10:00:00Z", "2024-06-01T00:00:00Z"],
        },
      ]);

  const rowCount = next() < 0.08 ? 0 : 1 + Math.floor(next() * 7);
  const rows: (V | null)[][] = [];
  for (let i = 0; i < rowCount; i++) {
    const tsVal: V | null = onKind.startsWith("Nullable(") && next() < 0.2 ? null : pick(stepChoice.pool);
    const gVal: V | null =
      byType === "String" ? pick(["a", "b"])
      : byType === "Nullable(String)" ? pick(["a", "b", null])
      : byType === "Nullable(Float64)" ? pick([0, -0, 1.5, NaN, null])
      : pick([1, 2]);
    const nVal = pick([-3, 0, 2, 5, 10]);
    const vVal = pick([null, 1.5, 4.0, -2.5, 10.0]);
    const dVal = pick(["1.25", "0.00", "5.50", "-2.00"]);
    const tagVal = pick([null, "hi", "lo"]);
    rows.push([tsVal, gVal, nVal, vVal, dVal, tagVal]);
  }
  const data: Pick<Case, "table" | "columns" | "rows"> = { table: `rs${seed}`, columns, rows };
  const col = (name: string): X => ({ x: "col", name });

  const tz = next() < 0.5 ? undefined : pick(zones);
  const label: "left" | "right" = next() < 0.6 ? "left" : "right";
  const by = next() < 0.55 ? ["g"] : [];
  const policy = pick(["none", "zero", "locf", "linear"] as const);
  const useCap = policy !== "none" && next() < 0.45;
  const fill = useCap ? ({ policy, stalenessCap: stepChoice.cap } as const) : policy;

  const measures: NamedX[] = [["rows", { x: "count" }]];
  if (next() < 0.7) measures.push(["tot", call("sum", col("n"))]);
  if (next() < 0.6) measures.push(["avg_v", call("mean", col("v"))]);
  if (next() < 0.45) measures.push(["dec_sum", call("sum", col("d"))]);
  if ((policy === "none" || policy === "locf") && next() < 0.4) measures.push(["max_tag", call("max", col("tag"))]);

  const steps: Step[] = [];
  if (next() < 0.25) steps.push({ verb: "cached", ttl: "10m" });
  steps.push({
    verb: "resample",
    every: stepChoice.every,
    on: "ts",
    ...(by.length ? { by } : {}),
    ...(tz !== undefined ? { tz } : {}),
    label,
    fill,
    measures,
  });
  if (next() < 0.3) {
    steps.push({ verb: "filter", predicates: [call("ge", col("rows"), { v: 0 })] });
  }
  if (next() < 0.35) {
    steps.push({ verb: "sortBy", keys: [{ by: "ts", dir: "asc", nulls: "last" }, ...(by.length ? [{ by: "g", dir: "asc" as const, nulls: "last" as const }] : [])] });
  }

  const c: Case = { ...data, steps };
  try {
    frameOf(c).sql();
    return c;
  } catch (error) {
    if (!(error instanceof ChdfError)) throw error;
    return { ...data, steps: [] };
  }
}

/**
 * A case exercising T4 ordered row operations: `shift`, `diff`, `pctChange` (S1, §8.5 default `by`/`orderBy`,
 * lag/lead, S2 `NULL`/`NaN` ordering, S5 partitions, S18 filter-after-shift staging) and `latestBy` (S10
 * single-row atomicity, unique & fallback tie-break across `NULL`/`NaN`/`Array`/`Map`, mixed directions, empty input).
 */
export function orderedRowCase(seed: number): Case {
  const next = rng(seed ^ 0x7410b9e3);
  const pick = <T>(from: readonly T[]): T => from[Math.floor(next() * from.length)]!;
  const isLatest = next() < 0.45;
  const keyType = pick(["String", "Nullable(String)", "Nullable(Float64)", "LowCardinality(Nullable(String))", "Int32"] as const);
  const ordType = pick(["DateTime64(3, 'UTC')", "Nullable(DateTime64(3, 'UTC'))", "Nullable(Float64)", "Int32", "Nullable(Int32)"] as const);
  const valType = pick(["Int32", "Nullable(Int32)", "Float64", "Nullable(Float64)", "Decimal(9, 2)"] as const);
  const extraType = isLatest
    ? pick(["Nullable(String)", "Nullable(Float64)", "Array(Nullable(Int32))", "Map(String, Nullable(String))", "LowCardinality(Nullable(String))"] as const)
    : pick(["Nullable(String)", "LowCardinality(Nullable(String))", "Date", "Enum8('open' = 1, 'paid' = 2, 'it\\'s' = 3)", "UUID"] as const);
  const columns: [string, string][] = [
    ["g", keyType],
    ["ts", ordType],
    ["seq", "Int32"],
    ["v", valType],
    ["x", extraType],
  ];

  const rowCount = next() < 0.08 ? 0 : 1 + Math.floor(next() * 7);
  const tsPool: readonly V[] =
    ordType.includes("DateTime64")
      ? ["2026-01-01T00:00:00.000Z", "2026-01-01T00:00:01.250Z", "2026-01-01T00:00:02.500Z", "2026-01-01T00:00:05.000Z"]
      : ordType.includes("Float")
        ? [-2.5, -0, 0, 1.5, NaN, 10]
        : [-5, 0, 1, 2, 7];
  const rows: (V | null)[][] = [];
  for (let i = 0; i < rowCount; i++) {
    const gVal: V | null =
      keyType === "String" ? pick(["a", "b"])
      : keyType === "Int32" ? pick([1, 2])
      : keyType === "Nullable(Float64)" ? pick([0, -0, 1.5, NaN, null])
      : pick(["a", "b", null]);
    const tsVal: V | null = ordType.startsWith("Nullable(") && next() < 0.25 ? null : pick(tsPool);
    // In latestBy, allow deliberate ties on seq so fallback tie-break is exercised; in shift, unique seq ensures S1 total order.
    const seqVal: V = isLatest ? pick([1, 1, 2, 3]) : i + 1;
    const vVal: V | null =
      valType.startsWith("Nullable(") && next() < 0.25 ? null
      : valType.includes("Decimal") ? pick(["-2.50", "0.00", "1.25", "4.00", "10.00"])
      : valType.includes("Float") ? pick([-2.5, -0, 0, 1.5, 4.0, NaN])
      : pick([-3, 0, 1, 2, 5, 10]);
    const xRt = spec(extraType).rt;
    const xPool = pool(xRt);
    const xVal: V | null = xRt.nullable && next() < 0.25 ? null : next() < 0.25 && xPool.edge.length ? pick(xPool.edge) : pick(xPool.common);
    rows.push([gVal, tsVal, seqVal, vVal, xVal]);
  }
  const data: Pick<Case, "table" | "columns" | "rows"> = { table: `ord${seed}`, columns, rows };
  const col = (name: string): X => ({ x: "col", name });
  const steps: Step[] = [];

  if (isLatest) {
    const dir1 = pick(["asc", "desc"] as const);
    const nulls1 = pick(["first", "last"] as const);
    const dir2 = next() < 0.35 ? (dir1 === "asc" ? "desc" : "asc") : dir1;
    const nulls2 = pick(["first", "last"] as const);
    const withSeq = next() < 0.5;
    const orderBy: SortSpec[] = [
      { by: "ts", dir: dir1, nulls: nulls1 },
      ...(withSeq ? [{ by: "seq", dir: dir2, nulls: nulls2 }] : []),
    ];
    // Prove uniqueness on a subset of seeds where seq is forced distinct per row so both unique and fallback paths run.
    if (withSeq && next() < 0.25) {
      for (let i = 0; i < rows.length; i++) rows[i]![2] = i + 1;
      steps.push({ verb: "expect", law: "unique", columns: ["g", "ts", "seq"], assume: true });
    }
    const key = next() < 0.2 ? ["g", "seq"] : ["g"];
    steps.push({ verb: "latestBy", key, orderBy });
    if (next() < 0.3) steps.push({ verb: "filter", predicates: [call("ge", col("seq"), { v: 1 })] });
    if (next() < 0.35) steps.push({ verb: "sortBy", keys: [{ by: "g", dir: "asc", nulls: "last" }, { by: "seq", dir: "asc", nulls: "last" }] });
  } else {
    const useRoles = next() < 0.35 && ordType.includes("DateTime64") && !ordType.startsWith("Nullable(");
    const dir1 = pick(["asc", "desc"] as const);
    const nulls1 = pick(["first", "last"] as const);
    const dir2 = next() < 0.4 ? (dir1 === "asc" ? "desc" : "asc") : dir1;
    const nulls2 = pick(["first", "last"] as const);
    const orderSpec = [
      { by: "ts", dir: dir1, nulls: nulls1 },
      { by: "seq", dir: dir2, nulls: nulls2 },
    ];
    if (useRoles) {
      steps.push({ verb: "setRoles", entityKey: ["g"], eventTime: "ts", tieBreakSeq: "seq" });
    } else {
      steps.push({ verb: "expect", law: "unique", columns: ["seq"], assume: true });
    }
    const clearBy = useRoles && next() < 0.3;
    if (clearBy) {
      steps.push({ verb: "expect", law: "unique", columns: ["seq"], assume: true });
    }
    const mode = Math.floor(next() * 5);
    if (mode === 4) {
      const gCondVal = keyType === "Int32" ? 1 : keyType === "Nullable(Float64)" ? 1.5 : "a";
      const allFilteredOut = next() < 0.25;
      const wPred = call("gt", col("seq"), { v: allFilteredOut ? 100 : 1 });
      const am = call("argMax", col("v"), col("seq"));
      const an = call("argMin", col("x"), col("seq"));
      const amTup = call("where", call("argMax", col("v"), { tuple: [call("eq", col("g"), { v: gCondVal }), col("ts"), col("seq")] }), wPred);
      const anTup = call("where", call("argMin", col("x"), { tuple: [col("ts"), col("seq")] }), call("notNull", col("v")));
      if (next() < 0.6) {
        steps.push({
          verb: "agg",
          keys: next() < 0.5 ? ["g"] : null,
          dropNull: false,
          measures: [["am", am], ["an", an], ["am_tup", amTup], ["an_tup", anTup]],
        });
      } else {
        const scope = pick(["over", "cum", "roll"] as const);
        const scopeOpt: Readonly<Record<string, OptionValue>> =
          scope === "over" ? { by: ["g"] }
          : scope === "cum" ? { by: ["g"], orderBy: orderSpec }
          : { rows: 2, by: ["g"], orderBy: orderSpec };
        steps.push({
          verb: "assign",
          exprs: [
            ["wam", call(scope, am, { o: scopeOpt })],
            ["wan", call(scope, amTup, { o: scopeOpt })],
            ["wmin", call(scope, anTup, { o: scopeOpt })],
          ],
        });
      }
    } else {
      const exprs: NamedX[] = [];
      const optFor = (): Readonly<Record<string, OptionValue>> => {
        if (useRoles) {
          // Exercise §8.5 default by/orderBy AND explicit by: [] override.
          return clearBy ? { by: [] } : {};
        }
        return next() < 0.65 ? { by: ["g"], orderBy: orderSpec } : { orderBy: orderSpec };
      };
      if (mode === 0) {
        const n = pick([-2, -1, 0, 1, 2, 10]);
        const opt = optFor();
        exprs.push(["sv", Object.keys(opt).length ? call("shift", col("v"), { v: n }, { o: opt }) : call("shift", col("v"), { v: n })]);
        exprs.push(["sx", Object.keys(opt).length ? call("shift", col("x"), { v: pick([-1, 1]) }, { o: opt }) : call("shift", col("x"), { v: pick([-1, 1]) })]);
      } else if (mode === 1) {
        const n = pick([1, 2, -1]);
        const opt = optFor();
        exprs.push(["dv", Object.keys(opt).length ? call("diff", col("v"), { v: n }, { o: opt }) : call("diff", col("v"))]);
      } else if (mode === 2) {
        const n = pick([1, 2, -1]);
        const opt = optFor();
        exprs.push(["pv", Object.keys(opt).length ? call("pctChange", col("v"), { v: n }, { o: opt }) : call("pctChange", col("v"))]);
      } else {
        const opt = optFor();
        exprs.push(["sv", Object.keys(opt).length ? call("shift", col("v"), { v: 1 }, { o: opt }) : call("shift", col("v"), { v: 1 })]);
        exprs.push(["dv", Object.keys(opt).length ? call("diff", col("v"), { v: 1 }, { o: opt }) : call("diff", col("v"))]);
        exprs.push(["pv", Object.keys(opt).length ? call("pctChange", col("v"), { v: 1 }, { o: opt }) : call("pctChange", col("v"))]);
      }
      steps.push({ verb: "assign", exprs });
      if (next() < 0.3 && exprs[0]![0] === "sv") {
        // Sequential shift over shifted column (exercises stage split).
        const opt = optFor();
        steps.push({ verb: "assign", exprs: [["sv2", Object.keys(opt).length ? call("shift", col("sv"), { v: 1 }, { o: opt }) : call("shift", col("sv"), { v: 1 })]] });
      }
      if (next() < 0.35) {
        // Filter after shift (S18 staging).
        steps.push({ verb: "filter", predicates: [call("notNull", col(exprs[0]![0]))] });
      }
    }
  }

  const c: Case = { ...data, steps };
  try {
    frameOf(c).sql();
    return c;
  } catch (error) {
    if (!(error instanceof ChdfError)) throw error;
    return { ...data, steps: [] };
  }
}

/**
 * A case exercising T3e `roll({ window, on, closed, by, minPeriods, support })` over time across Date, Date32,
 * DateTime, DateTime64(0/3/6/9), zoned & Nullable columns, same-timestamp peers, exact boundaries, sub-tick windows,
 * S5 float/NULL partitions, §8.5 default `on`, joint vs perLeaf composites (S21), and S18 filter-after-roll staging.
 */
export function rollTimeCase(seed: number): Case {
  const next = rng(seed ^ 0x73e91a5d);
  const pick = <T>(from: readonly T[]): T => from[Math.floor(next() * from.length)]!;
  const onType = pick([
    "DateTime('UTC')",
    "Nullable(DateTime('UTC'))",
    "DateTime('America/New_York')",
    "DateTime64(3, 'UTC')",
    "Nullable(DateTime64(3, 'UTC'))",
    "DateTime64(3, 'America/New_York')",
    "DateTime64(6, 'UTC')",
    "DateTime64(9, 'UTC')",
    "Nullable(DateTime64(9, 'UTC'))",
    "Date",
    "Date32",
    "Nullable(Date)",
  ] as const);
  const byType = pick(["String", "Nullable(String)", "Nullable(Float64)", "Int32"] as const);
  const columns: [string, string][] = [
    ["ts", onType],
    ["g", byType],
    ["n", "Int32"],
    ["v", "Nullable(Float64)"],
    ["w", "Nullable(Int32)"],
  ];

  // Tight timestamp pools with deliberate same-timestamp peers and exact boundary spacing within ClickHouse's 2^31-2 tick cap.
  let winPool: readonly string[];
  let tsPool: readonly V[];
  if (onType === "Date" || onType === "Date32" || onType === "Nullable(Date)") {
    winPool = ["12h", "1d", "2d", "3d", "7d"];
    tsPool = onType === "Date32"
      ? ["1969-12-30", "1969-12-31", "1970-01-01", "1970-01-01", "1970-01-02", "1970-01-04"]
      : ["2026-03-07", "2026-03-08", "2026-03-08", "2026-03-09", "2026-03-10", "2026-03-13"];
  } else if (onType.includes("DateTime64(9")) {
    winPool = ["1ns", "500ms", "1500ms", "2s"];
    tsPool = [
      "2026-01-01T00:00:00.000000000Z",
      "2026-01-01T00:00:00.500000000Z",
      "2026-01-01T00:00:01.000000000Z",
      "2026-01-01T00:00:01.000000000Z",
      "2026-01-01T00:00:01.999999999Z",
      "2026-01-01T00:00:02.000000000Z",
    ];
  } else if (onType.includes("DateTime64(6")) {
    winPool = ["500us", "1s", "5m", "30m"];
    tsPool = [
      "2026-01-01T00:00:00.000000Z",
      "2026-01-01T00:00:00.000500Z",
      "2026-01-01T00:00:01.000000Z",
      "2026-01-01T00:00:01.000000Z",
      "2026-01-01T00:05:00.000000Z",
      "2026-01-01T00:30:00.000000Z",
    ];
  } else if (onType.includes("DateTime64(3")) {
    winPool = ["500ms", "1500ms", "1h", "2d"];
    tsPool = [
      "2026-03-08T06:59:59.500Z",
      "2026-03-08T07:00:00.000Z",
      "2026-03-08T07:00:00.000Z",
      "2026-03-08T07:00:01.000Z",
      "2026-03-08T08:00:00.000Z",
      "2026-03-09T07:00:00.000Z",
    ];
  } else {
    winPool = ["500ms", "1s", "2s", "1h", "7d"];
    tsPool = [
      "2026-03-08T06:59:59Z",
      "2026-03-08T07:00:00Z",
      "2026-03-08T07:00:00Z",
      "2026-03-08T07:00:01Z",
      "2026-03-08T08:00:00Z",
      "2026-03-15T07:00:00Z",
    ];
  }

  const rowCount = next() < 0.08 ? 0 : 1 + Math.floor(next() * 7);
  const rows: (V | null)[][] = [];
  for (let i = 0; i < rowCount; i++) {
    const tsVal: V | null = onType.startsWith("Nullable(") && next() < 0.25 ? null : pick(tsPool);
    const gVal: V | null =
      byType === "String" ? pick(["a", "b"])
      : byType === "Int32" ? pick([1, 2])
      : byType === "Nullable(Float64)" ? pick([0, -0, 1.5, NaN, null])
      : pick(["a", "b", null]);
    const nVal = pick([-3, 0, 1, 2, 5, 10]);
    const vVal = pick([null, -2.5, 0, 1.5, 4.0, 8.0]);
    const wVal = pick([null, 1, 2, 4, 8]);
    rows.push([tsVal, gVal, nVal, vVal, wVal]);
  }
  const data: Pick<Case, "table" | "columns" | "rows"> = { table: `rt${seed}`, columns, rows };
  const col = (name: string): X => ({ x: "col", name });
  const steps: Step[] = [];

  const omitOn = next() < 0.25 && !onType.startsWith("Nullable(") && !onType.startsWith("Date");
  if (omitOn) steps.push({ verb: "setRoles", eventTime: "ts" });

  const window = pick(winPool);
  const closed = pick(["right", "both"] as const);
  const useBy = next() < 0.6;
  const minPeriods = pick([0, 0, 1, 2, 3]);
  const opt: Record<string, OptionValue> = {
    window,
    ...(omitOn ? {} : { on: "ts" }),
    closed,
    ...(useBy ? { by: ["g"] } : {}),
    ...(minPeriods > 0 ? { minPeriods } : {}),
  };

  const mode = Math.floor(next() * 4);
  const exprs: NamedX[] = [];
  if (mode === 0) {
    exprs.push(["s", call("roll", call("sum", col("n")), { o: opt })]);
    exprs.push(["c", call("roll", { x: "count" }, { o: opt })]);
  } else if (mode === 1) {
    exprs.push(["m", call("roll", call("mean", col("v")), { o: opt })]);
    exprs.push(["q", call("roll", call("quantile", col("n"), { v: 0.5 }), { o: opt })]);
  } else if (mode === 2) {
    // Multi-leaf composite testing joint vs perLeaf support + minPeriods (S21).
    const sup = pick(["joint", "perLeaf"] as const);
    const comp = call("add", call("sum", col("v")), call("sum", col("w")));
    exprs.push(["comp", call("roll", comp, { o: { ...opt, support: sup } })]);
  } else {
    exprs.push(["mx", call("roll", call("max", col("w")), { o: opt })]);
    exprs.push(["mn", call("roll", call("min", col("v")), { o: opt })]);
    exprs.push(["u", call("roll", call("nunique", col("n")), { o: opt })]);
  }
  steps.push({ verb: "assign", exprs });
  const postRoll = next();
  if (postRoll < 0.25) {
    steps.push({ verb: "filter", predicates: [call("notNull", col(exprs[0]![0]))] });
  } else if (postRoll < 0.65) {
    // Post-window partition and/or time-range filters exercising Pass 2 widened scan pushdown (T3, S18, L3).
    const preds: X[] = [];
    if (useBy && byType !== "Nullable(Float64)" && next() < 0.6) {
      preds.push(call("eq", col("g"), { v: byType === "Int32" ? pick([1, 2]) : pick(["a", "b"]) }));
    }
    const lo = pick(tsPool);
    const hi = pick(tsPool);
    if (next() < 0.7) preds.push(call("ge", col("ts"), { v: lo }));
    if (next() < 0.7 || !preds.length) preds.push(call("le", col("ts"), { v: hi }));
    steps.push({ verb: "filter", predicates: preds });
  }

  const c: Case = { ...data, steps };
  try {
    frameOf(c).sql();
    return c;
  } catch (error) {
    if (!(error instanceof ChdfError)) throw error;
    return { ...data, steps: [] };
  }
}

/**
 * Generates a J3 `union()` case (§5.2, #234, #181): 2–3 branches with reordered columns, float `-0.0`/`0.0`/`NaN`/`NULL`
 * constants (including `Float32`, `Float64`, `Nullable(Float64)`, `Array(Float64)`), branch `filter`/`distinct`/`sortBy`+`limit`/
 * `agg`, nested unions, and downstream `filter`/`select`/`groupBy`/`sortBy`/`limit`.
 */
export function unionCase(seed: number): Case {
  const next = rng(seed ^ 0x55a1c9f3);
  const pick = <T>(list: readonly T[]): T => list[Math.floor(next() * list.length)]!;
  const columns: (readonly [string, string])[] = [
    ["id", "Int32"],
    ["sym", next() < 0.5 ? "LowCardinality(String)" : "Nullable(String)"],
    ["px", next() < 0.5 ? "Float64" : "Float32"],
    ["nf", "Nullable(Float64)"],
    ["qty", "Int64"],
  ];
  const symPool: readonly (V | null)[] = columns[1]![1].startsWith("Nullable") ? ["SPY", "QQQ", "IWM", null] : ["SPY", "QQQ", "IWM"];
  const pxPool: readonly V[] = [-0, 0, 1.5, -2.25, NaN];
  const nfPool: readonly (V | null)[] = [-0, 0, 2.5, NaN, null];
  const rowCount = next() < 0.1 ? 0 : 2 + Math.floor(next() * 7);
  const rows: (readonly (V | null)[])[] = [];
  for (let i = 0; i < rowCount; i++) {
    rows.push([i + 1, pick(symPool), pick(pxPool), pick(nfPool), Math.floor(next() * 5) - 1]);
  }
  const data: Pick<Case, "table" | "columns" | "rows"> = { table: `u_${seed}`, columns, rows };
  const col = (name: string): X => ({ x: "col", name });
  const call = (method: string, on: X, ...args: (X | { v: V })[]): X => ({ x: "call", method, on, args });

  const mode = Math.floor(next() * 4);
  const steps: Step[] = [];
  const otherBranches: Step[][] = [];

  if (mode === 0) {
    // #181 constant -0.0 vs 0.0 branches with reordered columns and optional ORDER BY + LIMIT inside branches.
    const branch1: Step[] = [];
    const branch2: Step[] = [];
    if (next() < 0.5) {
      branch1.push({ verb: "sortBy", keys: [{ by: "id", dir: "asc" }] }, { verb: "limit", n: 2, offset: 0 });
      branch2.push({ verb: "sortBy", keys: [{ by: "id", dir: "desc" }] }, { verb: "limit", n: 2, offset: 0 });
    }
    const negPx: X = { x: "lit", value: -0, type: columns[2]![1] };
    const posPx: X = { x: "lit", value: 0, type: columns[2]![1] };
    steps.push(
      ...branch1,
      { verb: "selectAs", exprs: [["id", col("id")], ["sym", col("sym")], ["px", negPx], ["nf", col("nf")]] },
    );
    branch2.push({
      verb: "selectAs",
      exprs: [["nf", col("nf")], ["px", posPx], ["sym", col("sym")], ["id", col("id")]],
    });
    otherBranches.push(branch2);
  } else if (mode === 1) {
    // 2-way or 3-way union with reordered columns, branch filters, and optional DISTINCT.
    if (next() < 0.6) steps.push({ verb: "filter", predicates: [call("ge", col("qty"), { v: 0 })] });
    if (next() < 0.4) steps.push({ verb: "distinct" });
    const b2: Step[] = [];
    if (next() < 0.6) b2.push({ verb: "filter", predicates: [call("le", col("qty"), { v: 2 })] });
    if (next() < 0.7) b2.push({ verb: "select", names: ["qty", "nf", "px", "sym", "id"] });
    otherBranches.push(b2);
    if (next() < 0.6) {
      const b3: Step[] = [];
      if (next() < 0.5) b3.push({ verb: "filter", predicates: [call("eq", col("id"), { v: 1 })] });
      else b3.push({ verb: "filter", predicates: [call("lt", col("id"), { v: 0 })] }); // empty branch
      b3.push({ verb: "select", names: ["sym", "id", "qty", "px", "nf"] });
      otherBranches.push(b3);
    }
  } else if (mode === 2) {
    // Aggregated branches (grouped by sym, reordered output columns) unioned together.
    steps.push({
      verb: "agg",
      keys: ["sym"],
      dropNull: false,
      measures: [["total", call("sum", col("qty"))], ["avg_px", call("mean", col("px"))]],
    });
    const b2: Step[] = [
      { verb: "filter", predicates: [call("gt", col("id"), { v: 1 })] },
      {
        verb: "agg",
        keys: ["sym"],
        dropNull: false,
        measures: [["avg_px", call("mean", col("px"))], ["total", call("sum", col("qty"))]],
      },
      { verb: "select", names: ["avg_px", "total", "sym"] },
    ];
    otherBranches.push(b2);
  } else {
    // Nested union: (a union b) union c.
    const b2: Step[] = [
      { verb: "filter", predicates: [call("gt", col("id"), { v: 2 })] },
      { verb: "select", names: ["px", "id", "sym", "qty", "nf"] },
    ];
    steps.push(
      { verb: "filter", predicates: [call("le", col("id"), { v: 3 })] },
      { verb: "union", others: [b2] },
    );
    otherBranches.push([{ verb: "select", names: ["nf", "qty", "px", "sym", "id"] }]);
  }

  steps.push({ verb: "union", others: otherBranches });

  // Downstream verb after union (column pruning, filter, distinct, or groupBy).
  const after = next();
  if (after < 0.3 && mode !== 2) {
    steps.push({ verb: "select", names: ["id", "px"] });
  } else if (after < 0.55 && mode !== 2) {
    steps.push({ verb: "filter", predicates: [call("ge", col("id"), { v: 2 })] });
  } else if (after < 0.75 && mode !== 2) {
    steps.push({ verb: "agg", keys: ["sym"], dropNull: false, measures: [["n", call("count", col("id"))]] });
  }

  const c: Case = { ...data, steps };
  try {
    frameOf(c).sql();
    return c;
  } catch (error) {
    if (!(error instanceof ChdfError)) throw error;
    return { ...data, steps: [] };
  }
}

/**
 * Generates a J2 `asofJoin()` case (S20, S10, S8, S9, #233): `left`/`inner`, `backward`/`forward`, `allowExact` true/false,
 * inclusive `tolerance` (with left-filter scan bound pushdown), `tieBreak: "unique"` vs S10 fallback dedup, `validateMatch`,
 * empty `on` vs 1 key (`LowCardinality(String)`, `Nullable(String)`, `Int32`, `Float64` with `-0`/`NaN`), Date/Date32/DateTime/
 * DateTime64/Nullable time columns, and downstream pruning/filtering.
 */
export function asofCase(seed: number): Case {
  const next = rng(seed ^ 0x2a50f19d);
  const pick = <T>(list: readonly T[]): T => list[Math.floor(next() * list.length)]!;
  const symType = pick(["LowCardinality(String)", "Nullable(String)", "Int32", "Float64"] as const);
  const tsType = pick([
    "DateTime64(3, 'UTC')",
    "DateTime64(9, 'UTC')",
    "DateTime('UTC')",
    "Nullable(DateTime64(3, 'UTC'))",
    "Date",
    "Date32",
  ] as const);
  const isDate = tsType === "Date" || tsType === "Date32";
  const columns: (readonly [string, string])[] = [
    ["id", "Int32"],
    ["sym", symType],
    ["ts", tsType],
    ["seq", "Int32"],
    ["px", "Float64"],
    ["flag", "Nullable(Int32)"],
  ];
  const symPool: readonly (V | null)[] =
    symType === "LowCardinality(String)" ? ["SPY", "QQQ"]
    : symType === "Nullable(String)" ? ["SPY", "QQQ", null]
    : symType === "Int32" ? [1, 2]
    : [-0, 0, 1.5, NaN];

  // Timestamps clustered within a few seconds (or days for Date/Date32) so exact, strict, and tolerance boundaries all hit.
  const offsets = [0, 1, 2, 3, 5, 8];
  const tsVal = (off: number): V =>
    tsType === "Date" || tsType === "Date32" ? `2026-01-${String(1 + off).padStart(2, "0")}`
    : tsType === "DateTime('UTC')" ? `2026-01-01T00:00:${String(off).padStart(2, "0")}Z`
    : tsType === "DateTime64(9, 'UTC')" ? `2026-01-01T00:00:${String(off).padStart(2, "0")}.000000000Z`
    : `2026-01-01T00:00:${String(off).padStart(2, "0")}.000Z`;

  const uniqueMode = next() < 0.25;
  const rowCount = next() < 0.08 ? 0 : 3 + Math.floor(next() * 7);
  const rows: (readonly (V | null)[])[] = [];
  const usedKeys = new Set<string>();
  const on = next() < 0.25 ? [] : ["sym"];
  for (let i = 0; i < rowCount; i++) {
    const sym = pick(symPool);
    let off = pick(offsets);
    let ts: V | null = tsType.startsWith("Nullable") && next() < 0.18 ? null : tsVal(off);
    if (uniqueMode && ts !== null) {
      let tries = 0;
      const keyOf = (t: V) => `${on.length ? (Object.is(sym, -0) ? "0" : String(sym)) : ""}|${String(t)}`;
      while (usedKeys.has(keyOf(ts)) && tries < 12) {
        off = tries;
        ts = tsVal(off);
        tries++;
      }
      if (usedKeys.has(keyOf(ts))) continue;
      usedKeys.add(keyOf(ts));
    }
    const seq = uniqueMode ? i + 1 : pick([1, 2, 2, 3]);
    const px = pick([-0, 0, 1.25, 2.5, NaN]);
    const flag = pick([null, 0, 1, 2]);
    rows.push([i + 1, sym, ts, seq, px, flag]);
  }

  const data: Pick<Case, "table" | "columns" | "rows"> = { table: `af_${seed}`, columns, rows };
  const col = (name: string): X => ({ x: "col", name });
  const call = (method: string, onX: X, ...args: (X | { v: V })[]): X => ({ x: "call", method, on: onX, args });
  const steps: Step[] = [];

  if (next() < 0.45 && !tsType.startsWith("Nullable")) {
    const lo = tsVal(1);
    steps.push({ verb: "filter", predicates: [call("ge", col("ts"), { x: "lit", value: lo, type: tsType })] });
  } else if (next() < 0.35) {
    steps.push({ verb: "filter", predicates: [call("ge", col("id"), { v: 2 })] });
  }

  const rightSteps: Step[] = [];
  const rMode = next();
  if (rMode < 0.35) rightSteps.push({ verb: "filter", predicates: [call("le", col("id"), { v: 5 })] });
  else if (rMode < 0.5) rightSteps.push({ verb: "filter", predicates: [call("lt", col("id"), { v: 0 })] });

  const how = pick(["left", "inner"] as const);
  const direction = pick(["backward", "forward"] as const);
  const allowExact = pick([true, false] as const);
  const tolerance =
    next() < 0.25 ? undefined
    : isDate ? pick(["0ns", "1d", "3d"] as const)
    : pick(["0ns", "1s", "2s", "4s"] as const);
  const tieBreak: "unique" | readonly string[] = uniqueMode ? "unique" : ["seq"];
  const validateMatch = next() < 0.45 ? { valid: call("gt", col("flag"), { v: 0 }), as: "match_status" } : undefined;
  const suffix = next() < 0.3 ? "_q" : "_right";

  steps.push({
    verb: "asofJoin",
    how,
    on,
    time: ["ts", "ts"],
    direction,
    allowExact,
    ...(tolerance !== undefined ? { tolerance } : {}),
    tieBreak,
    ...(validateMatch ? { validateMatch } : {}),
    suffix,
    right: rightSteps,
  });

  const after = next();
  if (after < 0.3) {
    const kept = ["id", "ts", `px${suffix}`, ...(validateMatch ? ["match_status"] : [])];
    steps.push({ verb: "select", names: kept });
  } else if (after < 0.55) {
    steps.push({ verb: "filter", predicates: [call("ge", col("id"), { v: 2 })] });
  } else if (after < 0.7) {
    steps.push({
      verb: "agg",
      keys: on.length ? ["sym"] : null,
      dropNull: false,
      measures: [["n", call("count", col("id"))], ["max_px", call("max", col(`px${suffix}`))]],
    });
  }

  const c: Case = { ...data, steps };
  try {
    frameOf(c).sql();
    return c;
  } catch (error) {
    if (!(error instanceof ChdfError)) throw error;
    return { ...data, steps: [] };
  }
}

/**
 * A case exercising `limitBy(n, { by, offset })` (V1, O-26, decision 0093): nullable, float (-0/0/NaN), string and integer
 * group keys, total ordering via `id`, `n` in 0..3, `offset` in 0..2, and optional downstream `limit`, `filter`, `select` or `agg`.
 */
export function limitByCase(seed: number): Case {
  const next = rng(seed ^ 0x6f31b7d5);
  const pick = <T>(list: readonly T[]): T => list[Math.floor(next() * list.length)]!;
  const g1Type = pick(["LowCardinality(String)", "Nullable(String)", "Int32", "Nullable(Int32)", "Float64", "Nullable(Float64)"] as const);
  const g2Type = pick(["UInt8", "Nullable(String)", "Float32"] as const);
  const columns: (readonly [string, string])[] = [
    ["id", "Int32"],
    ["g1", g1Type],
    ["g2", g2Type],
    ["v", "Float64"],
    ["s", "Nullable(String)"],
  ];
  const poolOf = (ty: string): readonly (V | null)[] =>
    ty === "LowCardinality(String)" ? ["a", "b", "c"]
    : ty === "Nullable(String)" ? ["a", "b", null]
    : ty === "Int32" ? [1, 2, 3]
    : ty === "Nullable(Int32)" ? [1, 2, null]
    : ty === "UInt8" ? [0, 1]
    : ty === "Float32" ? [-0, 0, 1.5, NaN]
    : ty === "Float64" ? [-0, 0, 1.5, NaN]
    : [-0, 0, 1.5, NaN, null];
  const p1 = poolOf(g1Type);
  const p2 = poolOf(g2Type);
  const rowCount = next() < 0.08 ? 0 : 4 + Math.floor(next() * 7);
  const rows: (readonly (V | null)[])[] = [];
  for (let i = 0; i < rowCount; i++) {
    rows.push([i + 1, pick(p1), pick(p2), pick([-0, 0, 1.5, 2.5, 4]), pick(["x", "y", null])]);
  }
  const data: Pick<Case, "table" | "columns" | "rows"> = { table: `lb_${seed}`, columns, rows };
  const steps: Step[] = [];
  const dir1 = pick(["asc", "desc"] as const);
  const dir2 = pick(["asc", "desc"] as const);
  steps.push({ verb: "sortBy", keys: [{ by: "v", dir: dir1 }, { by: "id", dir: dir2 }] });
  const by = next() < 0.65 ? ["g1"] : ["g1", "g2"];
  const n = pick([0, 1, 2, 3]);
  const offset = next() < 0.55 ? 0 : pick([1, 2]);
  steps.push({ verb: "limitBy", n, by, offset });
  const after = next();
  if (after < 0.25) steps.push({ verb: "limit", n: pick([1, 3, 5]), offset: next() < 0.5 ? 0 : 1 });
  else if (after < 0.45) steps.push({ verb: "select", names: ["id", "g1", "v"] });
  else if (after < 0.6) steps.push({ verb: "filter", predicates: [call("ge", { x: "col", name: "id" }, { v: 2 })] });
  else if (after < 0.75) steps.push({ verb: "agg", keys: ["g1"], dropNull: false, measures: [["cnt", { x: "count" }]] });
  const c: Case = { ...data, steps };
  try {
    frameOf(c).sql();
    return c;
  } catch (error) {
    if (!(error instanceof ChdfError)) throw error;
    return { ...data, steps: [] };
  }
}

/**
 * A case whose chain holds a join of its table with itself (S6 to S9), from streams of its own: perhaps a chain on the left before it,
 * a chain on the right, keys among the columns both sides have with types that compare, each kind of join, a condition on the right
 * side and, in an inner join, one on both, NULL-safe keys, a stated cardinality and a suffix, and perhaps a chain after it. The
 * generated tables hold NULLs, both zeros, NaN and repeated rows, which are what the keys of a join are held to. Only the left
 * chain draws parameters, so that no name is drawn twice.
 */
/** The table with a column of a time at its end, of values its type holds: what a `knownAt` is said by. */
function timed(data: Pick<Case, "table" | "columns" | "rows">, next: () => number): Pick<Case, "table" | "columns" | "rows"> {
  const free = NAMES.filter((name) => !data.columns.some(([taken]) => taken === name));
  if (!free.length) return data;
  const type = [t.DateTime("UTC"), t.Nullable(t.DateTime64(3, "UTC")), t.Date, t.Nullable(t.DateTime("UTC"))][Math.floor(next() * 4)]!;
  const values = pool(type.rt);
  const value = (): V | null => (type.rt.nullable && next() < 0.2 ? null : next() < 0.8 ? values.common[Math.floor(next() * values.common.length)]! : values.edge[Math.floor(next() * values.edge.length)]!);
  return { ...data, columns: [...data.columns, [free[Math.floor(next() * free.length)]!, type.text]], rows: data.rows.map((row) => [...row, value()]) };
}

/** `x` read on the left side of a join: each column it names, the left side's (spec §5.1). */
function onTheLeft(x: X): X {
  const copy = (value: unknown): unknown => {
    if (value === null || typeof value !== "object") return value;
    if (Array.isArray(value)) return value.map(copy);
    const made = Object.fromEntries(Object.entries(value).map(([key, part]) => [key, copy(part)]));
    return (value as { x?: string }).x === "col" ? { ...made, left: true } : made;
  };
  return copy(x) as X;
}

/**
 * Types that `joinKeys` lowers beside each other (S27, A11b/A11c/#222).
 */
const PARTNERS: ReadonlyMap<string, readonly TypeSpecImpl[]> = (() => {
  const enumType = BASE.find((one) => one.rt.kind === "enum")!;
  const enum2 = t.Enum("paid", "open", "other");
  const [dt, dt3, dt6] = [t.DateTime("UTC"), t.DateTime64(3, "UTC"), t.DateTime64(6, "UTC")];
  const [d9, d18, d38] = [t.Decimal(9, 2), t.Decimal(18, 4), t.Decimal(38, 10)];
  const made = new Map<string, readonly TypeSpecImpl[]>();
  for (const one of BASE) {
    const rt = one.rt;
    const of: TypeSpecImpl[] =
      rt.kind === "int" ? (rt.bits! > 64 ? [d38, d9, t.Float64, t.Float32] : [t.Float64, t.Float32, d9, d18])
      : rt.kind === "float" ? [t.Int32, t.Int64, t.UInt64, t.UInt8, t.Int128, t.UInt128, t.Int256, t.UInt256]
      : rt.kind === "decimal" ? [...[d9, d18, d38].filter((d) => d.text !== one.text), rt.bits! > 18 ? t.Int128 : t.Int64]
      : rt.kind === "enum" ? [t.String, t.FixedString(4), enum2]
      : one.text === "String" ? [enumType, t.FixedString(3)]
      : one.text === "FixedString(3)" ? [t.String, t.FixedString(5), enumType]
      : one.text === "IPv4" ? [t.IPv6]
      : one.text === "IPv6" ? [t.IPv4]
      : rt.kind === "date" ? [one.text === "Date" ? t.Date32 : t.Date]
      : rt.kind === "time" ? [dt, dt3, dt6].filter((time) => time.text !== one.text)
      : [];
    if (of.length) made.set(one.text, of);
  }
  return made;
})();

/**
 * `v`, a value of the type `from`, as a value of `to` that `eq` finds equal to it where there is one, and otherwise none. `near`: an
 * integer as the float or the decimal half above it, which meets nothing, and truncated would meet it.
 */
function partnerValue(v: V, from: RType, to: RType, near = false): V | undefined {
  const whole = (n: number | bigint | string): bigint | undefined => {
    if (typeof n === "string") return /^-?\d+(\.0*)?$/.test(n) ? BigInt(n.split(".")[0]!) : undefined;
    return typeof n === "bigint" ? n : Number.isInteger(n) ? BigInt(n) : undefined;
  };
  switch (to.kind) {
    case "int": {
      const n = from.kind === "int" || from.kind === "float" || from.kind === "decimal" ? whole(v as number | bigint | string) : undefined;
      if (n === undefined) return undefined;
      const bits = BigInt(to.bits!);
      const [min, max] = to.signed === false ? [0n, (1n << bits) - 1n] : [-(1n << (bits - 1n)), (1n << (bits - 1n)) - 1n];
      return n < min || n > max ? undefined : Number.isSafeInteger(Number(n)) ? Number(n) : n;
    }
    // A float rounds an integer past its mantissa: the value it is drawn as is the one eq meets, or none.
    case "float": {
      if (from.kind !== "int") return undefined;
      const f = Number(v) + (near ? 0.5 : 0);
      if (!Number.isFinite(f)) return undefined;
      return to.bits === 32 ? (Number.isFinite(Math.fround(f)) ? Math.fround(f) : undefined) : f;
    }
    case "decimal": {
      const text = from.kind === "int" ? `${String(v)}${near ? ".5" : ""}` : from.kind === "decimal" ? (v as string) : undefined;
      if (text === undefined) return undefined;
      const [int, frac = ""] = text.replace(/^-/, "").split(".");
      return int!.replace(/^0+(?=\d)/, "").length <= to.bits! - to.scale! && frac.replace(/0+$/, "").length <= to.scale! ? text : undefined;
    }
    case "string": {
      const s = v as string;
      const m = /^FixedString\((\d+)\)$/.exec(to.text);
      if (!m) return s;
      const width = Number(m[1]);
      if (new TextEncoder().encode(s).length <= width) return s;
      const trimmed = s.replace(/\0+$/, "");
      return new TextEncoder().encode(trimmed).length <= width ? trimmed : undefined;
    }
    case "enum": {
      const label = from.text.startsWith("FixedString") ? (v as string).replace(/\0+$/, "") : (v as string);
      return to.labels!.includes(label) ? label : undefined;
    }
    case "ip": {
      if (from.text === "IPv4" && to.text === "IPv6") return `::ffff:${v as string}`;
      if (from.text === "IPv6" && to.text === "IPv4") {
        const m = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(v as string);
        return m ? m[1] : undefined;
      }
      return undefined;
    }
    case "date": return to.text === "Date" && ((v as string) < "1970-01-01" || (v as string) > "2149-06-06") ? undefined : v;
    case "time": {
      const text = v as string;
      const digits = /\.(\d+)Z$/.exec(text)?.[1]?.replace(/0+$/, "") ?? "";
      if (digits.length > to.precision!) return undefined;
      return to.precision === 0 && (text < "1970-01-01T00:00:00Z" || text > "2106-02-07T06:28:15Z") ? undefined : text;
    }
    default: return undefined;
  }
}

/**
 * A column of a type drawn beside one of the table's (`PARTNERS`), at the end of its columns: each row holds the value the other
 * column holds, as its own type has it, where there is one, so that the two meet, and otherwise a value of its own; and now and
 * then a value of its own anyway. Nothing where no column has a type to draw beside.
 */
function partnered(drawn: Pick<Case, "table" | "columns" | "rows">, next: () => number): { readonly data: Pick<Case, "table" | "columns" | "rows">; readonly from: string; readonly to: string } | undefined {
  const pick = <T>(from: readonly T[]): T => from[Math.floor(next() * from.length)]!;
  const freeIn = (columns: Case["columns"]): string[] => NAMES.filter((name) => !columns.some(([taken]) => taken === name));
  // Half the time a column of its own first, of any type that has a partner, so that each pair is drawn as often as the next.
  let data = drawn;
  if (next() < 0.5 && freeIn(data.columns).length) {
    const made = spec(pick([...PARTNERS.keys()]));
    const values = pool(made.rt);
    data = { ...data, columns: [...data.columns, [pick(freeIn(data.columns)), made.text]], rows: data.rows.map((row) => [...row, next() < 0.75 ? pick(values.common) : pick(values.edge.length ? values.edge : values.common)]) };
  }
  const can = data.columns.map((column, i) => [column, i] as const).filter(([[, type]]) => PARTNERS.has(spec(type).rt.text));
  const free = freeIn(data.columns);
  if (!can.length || !free.length) return undefined;
  const [[from, type], i] = data === drawn ? pick(can) : can[can.length - 1]!;
  const rt = spec(type).rt;
  const base = pick(PARTNERS.get(rt.text)!);
  const made = next() < 0.4 ? t.Nullable(base) : base;
  const values = pool(made.rt);
  const rows = data.rows.map((row) => {
    const v = row[i] ?? null;
    if (v === null && made.rt.nullable && next() < 0.8) return [...row, null];
    const same = v === null || next() < 0.2 ? undefined : partnerValue(v, rt, made.rt, next() < 0.25);
    return [...row, same !== undefined ? same : next() < 0.75 ? pick(values.common) : pick(values.edge.length ? values.edge : values.common)];
  });
  const to = pick(free);
  return { data: { table: data.table, columns: [...data.columns, [to, made.text]], rows }, from, to };
}

export function joinCase(seed: number, options: Omit<Options, "accept"> = {}): Case {
  return drawn(options, () => {
    // One table in three has a column of a type drawn beside one of its own: the keys of two types a join compares (S27). From a
    // stream of its own, so that the seeds that draw none draw what they drew before.
    const pairs = rng(seed ^ 0x2f8f9f17);
    // And one for when rows are known (decision 0062).
    const clocks = rng(seed ^ 0x4a7484aa);
    // And one for full outer joins (J4, decision 0093).
    const fullStream = rng(seed ^ 0x5c4b3a29);
    // And one for two-sided `where` on left, semi, anti, and full joins (A11c, decision 0094).
    const twoSided = rng(seed ^ 0x3b8a2f71);

    const generated = generateData(seed, `j_${seed}`, options);
    // A table in four with no time gets one, so that when its rows are known has a column to say it by.
    const drawnData = !generated.columns.some(([, type]) => /^(Nullable\()?(Date|DateTime)/.test(type)) && clocks() < 0.25 ? timed(generated, clocks) : generated;
    const partner = pairs() < 1 / 3 ? partnered(drawnData, pairs) : undefined;
    const data = partner?.data ?? drawnData;
    const next = rng(seed ^ 0x165667b1);
    const pick = <T>(from: readonly T[]): T => from[Math.floor(next() * from.length)]!;
    const table = tableOf(data);
    const empty: Case = { ...data, steps: [] };
    const quiet: Options = { ...options, params: false, tails: false };
    const before = next() < 0.4 ? generateSteps(seed ^ 0x7feb352d, table, 1 + Math.floor(next() * 2), options) : [];
    /** A join of `leftFrame` with the table through a chain of its own, drawn from the streams numbered `n`; or none. */
    const drawJoin = (leftFrame: Fr, n: number): Step | undefined => {
      const right = next() < 0.6 ? generateSteps(seed ^ (0x846ca68b + n), table, 1 + Math.floor(next() * 2), quiet) : [];
      let rightFrame: Fr;
      try {
        rightFrame = applySteps(table, right);
      } catch (error) {
        if (!(error instanceof ChdfError)) throw error;
        return undefined;
      }
      // One right side in eight is itself a join: a side that a join reads through a stage of its own.
      if (n < 2 && next() < 0.125) {
        const inner = drawJoin(rightFrame, n + 2);
        if (inner) {
          try {
            const before = new Set(rightFrame.cols.map((col) => col.name));
            rightFrame = applyStep(rightFrame, inner);
            right.push(inner);
            // And half of those are read by a filter, which pass 2 moves into the inputs of a join on a right side (L3). Without
            // parameters, which a right side cannot bind, and from streams of its own: a filter keeps the columns the draws after see.
            const filter = readingJoin(rightFrame, before, n + 2, quiet);
            if (filter) {
              rightFrame = applyStep(rightFrame, filter);
              right.push(filter);
            }
          } catch (error) {
            if (!(error instanceof ChdfError)) throw error;
          }
        }
      }
      // Half the time, where both sides still have the partnered column and the one it was drawn beside, the right side has the one
      // under the other's name: the key is of a type on each side, either way round.
      let paired: string | undefined;
      const has = (frame: Fr, name: string): boolean => frame.cols.some((c) => c.name === name);
      if (partner && pairs() < 0.5 && [partner.from, partner.to].every((name) => has(leftFrame, name) && has(rightFrame, name))) {
        const [key, other] = pairs() < 0.5 ? [partner.from, partner.to] : [partner.to, partner.from];
        const swapped: Step[] = [...right, { verb: "drop", names: [key] }, { verb: "rename", pairs: [[other, key]] }];
        try {
          rightFrame = applySteps(table, swapped);
          right.splice(0, right.length, ...swapped);
          paired = key;
        } catch (error) {
          if (!(error instanceof ChdfError)) throw error;
        }
      }
      const other = (name: string): RType | undefined => rightFrame.cols.find((c) => c.name === name)?.rt;
      const shared = leftFrame.cols.filter((c) => other(c.name) && comparable(c.rt, other(c.name)!));
      if (!shared.length) return undefined;
      const first = paired ?? pick(shared).name;
      const second = next() < 0.25 ? pick(shared).name : first;
      const on = [...new Set([first, second])];
      // Now and then a key of another width or sign on the right: what the two keys are brought to before they meet (S27).
      const kind = other(first)!.kind;
      if ((kind === "int" || kind === "float") && next() < 0.3) {
        const key: X = { x: "col", name: first };
        const widened: Step[] = [...right, { verb: "assign", exprs: [[first, kind === "float" || next() < 0.5 ? call("widen", key) : call("neg", call("neg", key))]] }];
        try {
          rightFrame = applySteps(table, widened);
          right.splice(0, right.length, ...widened);
        } catch (error) {
          if (!(error instanceof ChdfError)) throw error;
        }
      }
      const baseHow = pick(["inner", "inner", "left", "left", "semi", "anti"] as const);
      const how = fullStream() < 0.22 ? "full" : baseHow;
      const float = on.some((name) => leftFrame.cols.find((c) => c.name === name)!.rt.kind === "float" || other(name)!.kind === "float");
      const where: X[] = [];
      if (next() < 0.35) {
        const drawing = new Drawing(rng(seed ^ (0x68e31da4 + n)), rng(seed ^ (0x1b873593 + n)), rightFrame, quiet);
        try {
          where.push(drawing.predicate(1));
        } catch (error) {
          if (!(error instanceof ChdfError)) throw error;
        }
      }
      // A condition on both sides, in an inner join: a column of the left beside one of the right that it can be ordered against.
      if (how === "inner" && next() < 0.3) {
        const pairs = leftFrame.cols.flatMap((l) => rightFrame.cols.filter((r) => comparable(l.rt, r.rt) && ranked(l.rt) && ranked(r.rt)).map((r) => [l.name, r.name] as const));
        if (pairs.length) {
          const [l, r] = pick(pairs);
          where.push(call(pick(["lt", "le", "eq", "ne", "gt", "ge"]), { x: "col", name: l, left: true }, { x: "col", name: r }));
        }
      }
      // A condition on both sides of a left, semi, anti, or full join (A11c, decision 0094). From a stream of its own.
      if (how !== "inner" && twoSided() < 0.35) {
        const cand = leftFrame.cols.flatMap((l) => rightFrame.cols.filter((r) => comparable(l.rt, r.rt) && ranked(l.rt) && ranked(r.rt)).map((r) => [l.name, r.name] as const));
        if (cand.length) {
          const [l, r] = cand[Math.floor(twoSided() * cand.length)]!;
          const ops = ["lt", "le", "eq", "ne", "gt", "ge"] as const;
          where.push(call(ops[Math.floor(twoSided() * ops.length)]!, { x: "col", name: l, left: true }, { x: "col", name: r }));
        }
      }
      // A condition on the left side of a left, semi or anti join: one more key, 1 where it holds (S6). From a stream of its own.
      if (how !== "inner" && pairs() < 0.35) {
        const drawing = new Drawing(rng(seed ^ (0x71374491 + n)), rng(seed ^ (0xb5c0fbcf + n)), leftFrame, quiet);
        try {
          where.push(onTheLeft(drawing.predicate(1)));
        } catch (error) {
          if (!(error instanceof ChdfError)) throw error;
        }
      }
      // NULL-safe on a float key, where NaN is neither NULL nor itself, from that stream too: a seed without one draws as before.
      const nullsEqual = float ? pairs() < 0.25 : next() < 0.25;
      // Where the left side says when its rows are known and the right side has that column of that type, the right side says so too,
      // and the join keeps the later of the two (decision 0062). From a stream of its own.
      const knownAt = leftFrame.roles().roles.knownAt?.column;
      let later: { knownAt: true } | undefined;
      const typeOf = (rt: RType | undefined): string | undefined => rt && `${rt.nullable ? "?" : ""}${rt.text}`;
      if (knownAt && (how === "inner" || how === "left") && typeOf(other(knownAt)) === typeOf(leftFrame.cols.find((c) => c.name === knownAt)!.rt) && clocks() < 0.8) {
        try {
          rightFrame = applySteps(table, [...right, { verb: "knownAt", column: knownAt }]);
          right.push({ verb: "knownAt", column: knownAt });
          later = { knownAt: true };
        } catch (error) {
          if (!(error instanceof ChdfError)) throw error;
        }
      }
      return { verb: "join", how, on, right, where, nullsEqual, expect: pick(["m:m", "m:m", "m:m", "m:1", "1:m", "1:1"] as const), suffix: next() < 0.3 ? "_r" : "_right", ...later };
    };
    /**
     * Half the time, a filter that reads the join just made, with predicates on its left side, its right side or both: what pass 2
     * moves into its inputs (L3). A side is drawn from by drawing over its columns alone. From streams of their own, numbered `n`,
     * so that the joins a seed drew before are the joins it draws.
     */
    const filters = rng(seed ^ 0x510e527f);
    const readingJoin = (frame: Fr, before: ReadonlySet<string>, n: number, drawn: Options): Extract<Step, { verb: "filter" }> | undefined => {
      const streams = n < 2 ? [filters, filters] : [rng(seed ^ (0x9b05688c + n)), rng(seed ^ (0x1f83d9ab + n))];
      if (streams[0]!() >= 0.5) return undefined;
      const side = streams[1]!();
      const names = frame.cols.map((col) => col.name).filter((name) => (side < 1 / 3 ? before.has(name) : side < 2 / 3 ? !before.has(name) : true));
      const over = names.length ? frame.select(...names) : frame;
      const drawing = new Drawing(rng(seed ^ (0x3c6ef372 + n)), rng(seed ^ (0xa54ff53a + n)), over, drawn);
      const predicates: X[] = [];
      for (let k = 1 + Math.floor(streams[1]!() * 3); k > 0; k--) {
        try {
          predicates.push(drawing.predicate(1));
        } catch (error) {
          if (!(error instanceof ChdfError)) throw error;
        }
      }
      if (!predicates.length) return undefined;
      try {
        applyStep(frame, { verb: "filter", predicates });
        return { verb: "filter", predicates };
      } catch (error) {
        if (!(error instanceof ChdfError)) throw error;
        return undefined;
      }
    };
    const steps: Step[] = [...before];
    try {
      let frame = applySteps(table, before);
      // One join, and one in five a second: a join whose left side is a join.
      for (let n = 0; n < (next() < 0.2 ? 2 : 1); n++) {
        // Now and then the left side says when its rows are known, by a column of a time: what a join may keep (§8.1).
        const times = frame.cols.filter((c) => c.rt.kind === "time" || c.rt.kind === "date");
        if (times.length && clocks() < 0.5) {
          const step: Step = { verb: "knownAt", column: times[Math.floor(clocks() * times.length)]!.name };
          try {
            frame = applyStep(frame, step);
            steps.push(step);
          } catch (error) {
            if (!(error instanceof ChdfError)) throw error;
          }
        }
        const join = drawJoin(frame, n);
        if (!join) break;
        const before = new Set(frame.cols.map((col) => col.name));
        frame = applyStep(frame, join);
        steps.push(join);
        const filter = readingJoin(frame, before, n, quiet);
        if (filter) {
          // One filter in three also has a predicate with parameters, required, optional, omitted or left for whoever runs it, on
          // either side: what a moved predicate carries with it (S26). From streams of its own, with names of its own.
          const extra = rng(seed ^ (0x5be0cd19 + n));
          const names = frame.cols.map((col) => col.name).filter((name) => (extra() < 0.5 ? before.has(name) : !before.has(name)));
          if (extra() < 1 / 3 && names.length) {
            const drawing = new Drawing(rng(seed ^ (0x6a09e667 + n)), rng(seed ^ (0xbb67ae85 + n)), frame.select(...names), { ...options, tails: false, prefix: `j${n}p` });
            try {
              const predicate = extra() < 0.5 ? drawing.everyOperandOptional() : drawing.predicate(1);
              const bind: Step[] = Object.keys(drawing.bound).length ? [{ verb: "bind", values: drawing.bound, ...(drawing.late.length ? { late: drawing.late } : {}) }] : [];
              const withParams: Step[] = [{ ...filter, predicates: [...filter.predicates, predicate] }, ...bind];
              applySteps(frame, withParams);
              steps.push(...withParams);
              frame = applyStep(frame, filter);
            } catch (error) {
              if (!(error instanceof ChdfError)) throw error;
              frame = applyStep(frame, filter);
              steps.push(filter);
            }
          } else {
            frame = applyStep(frame, filter);
            steps.push(filter);
          }
        }
      }
      if (!steps.some((step) => step.verb === "join")) return empty;
      if (next() < 0.5) steps.push(...generateSteps(seed ^ 0x2c1b3c6d, frame, 1 + Math.floor(next() * 2), quiet));
      const c: Case = { ...data, steps };
      frameOf(c).sql();
      return c;
    } catch (error) {
      if (!(error instanceof ChdfError)) throw error;
      return empty;
    }
  });
}

export function generateCase(seed: number, options: Omit<Options, "accept"> = {}, accept?: (candidate: Case) => boolean): Case {
  return drawn(options, () => caseOf(seed, options, accept));
}
function caseOf(seed: number, options: Omit<Options, "accept">, accept?: (candidate: Case) => boolean): Case {
  const data = generateData(seed, `${options.tablePrefix ?? "t"}${seed}`, options);
  const steps = generateSteps(seed, tableOf(data), 1 + (seed % 6), { ...options, ...(accept ? { accept: (steps) => accept({ ...data, steps }) } : {}) });
  if (options.tails === false) return { ...data, steps };
  const tail = tailSteps(seed, applySteps(tableOf(data), steps), options);
  if (!tail.length) return { ...data, steps };
  const whole = { ...data, steps: [...steps, ...tail] };
  try {
    const frame = frameOf(whole);
    frame.sql();
    if (whole.steps.some((step) => step.verb === "bind" && step.late && step.late.length > 0)) {
      applySteps(tableOf(data), whole.steps.map((step) => (step.verb === "bind" ? { verb: "bind", values: step.values } : step))).sql();
    }
  } catch (error) {
    if (!(error instanceof ChdfError)) throw error;
    return { ...data, steps };
  }
  return !accept || accept(whole) ? whole : { ...data, steps };
}

/** Whether the last verb of a frame is in the stage that reads its table, as the source map places it. */
function lastInTableStage(frame: Fr): boolean {
  const { stage } = stagesOf(frame.sql(), frame.toIR());
  return stage.at(-1) === stage[0];
}

/** Names a tail gives the columns it makes: fixed, and none a generated table has, so that nothing drawn is replaced. */
const FRESH = ["zz0", "zz1", "zz2"] as const;

/**
 * A tail after a chain, drawn from a stream of its own, so the chain before it is exactly what the generator draws without
 * one: nothing in it moves the main stream, and the columns it makes are named afresh. Half of the cases have one, each of
 * a shape staging has a rule for that the main draw meets too rarely (decision 0039):
 *   - a column past the bound on what a stage writes again (REWRITE_MOST), which a verb then uses;
 *   - a column built from a reduction of every row, a comparison, some of them a range no value is in, moved or kept;
 *   - a reduction behind a presence flag, used inside a not in a projection, or followed by distinct;
 *   - a computed column named after an input column that another expression reads, reading it itself or not.
 */
export function tailSteps(seed: number, frame: Fr, options: Omit<Options, "accept"> = {}): Step[] {
  const next = rng(seed ^ 0x7f4a7c15);
  const pick = <T>(from: readonly T[]): T => from[Math.floor(next() * from.length)]!;
  const roll = next();
  const numbers = frame.cols.filter((c) => numericKind(c.rt));
  if (frame.cols.some((c) => (FRESH as readonly string[]).includes(c.name))) return [];
  const [a, b, c] = FRESH;
  // Where the chain's last verb is still in the stage that reads the table, a column named after one of the table's columns:
  // it reads the column itself and joins, or it does not and another expression does, and it opens a stage (decision 0039, point 9).
  const tick = (name: string): string => "`" + name.replace(/\\/g, "\\\\").replace(/`/g, "\\`") + "`";
  // Few chains still have the table's stage open at their end (a table with a column named as an expression could be never
  // does, decision 0039, point 10), so where it is open this is the tail nine times in ten.
  const bare = roll < 0.9 && lastInTableStage(frame) ? frame.cols.filter((col) => frame.sql().sql.includes(`_chdf_0.${tick(col.name)} AS ${tick(col.name)}`)) : [];
  if (bare.length) {
    // Both read the column by comparing it with itself, which every scalar type has: the column named after it reads it, and joins,
    // or is a literal, which reads nothing, and opens a stage.
    const x = { x: "col", name: pick(bare).name } as const;
    const reads = call("eq", x, x);
    return [{ verb: "assign", exprs: [[x.name, next() < 0.5 ? reads : { x: "lit", value: 1, type: "UInt8" }], [a, reads]] }];
  }
  if (roll < 0.35 || !numbers.length) return [];
  const x = { x: "col", name: pick(numbers).name } as const;
  if (roll < 0.5) {
    let large: X = x;
    for (let i = 0; i < 4; i++) large = call("add", large, large);
    const use: Step = next() < 0.5 ? { verb: "sortBy", keys: [{ by: a }, ...frame.cols.map((col) => ({ by: col.name }))] } : { verb: "filter", predicates: [call("ne", { x: "col", name: a }, { v: 0 })] };
    return [{ verb: "assign", exprs: [[a, large]] }, use];
  }
  if (roll < 0.75) {
    // A reduction of every row whose only measure is a null test or an empty list of a reduction: what a lowering to a constant
    // would leave with no reduction in its stage (decision 0040).
    const r2 = next();
    if (r2 < 0.25) return [{ verb: "agg", keys: null, dropNull: false, measures: [[a, next() < 0.5 ? call(next() < 0.5 ? "isNull" : "notNull", call("sum", x)) : call("isIn", call("sum", x), { v: [] })]] }];
    const [lo, hi] = next() < 0.5 ? [7, 0] : [0, 7];
    // A keyless agg() with only compound comparison measures directly over reductions: prevents ClickHouse optimize_redundant_comparisons
    // from folding away all aggregates and returning N rows instead of 1 (#159).
    if (r2 < 0.55) {
      const s = call("sum", x);
      const compound = pick<X>([
        call("and", call("gt", s, { v: 7 }), call("lt", s, { v: 0 })),
        call("and", call("eq", s, { v: 7 }), call("eq", s, { v: 0 })),
        call("between", s, { v: lo }, { v: hi }),
        call("not", call("and", call("gt", s, { v: 7 }), call("lt", s, { v: 0 }))),
      ]);
      return [{ verb: "agg", keys: null, dropNull: false, measures: [[a, compound]] }];
    }
    const test = next() < 0.7 ? call("between", { x: "col", name: a }, { v: lo }, { v: hi }) : call("and", call("gt", { x: "col", name: a }, { v: 100 }), call("lt", { x: "col", name: a }, { v: 5 }));
    const then = pick<Step[]>([[{ verb: "select", names: [b] }], [{ verb: "drop", names: [a] }], [{ verb: "drop", names: [a] }, { verb: "rename", pairs: [[b, c]] }], []]);
    return [{ verb: "agg", keys: null, dropNull: false, measures: [[a, call("sum", x)]] }, { verb: "assign", exprs: [[b, test]] }, ...then];
  }
  if (options.params === false) return [];
  const key = pick(frame.cols);
  const by = pick(frame.cols);
  const value = pick(pool(by.rt, options.strings).common);
  if (value === undefined) return [];
  const flagged = call("where", call("mean", x), call("ne", { x: "col", name: by.name }, { p: "pt0", optional: true }));
  const bind: Step = { verb: "bind", values: { pt0: next() < 0.5 ? undefined : value }, late: ["pt0"] };
  const grouped: Step = { verb: "agg", keys: [key.name], dropNull: false, measures: [[a, flagged]] };
  const after: Step = next() < 0.5 ? { verb: "distinct" } : { verb: next() < 0.5 ? "selectAs" : "assign", exprs: [[b, call("not", call("le", { x: "col", name: a }, { v: 25 }))]] } as Step;
  return [grouped, bind, after];
}

// ---- shrinking ------------------------------------------------------------------------------

/** Every expression one step smaller than `x`: an operand in its place, or one of its operands made smaller. */
function smallerX(x: X): X[] {
  if (x.x === "is") return [x.on];
  if (x.x === "when") {
    const out: X[] = [...x.branches.map(([, v]) => v), ...(x.otherwise ? [x.otherwise] : [])];
    if (x.branches.length > 1) x.branches.forEach((_, i) => out.push({ ...x, branches: without(x.branches, i) }));
    if (x.otherwise) out.push({ x: "when", branches: x.branches });
    return out;
  }
  if (x.x === "lambda") return [x.on];
  if (x.x !== "call") return [];
  const out: X[] = [x.on, ...x.args.flatMap((arg) => ("x" in arg ? [arg] : "tuple" in arg ? arg.tuple : []))];
  for (const on of smallerX(x.on)) out.push({ ...x, on });
  x.args.forEach((arg, i) => {
    if ("x" in arg) for (const less of smallerX(arg)) out.push({ ...x, args: x.args.map((a, j) => (j === i ? less : a)) });
    else if ("tuple" in arg) {
      if (arg.tuple.length > 1) arg.tuple.forEach((_, k) => out.push({ ...x, args: x.args.map((a, j) => (j === i ? { tuple: without(arg.tuple, k) } : a)) }));
    } else if ("v" in arg && Array.isArray(arg.v) && arg.v.length) out.push({ ...x, args: x.args.map((a, j) => (j === i ? { v: (arg.v as readonly V[]).slice(1) } : a)) });
  });
  return out;
}

const without = <T>(list: readonly T[], i: number): T[] => [...list.slice(0, i), ...list.slice(i + 1)];
const replaced = <T>(list: readonly T[], i: number, value: T): T[] => list.map((item, j) => (j === i ? value : item));

/** Every step one step smaller than `step`. */
function smallerStep(step: Step): Step[] {
  const out: Step[] = [];
  const named = (exprs: readonly NamedX[], make: (exprs: NamedX[]) => Step, least: number): void => {
    exprs.forEach(([name, x], i) => {
      if (exprs.length > least) out.push(make(without(exprs, i)));
      for (const less of smallerX(x)) out.push(make(replaced(exprs, i, [name, less] as const)));
    });
  };
  switch (step.verb) {
    case "filter":
      step.predicates.forEach((p, i) => {
        if (step.predicates.length > 1) out.push({ ...step, predicates: without(step.predicates, i) });
        for (const less of smallerX(p)) out.push({ ...step, predicates: replaced(step.predicates, i, less) });
      });
      break;
    case "select": step.names.forEach((_, i) => step.names.length > 1 && out.push({ ...step, names: without(step.names, i) })); break;
    case "selectAs": named(step.exprs, (exprs) => ({ ...step, exprs }), 1); break;
    case "assign": named(step.exprs, (exprs) => ({ ...step, exprs }), 1); break;
    case "agg":
      if (step.keys) {
        out.push({ ...step, keys: null, dropNull: false });
        step.keys.forEach((_, i) => step.keys!.length > 1 && out.push({ ...step, keys: without(step.keys!, i) }));
      }
      if (step.dropNull) out.push({ ...step, dropNull: false });
      named(step.measures, (measures) => ({ ...step, measures }), step.keys ? 0 : 1);
      break;
    case "resample":
      if (step.by?.length) out.push({ ...step, by: undefined });
      if (step.label === "right") out.push({ ...step, label: "left" });
      if (step.fill && step.fill !== "none") {
        if (typeof step.fill === "object") out.push({ ...step, fill: step.fill.policy });
        out.push({ ...step, fill: "none" });
      }
      named(step.measures, (measures) => ({ ...step, measures }), 1);
      break;
    case "latestBy":
      step.key.forEach((_, i) => step.key.length > 1 && out.push({ ...step, key: without(step.key, i) }));
      step.orderBy.forEach((key, i) => {
        if (step.orderBy.length > 1) out.push({ ...step, orderBy: without(step.orderBy, i) });
        if (key.dir || key.nulls) out.push({ ...step, orderBy: replaced(step.orderBy, i, { by: key.by }) });
      });
      break;
    case "sortBy":
      step.keys.forEach((key, i) => {
        if (step.keys.length > 1) out.push({ ...step, keys: without(step.keys, i) });
        if (key.dir || key.nulls) out.push({ ...step, keys: replaced(step.keys, i, { by: key.by }) });
        if (typeof key.by !== "string") for (const less of smallerX(key.by)) out.push({ ...step, keys: replaced(step.keys, i, { ...key, by: less }) });
      });
      break;
    case "limit":
      if (step.offset > 0) out.push({ ...step, offset: 0 }, { ...step, offset: step.offset - 1 });
      if (step.n > 0) out.push({ ...step, n: step.n - 1 });
      break;
    case "limitBy":
      if (step.offset > 0) out.push({ ...step, offset: 0 }, { ...step, offset: step.offset - 1 });
      if (step.n > 0) out.push({ ...step, n: step.n - 1 });
      step.by.forEach((_, i) => step.by.length > 1 && out.push({ ...step, by: without(step.by, i) }));
      break;
    case "valueCounts": case "distinctValues": {
      if (step.dropNull) out.push({ ...step, dropNull: false });
      // No search, or a plainer one.
      const { search: _search, match: _match, ignoreCase: _ignoreCase, ...plain } = step;
      if (step.search !== undefined) out.push(plain as Step);
      if (step.match) out.push({ ...step, match: undefined } as Step);
      if (step.ignoreCase === false) out.push({ ...step, ignoreCase: undefined } as Step);
      break;
    }
    case "bind":
      // A parameter bound where the plan is compiled is the plainer case: no flag stands before its criterion.
      step.late?.forEach((_, i) => out.push({ verb: "bind", values: step.values, ...(step.late!.length > 1 ? { late: without(step.late!, i) } : {}) }));
      break;
    case "join":
      // Fewer verbs on the right, then smaller ones; a condition less, or smaller; one key less; and the plainer options.
      for (let i = step.right.length - 1; i >= 0; i--) {
        const takes = step.right[i + 1]?.verb === "bind" && step.right[i]!.verb !== "bind" ? 2 : 1;
        out.push({ ...step, right: [...step.right.slice(0, i), ...step.right.slice(i + takes)] });
      }
      step.right.forEach((one, i) => smallerStep(one).forEach((less) => out.push({ ...step, right: replaced(step.right, i, less) })));
      step.where.forEach((x, i) => {
        out.push({ ...step, where: without(step.where, i) });
        for (const less of smallerX(x)) out.push({ ...step, where: replaced(step.where, i, less) });
      });
      step.on.forEach((_, i) => step.on.length > 1 && out.push({ ...step, on: without(step.on, i) }));
      if (step.nullsEqual) out.push({ ...step, nullsEqual: false });
      if (step.how !== "inner") out.push({ ...step, how: "inner", where: step.where.filter((x) => !leftIn(x)) });
      if (step.expect !== "m:m") out.push({ ...step, expect: "m:m" });
      if (step.suffix !== "_right") out.push({ ...step, suffix: "_right" });
      break;
    case "union":
      if (step.others.length > 1) step.others.forEach((_, i) => out.push({ ...step, others: without(step.others, i) }));
      step.others.forEach((branch, bi) => {
        for (let i = branch.length - 1; i >= 0; i--) out.push({ ...step, others: replaced(step.others, bi, without(branch, i)) });
        branch.forEach((one, i) => smallerStep(one).forEach((less) => out.push({ ...step, others: replaced(step.others, bi, replaced(branch, i, less)) })));
      });
      break;
    default: break;
  }
  return out;
}

/** Whether an expression reads the left side of a join. */
function leftIn(x: X): boolean {
  if (x.x === "col") return x.left === true;
  if (x.x === "is") return leftIn(x.on);
  if (x.x === "when") return x.branches.some(([c, v]) => leftIn(c) || leftIn(v)) || (x.otherwise !== undefined && leftIn(x.otherwise));
  if (x.x === "lambda") return leftIn(x.on) || leftIn(x.body);
  return x.x === "call" && (leftIn(x.on) || x.args.some((arg) => ("x" in arg && leftIn(arg)) || ("tuple" in arg && arg.tuple.some(leftIn))));
}

function remapCols(step: Step, tableCols: readonly string[]): Step {
  const known = new Set(tableCols);
  const keep = (name: string): string => (known.has(name) ? name : tableCols[0]!);
  const remapOrder = (keys: readonly SortSpec[]): SortSpec[] => keys.map((k) => ({ ...k, by: typeof k.by === "string" ? keep(k.by) : remapX(k.by) }));
  const remapX = (x: X): X => {
    if (x.x === "col") return { ...x, name: keep(x.name) };
    if (x.x === "is") return { ...x, on: remapX(x.on) };
    if (x.x === "when") return { ...x, branches: x.branches.map(([c, v]) => [remapX(c), remapX(v)] as const), ...(x.otherwise ? { otherwise: remapX(x.otherwise) } : {}) };
    if (x.x === "lambda") return { ...x, on: remapX(x.on), body: remapX(x.body) };
    if (x.x === "multi") return { ...x, args: x.args.map((a) => ("x" in a ? remapX(a) : a)) };
    if (x.x === "rank") return { ...x, orderBy: remapOrder(x.orderBy), ...(x.arg ? { arg: remapX(x.arg) } : {}) };
    if (x.x !== "call") return x;
    return {
      ...x,
      on: remapX(x.on),
      args: x.args.map((arg) => {
        if ("x" in arg) return remapX(arg);
        if ("tuple" in arg) return { tuple: arg.tuple.map(remapX) };
        if ("o" in arg) {
          const o = { ...arg.o } as Record<string, OptionValue>;
          if (Array.isArray(o["by"])) o["by"] = [...new Set((o["by"] as readonly string[]).map(keep))];
          if (Array.isArray(o["orderBy"])) o["orderBy"] = remapOrder(o["orderBy"] as readonly SortSpec[]) as unknown as OptionValue;
          if (typeof o["on"] === "string") o["on"] = keep(o["on"]);
          return { o };
        }
        return arg;
      }),
    };
  };
  switch (step.verb) {
    case "filter": return { ...step, predicates: step.predicates.map(remapX) };
    case "select": return { ...step, names: [...new Set(step.names.map(keep))] };
    case "selectAs": return { ...step, exprs: step.exprs.map(([n, x]) => [n, remapX(x)] as const) };
    case "assign": return { ...step, exprs: step.exprs.map(([n, x]) => [n, remapX(x)] as const) };
    case "agg": return { ...step, keys: step.keys ? [...new Set(step.keys.map(keep))] : null, measures: step.measures.map(([n, x]) => [n, remapX(x)] as const) };
    case "sortBy": return { ...step, keys: remapOrder(step.keys) };
    case "limitBy": return { ...step, by: [...new Set(step.by.map(keep))] };
    case "valueCounts": case "distinctValues": return { ...step, column: keep(step.column) };
    case "latestBy": return { ...step, key: [...new Set(step.key.map(keep))], orderBy: remapOrder(step.orderBy) };
    default: return step;
  }
}

/** Every case one step smaller than `c`: fewer verbs first, then smaller verbs, then fewer rows, then fewer columns, then plainer types. */
export function* smaller(c: Case): Generator<Case> {
  for (let i = c.steps.length - 1; i >= 0; i--) {
    // A bind goes with the step it follows.
    const takes = c.steps[i + 1]?.verb === "bind" && c.steps[i]!.verb !== "bind" ? 2 : 1;
    yield { ...c, steps: [...c.steps.slice(0, i), ...c.steps.slice(i + takes)] };
  }
  if (c.steps.length > 1) {
    const names = c.columns.map(([name]) => name);
    for (let i = c.steps.length - 1; i >= 0; i--) if (c.steps[i]!.verb !== "bind") yield { ...c, steps: [remapCols(c.steps[i]!, names)] };
    if (c.steps.length > 2) {
      for (let k = 0; k < c.steps.length - 1; k++) {
        const first = c.steps[k]!;
        if (first.verb !== "valueCounts" && first.verb !== "distinctValues" && first.verb !== "agg" && first.verb !== "distinct") continue;
        const head = remapCols(first, names);
        const headCols =
          head.verb === "valueCounts" ? ["value", "count"]
          : head.verb === "distinctValues" ? ["value"]
          : head.verb === "agg" ? [...(head.keys ?? []), ...head.measures.map(([n]) => n)]
          : names;
        if (!headCols.length) continue;
        for (let i = c.steps.length - 1; i > k; i--) {
          if (c.steps[i]!.verb !== "bind") yield { ...c, steps: [head, remapCols(c.steps[i]!, headCols)] };
        }
      }
    }
  }
  for (let i = c.steps.length - 1; i >= 0; i--) for (const less of smallerStep(c.steps[i]!)) yield { ...c, steps: replaced(c.steps, i, less) };
  for (let i = c.rows.length - 1; i >= 0; i--) yield { ...c, rows: without(c.rows, i) };
  if (c.columns.length > 1) for (let i = c.columns.length - 1; i >= 0; i--) yield { ...c, columns: without(c.columns, i), rows: c.rows.map((row) => without(row, i)) };
  // A plainer type: without LowCardinality, and without Nullable where the column holds no NULL.
  for (const [i, [name, type]] of c.columns.entries()) {
    const plain = /^(LowCardinality|Nullable)\((.*)\)$/s.exec(type);
    if (plain && REGISTRY.has(plain[2]!) && (plain[1] !== "Nullable" || c.rows.every((row) => row[i] !== null))) yield { ...c, columns: replaced(c.columns, i, [name, plain[2]!] as const) };
  }
}

/**
 * The smallest case that still fails: a smaller one is taken whenever it fails too, until none does
 * or `budget` checks are spent. `fails` answers false for a case that is no longer a plan.
 */
export function shrink(start: Case, fails: (candidate: Case) => boolean, budget = 400): Case {
  let least = start;
  search: for (;;) {
    for (const candidate of smaller(least)) {
      if (budget-- <= 0) return least;
      if (fails(candidate)) {
        least = candidate;
        continue search;
      }
    }
    return least;
  }
}

/** How big a case is, for a test to bound: verbs (a bind is not one), and rows. */
export const sizeOf = (c: Case): { verbs: number; rows: number; columns: number } => ({ verbs: c.steps.filter((step) => step.verb !== "bind").length, rows: c.rows.length, columns: c.columns.length });
