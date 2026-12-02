// Pass 1 of the compiler, bind and type (issue #28; spec §10, §13; S23, S25, S26).
//
//   - The plan-compile negative suite: every plan error spec §13 names for what is
//     built, each with its code, each met twice: through the builders, and as a plan
//     that arrived as data and never saw one. Pass 1 alone refuses it: `bind` writes
//     no SQL, and `print` is handed only what `bind` returned.
//   - The S25 and S26 cases: an untyped parameter, a misspelt binding, and an
//     optional parameter left unbound, which compiles behind its presence flag.
//   - `catalog.frame`: a plan over a catalog, bound to it by the same pass.
//   - A property: a generated plan with one thing made wrong never compiles.
//
// What the SQL of a presence flag means is pinned on the engine, in test/engine.test.ts.

import assert from "node:assert/strict";
import { test } from "node:test";
import { bind, compile } from "../src/bind.ts";
import { ChdfError, ago, canonicalize, catalog, count, law, lit, loadPlan, param, t, tableRef, wireParams, type ErrorCode, type Plan } from "../src/index.ts";
import { print, sourceKey, type Col } from "../src/sql.ts";
import { trades } from "./fixture.ts";
import { DATABASE, bindingsOf, frameOf, generateCase, show, shrink, tableOf, type Case } from "./generate.ts";
import { snapshotOf, table } from "./snapshots.ts";

type Row = Record<string, any>;
type Json = Record<string, unknown>;
interface Frame { sql(): { sql: string; params: unknown[]; unbound: unknown[]; planHash: string }; bind(values: Record<string, unknown>): Frame; toIR(): Plan; advise(): unknown[]; cols: readonly Col[]; c: Row }

const SIDE = "Enum8('BUY' = 1, 'SELL' = 2)";
/** Integers that do not mix, a Bool and a Decimal: what the trades do not have. */
const ints = tableRef("market", "ints", { u: t.UInt64, i: t.Int8, d: t.Decimal(18, 4) });
/** The receivers of the built-ins and of `mod` (decision 0037). Their plan-compile checks are met through the builders only: `sql()` refuses each node by name before pass 1 reaches it, until it is lowered. */
const shapes = (tableRef("market", "shapes", { s: t.String, a: t.Array(t.UInt8), d: t.Date, at: t.DateTime(), f: t.Float64, n: t.UInt32 }) as unknown as Frame).c;
/** What issue #110 found the builders accepted: a decimal beside a float, a Date beside a DateTime, an order on a UUID and an address. */
const mixed = tableRef("market", "mixed", { d: t.Decimal(18, 4), f: t.Float64, day: t.Date, at: t.DateTime("UTC"), id: t.UUID, ip: t.IPv4, ad: t.Array(t.Decimal(18, 4)), af: t.Array(t.Float64), aday: t.Array(t.Date), aat: t.Array(t.DateTime("UTC")), ai: t.Array(t.Int32), n: t.Int32 });
const MIXED: [string, string][] = [["d", "Decimal(18, 4)"], ["f", "Float64"], ["day", "Date"], ["at", "DateTime('UTC')"], ["id", "UUID"], ["ip", "IPv4"], ["ad", "Array(Decimal(18, 4))"], ["af", "Array(Float64)"], ["aday", "Array(Date)"], ["aat", "Array(DateTime('UTC'))"], ["ai", "Array(Int32)"], ["n", "Int32"]];
const colsOf = (frame: unknown): readonly Col[] => (frame as Frame).cols;
const sources = new Map([[sourceKey("market", "trades"), colsOf(trades)], [sourceKey("market", "ints"), colsOf(ints)], [sourceKey("market", "mixed"), colsOf(mixed)]]);
/** The same two tables as a catalog reads them from a snapshot. */
const model = catalog(
  snapshotOf([
    table("market", "trades", [["symbol", "LowCardinality(String)"], ["side", SIDE], ["ts", "DateTime64(3, 'UTC')"], ["price", "Float64"], ["qty", "UInt32"], ["fee", "Nullable(Float64)"], ["venue", "Nullable(String)"]]),
    table("market", "ints", [["u", "UInt64"], ["i", "Int8"], ["d", "Decimal(18, 4)"]]),
    table("market", "mixed", MIXED),
  ]),
) as unknown as { frame(plan: unknown): Frame; table(database: string, table: string): Frame };

// ---- a plan as data: what a builder would refuse to make ---------------------------------------

const scan = (name = "trades"): Json => ({ kind: "scan", database: "market", table: name, final: false });
const col = (name: string): Json => ({ kind: "col", name });
const text = (value: string, type = "String"): Json => ({ kind: "lit", type, value });
const number = (value: number, type = "UInt32"): Json => ({ kind: "lit", type, value: String(value) });
const par = (name: string, more: Json = {}): Json => ({ kind: "param", name, ...more });
const bin = (op: string, lhs: Json, rhs: Json): Json => ({ kind: "bin", op, lhs, rhs });
const unary = (op: string, arg: Json): Json => ({ kind: "unary", op, arg });
const isIn = (arg: Json, ...values: Json[]): Json => ({ kind: "in", arg, values });
const reduce = (kernel: string, args: Json[], where: Json | null = null, options: Json = {}): Json => ({ kind: "agg", kernel, args, options, where, distinct: false });
const filter = (predicate: Json, source: Json = scan()): Json => ({ kind: "filter", source, predicates: [predicate] });
const project = (mode: "select" | "assign", exprs: [string, Json][], source: Json = scan()): Json => ({ kind: "project", source, mode, exprs });
const aggregate = (keys: [string, Json][], measures: [string, Json][], source: Json = scan()): Json => ({ kind: "aggregate", source, keys, bucket: null, measures, dropNullKeys: false });
const sort = (expr: Json, source: Json = scan()): Json => ({ kind: "sort", source, keys: [{ expr, dir: "asc", nulls: "last" }] });
const rows = reduce("count", []);
/** An aggregation's plan with its one measure under distinct. */
const distinctly = (root: unknown): Json => {
  const node = root as { measures: [string, object][] };
  return { ...node, measures: node.measures.map(([name, m]) => [name, { ...m, distinct: true }]) } as unknown as Json;
};
const plan = (root: unknown): string => JSON.stringify({ irVersion: "0.5.0", root });
const SAFE = { mode: "safe" } as const;

/** The error a call ends in, or nothing. Anything thrown that is not a ChdfError is a failure of the test. */
function refusal(run: () => unknown): ChdfError | undefined {
  try {
    run();
  } catch (error) {
    assert.ok(error instanceof ChdfError, `threw something that is not a ChdfError: ${String(error)}`);
    return error;
  }
  return undefined;
}

// ---- the negative suite --------------------------------------------------------------------------

interface Negative {
  readonly what: string;
  /** The code spec §13 names. */
  readonly code: ErrorCode;
  /** What the message names, where the spec says it names something. */
  readonly says?: RegExp;
  /** Through the builders: the call that refuses, or a frame whose `sql()` does. Absent where no chain can write it. */
  readonly built?: () => unknown;
  /** As data: the root of a plan, for `loadPlan` and then pass 1. Absent where data cannot say it. */
  readonly loaded?: unknown;
  readonly bindings?: Record<string, unknown>;
  /**
   * The plan as data is refused where it is read, as E-IR: `loadPlan` holds a name, a literal and a count to
   * their grammars, and throws nothing else (contracts). Pass 1 never sees it.
   */
  readonly atLoad?: true;
}

const stray = tableRef("market", "trades", { symbl: t.String, zzz: t.UInt32 });
const r = (trades as unknown as Frame).c;
/** The trades with a law that no two rows share a time, taken on trust: an order by time is total on it (§8.4). */
const sequenced = (trades as unknown as Row).expect(law.unique("ts"), { assume: true }) as Row;
const frame = trades as unknown as Row;
const n = (ints as unknown as Frame).c;
const m = (mixed as unknown as Frame).c;
const mixedFrame = mixed as unknown as Row;
const p = (name: string): unknown => param(name);
const optional = (name: string, type?: unknown): unknown => (param.optional as (name: string, type?: unknown) => unknown)(name, type);
const sideIs = (name: string): Json => filter(bin("EQ", col("side"), par(name)));

const NEGATIVE: readonly Negative[] = [
  // E-NAME: an unknown column, wherever a plan names one, with the nearest name; a table; the reserved prefix (§10).
  { what: "a column the frame lacks, in a filter", code: "E-NAME", says: /"symbl".*Did you mean "symbol"\?/, built: () => frame.filter((stray as unknown as Frame).c.symbl.eq("x")), loaded: filter(bin("EQ", col("symbl"), text("x"))) },
  { what: "a column the frame lacks, in a selection", code: "E-NAME", says: /Did you mean "symbol"\?/, built: () => frame.select("symbl"), loaded: project("select", [["symbl", col("symbl")]]) },
  { what: "a column the frame lacks, in an assignment", code: "E-NAME", built: () => frame.assign(() => ({ x: (stray as unknown as Frame).c.zzz.add(1) })), loaded: project("assign", [["x", bin("ADD", col("zzz"), number(1))]]) },
  { what: "a column the frame lacks, in a drop (issue #96)", code: "E-NAME", says: /Did you mean "symbol"\?/, built: () => frame.drop("symbl"), loaded: { kind: "drop", source: scan(), names: ["symbl"] } },
  { what: "a column the frame lacks, in a rename (issue #96)", code: "E-NAME", says: /Did you mean "symbol"\?/, built: () => frame.rename({ symbl: "s" }), loaded: { kind: "rename", source: scan(), pairs: [["symbl", "s"]] } },
  { what: "a column the frame lacks, in a sort key", code: "E-NAME", built: () => frame.sortBy("symbl"), loaded: sort(col("symbl")) },
  { what: "a column the frame lacks, in a group key", code: "E-NAME", built: () => frame.groupBy("symbl"), loaded: aggregate([["symbl", col("symbl")]], [["n", rows]]) },
  { what: "a column the frame lacks, in a measure", code: "E-NAME", built: () => frame.agg(() => ({ s: (stray as unknown as Frame).c.zzz.sum() })), loaded: aggregate([], [["s", reduce("sum", [col("zzz")])]]) },
  { what: "a column the frame lacks, in a reduction's where", code: "E-NAME", built: () => frame.agg(() => ({ s: count().where((stray as unknown as Frame).c.zzz.gt(1)) })), loaded: aggregate([], [["s", reduce("count", [], bin("GT", col("zzz"), number(1)))]]) },
  { what: "a column a verb before it dropped", code: "E-NAME", built: () => frame.drop("qty").filter(r.qty.gt(1)), loaded: filter(bin("GT", col("qty"), number(1)), { kind: "drop", source: scan(), names: ["qty"] }) },
  { what: "a column a selection before it left out", code: "E-NAME", built: () => frame.select("symbol").sortBy(r.qty), loaded: sort(col("qty"), project("select", [["symbol", col("symbol")]])) },
  { what: "a column by its name before a rename", code: "E-NAME", built: () => frame.rename({ qty: "size" }).filter(r.qty.gt(1)), loaded: filter(bin("GT", col("qty"), number(1)), { kind: "rename", source: scan(), pairs: [["qty", "size"]] }) },
  { what: "a table the catalog lacks", code: "E-NAME", built: () => model.table("market", "nope"), loaded: scan("nope") },
  { what: "an alias with the reserved prefix", code: "E-NAME", built: () => frame.assign((row: Row) => ({ _chdf_x: row.qty })), loaded: project("assign", [["_chdf_x", col("qty")]]), atLoad: true },
  { what: "a rename onto the reserved prefix", code: "E-NAME", built: () => frame.rename({ qty: "_chdf_q" }), loaded: { kind: "rename", source: scan(), pairs: [["qty", "_chdf_q"]] }, atLoad: true },
  { what: "a measure with the reserved prefix", code: "E-NAME", built: () => frame.agg(() => ({ _chdf_n: count() })), loaded: aggregate([], [["_chdf_n", rows]]), atLoad: true },
  { what: "a parameter with the reserved prefix", code: "E-NAME", built: () => param("_chdf_set_side"), loaded: sideIs("_chdf_set_side"), atLoad: true },
  { what: "a table with the reserved prefix", code: "E-NAME", built: () => tableRef("market", "_chdf_t", { x: t.UInt8 }), loaded: scan("_chdf_t"), atLoad: true },

  // E-DUPCOL: a duplicate output column.
  { what: "a selection that names a column twice", code: "E-DUPCOL", says: /"qty" twice/, built: () => frame.select("qty", "qty"), loaded: project("select", [["qty", col("qty")], ["qty", col("price")]]) },
  { what: "an assignment that names a column twice", code: "E-DUPCOL", loaded: project("assign", [["x", col("qty")], ["x", col("price")]]) },
  { what: "an assignment that replaces one column twice", code: "E-DUPCOL", loaded: project("assign", [["qty", col("qty")], ["qty", col("price")]]) },
  { what: "a rename onto a column that stays", code: "E-DUPCOL", built: () => frame.rename({ qty: "price" }), loaded: { kind: "rename", source: scan(), pairs: [["qty", "price"]] } },
  { what: "a rename of two columns onto one name", code: "E-DUPCOL", built: () => frame.rename({ qty: "x", price: "x" }), loaded: { kind: "rename", source: scan(), pairs: [["qty", "x"], ["price", "x"]] } },
  { what: "a rename of one column twice", code: "E-DUPCOL", loaded: { kind: "rename", source: scan(), pairs: [["qty", "a"], ["qty", "b"]] } },
  { what: "a measure named as its key", code: "E-DUPCOL", built: () => frame.groupBy("symbol").agg((row: Row) => ({ symbol: row.qty.sum() })), loaded: aggregate([["symbol", col("symbol")]], [["symbol", reduce("sum", [col("qty")])]]) },
  { what: "two keys of one name", code: "E-DUPCOL", built: () => frame.groupBy(["symbol", "symbol"]), loaded: aggregate([["symbol", col("symbol")], ["symbol", col("side")]], [["n", rows]]) },
  { what: "two measures of one name", code: "E-DUPCOL", loaded: aggregate([], [["n", rows], ["n", reduce("sum", [col("qty")])]]) },

  // E-TYPE: typing, with the literals of S23 and S15, which are checked where a JavaScript value becomes a literal.
  { what: "S23: a fractional number beside an integer column", code: "E-TYPE", built: () => r.qty.gt(1.5), loaded: filter(bin("GT", col("qty"), text("1.5", "UInt32"))), atLoad: true },
  { what: "S23: a number below the range of the column", code: "E-TYPE", built: () => r.qty.gt(-1), loaded: filter(bin("GT", col("qty"), text("-1", "UInt32"))), atLoad: true },
  { what: "S23: a number above the range of the column", code: "E-TYPE", built: () => r.qty.gt(2 ** 40), loaded: filter(bin("GT", col("qty"), text(String(2 ** 40), "UInt32"))), atLoad: true },
  { what: "S23: an integer past 2^53 written as a number", code: "E-TYPE", built: () => n.u.eq(2 ** 60), loaded: filter(bin("EQ", col("u"), text("1.152921504606847e+18", "UInt64")), scan("ints")), atLoad: true },
  { what: "S23: a fractional number beside a decimal column", code: "E-TYPE", built: () => n.d.eq(0.5), loaded: filter(bin("EQ", col("d"), text("0.5", "Decimal(18, 4)")), scan("ints")), atLoad: true },
  { what: "S23: a fractional number in a list beside an integer column", code: "E-TYPE", built: () => r.qty.isIn([1, 2.5]), loaded: filter(isIn(col("qty"), number(1), text("2.5", "UInt32"))), atLoad: true },
  { what: "§5.1: a slice from 0, where positions count from 1", code: "E-TYPE", says: /starts at 1/, built: () => shapes.s.str.slice(0) },
  { what: "§5.1: a slice of a negative length", code: "E-TYPE", built: () => shapes.s.bytes.slice(1, -1) },
  { what: "S23: a value of arr.contains that the element's type cannot hold", code: "E-TYPE", built: () => shapes.a.arr.contains(256) },
  { what: "S14: the divisor of an integer's mod, of another integer type", code: "E-TYPE", says: /takes a divisor of that type/, built: () => n.u.mod(n.i) },
  { what: "S14: the divisor of an integer's floordiv, a float", code: "E-TYPE", built: () => n.i.floordiv(shapes.f) },
  { what: "§5.1: the hour of a Date, which has no time of day", code: "E-TYPE", built: () => (shapes.d.dt as unknown as { hour(): unknown }).hour() },
  { what: "§5.1: a zone given for the year of a Date", code: "E-TYPE", built: () => (shapes.d.dt as unknown as { year(options: object): unknown }).year({ tz: "UTC" }) },
  { what: "S15: the year of a time with no zone, and none given", code: "E-TYPE", built: () => shapes.at.dt.year() },
  { what: "§5.1: an hour added to a Date", code: "E-TYPE", built: () => shapes.d.plus("1h") },
  { what: "S15: a month added to a time with no zone", code: "E-TYPE", built: () => shapes.at.plus("1mo") },
  { what: "S17: a window over a column that is not a time", code: "E-TYPE", says: /time column/, built: () => shapes.n.sum().roll({ window: "1h", on: shapes.s }) },
  { what: "S17: a window over an expression, not a column", code: "E-TYPE", says: /one time column, not an expression/, built: () => shapes.n.sum().roll({ window: "1h", on: shapes.at.plus("1s") }) },
  { what: "S15: an instant with no zone designator", code: "E-TYPE", built: () => r.ts.gt("2026-10-05 14:30:00"), loaded: filter(bin("GT", col("ts"), text("2026-10-05 14:30:00", "DateTime64(3, 'UTC')"))), atLoad: true },
  { what: "S23: a fractional number bound beside an integer column", code: "E-TYPE", built: () => frame.filter((row: Row) => row.qty.gt(p("q"))).bind({ q: 1.5 }), loaded: filter(bin("GT", col("qty"), par("q"))), bindings: { q: 1.5 } },
  { what: "text bound beside an integer column", code: "E-TYPE", built: () => frame.filter((row: Row) => row.qty.gt(p("q"))).bind({ q: "many" }), loaded: filter(bin("GT", col("qty"), par("q"))), bindings: { q: "many" } },
  { what: "S26: null bound, which is never an omission", code: "E-TYPE", says: /isNull\(\)/, built: () => frame.filter((row: Row) => row.side.eq(optional("side"))).bind({ side: null }), loaded: sideIs("side"), bindings: { side: null } },
  { what: "one value bound where a list belongs", code: "E-TYPE", built: () => frame.filter((row: Row) => row.symbol.isIn(p("s"))).bind({ s: "SPY" }), loaded: filter(isIn(col("symbol"), par("s", { many: true }))), bindings: { s: "SPY" } },
  { what: "a list bound where one value belongs", code: "E-TYPE", built: () => frame.filter((row: Row) => row.symbol.eq(p("s"))).bind({ s: ["SPY"] }), loaded: filter(bin("EQ", col("symbol"), par("s"))), bindings: { s: ["SPY"] } },
  { what: "S25: an untyped parameter beside columns of two types", code: "E-TYPE", built: () => frame.filter((row: Row) => [row.side.eq(p("x")), row.qty.gt(p("x"))]), loaded: { kind: "filter", source: scan(), predicates: [bin("EQ", col("side"), par("x")), bin("GT", col("qty"), par("x"))] } },
  { what: "text compared with a number", code: "E-TYPE", built: () => r.symbol.eq(r.qty), loaded: filter(bin("EQ", col("symbol"), col("qty"))) },
  { what: "text compared with a literal number", code: "E-TYPE", built: () => r.symbol.eq(lit(1, t.UInt8)), loaded: filter(bin("EQ", col("symbol"), number(1, "UInt8"))) },
  { what: "an instant compared with text", code: "E-TYPE", built: () => r.ts.ge(lit("2026", t.String)), loaded: filter(bin("GTE", col("ts"), text("2026"))) },
  { what: "an Enum in an ordered comparison", code: "E-TYPE", built: () => r.side.lt("BUY"), loaded: filter(bin("LT", col("side"), text("BUY", SIDE))) },
  { what: "an untyped parameter ordered against an Enum", code: "E-TYPE", built: () => r.side.gt(p("s")), loaded: filter(bin("GT", col("side"), par("s"))) },
  { what: "an untyped parameter on the left of an Enum, ordered", code: "E-TYPE", loaded: filter(bin("LT", par("s"), col("side"))) },
  { what: "arithmetic on text", code: "E-TYPE", built: () => r.symbol.add(r.qty), loaded: project("assign", [["x", bin("ADD", col("symbol"), col("qty"))]]) },
  { what: "division by text", code: "E-TYPE", built: () => r.qty.div(r.symbol), loaded: project("assign", [["x", bin("DIV", col("qty"), col("symbol"))]]) },
  // S27, S2: what issue #110 found the builders accepted (decision 0036).
  { what: "S27: NaN written in a comparison", code: "E-TYPE", says: /isNaN\(\)/, built: () => r.price.eq(NaN), loaded: filter(bin("EQ", col("price"), text("NaN", "Float64"))) },
  { what: "S27: NaN written on the left of a comparison", code: "E-TYPE", says: /isNaN\(\)/, built: () => (lit(NaN, t.Float64) as unknown as Row).lt(r.price), loaded: filter(bin("LT", text("NaN", "Float64"), col("price"))) },
  { what: "S27: NaN as a bound of between", code: "E-TYPE", built: () => r.fee.between(0, NaN), loaded: filter(bin("AND", bin("GTE", col("fee"), number(0, "Float64")), bin("LTE", col("fee"), text("NaN", "Float64")))) },
  { what: "S27: NaN written in a list", code: "E-TYPE", says: /isNaN\(\)/, built: () => r.price.isIn([1, NaN]), loaded: filter(isIn(col("price"), number(1, "Float64"), text("NaN", "Float64"))) },
  { what: "S27: NaN written in a reduction's where", code: "E-TYPE", built: () => count().where(r.price.ge(NaN)), loaded: aggregate([], [["n", reduce("count", [], bin("GTE", col("price"), text("NaN", "Float64")))]]) },
  { what: "S27: NaN bound in a comparison", code: "E-TYPE", says: /isNaN\(\)/, built: () => frame.filter((row: Row) => row.price.gt(p("x"))).bind({ x: NaN }), loaded: filter(bin("GT", col("price"), par("x"))), bindings: { x: NaN } },
  { what: "S27: NaN bound in a comparison, as a typed parameter", code: "E-TYPE", built: () => frame.filter((row: Row) => row.price.ne(param("x", t.Float64))).bind({ x: NaN }), loaded: filter(bin("NEQ", col("price"), par("x", { type: "Float64" }))), bindings: { x: NaN } },
  { what: "S27: NaN bound in a list", code: "E-TYPE", says: /isNaN\(\)/, built: () => frame.filter((row: Row) => row.fee.isIn(p("xs"))).bind({ xs: [0.5, NaN] }), loaded: filter(isIn(col("fee"), par("xs", { many: true }))), bindings: { xs: [0.5, NaN] } },
  { what: "S27: a decimal beside a float", code: "E-TYPE", says: /cast/, built: () => m.d.eq(m.f), loaded: filter(bin("EQ", col("d"), col("f")), scan("mixed")) },
  { what: "S27: a float beside a decimal, ordered", code: "E-TYPE", built: () => m.f.lt(m.d), loaded: filter(bin("LT", col("f"), col("d")), scan("mixed")) },
  { what: "S27: a float literal beside a decimal column", code: "E-TYPE", built: () => m.d.ge(lit(1.5, t.Float64)), loaded: filter(bin("GTE", col("d"), text("1.5", "Float64")), scan("mixed")) },
  { what: "S27: a Date beside a DateTime", code: "E-TYPE", says: /zone/, built: () => m.day.eq(m.at), loaded: filter(bin("EQ", col("day"), col("at")), scan("mixed")) },
  { what: "S27: a DateTime beside a Date, ordered", code: "E-TYPE", built: () => m.at.ge(m.day), loaded: filter(bin("GTE", col("at"), col("day")), scan("mixed")) },
  { what: "S27: a relative time beside a Date", code: "E-TYPE", built: () => m.day.inRange(ago("7d"), "2026-10-05") },
  { what: "S2: an order on a UUID", code: "E-TYPE", built: () => m.id.lt("61f0c404-5cb3-11e7-907b-a6006ad3dba0"), loaded: filter(bin("LT", col("id"), text("61f0c404-5cb3-11e7-907b-a6006ad3dba0", "UUID")), scan("mixed")) },
  { what: "S2: an order on an address", code: "E-TYPE", built: () => m.ip.between("10.0.0.1", "10.0.0.9"), loaded: filter(bin("AND", bin("GTE", col("ip"), text("10.0.0.1", "IPv4")), bin("LTE", col("ip"), text("10.0.0.9", "IPv4"))), scan("mixed")) },
  { what: "S2: min of an Enum", code: "E-TYPE", built: () => r.side.min(), loaded: aggregate([], [["s", reduce("min", [col("side")])]]) },
  { what: "S2: max of a UUID", code: "E-TYPE", built: () => mixedFrame.agg((row: Row) => ({ s: row.id.max() })), loaded: aggregate([], [["s", reduce("max", [col("id")])]], scan("mixed")) },
  { what: "S2: min of an address", code: "E-TYPE", loaded: aggregate([], [["s", reduce("min", [col("ip")])]], scan("mixed")) },
  // An Enum has no order to compare by on either side (decision 0036, provisional): beside a string the server compares text with a column and the Enum's numbers with a parameter.
  { what: "S2: a string ordered against an Enum", code: "E-TYPE", says: /An Enum has no order/, built: () => r.symbol.lt(r.side), loaded: filter(bin("LT", col("symbol"), col("side"))) },
  { what: "S2: a string literal ordered against an Enum", code: "E-TYPE", built: () => (lit("BUY", t.String) as unknown as Row).ge(r.side), loaded: filter(bin("GTE", text("BUY"), col("side"))) },
  { what: "S2: a string between two Enum values", code: "E-TYPE", built: () => r.symbol.between(r.side, r.side), loaded: filter(bin("AND", bin("GTE", col("symbol"), col("side")), bin("LTE", col("symbol"), col("side")))) },
  // Two arrays compare when what they hold compares.
  { what: "S27: an array of decimals beside an array of floats", code: "E-TYPE", says: /\(S27\).*cast/, built: () => m.ad.eq(m.af), loaded: filter(bin("EQ", col("ad"), col("af")), scan("mixed")) },
  { what: "S27: an array of dates beside an array of times", code: "E-TYPE", says: /zone/, built: () => m.aday.ne(m.aat), loaded: filter(bin("NEQ", col("aday"), col("aat")), scan("mixed")) },
  // An as-of join has no lowering yet, so from data it meets E-CAPABILITY first (decision 0032, point 4); a join's keys are checked
  // where it is built, so no plan a chain writes holds keys of two kinds. Both are held through the builders.
  { what: "S27: a Date beside a DateTime as the time pair of asofJoin", code: "E-TYPE", built: () => mixedFrame.asofJoin(mixed, { time: ["day", "at"], tieBreak: "unique" }) },
  { what: "S27: join keys of a decimal and a float", code: "E-TYPE", says: /The key d is Decimal\(18, 4\) on the left and Float64 on the right \(S27\)\. Cast one side/, built: () => mixedFrame.join(tableRef("market", "floats", { d: t.Float64 }), { on: "d" }) },
  { what: "S27: join keys of an array of decimals and an array of floats", code: "E-TYPE", says: /\(S27\)/, built: () => mixedFrame.join(tableRef("market", "floats", { ad: t.Array(t.Float64) }), { on: "ad" }) },
  { what: "a power of text", code: "E-TYPE", built: () => r.symbol.pow(2), loaded: project("assign", [["x", bin("POW", col("symbol"), number(2, "Float64"))]]) },
  { what: "S14: a signed operand beside an unsigned one of 64 bits", code: "E-TYPE", says: /S14/, built: () => n.u.add(n.i), loaded: project("assign", [["x", bin("ADD", col("u"), col("i"))]], scan("ints")) },
  { what: "neg of text", code: "E-TYPE", built: () => r.symbol.neg(), loaded: project("assign", [["x", unary("NEG", col("symbol"))]]) },
  { what: "abs of text", code: "E-TYPE", built: () => r.symbol.abs(), loaded: project("assign", [["x", unary("ABS", col("symbol"))]]) },
  { what: "and over a number", code: "E-TYPE", built: () => r.qty.and(r.side.is.BUY), loaded: filter(bin("AND", col("qty"), bin("EQ", col("side"), text("BUY", SIDE)))) },
  { what: "or with a number", code: "E-TYPE", built: () => r.side.is.BUY.or(r.qty), loaded: filter(bin("OR", bin("EQ", col("side"), text("BUY", SIDE)), col("qty"))) },
  { what: "not of a number", code: "E-TYPE", built: () => r.qty.not(), loaded: filter(unary("NOT", col("qty"))) },
  { what: "a predicate that is not a boolean", code: "E-TYPE", built: () => frame.filter((row: Row) => row.qty), loaded: filter(col("qty")) },
  { what: "a reduction's where that is not a boolean", code: "E-TYPE", built: () => count().where(r.qty as never), loaded: aggregate([], [["n", reduce("count", [], col("qty"))]]) },
  { what: "a sum of text", code: "E-TYPE", built: () => r.symbol.sum(), loaded: aggregate([], [["s", reduce("sum", [col("symbol")])]]) },
  { what: "a mean of text", code: "E-TYPE", built: () => r.symbol.mean(), loaded: aggregate([], [["s", reduce("mean", [col("symbol")])]]) },
  { what: "a quantile of text", code: "E-TYPE", built: () => r.symbol.quantile(0.5), loaded: aggregate([], [["s", reduce("quantile", [col("symbol")], null, { p: "0.5" })]]) },
  { what: "a selection of no column", code: "E-TYPE", built: () => frame.select(() => ({})), loaded: project("select", []) },
  { what: "a drop of every column", code: "E-TYPE", built: () => frame.select("qty").drop("qty"), loaded: { kind: "drop", source: project("select", [["qty", col("qty")]]), names: ["qty"] } },
  { what: "an aggregate of nothing", code: "E-TYPE", built: () => frame.agg(() => ({})), loaded: aggregate([], []) },
  { what: "a limit that is not a count", code: "E-TYPE", built: () => frame.limit(-1), loaded: { kind: "limit", source: scan(), n: -1, offset: 0 }, atLoad: true },

  // E-COMBO: a reduction where a row expression belongs, and a row expression where a reduction does.
  { what: "a measure that is a row expression", code: "E-COMBO", built: () => frame.agg((row: Row) => ({ x: row.qty })), loaded: aggregate([], [["x", col("qty")]]) },
  { what: "a measure that is row arithmetic", code: "E-COMBO", built: () => frame.groupBy("symbol").agg((row: Row) => ({ x: row.qty.add(1) })), loaded: aggregate([["symbol", col("symbol")]], [["x", bin("ADD", col("qty"), number(1))]]) },
  { what: "a reduction in a filter", code: "E-COMBO", built: () => frame.filter((row: Row) => row.qty.sum().gt(1)), loaded: filter(bin("GT", reduce("sum", [col("qty")]), number(1, "UInt64"))) },
  { what: "a reduction in a selection", code: "E-COMBO", built: () => frame.select((row: Row) => ({ x: row.qty.sum() })), loaded: project("select", [["x", reduce("sum", [col("qty")])]]) },
  { what: "a reduction in an assignment", code: "E-COMBO", built: () => frame.assign(() => ({ x: count() })), loaded: project("assign", [["x", rows]]) },
  { what: "a reduction as a sort key", code: "E-COMBO", built: () => frame.sortBy(r.qty.max()), loaded: sort(reduce("max", [col("qty")])) },
  { what: "a reduction as a group key", code: "E-COMBO", loaded: aggregate([["k", reduce("max", [col("qty")])]], [["n", rows]]) },
  { what: "a reduction of a reduction", code: "E-COMBO", built: () => r.qty.sum().sum(), loaded: aggregate([], [["s", reduce("sum", [reduce("sum", [col("qty")])])]]) },
  { what: "a reduction beside a row expression", code: "E-COMBO", built: () => r.qty.sum().add(r.qty), loaded: aggregate([], [["s", bin("ADD", reduce("sum", [col("qty")]), col("qty"))]]) },
  { what: "a row expression beside a reduction", code: "E-COMBO", built: () => r.qty.add(r.qty.sum()), loaded: aggregate([], [["s", bin("ADD", col("qty"), reduce("sum", [col("qty")]))]]) },
  { what: "a reduction and a row predicate under one and", code: "E-COMBO", built: () => r.qty.sum().gt(1).and(r.side.is.BUY), loaded: aggregate([], [["s", bin("AND", bin("GT", reduce("sum", [col("qty")]), number(1, "UInt64")), bin("EQ", col("side"), text("BUY", SIDE)))]]) },
  { what: "a reduction in a reduction's where", code: "E-COMBO", built: () => count().where(r.qty.sum().gt(1)), loaded: aggregate([], [["n", reduce("count", [], bin("GT", reduce("sum", [col("qty")]), number(1, "UInt64")))]]) },

  // E-VALUE: a literal or a bound parameter outside a closed domain (S25).
  { what: "a literal outside a closed domain", code: "E-VALUE", says: /HOLD/, built: () => r.side.eq("HOLD"), loaded: filter(bin("EQ", col("side"), text("HOLD", SIDE))), atLoad: true },
  { what: "a literal outside a closed domain, in a list", code: "E-VALUE", built: () => r.side.isIn(["BUY", "HOLD"]), loaded: filter(isIn(col("side"), text("BUY", SIDE), text("HOLD", SIDE))), atLoad: true },
  { what: "a literal of another type outside a closed domain", code: "E-VALUE", says: /HOLD/, built: () => r.side.eq(lit("HOLD", t.String)), loaded: filter(bin("EQ", col("side"), text("HOLD"))) },
  { what: "a literal of another type outside a closed domain, on the left", code: "E-VALUE", built: () => (lit("HOLD", t.String) as unknown as Row).ne(r.side), loaded: filter(bin("NEQ", text("HOLD"), col("side"))) },
  { what: "a literal of another type outside a closed domain, in a list", code: "E-VALUE", loaded: filter(isIn(col("side"), text("BUY"), text("HOLD"))) },
  { what: "a literal of another type outside a closed domain, in a reduction's where", code: "E-VALUE", built: () => count().where(r.side.eq(lit("HOLD", t.String))), loaded: aggregate([], [["n", reduce("count", [], bin("EQ", col("side"), text("HOLD")))]]) },
  { what: "a bound value outside a closed domain", code: "E-VALUE", says: /HOLD/, built: () => frame.filter((row: Row) => row.side.eq(p("side"))).bind({ side: "HOLD" }), loaded: sideIs("side"), bindings: { side: "HOLD" } },
  { what: "a bound value outside a closed domain, the parameter on the left", code: "E-VALUE", loaded: filter(bin("EQ", par("side"), col("side"))), bindings: { side: "HOLD" } },
  { what: "a bound list with a value outside a closed domain", code: "E-VALUE", built: () => frame.filter((row: Row) => row.side.isIn(p("sides"))).bind({ sides: ["BUY", "HOLD"] }), loaded: filter(isIn(col("side"), par("sides", { many: true }))), bindings: { sides: ["BUY", "HOLD"] } },
  { what: "an optional parameter bound outside a closed domain", code: "E-VALUE", built: () => frame.filter((row: Row) => row.side.eq(optional("side"))).bind({ side: "HOLD" }), loaded: sideIs("side"), bindings: { side: "HOLD" } },

  // E-PARAM: a parameter used inconsistently, an optional one where nothing can be omitted, a binding for a name the plan does not use (S26).
  { what: "a binding misspelt", code: "E-PARAM", says: /"sdie".*Did you mean "side"\?/, built: () => frame.filter((row: Row) => row.side.eq(p("side"))).bind({ sdie: "BUY" }), loaded: sideIs("side"), bindings: { sdie: "BUY" } },
  { what: "a binding misspelt, of an optional parameter, which would otherwise drop its filter", code: "E-PARAM", says: /Did you mean "side"\?/, built: () => frame.filter((row: Row) => row.side.eq(optional("side"))).bind({ sied: "BUY" }), loaded: filter(bin("EQ", col("side"), par("side", { optional: true }))), bindings: { sied: "BUY" } },
  { what: "an omission misspelt", code: "E-PARAM", built: () => frame.filter((row: Row) => row.side.eq(optional("side"))).bind({ sied: undefined }), loaded: filter(bin("EQ", col("side"), par("side", { optional: true }))), bindings: { sied: undefined } },
  { what: "a binding on a plan with no parameter", code: "E-PARAM", built: () => frame.bind({ side: "BUY" }), loaded: scan(), bindings: { side: "BUY" } },
  { what: "an optional parameter in an assignment", code: "E-PARAM", says: /no criterion to remove/, built: () => frame.assign((row: Row) => ({ x: row.price.mul(optional("k", t.Float64)) })), loaded: project("assign", [["x", bin("MUL", col("price"), par("k", { type: "Float64", optional: true }))]]) },
  { what: "an optional parameter in an assigned comparison", code: "E-PARAM", built: () => frame.assign((row: Row) => ({ x: row.side.eq(optional("s")) })), loaded: project("assign", [["x", bin("EQ", col("side"), par("s", { optional: true }))]]) },
  { what: "an optional parameter in a selection", code: "E-PARAM", built: () => frame.select((row: Row) => ({ x: row.qty.add(optional("k", t.UInt32)) })), loaded: project("select", [["x", bin("ADD", col("qty"), par("k", { type: "UInt32", optional: true }))]]) },
  { what: "an optional parameter in a sort key", code: "E-PARAM", built: () => frame.sortBy(r.qty.add(optional("k", t.UInt32))), loaded: sort(bin("ADD", col("qty"), par("k", { type: "UInt32", optional: true }))) },
  { what: "an optional parameter in a group key", code: "E-PARAM", loaded: aggregate([["k", bin("ADD", col("qty"), par("k", { type: "UInt32", optional: true }))]], [["n", rows]]) },
  { what: "an optional parameter in the argument of a measure", code: "E-PARAM", built: () => frame.agg((row: Row) => ({ s: row.qty.add(optional("k", t.UInt32)).sum() })), loaded: aggregate([], [["s", reduce("sum", [bin("ADD", col("qty"), par("k", { type: "UInt32", optional: true }))])]]) },
  { what: "an optional parameter under a conversion in a selection", code: "E-PARAM", built: () => frame.select((row: Row) => ({ x: row.qty.add(optional("k", t.UInt32)).widen() })), loaded: project("select", [["x", { kind: "cast", arg: bin("ADD", col("qty"), par("k", { type: "UInt32", optional: true })), to: "UInt128" }]]) },
  { what: "one name both required and optional", code: "E-PARAM", says: /required and optional/, built: () => frame.filter((row: Row) => [row.side.eq(p("s")), row.side.ne(optional("s"))]), loaded: { kind: "filter", source: scan(), predicates: [bin("EQ", col("side"), par("s")), bin("NEQ", col("side"), par("s", { optional: true }))] } },
  { what: "one name both a value and a list", code: "E-PARAM", says: /a value and a list/, built: () => frame.filter((row: Row) => [row.symbol.eq(p("s")), row.symbol.isIn(p("s"))]), loaded: { kind: "filter", source: scan(), predicates: [bin("EQ", col("symbol"), par("s")), isIn(col("symbol"), par("s", { many: true }))] } },
  { what: "an untyped parameter in arithmetic", code: "E-PARAM", built: () => r.qty.add(p("k")), loaded: project("assign", [["x", bin("ADD", col("qty"), par("k"))]]) },
  { what: "an untyped parameter under and", code: "E-PARAM", loaded: filter(bin("AND", bin("GT", col("qty"), number(1)), par("k"))) },
  { what: "an untyped parameter that is selected", code: "E-PARAM", loaded: project("select", [["x", par("k")]]) },
  { what: "an untyped parameter that is a predicate", code: "E-PARAM", loaded: filter(par("k")) },
  { what: "a list parameter in a comparison", code: "E-PARAM", loaded: filter(bin("EQ", col("symbol"), par("s", { many: true }))) },
  { what: "a list parameter beside other values", code: "E-PARAM", loaded: filter(isIn(col("symbol"), par("s", { many: true }), text("SPY"))) },
  { what: "a typed parameter marked as a list", code: "E-PARAM", loaded: filter(isIn(col("symbol"), par("s", { type: "String", many: true }))) },

  // E-CAPABILITY: what is built and has no lowering refuses by name, in pass 1, so no SQL is half written.
  { what: "S6, S27: a join on a Decimal256 beside another scale (decision 0094)", code: "E-CAPABILITY", says: /Compiling a join on the key "d", which is Decimal\(76, 2\) on the left and Decimal\(9, 4\) on the right/, built: () => tableRef("market", "shapes", { d: t.Decimal(76, 2) }).join(tableRef("market", "fixed", { d: t.Decimal(9, 4) }), { on: "d" }) },
  { what: "S6, S27: a join on an Array key (decision 0094)", code: "E-CAPABILITY", says: /Compiling a join on the key "af", which is Array\(Float64\)/, built: () => mixed.join(mixed, { on: "af" }), loaded: (mixed.join(mixed, { on: "af" }) as unknown as Frame).toIR().root },
  // A column in a join's condition says which side it reads: one taken from a frame and not from the callback's rows names neither.
  { what: "a column in a join's condition that names neither side", code: "E-NAME", says: /names neither side/, built: () => frame.join(trades, { on: "symbol", how: "left", where: () => r.qty.gt(1) }), loaded: (frame.join(trades, { on: "symbol", how: "left", where: () => r.qty.gt(1) }) as Frame).toIR().root },
  // A reference taken from one side of a join stands in that join's condition, and nowhere else (spec §5.1).
  {
    what: "a reference taken from one side of a join, outside it",
    code: "E-NAME",
    says: /taken from one side of a join/,
    built: () => {
      let side: Row | undefined;
      frame.join(trades, { on: "symbol", where: (l: Row, r: Row) => ((side = l.qty), r.qty.gt(1)) });
      return frame.filter(side!.gt(1));
    },
  },
  { what: "a conversion with no checked lowering (String to Date silently clamps out-of-range dates)", code: "E-CAPABILITY", says: /Compiling a cast to Date from String/, built: () => frame.select((row: Row) => ({ x: row.symbol.cast(t.Date) })), loaded: project("select", [["x", { kind: "cast", arg: col("symbol"), to: "Date" }]]) },
  { what: "#210: first over an order with a text key against the first key's direction, which has no lowering yet, in an order that is total", code: "E-CAPABILITY", says: /Compiling first\(\) over an order whose keys go in both directions, with String against/, built: () => sequenced.agg((row: Row) => ({ s: row.price.first({ orderBy: [{ by: "ts" }, { by: "symbol", dir: "desc" }] }) })), loaded: (sequenced.agg((row: Row) => ({ s: row.price.first({ orderBy: [{ by: "ts" }, { by: "symbol", dir: "desc" }] }) })) as Frame).toIR().root },
  // A distinct value stands in many rows, and so in no one place of an order (decision 0058).
  { what: "§5.3: first under distinct", code: "E-COMBO", says: /a distinct value stands in many rows/, built: () => sequenced.agg((row: Row) => ({ s: row.price.first({ orderBy: "ts" }).distinct() })), loaded: distinctly((sequenced.agg((row: Row) => ({ s: row.price.first({ orderBy: "ts" }) })) as Frame).toIR().root) },
  // A halflife in time is measured on the first key of the order (decision 0058).
  { what: "ewm with a halflife in time, ordered first by a key that is not a time", code: "E-TYPE", says: /measures it on the first key of its order, and that key is UInt32, not a time/, built: () => sequenced.agg((row: Row) => ({ s: row.price.ewm({ halflife: "1h", orderBy: "qty" }) })), loaded: (sequenced.agg((row: Row) => ({ s: row.price.ewm({ halflife: "1h", orderBy: "qty" }) })) as Frame).toIR().root },

  // E-ORDER: what depends on the order of rows needs an order that is total within its partition (S1, L7), and pass 1 says so before it refuses the operation by name.
  { what: "S1: first with no orderBy, on a frame with no event time", code: "E-ORDER", says: /has none/, built: () => frame.agg((row: Row) => ({ s: row.price.first() })), loaded: aggregate([], [["s", reduce("first", [col("price")])]]) },
  { what: "S1: first by a column that rows can share", code: "E-ORDER", says: /its order by "ts" covers no key set/, built: () => frame.agg((row: Row) => ({ s: row.price.first({ orderBy: "ts" }) })), loaded: (frame.agg((row: Row) => ({ s: row.price.first({ orderBy: "ts" }) })) as Frame).toIR().root },
  { what: "S1: a shift whose partition and order cover no key set", code: "E-ORDER", says: /its partition by "symbol" and its order by "ts" cover no key set/, built: () => frame.select((row: Row) => ({ x: row.qty.shift(1, { by: "symbol", orderBy: "ts" }) })), loaded: (frame.select((row: Row) => ({ x: row.qty.shift(1, { by: "symbol", orderBy: "ts" }) })) as Frame).toIR().root },

  // E-LAW: a law stated with expect and neither proved nor accepted as checked or assumed (§8.3).
  { what: "§8.3: a uniqueness nothing beneath proves", code: "E-LAW", says: /unique\("symbol"\) is not proved/, built: () => frame.expect(law.unique("symbol")), loaded: (frame.expect(law.unique("symbol")) as Frame).toIR().root },
  { what: "§8.3: notNull of a column whose type holds NULL", code: "E-LAW", says: /notNull\("fee"\) is not proved: the type of "fee" can hold NULL/, built: () => frame.expect(law.notNull("fee")), loaded: (frame.expect(law.notNull("fee")) as Frame).toIR().root },

  // E-IR: an invalid or unsupported plan, which only data can be.
  { what: "a node this version does not read", code: "E-IR", loaded: { kind: "rawQuery", sql: "SELECT 1" }, atLoad: true },
  { what: "a field a node does not have", code: "E-IR", loaded: { ...scan(), sample: 0.1 }, atLoad: true },
  { what: "a node with a field missing", code: "E-IR", loaded: { kind: "filter", source: scan() }, atLoad: true },
  { what: "an operator that is not one", code: "E-IR", loaded: filter(bin("XOR", col("qty"), col("qty"))), atLoad: true },
  { what: "a literal that is not written the one way", code: "E-IR", loaded: filter(bin("GT", col("qty"), text("007", "UInt32"))), atLoad: true },
  { what: "a name that is not a name", code: "E-IR", loaded: filter(bin("GT", col(""), number(1))), atLoad: true },
];

/** The code a negative case ends in by each road, and the message. */
function met(c: Negative): { built?: ChdfError | undefined; loaded?: ChdfError | undefined; road?: string } {
  const out: { built?: ChdfError | undefined; loaded?: ChdfError | undefined; road?: string } = {};
  if (c.built) {
    out.built = refusal(() => {
      const made = c.built!() as Partial<Frame> | undefined;
      if (typeof made?.sql === "function") made.sql();
    });
  }
  if (c.loaded !== undefined) {
    const bindings = new Map(Object.entries(c.bindings ?? {}));
    let read: Plan | undefined;
    out.loaded = refusal(() => (read = loadPlan(plan(c.loaded), SAFE)));
    out.road = read ? "pass 1" : "loadPlan";
    if (read) {
      // Pass 1 alone: it returns nothing to print, so there is no SQL.
      out.loaded = refusal(() => bind(read!.root as never, sources, bindings));
      // The whole compiler refuses with the same error, and so does a frame the catalog makes of the plan.
      assert.equal(refusal(() => compile(read!.root as never, sources, bindings))?.message, out.loaded?.message, c.what);
      const viaCatalog = refusal(() => model.frame(read).bind(c.bindings ?? {}).sql());
      assert.equal(viaCatalog?.code, out.loaded?.code, `${c.what}: through catalog.frame`);
    }
  }
  return out;
}

test("the plan-compile negative suite: every plan error spec §13 names for what is built is refused before any SQL, with its code, through the builders and as a plan that arrived as data", () => {
  const byCode: Record<string, number> = {};
  let [twice, atLoad] = [0, 0];
  for (const c of NEGATIVE) {
    assert.ok(c.built || c.loaded !== undefined, c.what);
    const { built, loaded, road } = met(c);
    byCode[c.code] = (byCode[c.code] ?? 0) + 1;
    if (c.built) {
      assert.equal(built?.code, c.code, `${c.what}: through the builders${built ? `: ${built.message}` : ""}`);
      if (c.says) assert.match(built!.message, c.says, `${c.what}: through the builders`);
    }
    if (c.loaded !== undefined) {
      // What `loadPlan` refuses is E-IR, whatever it would have been in a chain: nothing else leaves it (contracts).
      assert.equal(road, c.atLoad ? "loadPlan" : "pass 1", `${c.what}: as data${loaded ? `: ${loaded.message}` : ""}`);
      assert.equal(loaded?.code, c.atLoad ? "E-IR" : c.code, `${c.what}: as data${loaded ? `: ${loaded.message}` : ""}`);
      if (c.says && !c.atLoad) assert.match(loaded!.message, c.says, `${c.what}: as data`);
      if (c.atLoad) atLoad++;
    }
    if (c.built && c.loaded !== undefined) twice++;
  }
  // The table, as it is reported: so a case added or lost shows.
  assert.deepEqual(byCode, { "E-NAME": 20, "E-DUPCOL": 9, "E-TYPE": 77, "E-COMBO": 13, "E-VALUE": 10, "E-PARAM": 20, "E-CAPABILITY": 4, "E-ORDER": 3, "E-LAW": 2, "E-IR": 6 });
  assert.deepEqual([NEGATIVE.length, twice, atLoad], [164, 124, 21]);
});

test("S27 [fixture]: a NaN written or bound in a comparison or a list is E-TYPE with the fix isNaN(), and a NaN is still a value everywhere else", () => {
  const nan = /^E-TYPE: .*is NaN, and a comparison with NaN is false for every row, or true for every row under ne \(S27\)\. Test NaN with isNaN\(\)\.$/;
  for (const [what, attempt] of [
    ["eq", () => frame.filter((row: Row) => row.price.eq(NaN)).sql()],
    ["ne", () => frame.filter((row: Row) => row.fee.ne(NaN)).sql()],
    ["a list", () => frame.filter((row: Row) => row.price.isIn([NaN])).sql()],
    ["a bound value", () => frame.filter((row: Row) => row.price.le(p("x"))).bind({ x: NaN }).sql()],
    ["a bound list", () => frame.filter((row: Row) => row.price.isIn(p("xs"))).bind({ xs: [NaN] }).sql()],
    ["a value sent for an optional parameter", () => frame.filter((row: Row) => row.price.eq(optional("x"))).bind({ x: NaN }).sql()],
    ["on the left", () => frame.filter((row: Row) => (lit(NaN, t.Float64) as unknown as Row)["eq"](row.price)).sql()],
    ["the lower bound of between", () => frame.filter((row: Row) => row.price.between(NaN, 1)).sql()],
    ["the upper bound of between", () => frame.filter((row: Row) => row.price.between(1, NaN)).sql()],
    ["a Float32", () => frame.filter((row: Row) => row.price.gt(lit(NaN, t.Float32))).sql()],
  ] as const) {
    const error = refusal(attempt);
    assert.equal(error?.code, "E-TYPE", what);
    assert.match(error!.message, nan, what);
    assert.equal(error!.suggestion, "Test NaN with isNaN().", what);
  }
  // Selected, or bound where nothing compares it, a NaN is a value (S3) and travels as itself (decision 0023).
  const kept = frame.filter((row: Row) => row.qty.eq(5)).select(() => ({ v: lit(NaN, t.Float64), w: param("w", t.Float64) })).bind({ w: NaN }).sql();
  assert.deepEqual((kept.params as { type: string; value: unknown }[]).map((one) => [one.type, one.value]), [["UInt32", "5"], ["Float64", "NaN"], ["Float64", "NaN"]]);
  assert.deepEqual(wireParams(kept as never), { _chdf_p0: "5", _chdf_p1: "NaN", w: "NaN" });
  // Only a float can be NaN. The text "NaN" beside a string, as the label of an Enum or in a FixedString is a value like any other:
  // written or bound, alone or in a list, it compiles and travels as that text.
  const text = frame.filter((row: Row) => [row.symbol.eq("NaN"), row.symbol.isIn(["NaN", "A"]), row.venue.ne(p("v")), row.symbol.isIn(p("these"))]).bind({ v: "NaN", these: ["NaN"] }).sql();
  assert.deepEqual((text.params as { type: string; value: unknown }[]).map((one) => [one.type, one.value]), [["String", "NaN"], ["String", "NaN"], ["String", "A"], ["String", "NaN"], ["Array(String)", ["NaN"]]]);
  const labelled = tableRef("x", "labelled", { e: t.Enum("NaN", "x"), f: t.FixedString(3) }) as unknown as Row;
  const labels = labelled.filter((row: Row) => [row.e.eq("NaN"), row.e.isIn(["NaN"]), row.f.eq("NaN")]).sql();
  assert.deepEqual((labels.params as { type: string; value: unknown }[]).map((one) => [one.type, one.value]), [["Enum8('NaN' = 1, 'x' = 2)", "NaN"], ["Enum8('NaN' = 1, 'x' = 2)", "NaN"], ["FixedString(3)", "NaN"]]);
});

test("S27 [fixture]: a decimal beside a float and a Date beside a DateTime are E-TYPE with the side to cast, and any other pair that does not compare cites no rule of its own", () => {
  const pairs = tableRef("x", "pairs", { d: t.Decimal(18, 4), f: t.Float64, day: t.Date32, at: t.DateTime("UTC"), s: t.String, n: t.Int64 }) as unknown as Row;
  for (const [what, attempt, message, fix] of [
    ["a decimal beside a float", (r: Row) => r.d.eq(r.f), "E-TYPE: Decimal(18, 4) is not comparable with Float64 (S27).", "Cast one side: d.cast(t.Float64), or the float to a decimal."],
    ["a float beside a decimal", (r: Row) => r.f.lt(r.d), "E-TYPE: Float64 is not comparable with Decimal(18, 4) (S27).", "Cast one side: d.cast(t.Float64), or the float to a decimal."],
    ["a Date beside a DateTime", (r: Row) => r.day.ge(r.at), "E-TYPE: Date32 is not comparable with DateTime('UTC') (S27).", "Cast one side, in a stated zone."],
    ["a DateTime beside a Date", (r: Row) => r.at.ne(r.day), "E-TYPE: DateTime('UTC') is not comparable with Date32 (S27).", "Cast one side, in a stated zone."],
    // A string beside a number was refused before S27 and is not one of its pairs: the message names no rule, and the fix is the code's own.
    ["a string beside an integer", (r: Row) => r.s.eq(r.n), "E-TYPE: String is not comparable with Int64.", "Pass a value the type can hold exactly, or cast one side so that the types agree."],
  ] as const) {
    const error = refusal(() => pairs.filter(attempt).sql());
    assert.equal(error?.code, "E-TYPE", what);
    assert.equal(error!.message.startsWith(`${message} `), true, `${what}: ${error!.message}`);
    assert.equal(error!.suggestion, fix, what);
  }
  // Each still compares with what S27 leaves it: a decimal and a float with an integer, a date with a date, a time with a time.
  assert.doesNotThrow(() => pairs.filter((r: Row) => [r.d.gt(r.n), r.f.le(r.n), r.day.eq(r.day), r.at.lt(r.at)]).sql());
});

test("S27 [fixture]: isIn is the or of eq over its list: a zero beside a float is sent as both zeros, written or bound, and a bound list beside a value that can be NULL asks of a NULL value whether the list is empty", () => {
  const floats = tableRef("x", "z", { d: t.Float64, s: t.Nullable(t.Float32), n: t.UInt8, k: t.Nullable(t.Int32) });
  const written = floats.filter((row) => [row.d.isIn([1, 0]), row.s.isIn([-0, 2]), row.d.isIn([0, -0]), row.n.isIn([0])]).sql();
  assert.equal(
    / WHERE (.*)$/.exec(written.sql)?.[1],
    "(_chdf_0.`d` IN ({_chdf_p0:Float64}, {_chdf_p1:Float64}, {_chdf_p2:Float64})) AND (_chdf_0.`s` IN ({_chdf_p3:Float32}, {_chdf_p4:Float32}, {_chdf_p5:Float32}))" +
      " AND (_chdf_0.`d` IN ({_chdf_p6:Float64}, {_chdf_p7:Float64})) AND (_chdf_0.`n` IN ({_chdf_p8:UInt8}))",
  );
  assert.deepEqual(written.params.map((one) => one.value), ["1", "0", "-0", "-0", "0", "2", "0", "-0", "0"]);
  // The plan holds the list as it was written: the other zero is the printer's, so no plan hash moves.
  assert.deepEqual(((floats.filter((row) => row.d.isIn([1, 0])).toIR().root as unknown as { predicates: { values: unknown[] }[] }).predicates[0]!.values).length, 2);
  // Bound, the list is sent as it is shown: params says what goes.
  const bound = floats.filter((row) => [row.d.isIn(param("ds")), row.s.isIn(param("ss")), row.k.isIn(param("ks"))]).bind({ ds: [0, 1, 0], ss: [-0, 0, 3], ks: [0] }).sql();
  assert.deepEqual(bound.params.map((one) => [one.name, one.value]), [["ds", ["0", "-0", "1", "0"]], ["ss", ["-0", "0", "3"]], ["ks", ["0"]]]);
  assert.deepEqual(wireParams(bound as never), { ds: "[0,-0,1,0]", ss: "[-0,0,3]", ks: "[0]" });
  assert.equal(
    / WHERE (.*)$/.exec(bound.sql)?.[1],
    "(_chdf_0.`d` IN {ds:Array(Float64)}) AND ((_chdf_0.`s` IN {ss:Array(Float32)}) AND materialize(notEmpty({ss:Array(Float32)}))) AND ((_chdf_0.`k` IN {ks:Array(Int32)}) AND materialize(notEmpty({ks:Array(Int32)})))",
  );
  // An entry that is not a literal, which only a plan that arrived as data holds, may be either zero: beside a float it is an
  // equality with the argument, joined to the rest by or, each or of two operands; the literals stay in IN with their other zero.
  const entries = (values: Json[], bindings: Record<string, unknown>, column = "f"): string =>
    / WHERE (.*)$/.exec(model.frame(loadPlan(plan(filter(isIn(col(column), ...values), scan("mixed"))), SAFE)).bind(bindings).sql().sql)![1]!;
  assert.equal(entries([par("z")], { z: 0 }), "(_chdf_0.`f` = {z:Float64})");
  assert.equal(entries([par("z", { type: "Float64" })], { z: 0 }), "(_chdf_0.`f` = {z:Float64})");
  assert.equal(entries([number(0, "Float64"), par("z"), par("y")], { z: 0, y: 2 }), "(((_chdf_0.`f` IN ({_chdf_p0:Float64}, {_chdf_p1:Float64})) OR (_chdf_0.`f` = {z:Float64})) OR (_chdf_0.`f` = {y:Float64}))");
  assert.equal(entries([par("z", { optional: true })], {}), "({_chdf_set_z:UInt8} = 0 OR (_chdf_0.`f` = {z:Float64}))");
  // Beside any other type nothing changes.
  assert.equal(entries([number(0, "Int32"), par("z")], { z: 1 }, "n"), "(_chdf_0.`n` IN ({_chdf_p0:Int32}, {z:Int32}))");
  // Two arrays compare when what they hold compares: integers beside floats do.
  assert.match(mixed.filter((row) => row.ai.eq(row.af as never)).sql().sql, /`ai` = _chdf_0\.`af`/);
  // An optional list behind its presence flag is the same criterion, behind the flag.
  const late = floats.filter((row) => row.k.isIn(param.optional("ks"))).sql();
  assert.equal(/ WHERE (.*)$/.exec(late.sql)?.[1], "({_chdf_set_ks:UInt8} = 0 OR ((_chdf_0.`k` IN {ks:Array(Int32)}) AND materialize(notEmpty({ks:Array(Int32)}))))");
});

test("the builders and pass 1 agree: a case both can say gives one code, and one message where pass 1 is what refuses the chain", () => {
  for (const c of NEGATIVE) {
    if (!c.built || c.loaded === undefined || c.atLoad) continue;
    const { built, loaded } = met(c);
    assert.equal(built?.code, loaded?.code, c.what);
  }
});

test("a required parameter with no value is not a plan error: sql() lists it, and E-UNBOUND waits for execution (spec §13)", () => {
  const q = frame.filter((row: Row) => row.side.eq(p("side"))).sql();
  assert.deepEqual(q.unbound, [{ name: "side", type: SIDE, required: true, many: false }]);
  assert.deepEqual(wireParams(q), {}, "nothing is sent in its place");
});

// ---- S25 and S26 -----------------------------------------------------------------------------------

test("S25 [fixture]: an untyped parameter takes the type and the domain of the column beside it, in each comparison, in a range and as a list", () => {
  const q = frame
    .filter((row: Row) => [row.side.eq(p("side")), row.symbol.isIn(p("symbols")), row.ts.inRange(p("from"), p("to")), row.qty.between(p("lo"), p("hi")), row.fee.ge(p("fee")), row.venue.ne(p("venue"))])
    .sql();
  assert.deepEqual(q.unbound, [
    { name: "side", type: SIDE, required: true, many: false },
    { name: "symbols", type: "Array(String)", required: true, many: true },
    { name: "from", type: "DateTime64(3, 'UTC')", required: true, many: false },
    { name: "to", type: "DateTime64(3, 'UTC')", required: true, many: false },
    { name: "lo", type: "UInt32", required: true, many: false },
    { name: "hi", type: "UInt32", required: true, many: false },
    // Nullable and LowCardinality are removed: a parameter is a value.
    { name: "fee", type: "Float64", required: true, many: false },
    { name: "venue", type: "String", required: true, many: false },
  ]);
  // The domain comes with the type: a bound value outside it is E-VALUE, and one inside it binds as the Enum.
  const sided = frame.filter((row: Row) => row.side.eq(p("side")));
  assert.equal(refusal(() => sided.bind({ side: "HOLD" }).sql())?.code, "E-VALUE");
  assert.deepEqual(sided.bind({ side: "SELL" }).sql().params, [{ name: "side", type: SIDE, value: "SELL" }]);
  // One name beside two columns of one type is one parameter; beside two types it is E-TYPE.
  assert.deepEqual(frame.filter((row: Row) => [row.qty.gt(p("n")), row.qty.lt(p("n"))]).sql().unbound.length, 1);
  assert.equal(refusal(() => frame.filter((row: Row) => [row.side.eq(p("x")), row.qty.gt(p("x"))]).sql())?.code, "E-TYPE");
  // The same plan as data, which no builder typed, is typed the same way.
  const loaded = loadPlan(plan({ kind: "filter", source: scan(), predicates: [bin("EQ", col("side"), par("side")), isIn(col("symbol"), par("symbols", { many: true })), bin("LTE", par("lo"), col("qty"))] }), SAFE);
  assert.deepEqual(compile(loaded.root as never, sources, new Map()).unbound, [{ name: "side", type: SIDE, required: true, many: false }, { name: "symbols", type: "Array(String)", required: true, many: true }, { name: "lo", type: "UInt32", required: true, many: false }]);
});

test("S26 [fixture]: a binding the plan does not use is E-PARAM and names the nearest parameter, so a misspelt name cannot drop a filter", () => {
  const sided = frame.filter((row: Row) => [row.side.eq(optional("side")), row.symbol.eq(optional("symbol"))]);
  const misspelt = refusal(() => sided.bind({ sdie: "BUY" }).sql());
  assert.equal(misspelt?.code, "E-PARAM");
  assert.match(misspelt!.message, /The plan has no parameter "sdie"/);
  assert.equal(misspelt!.suggestion, 'Did you mean "side"?');
  // Without the refusal the filter on side would have gone and every side come back: the binding is refused, not ignored, omitted or set.
  for (const value of ["BUY", undefined, null]) assert.equal(refusal(() => sided.bind({ sdie: value }).sql())?.code, "E-PARAM", String(value));
  // A name near nothing is refused with the fix of the code.
  assert.match(refusal(() => sided.bind({ zzzzzzzz: 1 }).sql())!.suggestion, /bind only names the plan uses/);
  // `advise()` is pass 1 too, and refuses it as `sql()` does.
  assert.equal(refusal(() => sided.bind({ sdie: "BUY" }).advise())?.code, "E-PARAM");
});

test("S26 [fixture]: an optional parameter left unbound compiles with its presence flag: the four spellings of spec §10, a flag for each parameter, and what whoever runs it sends", () => {
  const where = (made: Frame): string => / WHERE (.*)$/.exec(made.sql().sql)?.[1] ?? "(no filter)";
  const o = (name: string): unknown => optional(name);
  const flag = (name: string): string => `{_chdf_set_${name}:UInt8}`;
  const symbol = (name: string, op = "="): string => `(_chdf_0.\`symbol\` ${op} {${name}:String})`;
  // Beside an and: true when omitted. Predicates of one filter are beside an and.
  assert.equal(where(frame.filter((row: Row) => row.symbol.eq(o("p")))), `(${flag("p")} = 0 OR ${symbol("p")})`);
  assert.equal(where(frame.filter((row: Row) => [row.symbol.eq(o("p")), row.qty.gt(1)])), `(${flag("p")} = 0 OR ${symbol("p")}) AND (_chdf_0.\`qty\` > {_chdf_p0:UInt32})`);
  assert.equal(where(frame.filter((row: Row) => row.symbol.eq(o("p")).and(row.qty.gt(1)))), `((${flag("p")} = 0 OR ${symbol("p")}) AND (_chdf_0.\`qty\` > {_chdf_p0:UInt32}))`);
  // Beside an or: false when omitted.
  assert.equal(where(frame.filter((row: Row) => row.symbol.eq(o("p")).or(row.qty.gt(1)))), `((${flag("p")} = 1 AND ${symbol("p")}) OR (_chdf_0.\`qty\` > {_chdf_p0:UInt32}))`);
  // A not goes with its operand, and is written on the criterion, behind the flag: no flag stands under a not, where the server
  // would not read the key through it (decision 0032).
  assert.equal(where(frame.filter((row: Row) => row.symbol.eq(o("p")).not())), `(${flag("p")} = 0 OR (NOT ${symbol("p")}))`);
  assert.equal(where(frame.filter((row: Row) => row.symbol.eq(o("p")).not().or(row.qty.gt(1)))), `((${flag("p")} = 1 AND (NOT ${symbol("p")})) OR (_chdf_0.\`qty\` > {_chdf_p0:UInt32}))`);
  assert.equal(where(frame.filter((row: Row) => row.symbol.eq(o("p")).not().not())), `(${flag("p")} = 0 OR ${symbol("p")})`);
  // A not over what no flag is in is written as it was.
  assert.equal(where(frame.filter((row: Row) => [row.symbol.eq(o("p")), row.qty.gt(1).or(row.fee.isNull()).not()])), `(${flag("p")} = 0 OR ${symbol("p")}) AND (NOT ((_chdf_0.\`qty\` > {_chdf_p0:UInt32}) OR (_chdf_0.\`fee\` IS NULL)))`);
  // A range is two criteria, each behind the flag of its own bound; a list is one.
  assert.equal(where(frame.filter((row: Row) => row.qty.between(o("lo"), o("hi")))), `((${flag("lo")} = 0 OR (_chdf_0.\`qty\` >= {lo:UInt32})) AND (${flag("hi")} = 0 OR (_chdf_0.\`qty\` <= {hi:UInt32})))`);
  assert.equal(where(frame.filter((row: Row) => row.ts.inRange(o("from"), o("to")))), `((${flag("from")} = 0 OR (_chdf_0.\`ts\` >= {from:DateTime64(3, 'UTC')})) AND (${flag("to")} = 0 OR (_chdf_0.\`ts\` < {to:DateTime64(3, 'UTC')})))`);
  assert.equal(where(frame.filter((row: Row) => row.symbol.isIn(o("s")))), `(${flag("s")} = 0 OR (_chdf_0.\`symbol\` IN {s:Array(String)}))`);
  // A criterion is the whole boolean expression that mentions the parameter, arithmetic and all; one that mentions two is omitted when either is.
  assert.equal(where(frame.filter((row: Row) => row.qty.add(optional("k", t.UInt32)).gt(5))), `(${flag("k")} = 0 OR ((_chdf_0.\`qty\` + {k:UInt32}) > {_chdf_p0:UInt64}))`);
  assert.equal(
    where(frame.filter((row: Row) => row.qty.add(optional("k", t.UInt32)).gt(optional("m", t.UInt64)).or(row.fee.isNull()))),
    `((${flag("k")} = 1 AND (${flag("m")} = 1 AND ((_chdf_0.\`qty\` + {k:UInt32}) > {m:UInt64}))) OR (_chdf_0.\`fee\` IS NULL))`,
  );
  assert.equal(where(frame.filter((row: Row) => row.qty.add(optional("k", t.UInt32)).gt(optional("m", t.UInt64)))), `(${flag("k")} = 0 OR (${flag("m")} = 0 OR ((_chdf_0.\`qty\` + {k:UInt32}) > {m:UInt64})))`);
  // An and whose operands may all go is true beside an and once they have, and an or false beside an or: the forms say both.
  assert.equal(
    where(frame.filter((row: Row) => [row.symbol.ge(o("p")).and(row.symbol.le(o("q"))), row.symbol.eq(o("p")).or(row.symbol.eq(o("q"))).or(row.fee.isNull())])),
    `((${flag("p")} = 0 OR ${symbol("p", ">=")}) AND (${flag("q")} = 0 OR ${symbol("q", "<=")})) AND (((${flag("p")} = 1 AND ${symbol("p")}) OR (${flag("q")} = 1 AND ${symbol("q")})) OR (_chdf_0.\`fee\` IS NULL))`,
  );
  // The two forms alone would make an or false where every operand has gone, and such an and true. A guard on the flags alone says
  // which it is, where it matters (decision 0032). An or whose every operand may go, beside an and: gone, it is true.
  const guardedOr = `((${flag("p")} = 0 AND ${flag("q")} = 0) OR ((${flag("p")} = 1 AND ${symbol("p")}) OR (${flag("q")} = 1 AND ${symbol("q")})))`;
  const either = frame.filter((row: Row) => row.symbol.eq(o("p")).or(row.symbol.eq(o("q"))));
  assert.equal(where(either), guardedOr);
  // An and whose every operand may go, beside an or: gone, it is false, and the or keeps its other operand.
  const guardedAnd = `((${flag("p")} = 1 OR ${flag("q")} = 1) AND ((${flag("p")} = 0 OR ${symbol("p", ">=")}) AND (${flag("q")} = 0 OR ${symbol("q", "<=")})))`;
  assert.equal(where(frame.filter((row: Row) => row.symbol.ge(o("p")).and(row.symbol.le(o("q"))).or(row.fee.isNull()))), `(${guardedAnd} OR (_chdf_0.\`fee\` IS NULL))`);
  // Under a not an or is the and of its negated operands, and an and the or of them, which says the same of every row. So a
  // not over an or whose every operand may go is such an and, and takes the and's guard beside an or; and the other way round.
  const not = (name: string, op = "="): string => `(NOT ${symbol(name, op)})`;
  assert.equal(
    where(frame.filter((row: Row) => row.symbol.eq(o("p")).or(row.symbol.eq(o("q"))).not().or(row.fee.isNull()))),
    `(((${flag("p")} = 1 OR ${flag("q")} = 1) AND ((${flag("p")} = 0 OR ${not("p")}) AND (${flag("q")} = 0 OR ${not("q")}))) OR (_chdf_0.\`fee\` IS NULL))`,
  );
  assert.equal(
    where(frame.filter((row: Row) => row.symbol.ge(o("p")).and(row.symbol.le(o("q"))).not())),
    `((${flag("p")} = 0 AND ${flag("q")} = 0) OR ((${flag("p")} = 1 AND ${not("p", ">=")}) OR (${flag("q")} = 1 AND ${not("q", "<=")})))`,
  );
  // With an operand that stays, the same and no guard: a not over an or is an and, which loses what has gone.
  assert.equal(where(frame.filter((row: Row) => row.symbol.eq(o("p")).or(row.fee.isNull()).not())), `((${flag("p")} = 0 OR ${not("p")}) AND (NOT (_chdf_0.\`fee\` IS NULL)))`);
  // In a reduction's where as in a filter.
  assert.equal(frame.agg((row: Row) => ({ n: count().where(row.symbol.eq(o("p")).or(row.symbol.eq(o("q")))) })).sql().sql, `SELECT countIf(${guardedOr}) AS \`n\` FROM \`market\`.\`trades\` AS _chdf_0`);
  // Where no guard is written: an or beside an or and an and beside an and already read as they should, and so does an operator
  // with an operand that cannot go. Three operands are one guard over three flags, and a flag is named once in it.
  const set = (name: string): string => `(${flag(name)} = 1 AND ${symbol(name)})`;
  assert.equal(
    where(frame.filter((row: Row) => row.symbol.eq(o("p")).or(row.symbol.eq(o("q"))).or(row.symbol.eq(o("r"))))),
    `((${flag("p")} = 0 AND ${flag("q")} = 0 AND ${flag("r")} = 0) OR ((${set("p")} OR ${set("q")}) OR ${set("r")}))`,
  );
  assert.equal(
    where(frame.filter((row: Row) => row.symbol.ge(o("p")).or(row.symbol.le(o("p"))))),
    `(${flag("p")} = 0 OR ((${flag("p")} = 1 AND ${symbol("p", ">=")}) OR (${flag("p")} = 1 AND ${symbol("p", "<=")})))`,
  );
  // A criterion behind two flags has gone when either is 0, and is left when both are 1.
  const two = `((_chdf_0.\`qty\` + {k:UInt32}) > {m:UInt64})`;
  assert.equal(
    where(frame.filter((row: Row) => row.qty.add(optional("k", t.UInt32)).gt(optional("m", t.UInt64)).or(row.symbol.eq(o("p"))))),
    `(((${flag("k")} = 0 OR ${flag("m")} = 0) AND ${flag("p")} = 0) OR ((${flag("k")} = 1 AND (${flag("m")} = 1 AND ${two})) OR ${set("p")}))`,
  );
  assert.equal(
    where(frame.filter((row: Row) => row.qty.add(optional("k", t.UInt32)).gt(optional("m", t.UInt64)).and(row.symbol.eq(o("p"))).or(row.fee.isNull()))),
    `((((${flag("k")} = 1 AND ${flag("m")} = 1) OR ${flag("p")} = 1) AND ((${flag("k")} = 0 OR (${flag("m")} = 0 OR ${two})) AND (${flag("p")} = 0 OR ${symbol("p")}))) OR (_chdf_0.\`fee\` IS NULL))`,
  );
  // The guard is only ever on the flags that are left: with one parameter bound, or omitted where the plan is compiled, it has one flag fewer or is not written.
  assert.deepEqual(either.advise(), []);
  assert.equal(where(either.bind({ q: "QQQ" })), `((${flag("p")} = 1 AND ${symbol("p")}) OR ${symbol("q")})`);
  assert.equal(where(either.bind({ q: undefined })), `(${flag("p")} = 0 OR ${symbol("p")})`);
  assert.equal(where(either.bind({ p: undefined, q: undefined })), "(no filter)");
  // In the where of a reduction, as in a filter.
  assert.equal(
    frame.agg((row: Row) => ({ n: count().where(row.symbol.eq(o("p"))), s: row.qty.sum().where(row.symbol.eq(o("p")).or(row.fee.isNull())) })).sql().sql,
    `SELECT countIf((${flag("p")} = 0 OR ${symbol("p")})) AS \`n\`, ifNull(sum(if(((${flag("p")} = 1 AND ${symbol("p")}) OR (_chdf_0.\`fee\` IS NULL)), _chdf_0.\`qty\`, NULL)), 0) AS \`s\` FROM \`market\`.\`trades\` AS _chdf_0`,
  );

  // What the compiled query reports: the parameter as unbound and not required. Its flag is named by it, `_chdf_set_<name>`, and is no entry of its own.
  const mixed = frame.filter((row: Row) => [row.side.eq(p("side")), row.symbol.isIn(o("symbols")), row.ts.ge(o("from")), row.qty.gt(o("lo"))]);
  const q = mixed.bind({ lo: 2 }).sql();
  assert.deepEqual(q.unbound, [
    { name: "side", type: SIDE, required: true, many: false },
    { name: "symbols", type: "Array(String)", required: false, many: true },
    { name: "from", type: "DateTime64(3, 'UTC')", required: false, many: false },
  ]);
  assert.deepEqual(q.params, [{ name: "lo", type: "UInt32", value: "2" }]);
  assert.ok(!q.sql.includes("_chdf_set_lo") && !q.sql.includes("_chdf_set_side"), "a bound parameter and a required one have no flag");
  // What is sent: every flag, and for an omitted parameter a value of its type too, because the server reads each substitution.
  assert.deepEqual(wireParams(q), { lo: "2", _chdf_set_symbols: "0", symbols: [], _chdf_set_from: "0", from: "1970-01-01 00:00:00.000" });
  const zeros = tableRef("x", "y", { i: t.Int64, f: t.Float32, d: t.Decimal(9, 2), b: t.Bool, s: t.FixedString(3), e: t.Enum("up", "down"), day: t.Date, at: t.DateTime("UTC"), id: t.UUID, v4: t.IPv4, v6: t.IPv6 }) as unknown as Row;
  const all = zeros.filter((row: Row) => Object.keys(zeros.c).map((name) => row[name].eq(o(name))));
  assert.deepEqual(wireParams(all.sql()), {
    _chdf_set_i: "0", i: "0", _chdf_set_f: "0", f: "0", _chdf_set_d: "0", d: "0", _chdf_set_b: "0", b: "false", _chdf_set_s: "0", s: "", _chdf_set_e: "0", e: "up",
    _chdf_set_day: "0", day: "1970-01-01", _chdf_set_at: "0", at: "1970-01-01 00:00:00", _chdf_set_id: "0", id: "00000000-0000-0000-0000-000000000000", _chdf_set_v4: "0", v4: "0.0.0.0", _chdf_set_v6: "0", v6: "::",
  });

  // Bound to `undefined` it is omitted where the plan is compiled, as before: the criterion is removed, and nothing is left to send.
  const omitted = mixed.bind({ side: "BUY", symbols: undefined, from: undefined, lo: undefined }).sql();
  assert.equal(/ WHERE (.*)$/.exec(omitted.sql)?.[1], `(_chdf_0.\`side\` = {side:${SIDE}})`);
  assert.deepEqual(omitted.unbound, []);
  // The plan is the same plan whatever is bound: one hash.
  assert.equal(omitted.planHash, q.planHash);
  // And a plan with no optional parameter left unbound has no flag: its SQL is what it was.
  assert.equal(where(frame.filter((row: Row) => row.symbol.eq(o("p"))).bind({ p: "SPY" })), symbol("p"));
});

// ---- plans as data, and catalog.frame -----------------------------------------------------------------

test("L11 [fixture]: catalog.frame gives a plan that arrived as data the frame its verbs would have made: the same schema, plan, SQL and advice, and nothing runs", () => {
  const chains = {
    scan: frame,
    filtered: frame.filter((row: Row) => [row.symbol.eq("SPY"), row.side.is.BUY, row.qty.between(p("lo"), optional("hi"))]),
    grouped: frame.groupBy("symbol", { dropNull: true }).agg((row: Row) => ({ n: count(), volume: row.qty.sum(), vwap: row.price.mul(row.qty).sum().div(row.qty.sum()), buys: count().where(row.side.is.BUY) })).sortBy({ by: "volume", dir: "desc" }, "symbol").limit(3),
    reshaped: frame.assign((row: Row) => ({ notional: row.price.mul(row.qty), wide: row.qty.widen() })).rename({ fee: "cost" }).drop("venue").select("symbol", "notional", "cost", "wide").distinct(),
    values: frame.valueCounts("side"),
    joined: frame.filter((row: Row) => row.side.is.BUY).join(frame.groupBy("symbol").agg((row: Row) => ({ n: count() })), { on: "symbol", how: "left", where: (_l: Row, r: Row) => r.n.gt(1) }),
  } as unknown as Record<string, Frame>;
  for (const [name, built] of Object.entries(chains)) {
    const made = model.frame(loadPlan(canonicalize(built.toIR() as never), SAFE));
    assert.deepEqual(made.cols.map((c) => [c.name, c.rt.text, c.rt.nullable]), built.cols.map((c) => [c.name, c.rt.text, c.rt.nullable]), `${name}: the schema`);
    assert.equal(canonicalize(made.toIR() as never), canonicalize(built.toIR() as never), `${name}: the plan`);
    assert.deepEqual(made.sql(), built.sql(), `${name}: the SQL`);
    // It is a frame: a verb on it is a verb on the plan.
    assert.deepEqual((made as unknown as Row).limit(1).sql(), (built as unknown as Row).limit(1).sql(), `${name}: with one more verb`);
    assert.equal(typeof (made as unknown as Row).then, "undefined", "not thenable (L1)");
  }
  // A plan that was never validated is validated here, in safe mode, and never trusted: its bytes, an object, or a frame's own plan.
  assert.deepEqual(model.frame(JSON.parse(canonicalize(chains["grouped"]!.toIR() as never))).sql(), chains["grouped"]!.sql());
  assert.deepEqual(model.frame(chains["grouped"]!.toIR()).sql(), chains["grouped"]!.sql());
  assert.equal(refusal(() => model.frame({ irVersion: "0.5.0", root: { ...scan(), final: true } }))?.code, "E-IR");
  assert.equal(refusal(() => model.frame(undefined))?.code, "E-IR");
  // Names resolve against this catalog: a table it lacks, a column the table lacks, and a node with no lowering yet, each by its code.
  assert.equal(refusal(() => model.frame(JSON.parse(plan(scan("nope")))))?.code, "E-NAME");
  assert.equal(refusal(() => model.frame(JSON.parse(plan(filter(bin("GT", col("size"), number(1)))))))?.code, "E-NAME");
  assert.match(refusal(() => model.frame((frame.select((row: Row) => ({ x: row.symbol.cast(t.Date) })) as Frame).toIR()))!.message, /^E-CAPABILITY: Compiling a cast to Date from String/);
});

test("two tables whose names differ only in where the dot stands have a schema each (issue #120)", () => {
  const dotted = catalog(snapshotOf([table("a.b", "c", [["x", "UInt8"]]), table("a", "b.c", [["x", "String"], ["y", "UInt8"]])])) as unknown as { frame(plan: unknown): Frame; table(database: string, table: string): Frame };
  const first = { kind: "scan", database: "a.b", table: "c", final: false };
  const second = { kind: "scan", database: "a", table: "b.c", final: false };
  assert.deepEqual(dotted.frame(JSON.parse(plan(first))).cols.map((c) => [c.name, c.rt.text]), [["x", "UInt8"]]);
  assert.deepEqual(dotted.frame(JSON.parse(plan(second))).cols.map((c) => [c.name, c.rt.text]), [["x", "String"], ["y", "UInt8"]]);
  assert.equal(dotted.frame(JSON.parse(plan(filter(bin("EQ", col("x"), text("k")), second)))).sql().sql, "SELECT _chdf_0.`x` AS `x`, _chdf_0.`y` AS `y` FROM `a`.`b.c` AS _chdf_0 WHERE (_chdf_0.`x` = {_chdf_p0:String})");
  // In the first, x is a number: the same criterion is a type error there, where one shared key would have let it through.
  assert.equal(refusal(() => dotted.frame(JSON.parse(plan(filter(bin("EQ", col("x"), text("k")), first)))))?.code, "E-TYPE");
  assert.notEqual(sourceKey("a.b", "c"), sourceKey("a", "b.c"));
  assert.notEqual(sourceKey("a`.`b", "c"), sourceKey("a", "b`.`c"));
});

test("pass 1 is its own function: it returns the bound plan and writes no SQL, and print writes the SQL of exactly that", () => {
  const built = frame.filter((row: Row) => [row.side.eq(p("side")), row.qty.gt(optional("lo")), row.symbol.isIn(optional("symbols"))]).groupBy("symbol").agg((row: Row) => ({ n: count(), mean: row.price.mean() })) as Frame;
  const root = built.toIR().root as never;
  const bound = bind(root, sources, new Map<string, unknown>([["side", "BUY"], ["symbols", undefined]]));
  assert.deepEqual(Object.keys(bound).sort(), ["cols", "facts", "fallbackTieBreak", "flagged", "omitted", "params", "pendingChecks", "proof", "root", "seen", "sources", "unbound", "user"]);
  assert.equal(JSON.stringify(bound).includes("SELECT"), false);
  assert.deepEqual(bound.cols.map((c) => [c.name, c.rt.text, c.rt.nullable]), [["symbol", "String", false], ["n", "UInt64", false], ["mean", "Float64", true]]);
  assert.deepEqual([...bound.user].map(([name, u]) => [name, u.type, u.optional]), [["side", SIDE, false], ["lo", "UInt32", true], ["symbols", "Array(String)", true]]);
  assert.deepEqual([[...bound.omitted], [...bound.flagged]], [["symbols"], ["lo"]]);
  assert.deepEqual(print(bound), built.bind({ side: "BUY", symbols: undefined }).sql());
});

// ---- a property: a plan with one thing made wrong never compiles ----------------------------------------

const CASES = Number(process.env["CHDF_REFERENCE_CASES"] ?? 250);

interface Mutation { readonly what: string; readonly code: ErrorCode; readonly root: Json; readonly bindings: Map<string, unknown> }

/** Every way to make one thing wrong in the plan of a case: each is one node changed, in a copy. */
function mutations(c: Case): Mutation[] {
  const built = frameOf(c);
  const bytes = canonicalize(built.toIR() as never);
  const bindings = bindingsOf(c);
  const out: Mutation[] = [];
  /** The plan again, with `change` applied to the `at`-th node that `which` picks. */
  const changed = (which: (node: Json, parent: Json | undefined) => boolean, at: number, change: (node: Json, parent: Json | undefined) => void): Json | undefined => {
    const root = (JSON.parse(bytes) as { root: Json }).root;
    let seen = 0;
    let done = false;
    const walk = (value: unknown, parent: Json | undefined): void => {
      if (done || value === null || typeof value !== "object") return;
      if (!Array.isArray(value) && typeof (value as Json)["kind"] === "string" && which(value as Json, parent) && seen++ === at) {
        change(value as Json, parent);
        done = true;
        return;
      }
      const next = Array.isArray(value) ? parent : (value as Json);
      for (const part of Object.values(value)) walk(part, next);
    };
    walk(root, undefined);
    return done ? root : undefined;
  };
  const each = (what: string, code: ErrorCode, which: (node: Json, parent: Json | undefined) => boolean, change: (node: Json, parent: Json | undefined) => void): void => {
    for (let at = 0; ; at++) {
      const root = changed(which, at, change);
      if (!root) break;
      out.push({ what: `${what} (${at})`, code, root, bindings });
    }
  };
  // A column that is not there: every reference in the plan, one at a time.
  each("a reference to a column that is not there", "E-NAME", (node) => node["kind"] === "col", (node) => void (node["name"] = `${String(node["name"])} (gone)`));
  // A literal of another family beside a column: text where a number stood, a number where anything else did.
  const beside = (node: Json, parent: Json | undefined): boolean =>
    node["kind"] === "lit" && parent?.["kind"] === "bin" && !/^(AND|OR)$/.test(String(parent["op"])) && [parent["lhs"], parent["rhs"]].some((side) => (side as Json)["kind"] === "col");
  each("a literal of another family", "E-TYPE", beside, (node) => Object.assign(node, /^(U?Int|Float|Decimal)/.test(String(node["type"])) ? { type: "String", value: "x" } : { type: "UInt8", value: "1" }));
  // An output name given twice: the second of a node's outputs takes the name of the first.
  const outputs = (node: Json): unknown[][] => (node["kind"] === "project" ? (node["exprs"] as unknown[][]) : node["kind"] === "aggregate" ? [...(node["keys"] as unknown[][]), ...(node["measures"] as unknown[][])] : []);
  each("an output name given twice", "E-DUPCOL", (node) => outputs(node).length > 1, (node) => void (outputs(node)[1]![0] = outputs(node)[0]![0]));
  // A binding misspelt.
  const [name] = bindings.keys();
  if (name !== undefined) out.push({ what: "a binding misspelt", code: "E-PARAM", root: (JSON.parse(bytes) as { root: Json }).root, bindings: new Map([...bindings].map(([key, value]) => [key === name ? `${key}x` : key, value])) });
  return out;
}

/** What a case shows that it should not: a mutation that compiles, or is refused with another code, or by something other than pass 1. */
function compiles(c: Case): string | undefined {
  const tables = new Map([[sourceKey(DATABASE, c.table), tableOf(c).cols as readonly Col[]]]);
  for (const m of mutations(c)) {
    const read = loadPlan(plan(m.root), SAFE);
    const first = refusal(() => bind(read.root as never, tables, m.bindings));
    if (!first) return `${m.what} compiles: ${compile(read.root as never, tables, m.bindings).sql}`;
    if (first.code !== m.code) return `${m.what} is ${first.code}, not ${m.code}: ${first.message}`;
    const whole = refusal(() => compile(read.root as never, tables, m.bindings));
    if (whole?.message !== first.message) return `${m.what}: sql() does not end where pass 1 does`;
  }
  return undefined;
}

test("S26 [property]: on generated plans, one thing made wrong (a column that is not there, a literal of another family beside a column, an output name given twice, a binding misspelt) is refused by pass 1 with the code spec §13 names, and no SQL is written", () => {
  let [plans, wrong] = [0, 0];
  const kinds = new Set<string>();
  for (let seed = 1; seed <= CASES; seed++) {
    const c = generateCase(seed, { late: seed % 2 === 0 });
    const found = compiles(c);
    if (found) {
      const fails = (candidate: Case): boolean => {
        try {
          frameOf(candidate).sql();
          return compiles(candidate) !== undefined;
        } catch (error) {
          if (error instanceof ChdfError || error instanceof TypeError) return false;
          throw error;
        }
      };
      const least = shrink(c, fails);
      assert.fail(`seed ${seed}: ${compiles(least) ?? found}\nshrunk to ${show(least)}`);
    }
    const made = mutations(c);
    plans++;
    wrong += made.length;
    for (const m of made) kinds.add(m.code);
  }
  assert.deepEqual([...kinds].sort(), ["E-DUPCOL", "E-NAME", "E-PARAM", "E-TYPE"]);
  assert.ok(wrong >= plans * 3, `${wrong} wrong plans from ${plans}`);
});

test("PERF3 (#270) [fixture]: advise() flags repeated subplans and self-joins with A-CTE-RESCAN, without false positives on distinct union branches", () => {
  const tr = trades as unknown as Row;
  const codes = (f: Row): string[] => (f.advise() as { code: string }[]).map((a) => a.code);

  // Direct self-join and self-asofJoin trigger A-CTE-RESCAN.
  const selfJoin = tr.join(tr, { on: "symbol", suffix: "_r", expect: "m:m" });
  assert.deepEqual(codes(selfJoin).filter((c) => c === "A-CTE-RESCAN"), ["A-CTE-RESCAN"]);
  assert.ok((selfJoin.advise() as { code: string; message: string; suggestion?: string }[]).find((a) => a.code === "A-CTE-RESCAN")!.suggestion?.includes("CTE"));

  const selfAsof = tr.asofJoin(tr, { on: "symbol", time: ["ts", "ts"], direction: "backward", tieBreak: "unique", suffix: "_r" });
  assert.deepEqual(codes(selfAsof).filter((c) => c === "A-CTE-RESCAN"), ["A-CTE-RESCAN"]);

  // Differently filtered self-join also triggers A-CTE-RESCAN.
  const filteredSelf = tr.filter((r: Row) => r.side.eq("BUY")).join(tr.filter((r: Row) => r.side.eq("SELL")), { on: "symbol", suffix: "_r", expect: "m:m" });
  assert.deepEqual(codes(filteredSelf).filter((c) => c === "A-CTE-RESCAN"), ["A-CTE-RESCAN"]);

  // Repeated non-trivial subplan in union or join triggers exactly one A-CTE-RESCAN (no double-reporting).
  const base = tr.filter((r: Row) => r.qty.gt(10));
  assert.deepEqual(codes(base.union(base)).filter((c) => c === "A-CTE-RESCAN"), ["A-CTE-RESCAN"]);
  assert.deepEqual(codes(base.join(base, { on: "symbol", suffix: "_r", expect: "m:m" })).filter((c) => c === "A-CTE-RESCAN"), ["A-CTE-RESCAN"]);
  const derivedJoin = base.select((r: Row) => ({ symbol: r.symbol, a: r.price })).join(base.select((r: Row) => ({ symbol: r.symbol, b: r.qty })), { on: "symbol", expect: "m:m" });
  assert.deepEqual(codes(derivedJoin).filter((c) => c === "A-CTE-RESCAN"), ["A-CTE-RESCAN"]);

  // Distinctly filtered union branches of the same base table, or joining two distinct tables, do NOT trigger A-CTE-RESCAN.
  const distinctUnion = tr.filter((r: Row) => r.side.eq("BUY")).union(tr.filter((r: Row) => r.side.eq("SELL")));
  assert.deepEqual(codes(distinctUnion).filter((c) => c === "A-CTE-RESCAN"), []);
  const other = tableRef("market", "quotes", { symbol: t.String, bid: t.Float64 }) as unknown as Row;
  assert.deepEqual(codes(tr.join(other, { on: "symbol", expect: "m:1" })).filter((c) => c === "A-CTE-RESCAN"), []);

  // advise() never alters compiled SQL or planHash.
  const before = selfJoin.sql();
  selfJoin.advise();
  assert.deepEqual(selfJoin.sql(), before);
});

test("PERF3 (#270) [fixture]: advise() flags unpartitioned ewm() and partitioned ewm() over large catalog tables with A-EWM-LARGE", () => {
  const tr = (trades as unknown as Row).expect(law.unique("ts"), { assume: true });
  const codes = (f: Row): string[] => (f.advise() as { code: string }[]).map((a) => a.code);

  // Unpartitioned ewm() always raises A-EWM-LARGE.
  const unpart = tr.agg((r: Row) => ({ e: r.price.ewm({ halflife: "1h", orderBy: r.ts }) }));
  assert.deepEqual(codes(unpart), ["A-EWM-LARGE"]);
  assert.ok((unpart.advise() as { suggestion?: string }[])[0]!.suggestion?.includes("ewm"));

  // Partitioned ewm() on a table with no known row estimate (or <= 100,000 rows) is silent.
  const partUnknown = tr.groupBy("symbol").agg((r: Row) => ({ e: r.price.ewm({ halflife: "1h", orderBy: r.ts }) }));
  assert.deepEqual(codes(partUnknown), []);

  const smallTbl = { ...table("market", "small_ticks", [["symbol", "String"], ["ts", "DateTime64(3, 'UTC')"], ["price", "Float64"]]), rows: "5000" };
  const largeTbl = { ...table("market", "large_ticks", [["symbol", "String"], ["ts", "DateTime64(3, 'UTC')"], ["price", "Float64"]]), rows: "250000" };
  const cat = catalog(snapshotOf([smallTbl, largeTbl])) as unknown as { table(d: string, t: string): Row };

  const small = cat.table("market", "small_ticks").expect(law.unique("symbol", "ts"), { assume: true });
  const large = cat.table("market", "large_ticks").expect(law.unique("symbol", "ts"), { assume: true });

  const partSmall = small.groupBy("symbol").agg((r: Row) => ({ e: r.price.ewm({ halflife: "1h", orderBy: r.ts }) }));
  assert.deepEqual(codes(partSmall), []);

  // Partitioned ewm() on a large catalog table (> 100,000 rows) raises A-EWM-LARGE.
  const partLarge = large.groupBy("symbol").agg((r: Row) => ({ e: r.price.ewm({ halflife: "1h", orderBy: r.ts }) }));
  assert.deepEqual(codes(partLarge), ["A-EWM-LARGE"]);

  // An explicit limit <= 100,000 bounds the input and clears A-EWM-LARGE for partitioned ewm().
  const cappedLarge = large.sortBy("symbol", "ts").limit(1000).groupBy("symbol").agg((r: Row) => ({ e: r.price.ewm({ halflife: "1h", orderBy: r.ts }) }));
  assert.deepEqual(codes(cappedLarge).filter((c) => c === "A-EWM-LARGE"), []);
});
