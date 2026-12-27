// Pass 1 of the compiler: binding and type checking (issue #28; spec §10, §13; S23, S25, S26).
//
//   - Plan-compile negative suite: every plan error in spec §13 for implemented
//     features, verified with its exact error code both through builders and
//     from deserialized plan IR. Pass 1 rejects them before SQL generation.
//   - S25 and S26 cases: untyped parameters, misspelled bindings, and unbound
//     optional parameters compiled behind presence flags.
//   - catalog.frame: binding plans against a catalog snapshot.
//   - Property test: single-defect mutations on generated plans never compile.
//
// Presence-flag SQL semantics are verified against ClickHouse in test/engine.test.ts.

import assert from "node:assert/strict";
import { test } from "node:test";
import { bind, compile } from "../src/bind.ts";
import { ChdfError, ago, canonicalize, catalog, count, expr, law, lit, loadPlan, param, t, tableRef, when, wireParams, type ErrorCode, type Plan } from "../src/index.ts";
import { print, sourceKey, type Col } from "../src/sql.ts";
import { trades } from "./fixture.ts";
import { DATABASE, bindingsOf, frameOf, generateCase, show, shrink, tableOf, type Case } from "./generate.ts";
import { snapshotOf, table } from "./snapshots.ts";

type Row = Record<string, any>;
type Json = Record<string, unknown>;
interface Frame { sql(): { sql: string; params: unknown[]; unbound: unknown[]; planHash: string }; bind(values: Record<string, unknown>): Frame; toIR(): Plan; advise(): unknown[]; cols: readonly Col[]; c: Row }

const SIDE = "Enum8('BUY' = 1, 'SELL' = 2)";
/** Incompatible integer widths and a Decimal column, absent from trades. */
const ints = tableRef("market", "ints", { u: t.UInt64, i: t.Int8, d: t.Decimal(18, 4) });
/** Receivers for built-ins and mod (decision 0037), checked through builders until lowered. */
const shapes = (tableRef("market", "shapes", { s: t.String, a: t.Array(t.UInt8), d: t.Date, at: t.DateTime(), f: t.Float64, n: t.UInt32 }) as unknown as Frame).c;
/** Type combinations from issue #110: Decimal vs Float, Date vs DateTime, ordered UUID/IPv4. */
const mixed = tableRef("market", "mixed", { d: t.Decimal(18, 4), f: t.Float64, day: t.Date, at: t.DateTime("UTC"), id: t.UUID, ip: t.IPv4, ad: t.Array(t.Decimal(18, 4)), af: t.Array(t.Float64), aday: t.Array(t.Date), aat: t.Array(t.DateTime("UTC")), ai: t.Array(t.Int32), n: t.Int32 });
const MIXED: [string, string][] = [["d", "Decimal(18, 4)"], ["f", "Float64"], ["day", "Date"], ["at", "DateTime('UTC')"], ["id", "UUID"], ["ip", "IPv4"], ["ad", "Array(Decimal(18, 4))"], ["af", "Array(Float64)"], ["aday", "Array(Date)"], ["aat", "Array(DateTime('UTC'))"], ["ai", "Array(Int32)"], ["n", "Int32"]];
const colsOf = (frame: unknown): readonly Col[] => (frame as Frame).cols;
const sources = new Map([[sourceKey("market", "trades"), colsOf(trades)], [sourceKey("market", "ints"), colsOf(ints)], [sourceKey("market", "mixed"), colsOf(mixed)]]);
/** The same three tables loaded from a catalog snapshot. */
const model = catalog(
  snapshotOf([
    table("market", "trades", [["symbol", "LowCardinality(String)"], ["side", SIDE], ["ts", "DateTime64(3, 'UTC')"], ["price", "Float64"], ["qty", "UInt32"], ["fee", "Nullable(Float64)"], ["venue", "Nullable(String)"]]),
    table("market", "ints", [["u", "UInt64"], ["i", "Int8"], ["d", "Decimal(18, 4)"]]),
    table("market", "mixed", MIXED),
  ]),
) as unknown as { frame(plan: unknown): Frame; table(database: string, table: string): Frame };

// ---- raw IR helpers for cases that builders reject at construction time ------------------------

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
/** Returns an aggregate node with every measure marked distinct. */
const distinctly = (root: unknown): Json => {
  const node = root as { measures: [string, object][] };
  return { ...node, measures: node.measures.map(([name, m]) => [name, { ...m, distinct: true }]) } as unknown as Json;
};
const plan = (root: unknown): string => JSON.stringify({ irVersion: "0.5.0", root });
const SAFE = { mode: "safe" } as const;

/** Runs a callback and returns its ChdfError, or undefined if it succeeds. Non-ChdfError throws fail the test. */
function refusal(run: () => unknown): ChdfError | undefined {
  try {
    run();
  } catch (error) {
    assert.ok(error instanceof ChdfError, `expected ChdfError, got: ${String(error)}`);
    return error;
  }
  return undefined;
}

// ---- negative suite ----------------------------------------------------------------------------

interface Negative {
  readonly what: string;
  /** Expected error code from spec §13. */
  readonly code: ErrorCode;
  /** Pattern required in the error message when spec §13 requires specific details. */
  readonly says?: RegExp;
  /** Builder expression that throws or returns a frame whose sql() throws. Omitted when unexpressible via builders. */
  readonly built?: () => unknown;
  /** Raw IR root to pass through loadPlan and pass 1. Omitted when unexpressible as IR. */
  readonly loaded?: unknown;
  readonly bindings?: Record<string, unknown>;
  /**
   * True when loadPlan rejects the raw IR directly with E-IR before pass 1 runs
   * (identifier, literal, or count grammar violations).
   */
  readonly atLoad?: true;
}

const stray = tableRef("market", "trades", { symbl: t.String, zzz: t.UInt32 });
const r = (trades as unknown as Frame).c;
/** Trades with an assumed uniqueness law on ts so ordering by ts is total (§8.4). */
const sequenced = (trades as unknown as Row).expect(law.unique("ts"), { assume: true }) as Row;
const frame = trades as unknown as Row;
const n = (ints as unknown as Frame).c;
const m = (mixed as unknown as Frame).c;
const mixedFrame = mixed as unknown as Row;
const p = (name: string): unknown => param(name);
const optional = (name: string, type?: unknown): unknown => (param.optional as (name: string, type?: unknown) => unknown)(name, type);
const sideIs = (name: string): Json => filter(bin("EQ", col("side"), par(name)));

const NEGATIVE: readonly Negative[] = [
  // E-NAME: unknown columns (with closest-name suggestions), unknown tables, and reserved _chdf_ prefix (§10).
  { what: "unknown column in filter", code: "E-NAME", says: /"symbl".*Did you mean "symbol"\?/, built: () => frame.filter((stray as unknown as Frame).c.symbl.eq("x")), loaded: filter(bin("EQ", col("symbl"), text("x"))) },
  { what: "unknown column in select", code: "E-NAME", says: /Did you mean "symbol"\?/, built: () => frame.select("symbl"), loaded: project("select", [["symbl", col("symbl")]]) },
  { what: "unknown column in assign", code: "E-NAME", built: () => frame.assign(() => ({ x: (stray as unknown as Frame).c.zzz.add(1) })), loaded: project("assign", [["x", bin("ADD", col("zzz"), number(1))]]) },
  { what: "unknown column in drop (issue #96)", code: "E-NAME", says: /Did you mean "symbol"\?/, built: () => frame.drop("symbl"), loaded: { kind: "drop", source: scan(), names: ["symbl"] } },
  { what: "unknown column in rename (issue #96)", code: "E-NAME", says: /Did you mean "symbol"\?/, built: () => frame.rename({ symbl: "s" }), loaded: { kind: "rename", source: scan(), pairs: [["symbl", "s"]] } },
  { what: "unknown column in sortBy", code: "E-NAME", built: () => frame.sortBy("symbl"), loaded: sort(col("symbl")) },
  { what: "unknown column in groupBy", code: "E-NAME", built: () => frame.groupBy("symbl"), loaded: aggregate([["symbl", col("symbl")]], [["n", rows]]) },
  { what: "unknown column in measure", code: "E-NAME", built: () => frame.agg(() => ({ s: (stray as unknown as Frame).c.zzz.sum() })), loaded: aggregate([], [["s", reduce("sum", [col("zzz")])]]) },
  { what: "unknown column in aggregation where", code: "E-NAME", built: () => frame.agg(() => ({ s: count().where((stray as unknown as Frame).c.zzz.gt(1)) })), loaded: aggregate([], [["s", reduce("count", [], bin("GT", col("zzz"), number(1)))]]) },
  { what: "column dropped by an earlier verb", code: "E-NAME", built: () => frame.drop("qty").filter(r.qty.gt(1)), loaded: filter(bin("GT", col("qty"), number(1)), { kind: "drop", source: scan(), names: ["qty"] }) },
  { what: "column excluded by an earlier select", code: "E-NAME", built: () => frame.select("symbol").sortBy(r.qty), loaded: sort(col("qty"), project("select", [["symbol", col("symbol")]])) },
  { what: "old column name referenced after rename", code: "E-NAME", built: () => frame.rename({ qty: "size" }).filter(r.qty.gt(1)), loaded: filter(bin("GT", col("qty"), number(1)), { kind: "rename", source: scan(), pairs: [["qty", "size"]] }) },
  { what: "table missing from catalog", code: "E-NAME", built: () => model.table("market", "nope"), loaded: scan("nope") },
  { what: "assign alias using reserved _chdf_ prefix", code: "E-NAME", built: () => frame.assign((row: Row) => ({ _chdf_x: row.qty })), loaded: project("assign", [["_chdf_x", col("qty")]]), atLoad: true },
  { what: "rename target using reserved _chdf_ prefix", code: "E-NAME", built: () => frame.rename({ qty: "_chdf_q" }), loaded: { kind: "rename", source: scan(), pairs: [["qty", "_chdf_q"]] }, atLoad: true },
  { what: "measure alias using reserved _chdf_ prefix", code: "E-NAME", built: () => frame.agg(() => ({ _chdf_n: count() })), loaded: aggregate([], [["_chdf_n", rows]]), atLoad: true },
  { what: "parameter name using reserved _chdf_ prefix", code: "E-NAME", built: () => param("_chdf_set_side"), loaded: sideIs("_chdf_set_side"), atLoad: true },
  { what: "table name using reserved _chdf_ prefix", code: "E-NAME", built: () => tableRef("market", "_chdf_t", { x: t.UInt8 }), loaded: scan("_chdf_t"), atLoad: true },

  // E-DUPCOL: duplicate output column names.
  { what: "duplicate column in select", code: "E-DUPCOL", says: /duplicate (output )?column.*"qty"/i, built: () => frame.select("qty", "qty"), loaded: project("select", [["qty", col("qty")], ["qty", col("price")]]) },
  { what: "duplicate column in assign", code: "E-DUPCOL", loaded: project("assign", [["x", col("qty")], ["x", col("price")]]) },
  { what: "assign replacing the same column twice", code: "E-DUPCOL", loaded: project("assign", [["qty", col("qty")], ["qty", col("price")]]) },
  { what: "rename colliding with an existing column", code: "E-DUPCOL", built: () => frame.rename({ qty: "price" }), loaded: { kind: "rename", source: scan(), pairs: [["qty", "price"]] } },
  { what: "rename mapping two columns to the same name", code: "E-DUPCOL", built: () => frame.rename({ qty: "x", price: "x" }), loaded: { kind: "rename", source: scan(), pairs: [["qty", "x"], ["price", "x"]] } },
  { what: "rename listing the same source column twice", code: "E-DUPCOL", loaded: { kind: "rename", source: scan(), pairs: [["qty", "a"], ["qty", "b"]] } },
  { what: "measure sharing a name with a group key", code: "E-DUPCOL", built: () => frame.groupBy("symbol").agg((row: Row) => ({ symbol: row.qty.sum() })), loaded: aggregate([["symbol", col("symbol")]], [["symbol", reduce("sum", [col("qty")])]]) },
  { what: "duplicate group keys", code: "E-DUPCOL", built: () => frame.groupBy(["symbol", "symbol"]), loaded: aggregate([["symbol", col("symbol")], ["symbol", col("side")]], [["n", rows]]) },
  { what: "duplicate measure names", code: "E-DUPCOL", loaded: aggregate([], [["n", rows], ["n", reduce("sum", [col("qty")])]]) },

  // E-TYPE: type mismatches and S23/S15 literal checks during JS-to-literal conversion.
  { what: "S23: fractional literal compared to integer column", code: "E-TYPE", built: () => r.qty.gt(1.5), loaded: filter(bin("GT", col("qty"), text("1.5", "UInt32"))), atLoad: true },
  { what: "S23: literal below integer column range", code: "E-TYPE", built: () => r.qty.gt(-1), loaded: filter(bin("GT", col("qty"), text("-1", "UInt32"))), atLoad: true },
  { what: "S23: literal above integer column range", code: "E-TYPE", built: () => r.qty.gt(2 ** 40), loaded: filter(bin("GT", col("qty"), text(String(2 ** 40), "UInt32"))), atLoad: true },
  { what: "S23: imprecise JS number above 2^53 for UInt64", code: "E-TYPE", built: () => n.u.eq(2 ** 60), loaded: filter(bin("EQ", col("u"), text("1.152921504606847e+18", "UInt64")), scan("ints")), atLoad: true },
  { what: "S23: fractional JS number compared to Decimal column", code: "E-TYPE", built: () => n.d.eq(0.5), loaded: filter(bin("EQ", col("d"), text("0.5", "Decimal(18, 4)")), scan("ints")), atLoad: true },
  { what: "S23: fractional literal in isIn list for integer column", code: "E-TYPE", built: () => r.qty.isIn([1, 2.5]), loaded: filter(isIn(col("qty"), number(1), text("2.5", "UInt32"))), atLoad: true },
  { what: "§5.1: 1-based str.slice starting at 0", code: "E-TYPE", says: /must be >= 1/, built: () => shapes.s.str.slice(0) },
  { what: "§5.1: bytes.slice with negative length", code: "E-TYPE", built: () => shapes.s.bytes.slice(1, -1) },
  { what: "S23: arr.contains value out of element range", code: "E-TYPE", built: () => shapes.a.arr.contains(256) },
  { what: "S14: integer mod with mismatched integer divisor type", code: "E-TYPE", says: /requires a divisor of the same type/, built: () => n.u.mod(n.i) },
  { what: "S14: integer floordiv with float divisor", code: "E-TYPE", built: () => n.i.floordiv(shapes.f) },
  { what: "§5.1: dt.hour() on a Date column", code: "E-TYPE", built: () => (shapes.d.dt as unknown as { hour(): unknown }).hour() },
  { what: "§5.1: tz option passed to dt.year() on a Date column", code: "E-TYPE", built: () => (shapes.d.dt as unknown as { year(options: object): unknown }).year({ tz: "UTC" }) },
  { what: "S15: dt.year() on timezone-less DateTime without tz", code: "E-TYPE", built: () => shapes.at.dt.year() },
  { what: "§5.1: adding hours to a Date column", code: "E-TYPE", built: () => shapes.d.plus("1h") },
  { what: "S15: adding calendar month to timezone-less DateTime", code: "E-TYPE", built: () => shapes.at.plus("1mo") },
  { what: "S17: time rolling window over non-time column", code: "E-TYPE", says: /time column/, built: () => shapes.n.sum().roll({ window: "1h", on: shapes.s }) },
  { what: "S17: time rolling window over computed expression", code: "E-TYPE", says: /single date or time column for 'on', not an arbitrary expression/, built: () => shapes.n.sum().roll({ window: "1h", on: shapes.at.plus("1s") }) },
  { what: "S15: timestamp literal missing timezone designator", code: "E-TYPE", built: () => r.ts.gt("2026-10-05 14:30:00"), loaded: filter(bin("GT", col("ts"), text("2026-10-05 14:30:00", "DateTime64(3, 'UTC')"))), atLoad: true },
  { what: "S23: fractional value bound to integer parameter", code: "E-TYPE", built: () => frame.filter((row: Row) => row.qty.gt(p("q"))).bind({ q: 1.5 }), loaded: filter(bin("GT", col("qty"), par("q"))), bindings: { q: 1.5 } },
  { what: "string bound to integer parameter", code: "E-TYPE", built: () => frame.filter((row: Row) => row.qty.gt(p("q"))).bind({ q: "many" }), loaded: filter(bin("GT", col("qty"), par("q"))), bindings: { q: "many" } },
  { what: "S26: null bound to optional parameter", code: "E-TYPE", says: /isNull\(\)/, built: () => frame.filter((row: Row) => row.side.eq(optional("side"))).bind({ side: null }), loaded: sideIs("side"), bindings: { side: null } },
  { what: "scalar value bound to list parameter", code: "E-TYPE", built: () => frame.filter((row: Row) => row.symbol.isIn(p("s"))).bind({ s: "SPY" }), loaded: filter(isIn(col("symbol"), par("s", { many: true }))), bindings: { s: "SPY" } },
  { what: "array bound to scalar parameter", code: "E-TYPE", built: () => frame.filter((row: Row) => row.symbol.eq(p("s"))).bind({ s: ["SPY"] }), loaded: filter(bin("EQ", col("symbol"), par("s"))), bindings: { s: ["SPY"] } },
  { what: "S25: untyped parameter used with two incompatible column types", code: "E-TYPE", built: () => frame.filter((row: Row) => [row.side.eq(p("x")), row.qty.gt(p("x"))]), loaded: { kind: "filter", source: scan(), predicates: [bin("EQ", col("side"), par("x")), bin("GT", col("qty"), par("x"))] } },
  { what: "String column compared to integer column", code: "E-TYPE", built: () => r.symbol.eq(r.qty), loaded: filter(bin("EQ", col("symbol"), col("qty"))) },
  { what: "String column compared to integer literal", code: "E-TYPE", built: () => r.symbol.eq(lit(1, t.UInt8)), loaded: filter(bin("EQ", col("symbol"), number(1, "UInt8"))) },
  { what: "timestamp column compared to String literal", code: "E-TYPE", built: () => r.ts.ge(lit("2026", t.String)), loaded: filter(bin("GTE", col("ts"), text("2026"))) },
  { what: "ordered comparison on Enum column", code: "E-TYPE", built: () => r.side.lt("BUY"), loaded: filter(bin("LT", col("side"), text("BUY", SIDE))) },
  { what: "ordered comparison between Enum and untyped parameter", code: "E-TYPE", built: () => r.side.gt(p("s")), loaded: filter(bin("GT", col("side"), par("s"))) },
  { what: "ordered comparison with untyped parameter on left of Enum", code: "E-TYPE", loaded: filter(bin("LT", par("s"), col("side"))) },
  { what: "addition on String column", code: "E-TYPE", built: () => r.symbol.add(r.qty), loaded: project("assign", [["x", bin("ADD", col("symbol"), col("qty"))]]) },
  { what: "division by String column", code: "E-TYPE", built: () => r.qty.div(r.symbol), loaded: project("assign", [["x", bin("DIV", col("qty"), col("symbol"))]]) },
  // S27, S2: comparisons rejected following issue #110 (decision 0036).
  { what: "S27: NaN literal in equality comparison", code: "E-TYPE", says: /isNaN\(\)/, built: () => r.price.eq(NaN), loaded: filter(bin("EQ", col("price"), text("NaN", "Float64"))) },
  { what: "S27: NaN literal on left of comparison", code: "E-TYPE", says: /isNaN\(\)/, built: () => (lit(NaN, t.Float64) as unknown as Row).lt(r.price), loaded: filter(bin("LT", text("NaN", "Float64"), col("price"))) },
  { what: "S27: NaN literal as between bound", code: "E-TYPE", built: () => r.fee.between(0, NaN), loaded: filter(bin("AND", bin("GTE", col("fee"), number(0, "Float64")), bin("LTE", col("fee"), text("NaN", "Float64")))) },
  { what: "S27: NaN literal in isIn list", code: "E-TYPE", says: /isNaN\(\)/, built: () => r.price.isIn([1, NaN]), loaded: filter(isIn(col("price"), number(1, "Float64"), text("NaN", "Float64"))) },
  { what: "S27: NaN literal in aggregation where", code: "E-TYPE", built: () => count().where(r.price.ge(NaN)), loaded: aggregate([], [["n", reduce("count", [], bin("GTE", col("price"), text("NaN", "Float64")))]]) },
  { what: "S27: NaN bound to untyped parameter in comparison", code: "E-TYPE", says: /isNaN\(\)/, built: () => frame.filter((row: Row) => row.price.gt(p("x"))).bind({ x: NaN }), loaded: filter(bin("GT", col("price"), par("x"))), bindings: { x: NaN } },
  { what: "S27: NaN bound to typed Float64 parameter in comparison", code: "E-TYPE", built: () => frame.filter((row: Row) => row.price.ne(param("x", t.Float64))).bind({ x: NaN }), loaded: filter(bin("NEQ", col("price"), par("x", { type: "Float64" }))), bindings: { x: NaN } },
  { what: "S27: NaN bound inside isIn array parameter", code: "E-TYPE", says: /isNaN\(\)/, built: () => frame.filter((row: Row) => row.fee.isIn(p("xs"))).bind({ xs: [0.5, NaN] }), loaded: filter(isIn(col("fee"), par("xs", { many: true }))), bindings: { xs: [0.5, NaN] } },
  { what: "S27: Decimal compared to Float64", code: "E-TYPE", says: /cast/, built: () => m.d.eq(m.f), loaded: filter(bin("EQ", col("d"), col("f")), scan("mixed")) },
  { what: "S27: Float64 ordered against Decimal", code: "E-TYPE", built: () => m.f.lt(m.d), loaded: filter(bin("LT", col("f"), col("d")), scan("mixed")) },
  { what: "S27: Float64 literal compared to Decimal column", code: "E-TYPE", built: () => m.d.ge(lit(1.5, t.Float64)), loaded: filter(bin("GTE", col("d"), text("1.5", "Float64")), scan("mixed")) },
  { what: "S27: Date compared to DateTime", code: "E-TYPE", says: /zone/, built: () => m.day.eq(m.at), loaded: filter(bin("EQ", col("day"), col("at")), scan("mixed")) },
  { what: "S27: DateTime ordered against Date", code: "E-TYPE", built: () => m.at.ge(m.day), loaded: filter(bin("GTE", col("at"), col("day")), scan("mixed")) },
  { what: "S27: relative time compared to Date", code: "E-TYPE", built: () => m.day.inRange(ago("7d"), "2026-10-05") },
  { what: "S2: ordered comparison on UUID", code: "E-TYPE", built: () => m.id.lt("61f0c404-5cb3-11e7-907b-a6006ad3dba0"), loaded: filter(bin("LT", col("id"), text("61f0c404-5cb3-11e7-907b-a6006ad3dba0", "UUID")), scan("mixed")) },
  { what: "S2: ordered comparison on IPv4", code: "E-TYPE", built: () => m.ip.between("10.0.0.1", "10.0.0.9"), loaded: filter(bin("AND", bin("GTE", col("ip"), text("10.0.0.1", "IPv4")), bin("LTE", col("ip"), text("10.0.0.9", "IPv4"))), scan("mixed")) },
  { what: "S2: min() on Enum column", code: "E-TYPE", built: () => r.side.min(), loaded: aggregate([], [["s", reduce("min", [col("side")])]]) },
  { what: "S2: max() on UUID column", code: "E-TYPE", built: () => mixedFrame.agg((row: Row) => ({ s: row.id.max() })), loaded: aggregate([], [["s", reduce("max", [col("id")])]], scan("mixed")) },
  { what: "S2: min() on IPv4 column", code: "E-TYPE", loaded: aggregate([], [["s", reduce("min", [col("ip")])]], scan("mixed")) },
  // Enum has no ordering on either side (decision 0036): ClickHouse compares strings lexicographically with columns but numerically with parameters.
  { what: "S2: String ordered against Enum", code: "E-TYPE", says: /Enum values are not ordered/, built: () => r.symbol.lt(r.side), loaded: filter(bin("LT", col("symbol"), col("side"))) },
  { what: "S2: String literal ordered against Enum", code: "E-TYPE", built: () => (lit("BUY", t.String) as unknown as Row).ge(r.side), loaded: filter(bin("GTE", text("BUY"), col("side"))) },
  { what: "S2: String between two Enum values", code: "E-TYPE", built: () => r.symbol.between(r.side, r.side), loaded: filter(bin("AND", bin("GTE", col("symbol"), col("side")), bin("LTE", col("symbol"), col("side")))) },
  // Arrays are comparable only when their element types are comparable.
  { what: "S27: Array(Decimal) compared to Array(Float64)", code: "E-TYPE", says: /\(S27\).*cast/, built: () => m.ad.eq(m.af), loaded: filter(bin("EQ", col("ad"), col("af")), scan("mixed")) },
  { what: "S27: Array(Date) compared to Array(DateTime)", code: "E-TYPE", says: /zone/, built: () => m.aday.ne(m.aat), loaded: filter(bin("NEQ", col("aday"), col("aat")), scan("mixed")) },
  // Checked through builders because join keys are validated at construction time.
  { what: "S27: Date paired with DateTime in asofJoin", code: "E-TYPE", built: () => mixedFrame.asofJoin(mixed, { time: ["day", "at"], tieBreak: "unique" }) },
  { what: "S27: Decimal and Float64 join keys", code: "E-TYPE", says: /Join key d has incompatible types: Decimal\(18, 4\) on the left and Float64 on the right \(S27\)\. Cast one side/, built: () => mixedFrame.join(tableRef("market", "floats", { d: t.Float64 }), { on: "d" }) },
  { what: "S27: Array(Decimal) and Array(Float64) join keys", code: "E-TYPE", says: /\(S27\)/, built: () => mixedFrame.join(tableRef("market", "floats", { ad: t.Array(t.Float64) }), { on: "ad" }) },
  { what: "pow() on String column", code: "E-TYPE", built: () => r.symbol.pow(2), loaded: project("assign", [["x", bin("POW", col("symbol"), number(2, "Float64"))]]) },
  { what: "S14: signed integer mixed with UInt64", code: "E-TYPE", says: /S14/, built: () => n.u.add(n.i), loaded: project("assign", [["x", bin("ADD", col("u"), col("i"))]], scan("ints")) },
  { what: "neg() on String column", code: "E-TYPE", built: () => r.symbol.neg(), loaded: project("assign", [["x", unary("NEG", col("symbol"))]]) },
  { what: "abs() on String column", code: "E-TYPE", built: () => r.symbol.abs(), loaded: project("assign", [["x", unary("ABS", col("symbol"))]]) },
  { what: "and() on numeric column", code: "E-TYPE", built: () => r.qty.and(r.side.is.BUY), loaded: filter(bin("AND", col("qty"), bin("EQ", col("side"), text("BUY", SIDE)))) },
  { what: "or() with numeric operand", code: "E-TYPE", built: () => r.side.is.BUY.or(r.qty), loaded: filter(bin("OR", bin("EQ", col("side"), text("BUY", SIDE)), col("qty"))) },
  { what: "not() on numeric column", code: "E-TYPE", built: () => r.qty.not(), loaded: filter(unary("NOT", col("qty"))) },
  { what: "non-boolean filter predicate", code: "E-TYPE", built: () => frame.filter((row: Row) => row.qty), loaded: filter(col("qty")) },
  { what: "non-boolean aggregation where predicate", code: "E-TYPE", built: () => count().where(r.qty as never), loaded: aggregate([], [["n", reduce("count", [], col("qty"))]]) },
  { what: "sum() on String column", code: "E-TYPE", built: () => r.symbol.sum(), loaded: aggregate([], [["s", reduce("sum", [col("symbol")])]]) },
  { what: "mean() on String column", code: "E-TYPE", built: () => r.symbol.mean(), loaded: aggregate([], [["s", reduce("mean", [col("symbol")])]]) },
  { what: "quantile() on String column", code: "E-TYPE", built: () => r.symbol.quantile(0.5), loaded: aggregate([], [["s", reduce("quantile", [col("symbol")], null, { p: "0.5" })]]) },
  { what: "empty select()", code: "E-TYPE", built: () => frame.select(() => ({})), loaded: project("select", []) },
  { what: "drop() removing all columns", code: "E-TYPE", built: () => frame.select("qty").drop("qty"), loaded: { kind: "drop", source: project("select", [["qty", col("qty")]]), names: ["qty"] } },
  { what: "empty agg()", code: "E-TYPE", built: () => frame.agg(() => ({})), loaded: aggregate([], []) },
  { what: "negative limit()", code: "E-TYPE", built: () => frame.limit(-1), loaded: { kind: "limit", source: scan(), n: -1, offset: 0 }, atLoad: true },

  // E-COMBO: mixing row and aggregate grains.
  { what: "row column used as aggregate measure", code: "E-COMBO", built: () => frame.agg((row: Row) => ({ x: row.qty })), loaded: aggregate([], [["x", col("qty")]]) },
  { what: "row arithmetic used as aggregate measure", code: "E-COMBO", built: () => frame.groupBy("symbol").agg((row: Row) => ({ x: row.qty.add(1) })), loaded: aggregate([["symbol", col("symbol")]], [["x", bin("ADD", col("qty"), number(1))]]) },
  { what: "aggregation inside filter()", code: "E-COMBO", built: () => frame.filter((row: Row) => row.qty.sum().gt(1)), loaded: filter(bin("GT", reduce("sum", [col("qty")]), number(1, "UInt64"))) },
  { what: "aggregation inside select()", code: "E-COMBO", built: () => frame.select((row: Row) => ({ x: row.qty.sum() })), loaded: project("select", [["x", reduce("sum", [col("qty")])]]) },
  { what: "aggregation inside assign()", code: "E-COMBO", built: () => frame.assign(() => ({ x: count() })), loaded: project("assign", [["x", rows]]) },
  { what: "aggregation used as sortBy key", code: "E-COMBO", built: () => frame.sortBy(r.qty.max()), loaded: sort(reduce("max", [col("qty")])) },
  { what: "aggregation used as groupBy key", code: "E-COMBO", loaded: aggregate([["k", reduce("max", [col("qty")])]], [["n", rows]]) },
  { what: "nested aggregation", code: "E-COMBO", built: () => r.qty.sum().sum(), loaded: aggregate([], [["s", reduce("sum", [reduce("sum", [col("qty")])])]]) },
  { what: "aggregation added to row expression", code: "E-COMBO", built: () => r.qty.sum().add(r.qty), loaded: aggregate([], [["s", bin("ADD", reduce("sum", [col("qty")]), col("qty"))]]) },
  { what: "row expression added to aggregation", code: "E-COMBO", built: () => r.qty.add(r.qty.sum()), loaded: aggregate([], [["s", bin("ADD", col("qty"), reduce("sum", [col("qty")]))]]) },
  { what: "aggregation and row predicate combined with and()", code: "E-COMBO", built: () => r.qty.sum().gt(1).and(r.side.is.BUY), loaded: aggregate([], [["s", bin("AND", bin("GT", reduce("sum", [col("qty")]), number(1, "UInt64")), bin("EQ", col("side"), text("BUY", SIDE)))]]) },
  { what: "aggregation inside another aggregation's where()", code: "E-COMBO", built: () => count().where(r.qty.sum().gt(1)), loaded: aggregate([], [["n", reduce("count", [], bin("GT", reduce("sum", [col("qty")]), number(1, "UInt64")))]]) },

  // E-VALUE: literals or bound parameters outside a closed domain (S25).
  { what: "literal outside closed Enum domain", code: "E-VALUE", says: /HOLD/, built: () => r.side.eq("HOLD"), loaded: filter(bin("EQ", col("side"), text("HOLD", SIDE))), atLoad: true },
  { what: "invalid Enum literal in isIn list", code: "E-VALUE", built: () => r.side.isIn(["BUY", "HOLD"]), loaded: filter(isIn(col("side"), text("BUY", SIDE), text("HOLD", SIDE))), atLoad: true },
  { what: "String literal outside closed Enum domain", code: "E-VALUE", says: /HOLD/, built: () => r.side.eq(lit("HOLD", t.String)), loaded: filter(bin("EQ", col("side"), text("HOLD"))) },
  { what: "String literal outside closed Enum domain on left", code: "E-VALUE", built: () => (lit("HOLD", t.String) as unknown as Row).ne(r.side), loaded: filter(bin("NEQ", text("HOLD"), col("side"))) },
  { what: "String literal outside closed Enum domain in isIn", code: "E-VALUE", loaded: filter(isIn(col("side"), text("BUY"), text("HOLD"))) },
  { what: "String literal outside closed Enum domain in aggregation where", code: "E-VALUE", built: () => count().where(r.side.eq(lit("HOLD", t.String))), loaded: aggregate([], [["n", reduce("count", [], bin("EQ", col("side"), text("HOLD")))]]) },
  { what: "bound parameter outside closed Enum domain", code: "E-VALUE", says: /HOLD/, built: () => frame.filter((row: Row) => row.side.eq(p("side"))).bind({ side: "HOLD" }), loaded: sideIs("side"), bindings: { side: "HOLD" } },
  { what: "bound parameter on left outside closed Enum domain", code: "E-VALUE", loaded: filter(bin("EQ", par("side"), col("side"))), bindings: { side: "HOLD" } },
  { what: "bound array containing value outside closed Enum domain", code: "E-VALUE", built: () => frame.filter((row: Row) => row.side.isIn(p("sides"))).bind({ sides: ["BUY", "HOLD"] }), loaded: filter(isIn(col("side"), par("sides", { many: true }))), bindings: { sides: ["BUY", "HOLD"] } },
  { what: "optional parameter bound outside closed Enum domain", code: "E-VALUE", built: () => frame.filter((row: Row) => row.side.eq(optional("side"))).bind({ side: "HOLD" }), loaded: sideIs("side"), bindings: { side: "HOLD" } },

  // E-PARAM: inconsistent parameter usage, optional parameter outside filter criteria, or unknown binding names (S26).
  { what: "misspelled binding name for required parameter", code: "E-PARAM", says: /"sdie".*Did you mean "side"\?/, built: () => frame.filter((row: Row) => row.side.eq(p("side"))).bind({ sdie: "BUY" }), loaded: sideIs("side"), bindings: { sdie: "BUY" } },
  { what: "misspelled binding name for optional parameter", code: "E-PARAM", says: /Did you mean "side"\?/, built: () => frame.filter((row: Row) => row.side.eq(optional("side"))).bind({ sied: "BUY" }), loaded: filter(bin("EQ", col("side"), par("side", { optional: true }))), bindings: { sied: "BUY" } },
  { what: "misspelled undefined omission for optional parameter", code: "E-PARAM", built: () => frame.filter((row: Row) => row.side.eq(optional("side"))).bind({ sied: undefined }), loaded: filter(bin("EQ", col("side"), par("side", { optional: true }))), bindings: { sied: undefined } },
  { what: "binding supplied for plan with no parameters", code: "E-PARAM", built: () => frame.bind({ side: "BUY" }), loaded: scan(), bindings: { side: "BUY" } },
  { what: "optional parameter in assign expression", code: "E-PARAM", says: /filter predicate that can be omitted/, built: () => frame.assign((row: Row) => ({ x: row.price.mul(optional("k", t.Float64)) })), loaded: project("assign", [["x", bin("MUL", col("price"), par("k", { type: "Float64", optional: true }))]]) },
  { what: "optional parameter in assigned comparison", code: "E-PARAM", built: () => frame.assign((row: Row) => ({ x: row.side.eq(optional("s")) })), loaded: project("assign", [["x", bin("EQ", col("side"), par("s", { optional: true }))]]) },
  { what: "optional parameter in select expression", code: "E-PARAM", built: () => frame.select((row: Row) => ({ x: row.qty.add(optional("k", t.UInt32)) })), loaded: project("select", [["x", bin("ADD", col("qty"), par("k", { type: "UInt32", optional: true }))]]) },
  { what: "optional parameter in sortBy key", code: "E-PARAM", built: () => frame.sortBy(r.qty.add(optional("k", t.UInt32))), loaded: sort(bin("ADD", col("qty"), par("k", { type: "UInt32", optional: true }))) },
  { what: "optional parameter in groupBy key", code: "E-PARAM", loaded: aggregate([["k", bin("ADD", col("qty"), par("k", { type: "UInt32", optional: true }))]], [["n", rows]]) },
  { what: "optional parameter inside measure argument", code: "E-PARAM", built: () => frame.agg((row: Row) => ({ s: row.qty.add(optional("k", t.UInt32)).sum() })), loaded: aggregate([], [["s", reduce("sum", [bin("ADD", col("qty"), par("k", { type: "UInt32", optional: true }))])]]) },
  { what: "optional parameter under cast in select", code: "E-PARAM", built: () => frame.select((row: Row) => ({ x: row.qty.add(optional("k", t.UInt32)).widen() })), loaded: project("select", [["x", { kind: "cast", arg: bin("ADD", col("qty"), par("k", { type: "UInt32", optional: true })), to: "UInt128" }]]) },
  { what: "parameter used as both required and optional", code: "E-PARAM", says: /required and optional/, built: () => frame.filter((row: Row) => [row.side.eq(p("s")), row.side.ne(optional("s"))]), loaded: { kind: "filter", source: scan(), predicates: [bin("EQ", col("side"), par("s")), bin("NEQ", col("side"), par("s", { optional: true }))] } },
  { what: "parameter used as both scalar and list", code: "E-PARAM", says: /a single value and a list/, built: () => frame.filter((row: Row) => [row.symbol.eq(p("s")), row.symbol.isIn(p("s"))]), loaded: { kind: "filter", source: scan(), predicates: [bin("EQ", col("symbol"), par("s")), isIn(col("symbol"), par("s", { many: true }))] } },
  { what: "untyped parameter in arithmetic", code: "E-PARAM", built: () => r.qty.add(p("k")), loaded: project("assign", [["x", bin("ADD", col("qty"), par("k"))]]) },
  { what: "untyped parameter in boolean AND", code: "E-PARAM", loaded: filter(bin("AND", bin("GT", col("qty"), number(1)), par("k"))) },
  { what: "untyped parameter in select", code: "E-PARAM", loaded: project("select", [["x", par("k")]]) },
  { what: "untyped parameter used directly as filter predicate", code: "E-PARAM", loaded: filter(par("k")) },
  { what: "list parameter in scalar comparison", code: "E-PARAM", loaded: filter(bin("EQ", col("symbol"), par("s", { many: true }))) },
  { what: "list parameter mixed with literals in isIn", code: "E-PARAM", loaded: filter(isIn(col("symbol"), par("s", { many: true }), text("SPY"))) },
  { what: "typed scalar parameter marked many: true", code: "E-PARAM", loaded: filter(isIn(col("symbol"), par("s", { type: "String", many: true }))) },

  // E-CAPABILITY: features without a checked SQL lowering fail in pass 1 before SQL generation.
  { what: "S6, S27: join on Decimal256 with mismatched scale (decision 0094)", code: "E-CAPABILITY", says: /Compiling a join on the key "d", which is Decimal\(76, 2\) on the left and Decimal\(9, 4\) on the right/, built: () => tableRef("market", "shapes", { d: t.Decimal(76, 2) }).join(tableRef("market", "fixed", { d: t.Decimal(9, 4) }), { on: "d" }) },
  { what: "S6, S27: join on Array key (decision 0094)", code: "E-CAPABILITY", says: /Compiling a join on the key "af", which is Array\(Float64\)/, built: () => mixed.join(mixed, { on: "af" }), loaded: (mixed.join(mixed, { on: "af" }) as unknown as Frame).toIR().root },
  // Join conditions must reference columns from the callback's left or right row objects.
  { what: "join condition referencing an unqualified column", code: "E-NAME", says: /does not specify left or right side/, built: () => frame.join(trades, { on: "symbol", how: "left", where: () => r.qty.gt(1) }), loaded: (frame.join(trades, { on: "symbol", how: "left", where: () => r.qty.gt(1) }) as Frame).toIR().root },
  // A join-side column reference is only valid inside that join's condition (spec §5.1).
  {
    what: "join-side column reference escaped outside the join",
    code: "E-NAME",
    says: /Join-sided column reference/,
    built: () => {
      let side: Row | undefined;
      frame.join(trades, { on: "symbol", where: (l: Row, r: Row) => ((side = l.qty), r.qty.gt(1)) });
      return frame.filter(side!.gt(1));
    },
  },
  { what: "unchecked cast from String to Date", code: "E-CAPABILITY", says: /Compiling a cast to Date from String/, built: () => frame.select((row: Row) => ({ x: row.symbol.cast(t.Date) })), loaded: project("select", [["x", { kind: "cast", arg: col("symbol"), to: "Date" }]]) },
  { what: "#210: first() with mixed-direction orderBy reversing a String key", code: "E-CAPABILITY", says: /Compiling first\(\) with mixed sort directions \(column of type String opposes/, built: () => sequenced.agg((row: Row) => ({ s: row.price.first({ orderBy: [{ by: "ts" }, { by: "symbol", dir: "desc" }] }) })), loaded: (sequenced.agg((row: Row) => ({ s: row.price.first({ orderBy: [{ by: "ts" }, { by: "symbol", dir: "desc" }] }) })) as Frame).toIR().root },
  // distinct() has no unique row position in an order (decision 0058).
  { what: "§5.3: first() combined with distinct()", code: "E-COMBO", says: /depends on row order and cannot be combined with distinct\(\)/, built: () => sequenced.agg((row: Row) => ({ s: row.price.first({ orderBy: "ts" }).distinct() })), loaded: distinctly((sequenced.agg((row: Row) => ({ s: row.price.first({ orderBy: "ts" }) })) as Frame).toIR().root) },
  // Time-based halflife requires the primary orderBy key to be a time column (decision 0058).
  { what: "ewm() time halflife ordered by non-time column", code: "E-TYPE", says: /requires the first orderBy key to be a timestamp, not UInt32/, built: () => sequenced.agg((row: Row) => ({ s: row.price.ewm({ halflife: "1h", orderBy: "qty" }) })), loaded: (sequenced.agg((row: Row) => ({ s: row.price.ewm({ halflife: "1h", orderBy: "qty" }) })) as Frame).toIR().root },

  // E-ORDER: order-dependent operations require a total order within each partition (S1, L7).
  { what: "S1: first() without orderBy on a frame with no eventTime", code: "E-ORDER", says: /no orderBy was given/, built: () => frame.agg((row: Row) => ({ s: row.price.first() })), loaded: aggregate([], [["s", reduce("first", [col("price")])]]) },
  { what: "S1: first() with non-unique orderBy column", code: "E-ORDER", says: /orderBy "ts" does not cover any unique key set/, built: () => frame.agg((row: Row) => ({ s: row.price.first({ orderBy: "ts" }) })), loaded: (frame.agg((row: Row) => ({ s: row.price.first({ orderBy: "ts" }) })) as Frame).toIR().root },
  { what: "S1: shift() whose partition and orderBy cover no unique key", code: "E-ORDER", says: /partition "symbol" and orderBy "ts" do not cover any unique key set/, built: () => frame.select((row: Row) => ({ x: row.qty.shift(1, { by: "symbol", orderBy: "ts" }) })), loaded: (frame.select((row: Row) => ({ x: row.qty.shift(1, { by: "symbol", orderBy: "ts" }) })) as Frame).toIR().root },

  // E-LAW: expect() law neither proved nor opted into check/assume (§8.3).
  { what: "§8.3: unproved unique() law in expect()", code: "E-LAW", says: /unique\("symbol"\) is not proved/, built: () => frame.expect(law.unique("symbol")), loaded: (frame.expect(law.unique("symbol")) as Frame).toIR().root },
  { what: "§8.3: unproved notNull() law on Nullable column", code: "E-LAW", says: /notNull\("fee"\) is not proved: "fee" can be NULL/, built: () => frame.expect(law.notNull("fee")), loaded: (frame.expect(law.notNull("fee")) as Frame).toIR().root },

  // E-IR: invalid or unsupported raw plan IR.
  { what: "unsupported rawQuery node in safe mode", code: "E-IR", loaded: { kind: "rawQuery", sql: "SELECT 1" }, atLoad: true },
  { what: "unknown extra field on scan node", code: "E-IR", loaded: { ...scan(), sample: 0.1 }, atLoad: true },
  { what: "missing required field on filter node", code: "E-IR", loaded: { kind: "filter", source: scan() }, atLoad: true },
  { what: "unknown binary operator", code: "E-IR", loaded: filter(bin("XOR", col("qty"), col("qty"))), atLoad: true },
  { what: "non-canonical integer literal", code: "E-IR", loaded: filter(bin("GT", col("qty"), text("007", "UInt32"))), atLoad: true },
  { what: "empty column identifier", code: "E-IR", loaded: filter(bin("GT", col(""), number(1))), atLoad: true },
];

/** Runs a negative case through builder and/or raw-IR paths and returns each thrown ChdfError. */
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
      // Pass 1 alone rejects the plan before SQL printing runs.
      out.loaded = refusal(() => bind(read!.root as never, sources, bindings));
      // Full compile() and catalog.frame() produce the exact same rejection.
      assert.equal(refusal(() => compile(read!.root as never, sources, bindings))?.message, out.loaded?.message, c.what);
      const viaCatalog = refusal(() => model.frame(read).bind(c.bindings ?? {}).sql());
      assert.equal(viaCatalog?.code, out.loaded?.code, `${c.what}: via catalog.frame`);
    }
  }
  return out;
}

test("plan-compile negative suite: every §13 error is rejected before SQL generation through builders and loaded plans", () => {
  const byCode: Record<string, number> = {};
  let [twice, atLoad] = [0, 0];
  for (const c of NEGATIVE) {
    assert.ok(c.built || c.loaded !== undefined, c.what);
    const { built, loaded, road } = met(c);
    byCode[c.code] = (byCode[c.code] ?? 0) + 1;
    if (c.built) {
      assert.equal(built?.code, c.code, `${c.what}: builder path${built ? `: ${built.message}` : ""}`);
      if (c.says) assert.match(built!.message, c.says, `${c.what}: builder path`);
    }
    if (c.loaded !== undefined) {
      // loadPlan always throws E-IR for grammar violations (contracts).
      assert.equal(road, c.atLoad ? "loadPlan" : "pass 1", `${c.what}: IR path${loaded ? `: ${loaded.message}` : ""}`);
      assert.equal(loaded?.code, c.atLoad ? "E-IR" : c.code, `${c.what}: IR path${loaded ? `: ${loaded.message}` : ""}`);
      if (c.says && !c.atLoad) assert.match(loaded!.message, c.says, `${c.what}: IR path`);
      if (c.atLoad) atLoad++;
    }
    if (c.built && c.loaded !== undefined) twice++;
  }
  // Pin case counts by error code so additions or accidental removals surface immediately.
  assert.deepEqual(byCode, { "E-NAME": 20, "E-DUPCOL": 9, "E-TYPE": 77, "E-COMBO": 13, "E-VALUE": 10, "E-PARAM": 20, "E-CAPABILITY": 4, "E-ORDER": 3, "E-LAW": 2, "E-IR": 6 });
  assert.deepEqual([NEGATIVE.length, twice, atLoad], [164, 124, 21]);
});

test("S27 [fixture]: NaN literals and bound values in comparisons or lists fail with E-TYPE suggesting isNaN(), while remaining valid elsewhere", () => {
  const nan = /^E-TYPE: .*is NaN; comparisons with NaN are always false \(or always true for ne\) \(S27\)\. Test NaN with isNaN\(\)\.$/;
  for (const [what, attempt] of [
    ["eq", () => frame.filter((row: Row) => row.price.eq(NaN)).sql()],
    ["ne", () => frame.filter((row: Row) => row.fee.ne(NaN)).sql()],
    ["isIn literal list", () => frame.filter((row: Row) => row.price.isIn([NaN])).sql()],
    ["bound scalar parameter", () => frame.filter((row: Row) => row.price.le(p("x"))).bind({ x: NaN }).sql()],
    ["bound array parameter", () => frame.filter((row: Row) => row.price.isIn(p("xs"))).bind({ xs: [NaN] }).sql()],
    ["bound optional parameter", () => frame.filter((row: Row) => row.price.eq(optional("x"))).bind({ x: NaN }).sql()],
    ["literal on left side", () => frame.filter((row: Row) => (lit(NaN, t.Float64) as unknown as Row)["eq"](row.price)).sql()],
    ["between lower bound", () => frame.filter((row: Row) => row.price.between(NaN, 1)).sql()],
    ["between upper bound", () => frame.filter((row: Row) => row.price.between(1, NaN)).sql()],
    ["Float32 literal", () => frame.filter((row: Row) => row.price.gt(lit(NaN, t.Float32))).sql()],
  ] as const) {
    const error = refusal(attempt);
    assert.equal(error?.code, "E-TYPE", what);
    assert.match(error!.message, nan, what);
    assert.equal(error!.suggestion, "Test NaN with isNaN().", what);
  }
  // Outside comparisons, NaN is a normal Float64 value (S3, decision 0023).
  const kept = frame.filter((row: Row) => row.qty.eq(5)).select(() => ({ v: lit(NaN, t.Float64), w: param("w", t.Float64) })).bind({ w: NaN }).sql();
  assert.deepEqual((kept.params as { type: string; value: unknown }[]).map((one) => [one.type, one.value]), [["UInt32", "5"], ["Float64", "NaN"], ["Float64", "NaN"]]);
  assert.deepEqual(wireParams(kept as never), { _chdf_p0: "5", _chdf_p1: "NaN", w: "NaN" });
  // Only floats can be NaN; the string "NaN" is valid for String, Enum, and FixedString columns.
  const text = frame.filter((row: Row) => [row.symbol.eq("NaN"), row.symbol.isIn(["NaN", "A"]), row.venue.ne(p("v")), row.symbol.isIn(p("these"))]).bind({ v: "NaN", these: ["NaN"] }).sql();
  assert.deepEqual((text.params as { type: string; value: unknown }[]).map((one) => [one.type, one.value]), [["String", "NaN"], ["String", "A"], ["String", "NaN"], ["Array(String)", ["NaN"]]]);
  const labelled = tableRef("x", "labelled", { e: t.Enum("NaN", "x"), f: t.FixedString(3) }) as unknown as Row;
  const labels = labelled.filter((row: Row) => [row.e.eq("NaN"), row.e.isIn(["NaN"]), row.f.eq("NaN")]).sql();
  assert.deepEqual((labels.params as { type: string; value: unknown }[]).map((one) => [one.type, one.value]), [["String", "NaN"], ["FixedString(3)", "NaN"]]);
});

test("S27 [fixture]: Decimal-vs-Float and Date-vs-DateTime comparisons fail with E-TYPE suggesting a cast, while other incompatible pairs cite no rule", () => {
  const pairs = tableRef("x", "pairs", { d: t.Decimal(18, 4), f: t.Float64, day: t.Date32, at: t.DateTime("UTC"), s: t.String, n: t.Int64 }) as unknown as Row;
  for (const [what, attempt, message, fix] of [
    ["Decimal vs Float64", (r: Row) => r.d.eq(r.f), "E-TYPE: Decimal(18, 4) is not comparable with Float64 (S27).", "Cast one side: d.cast(t.Float64), or the float to a decimal."],
    ["Float64 vs Decimal", (r: Row) => r.f.lt(r.d), "E-TYPE: Float64 is not comparable with Decimal(18, 4) (S27).", "Cast one side: d.cast(t.Float64), or the float to a decimal."],
    ["Date32 vs DateTime", (r: Row) => r.day.ge(r.at), "E-TYPE: Date32 is not comparable with DateTime('UTC') (S27).", "Cast one side, in a stated zone."],
    ["DateTime vs Date32", (r: Row) => r.at.ne(r.day), "E-TYPE: DateTime('UTC') is not comparable with Date32 (S27).", "Cast one side, in a stated zone."],
    // String vs Int64 is a standard type mismatch, not an S27 pair.
    ["String vs Int64", (r: Row) => r.s.eq(r.n), "E-TYPE: String is not comparable with Int64.", "Pass a value the target type can represent exactly, or cast one side so the types match."],
  ] as const) {
    const error = refusal(() => pairs.filter(attempt).sql());
    assert.equal(error?.code, "E-TYPE", what);
    assert.equal(error!.message.startsWith(`${message} `), true, `${what}: ${error!.message}`);
    assert.equal(error!.suggestion, fix, what);
  }
  // Compatible pairs remain allowed: Decimal/Float vs Int, Date vs Date, DateTime vs DateTime.
  assert.doesNotThrow(() => pairs.filter((r: Row) => [r.d.gt(r.n), r.f.le(r.n), r.day.eq(r.day), r.at.lt(r.at)]).sql());
});

test("S27 [fixture]: isIn expands float zeros to both +0 and -0 and guards nullable bound arrays with notEmpty", () => {
  const floats = tableRef("x", "z", { d: t.Float64, s: t.Nullable(t.Float32), n: t.UInt8, k: t.Nullable(t.Int32) });
  const written = floats.filter((row) => [row.d.isIn([1, 0]), row.s.isIn([-0, 2]), row.d.isIn([0, -0]), row.n.isIn([0])]).sql();
  assert.equal(
    / WHERE (.*)$/.exec(written.sql)?.[1],
    "(_chdf_0.`d` IN ({_chdf_p0:Float64}, {_chdf_p1:Float64}, {_chdf_p2:Float64})) AND ((_chdf_0.`s` IN ({_chdf_p3:Float32}, {_chdf_p4:Float32}, {_chdf_p5:Float32})) OR (isNull(_chdf_0.`s`) AND NULL))" +
      " AND (_chdf_0.`d` IN ({_chdf_p1:Float64}, {_chdf_p2:Float64})) AND (_chdf_0.`n` IN ({_chdf_p6:UInt8}))",
  );
  assert.deepEqual(written.params.map((one) => one.value), ["1", "0", "-0", "-0", "0", "2", "0"]);
  // Plan IR keeps the original literal list; signed-zero expansion happens in the SQL printer so planHash stays stable.
  assert.deepEqual(((floats.filter((row) => row.d.isIn([1, 0])).toIR().root as unknown as { predicates: { values: unknown[] }[] }).predicates[0]!.values).length, 2);
  // Bound arrays expand signed zeros in params and guard nullable columns with notEmpty().
  const bound = floats.filter((row) => [row.d.isIn(param("ds")), row.s.isIn(param("ss")), row.k.isIn(param("ks"))]).bind({ ds: [0, 1, 0], ss: [-0, 0, 3], ks: [0] }).sql();
  assert.deepEqual(bound.params.map((one) => [one.name, one.value]), [["ds", ["0", "-0", "1", "0"]], ["ss", ["-0", "0", "3"]], ["ks", ["0"]]]);
  assert.deepEqual(wireParams(bound as never), { ds: "[0,-0,1,0]", ss: "[-0,0,3]", ks: "[0]" });
  assert.equal(
    / WHERE (.*)$/.exec(bound.sql)?.[1],
    "(_chdf_0.`d` IN {ds:Array(Float64)}) AND (((_chdf_0.`s` IN {ss:Array(Float32)}) OR (isNull(_chdf_0.`s`) AND NULL)) AND materialize(notEmpty({ss:Array(Float32)}))) AND (((_chdf_0.`k` IN {ks:Array(Int32)}) OR (isNull(_chdf_0.`k`) AND NULL)) AND materialize(notEmpty({ks:Array(Int32)})))",
  );
  // Non-literal entries inside raw-IR float IN lists lower to ORed equality comparisons so -0/+0 semantics match.
  const entries = (values: Json[], bindings: Record<string, unknown>, column = "f"): string =>
    / WHERE (.*)$/.exec(model.frame(loadPlan(plan(filter(isIn(col(column), ...values), scan("mixed"))), SAFE)).bind(bindings).sql().sql)![1]!;
  assert.equal(entries([par("z")], { z: 0 }), "(_chdf_0.`f` = {z:Float64})");
  assert.equal(entries([par("z", { type: "Float64" })], { z: 0 }), "(_chdf_0.`f` = {z:Float64})");
  assert.equal(entries([number(0, "Float64"), par("z"), par("y")], { z: 0, y: 2 }), "(((_chdf_0.`f` IN ({_chdf_p0:Float64}, {_chdf_p1:Float64})) OR (_chdf_0.`f` = {z:Float64})) OR (_chdf_0.`f` = {y:Float64}))");
  assert.equal(entries([par("z", { optional: true })], {}), "({_chdf_set_z:UInt8} = 0 OR (_chdf_0.`f` = {z:Float64}))");
  // Non-float columns keep regular IN lists.
  assert.equal(entries([number(0, "Int32"), par("z")], { z: 1 }, "n"), "(_chdf_0.`n` IN ({_chdf_p0:Int32}, {z:Int32}))");
  // Arrays with comparable element types (Int32 vs Float64) remain comparable.
  assert.match(mixed.filter((row) => row.ai.eq(row.af as never)).sql().sql, /`ai` = _chdf_0\.`af`/);
  // Optional bound arrays wrap the notEmpty guard inside the presence-flag check.
  const late = floats.filter((row) => row.k.isIn(param.optional("ks"))).sql();
  assert.equal(/ WHERE (.*)$/.exec(late.sql)?.[1], "({_chdf_set_ks:UInt8} = 0 OR (((_chdf_0.`k` IN {ks:Array(Int32)}) OR (isNull(_chdf_0.`k`) AND NULL)) AND materialize(notEmpty({ks:Array(Int32)}))))");
});

test("builders and pass 1 report the same error code for every shared negative case", () => {
  for (const c of NEGATIVE) {
    if (!c.built || c.loaded === undefined || c.atLoad) continue;
    const { built, loaded } = met(c);
    assert.equal(built?.code, loaded?.code, c.what);
  }
});

test("unbound required parameters are reported in sql().unbound without throwing at compile time (spec §13)", () => {
  const q = frame.filter((row: Row) => row.side.eq(p("side"))).sql();
  assert.deepEqual(q.unbound, [{ name: "side", type: SIDE, required: true, many: false }]);
  assert.deepEqual(wireParams(q), {}, "unbound required parameters emit no wire value");
});

// ---- S25 and S26 -----------------------------------------------------------------------------------

test("S25 [fixture]: untyped parameters inherit the type and closed domain of their adjacent column", () => {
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
    // Nullable and LowCardinality wrappers are unwrapped for parameter types.
    { name: "fee", type: "Float64", required: true, many: false },
    { name: "venue", type: "String", required: true, many: false },
  ]);
  // Closed Enum domains are enforced on bound parameter values.
  const sided = frame.filter((row: Row) => row.side.eq(p("side")));
  assert.equal(refusal(() => sided.bind({ side: "HOLD" }).sql())?.code, "E-VALUE");
  assert.deepEqual(sided.bind({ side: "SELL" }).sql().params, [{ name: "side", type: SIDE, value: "SELL" }]);
  // Reusing a parameter name across matching types succeeds; mismatched types fail with E-TYPE.
  assert.deepEqual(frame.filter((row: Row) => [row.qty.gt(p("n")), row.qty.lt(p("n"))]).sql().unbound.length, 1);
  assert.equal(refusal(() => frame.filter((row: Row) => [row.side.eq(p("x")), row.qty.gt(p("x"))]).sql())?.code, "E-TYPE");
  // Deserialized raw IR plans infer the exact same parameter types.
  const loaded = loadPlan(plan({ kind: "filter", source: scan(), predicates: [bin("EQ", col("side"), par("side")), isIn(col("symbol"), par("symbols", { many: true })), bin("LTE", par("lo"), col("qty"))] }), SAFE);
  assert.deepEqual(compile(loaded.root as never, sources, new Map()).unbound, [{ name: "side", type: SIDE, required: true, many: false }, { name: "symbols", type: "Array(String)", required: true, many: true }, { name: "lo", type: "UInt32", required: true, many: false }]);
});

test("S26 [fixture]: unknown parameter bindings fail with E-PARAM and suggest the closest parameter name", () => {
  const sided = frame.filter((row: Row) => [row.side.eq(optional("side")), row.symbol.eq(optional("symbol"))]);
  const misspelt = refusal(() => sided.bind({ sdie: "BUY" }).sql());
  assert.equal(misspelt?.code, "E-PARAM");
  assert.match(misspelt!.message, /Unknown parameter "sdie": the plan does not reference it/);
  assert.equal(misspelt!.suggestion, 'Did you mean "side"?');
  // Unknown binding names fail regardless of bound value (string, undefined, or null).
  for (const value of ["BUY", undefined, null]) assert.equal(refusal(() => sided.bind({ sdie: value }).sql())?.code, "E-PARAM", String(value));
  // Distant names fall back to the default E-PARAM suggestion.
  assert.match(refusal(() => sided.bind({ zzzzzzzz: 1 }).sql())!.suggestion, /bind only names the plan uses/);
  // advise() runs pass 1 and rejects misspelled bindings identically.
  assert.equal(refusal(() => sided.bind({ sdie: "BUY" }).advise())?.code, "E-PARAM");
});

test("S26 [fixture]: unbound optional parameters compile with presence flags across AND, OR, NOT, ranges, and wireParams (spec §10)", () => {
  const where = (made: Frame): string => / WHERE (.*)$/.exec(made.sql().sql)?.[1] ?? "(no filter)";
  const o = (name: string): unknown => optional(name);
  const flag = (name: string): string => `{_chdf_set_${name}:UInt8}`;
  const symbol = (name: string, op = "="): string => `(_chdf_0.\`symbol\` ${op} {${name}:String})`;
  // Under AND (and top-level filter arrays), an omitted optional criterion evaluates to true.
  assert.equal(where(frame.filter((row: Row) => row.symbol.eq(o("p")))), `(${flag("p")} = 0 OR ${symbol("p")})`);
  assert.equal(where(frame.filter((row: Row) => [row.symbol.eq(o("p")), row.qty.gt(1)])), `(${flag("p")} = 0 OR ${symbol("p")}) AND (_chdf_0.\`qty\` > {_chdf_p0:UInt32})`);
  assert.equal(where(frame.filter((row: Row) => row.symbol.eq(o("p")).and(row.qty.gt(1)))), `((${flag("p")} = 0 OR ${symbol("p")}) AND (_chdf_0.\`qty\` > {_chdf_p0:UInt32}))`);
  // Under OR, an omitted optional criterion evaluates to false.
  assert.equal(where(frame.filter((row: Row) => row.symbol.eq(o("p")).or(row.qty.gt(1)))), `((${flag("p")} = 1 AND ${symbol("p")}) OR (_chdf_0.\`qty\` > {_chdf_p0:UInt32}))`);
  // NOT is pushed inside the presence-flag guard so ClickHouse index pruning remains intact (decision 0032).
  assert.equal(where(frame.filter((row: Row) => row.symbol.eq(o("p")).not())), `(${flag("p")} = 0 OR (NOT ${symbol("p")}))`);
  assert.equal(where(frame.filter((row: Row) => row.symbol.eq(o("p")).not().or(row.qty.gt(1)))), `((${flag("p")} = 1 AND (NOT ${symbol("p")})) OR (_chdf_0.\`qty\` > {_chdf_p0:UInt32}))`);
  assert.equal(where(frame.filter((row: Row) => row.symbol.eq(o("p")).not().not())), `(${flag("p")} = 0 OR ${symbol("p")})`);
  // NOT over expressions without optional parameters is emitted verbatim.
  assert.equal(where(frame.filter((row: Row) => [row.symbol.eq(o("p")), row.qty.gt(1).or(row.fee.isNull()).not()])), `(${flag("p")} = 0 OR ${symbol("p")}) AND (NOT ((_chdf_0.\`qty\` > {_chdf_p0:UInt32}) OR (_chdf_0.\`fee\` IS NULL)))`);
  // Ranges guard each bound independently; isIn uses a single guard.
  assert.equal(where(frame.filter((row: Row) => row.qty.between(o("lo"), o("hi")))), `((${flag("lo")} = 0 OR (_chdf_0.\`qty\` >= {lo:UInt32})) AND (${flag("hi")} = 0 OR (_chdf_0.\`qty\` <= {hi:UInt32})))`);
  assert.equal(where(frame.filter((row: Row) => row.ts.inRange(o("from"), o("to")))), `((${flag("from")} = 0 OR (_chdf_0.\`ts\` >= {from:DateTime64(3, 'UTC')})) AND (${flag("to")} = 0 OR (_chdf_0.\`ts\` < {to:DateTime64(3, 'UTC')})))`);
  assert.equal(where(frame.filter((row: Row) => row.symbol.isIn(o("s")))), `(${flag("s")} = 0 OR (_chdf_0.\`symbol\` IN {s:Array(String)}))`);
  // Criteria containing multiple optional parameters are dropped whenever any referenced parameter is omitted.
  assert.equal(where(frame.filter((row: Row) => row.qty.add(optional("k", t.UInt32)).gt(5))), `(${flag("k")} = 0 OR ((_chdf_0.\`qty\` + {k:UInt32}) > {_chdf_p0:UInt64}))`);
  assert.equal(
    where(frame.filter((row: Row) => row.qty.add(optional("k", t.UInt32)).gt(optional("m", t.UInt64)).or(row.fee.isNull()))),
    `((${flag("k")} = 1 AND (${flag("m")} = 1 AND ((_chdf_0.\`qty\` + {k:UInt32}) > {m:UInt64}))) OR (_chdf_0.\`fee\` IS NULL))`,
  );
  assert.equal(where(frame.filter((row: Row) => row.qty.add(optional("k", t.UInt32)).gt(optional("m", t.UInt64)))), `(${flag("k")} = 0 OR (${flag("m")} = 0 OR ((_chdf_0.\`qty\` + {k:UInt32}) > {m:UInt64})))`);
  // All-optional AND inside AND stays true when omitted; all-optional OR inside OR stays false.
  assert.equal(
    where(frame.filter((row: Row) => [row.symbol.ge(o("p")).and(row.symbol.le(o("q"))), row.symbol.eq(o("p")).or(row.symbol.eq(o("q"))).or(row.fee.isNull())])),
    `((${flag("p")} = 0 OR ${symbol("p", ">=")}) AND (${flag("q")} = 0 OR ${symbol("q", "<=")})) AND (((${flag("p")} = 1 AND ${symbol("p")}) OR (${flag("q")} = 1 AND ${symbol("q")})) OR (_chdf_0.\`fee\` IS NULL))`,
  );
  // All-optional OR in AND context adds an outer all-omitted guard so omitting every branch yields true (decision 0032).
  const guardedOr = `((${flag("p")} = 0 AND ${flag("q")} = 0) OR ((${flag("p")} = 1 AND ${symbol("p")}) OR (${flag("q")} = 1 AND ${symbol("q")})))`;
  const either = frame.filter((row: Row) => row.symbol.eq(o("p")).or(row.symbol.eq(o("q"))));
  assert.equal(where(either), guardedOr);
  // All-optional AND in OR context adds an outer any-present guard so omitting every branch yields false.
  const guardedAnd = `((${flag("p")} = 1 OR ${flag("q")} = 1) AND ((${flag("p")} = 0 OR ${symbol("p", ">=")}) AND (${flag("q")} = 0 OR ${symbol("q", "<=")})))`;
  assert.equal(where(frame.filter((row: Row) => row.symbol.ge(o("p")).and(row.symbol.le(o("q"))).or(row.fee.isNull()))), `(${guardedAnd} OR (_chdf_0.\`fee\` IS NULL))`);
  // De Morgan duals under NOT receive the matching outer guard.
  const not = (name: string, op = "="): string => `(NOT ${symbol(name, op)})`;
  assert.equal(
    where(frame.filter((row: Row) => row.symbol.eq(o("p")).or(row.symbol.eq(o("q"))).not().or(row.fee.isNull()))),
    `(((${flag("p")} = 1 OR ${flag("q")} = 1) AND ((${flag("p")} = 0 OR ${not("p")}) AND (${flag("q")} = 0 OR ${not("q")}))) OR (_chdf_0.\`fee\` IS NULL))`,
  );
  assert.equal(
    where(frame.filter((row: Row) => row.symbol.ge(o("p")).and(row.symbol.le(o("q"))).not())),
    `((${flag("p")} = 0 AND ${flag("q")} = 0) OR ((${flag("p")} = 1 AND ${not("p", ">=")}) OR (${flag("q")} = 1 AND ${not("q", "<=")})))`,
  );
  // When a non-optional operand is present, no outer guard is needed.
  assert.equal(where(frame.filter((row: Row) => row.symbol.eq(o("p")).or(row.fee.isNull()).not())), `((${flag("p")} = 0 OR ${not("p")}) AND (NOT (_chdf_0.\`fee\` IS NULL)))`);
  // Aggregation where() uses the exact same presence-flag lowering as filter().
  assert.equal(frame.agg((row: Row) => ({ n: count().where(row.symbol.eq(o("p")).or(row.symbol.eq(o("q")))) })).sql().sql, `SELECT countIf(${guardedOr}) AS \`n\` FROM \`market\`.\`trades\` AS _chdf_0`);
  // Multi-branch guards deduplicate repeated flags and combine 3+ branches cleanly.
  const set = (name: string): string => `(${flag(name)} = 1 AND ${symbol(name)})`;
  assert.equal(
    where(frame.filter((row: Row) => row.symbol.eq(o("p")).or(row.symbol.eq(o("q"))).or(row.symbol.eq(o("r"))))),
    `((${flag("p")} = 0 AND ${flag("q")} = 0 AND ${flag("r")} = 0) OR ((${set("p")} OR ${set("q")}) OR ${set("r")}))`,
  );
  assert.equal(
    where(frame.filter((row: Row) => row.symbol.ge(o("p")).or(row.symbol.le(o("p"))))),
    `(${flag("p")} = 0 OR ((${flag("p")} = 1 AND ${symbol("p", ">=")}) OR (${flag("p")} = 1 AND ${symbol("p", "<=")})))`,
  );
  // Multi-parameter criteria are absent when either flag is 0 and active only when both are 1.
  const two = `((_chdf_0.\`qty\` + {k:UInt32}) > {m:UInt64})`;
  assert.equal(
    where(frame.filter((row: Row) => row.qty.add(optional("k", t.UInt32)).gt(optional("m", t.UInt64)).or(row.symbol.eq(o("p"))))),
    `(((${flag("k")} = 0 OR ${flag("m")} = 0) AND ${flag("p")} = 0) OR ((${flag("k")} = 1 AND (${flag("m")} = 1 AND ${two})) OR ${set("p")}))`,
  );
  assert.equal(
    where(frame.filter((row: Row) => row.qty.add(optional("k", t.UInt32)).gt(optional("m", t.UInt64)).and(row.symbol.eq(o("p"))).or(row.fee.isNull()))),
    `((((${flag("k")} = 1 AND ${flag("m")} = 1) OR ${flag("p")} = 1) AND ((${flag("k")} = 0 OR (${flag("m")} = 0 OR ${two})) AND (${flag("p")} = 0 OR ${symbol("p")}))) OR (_chdf_0.\`fee\` IS NULL))`,
  );
  // Binding or explicitly omitting a parameter simplifies or eliminates the outer guard.
  assert.deepEqual(either.advise(), []);
  assert.equal(where(either.bind({ q: "QQQ" })), `((${flag("p")} = 1 AND ${symbol("p")}) OR ${symbol("q")})`);
  assert.equal(where(either.bind({ q: undefined })), `(${flag("p")} = 0 OR ${symbol("p")})`);
  assert.equal(where(either.bind({ p: undefined, q: undefined })), "(no filter)");
  // count().where() and sum().where() lower optional predicates identically.
  assert.equal(
    frame.agg((row: Row) => ({ n: count().where(row.symbol.eq(o("p"))), s: row.qty.sum().where(row.symbol.eq(o("p")).or(row.fee.isNull())) })).sql().sql,
    `SELECT countIf((${flag("p")} = 0 OR ${symbol("p")})) AS \`n\`, ifNull(sum(if(((${flag("p")} = 1 AND ${symbol("p")}) OR (_chdf_0.\`fee\` IS NULL)), _chdf_0.\`qty\`, NULL)), 0) AS \`s\` FROM \`market\`.\`trades\` AS _chdf_0`,
  );

  // Compiled query metadata lists unbound optional parameters with required: false (presence flags are internal).
  const mixed = frame.filter((row: Row) => [row.side.eq(p("side")), row.symbol.isIn(o("symbols")), row.ts.ge(o("from")), row.qty.gt(o("lo"))]);
  const q = mixed.bind({ lo: 2 }).sql();
  assert.deepEqual(q.unbound, [
    { name: "side", type: SIDE, required: true, many: false },
    { name: "symbols", type: "Array(String)", required: false, many: true },
    { name: "from", type: "DateTime64(3, 'UTC')", required: false, many: false },
  ]);
  assert.deepEqual(q.params, [{ name: "lo", type: "UInt32", value: "2" }]);
  assert.ok(!q.sql.includes("_chdf_set_lo") && !q.sql.includes("_chdf_set_side"), "bound and required parameters emit no presence flags");
  // wireParams sends flag=0 plus a valid dummy value of the column's type for each omitted optional parameter.
  assert.deepEqual(wireParams(q), { lo: "2", _chdf_set_symbols: "0", symbols: [], _chdf_set_from: "0", from: "1970-01-01 00:00:00.000" });
  const zeros = tableRef("x", "y", { i: t.Int64, f: t.Float32, d: t.Decimal(9, 2), b: t.Bool, s: t.FixedString(3), e: t.Enum("up", "down"), day: t.Date, at: t.DateTime("UTC"), id: t.UUID, v4: t.IPv4, v6: t.IPv6 }) as unknown as Row;
  const all = zeros.filter((row: Row) => Object.keys(zeros.c).map((name) => row[name].eq(o(name))));
  assert.deepEqual(wireParams(all.sql()), {
    _chdf_set_i: "0", i: "0", _chdf_set_f: "0", f: "0", _chdf_set_d: "0", d: "0", _chdf_set_b: "0", b: "false", _chdf_set_s: "0", s: "", _chdf_set_e: "0", e: "up",
    _chdf_set_day: "0", day: "1970-01-01", _chdf_set_at: "0", at: "1970-01-01 00:00:00", _chdf_set_id: "0", id: "00000000-0000-0000-0000-000000000000", _chdf_set_v4: "0", v4: "0.0.0.0", _chdf_set_v6: "0", v6: "::",
  });

  // Explicitly binding undefined removes the optional criterion at compile time.
  const omitted = mixed.bind({ side: "BUY", symbols: undefined, from: undefined, lo: undefined }).sql();
  assert.equal(/ WHERE (.*)$/.exec(omitted.sql)?.[1], `(_chdf_0.\`side\` = {side:${SIDE}})`);
  assert.deepEqual(omitted.unbound, []);
  // planHash stays independent of parameter bindings.
  assert.equal(omitted.planHash, q.planHash);
  // Binding an optional parameter to a value emits direct SQL with no presence flag.
  assert.equal(where(frame.filter((row: Row) => row.symbol.eq(o("p"))).bind({ p: "SPY" })), symbol("p"));
});

// ---- plans as data and catalog.frame ---------------------------------------------------------------

test("L11 [fixture]: catalog.frame reproduces builder schema, IR, SQL, and advice from loaded plans without executing", () => {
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
    assert.deepEqual(made.cols.map((c) => [c.name, c.rt.text, c.rt.nullable]), built.cols.map((c) => [c.name, c.rt.text, c.rt.nullable]), `${name}: schema`);
    assert.equal(canonicalize(made.toIR() as never), canonicalize(built.toIR() as never), `${name}: plan IR`);
    assert.deepEqual(made.sql(), built.sql(), `${name}: SQL`);
    // Resulting frame supports further chained verbs and stays non-thenable (L1).
    assert.deepEqual((made as unknown as Row).limit(1).sql(), (built as unknown as Row).limit(1).sql(), `${name}: chained limit`);
    assert.equal(typeof (made as unknown as Row).then, "undefined", "not thenable (L1)");
  }
  // Unvalidated plan objects are always checked in safe mode.
  assert.deepEqual(model.frame(JSON.parse(canonicalize(chains["grouped"]!.toIR() as never))).sql(), chains["grouped"]!.sql());
  assert.deepEqual(model.frame(chains["grouped"]!.toIR()).sql(), chains["grouped"]!.sql());
  assert.match(model.frame({ irVersion: "0.5.0", root: { ...scan(), final: true } }).sql().sql, /\bFINAL\b/);
  assert.equal(refusal(() => model.frame({ irVersion: "0.5.0", root: { ...scan(), final: 1 } }))?.code, "E-IR");
  assert.equal(refusal(() => model.frame(undefined))?.code, "E-IR");
  // Unknown tables, unknown columns, and unlowered casts fail with their respective codes.
  assert.equal(refusal(() => model.frame(JSON.parse(plan(scan("nope")))))?.code, "E-NAME");
  assert.equal(refusal(() => model.frame(JSON.parse(plan(filter(bin("GT", col("size"), number(1)))))))?.code, "E-NAME");
  assert.match(refusal(() => model.frame((frame.select((row: Row) => ({ x: row.symbol.cast(t.Date) })) as Frame).toIR()))!.message, /^E-CAPABILITY: Compiling a cast to Date from String/);
});

test("tables whose database and table names differ only in dot placement keep distinct schemas (issue #120)", () => {
  const dotted = catalog(snapshotOf([table("a.b", "c", [["x", "UInt8"]]), table("a", "b.c", [["x", "String"], ["y", "UInt8"]])])) as unknown as { frame(plan: unknown): Frame; table(database: string, table: string): Frame };
  const first = { kind: "scan", database: "a.b", table: "c", final: false };
  const second = { kind: "scan", database: "a", table: "b.c", final: false };
  assert.deepEqual(dotted.frame(JSON.parse(plan(first))).cols.map((c) => [c.name, c.rt.text]), [["x", "UInt8"]]);
  assert.deepEqual(dotted.frame(JSON.parse(plan(second))).cols.map((c) => [c.name, c.rt.text]), [["x", "String"], ["y", "UInt8"]]);
  assert.equal(dotted.frame(JSON.parse(plan(filter(bin("EQ", col("x"), text("k")), second)))).sql().sql, "SELECT _chdf_0.`x` AS `x`, _chdf_0.`y` AS `y` FROM `a`.`b.c` AS _chdf_0 WHERE (_chdf_0.`x` = {_chdf_p0:String})");
  // In `a.b`.`c`, column x is UInt8, so comparing with a String fails with E-TYPE.
  assert.equal(refusal(() => dotted.frame(JSON.parse(plan(filter(bin("EQ", col("x"), text("k")), first)))))?.code, "E-TYPE");
  assert.notEqual(sourceKey("a.b", "c"), sourceKey("a", "b.c"));
  assert.notEqual(sourceKey("a`.`b", "c"), sourceKey("a", "b`.`c"));
});

test("pass 1 bind() returns a bound plan without SQL, and print() emits exact SQL from it", () => {
  const built = frame.filter((row: Row) => [row.side.eq(p("side")), row.qty.gt(optional("lo")), row.symbol.isIn(optional("symbols"))]).groupBy("symbol").agg((row: Row) => ({ n: count(), mean: row.price.mean() })) as Frame;
  const root = built.toIR().root as never;
  const bound = bind(root, sources, new Map<string, unknown>([["side", "BUY"], ["symbols", undefined]]));
  assert.deepEqual(Object.keys(bound).sort(), ["cols", "dicts", "facts", "fallbackTieBreak", "flagged", "omitted", "params", "pendingChecks", "proof", "root", "seen", "sources", "unbound", "user"]);
  assert.equal(JSON.stringify(bound).includes("SELECT"), false);
  assert.deepEqual(bound.cols.map((c) => [c.name, c.rt.text, c.rt.nullable]), [["symbol", "String", false], ["n", "UInt64", false], ["mean", "Float64", true]]);
  assert.deepEqual([...bound.user].map(([name, u]) => [name, u.type, u.optional]), [["side", SIDE, false], ["lo", "UInt32", true], ["symbols", "Array(String)", true]]);
  assert.deepEqual([[...bound.omitted], [...bound.flagged]], [["symbols"], ["lo"]]);
  assert.deepEqual(print(bound), built.bind({ side: "BUY", symbols: undefined }).sql());
});

// ---- property test: single-defect plan mutations never compile -------------------------------------

const CASES = Number(process.env["CHDF_REFERENCE_CASES"] ?? 250);

interface Mutation { readonly what: string; readonly code: ErrorCode; readonly root: Json; readonly bindings: Map<string, unknown> }

/** Generates single-node error mutations for a generated plan. */
function mutations(c: Case): Mutation[] {
  const built = frameOf(c);
  const bytes = canonicalize(built.toIR() as never);
  const bindings = bindingsOf(c);
  const out: Mutation[] = [];
  /** Returns a copy of the plan with `change` applied to the `at`-th matching node. */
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
  // Mutate each column reference to a nonexistent column name.
  each("unknown column reference", "E-NAME", (node) => node["kind"] === "col", (node) => void (node["name"] = `${String(node["name"])} (gone)`));
  // Mutate each literal adjacent to a column to an incompatible type family.
  const beside = (node: Json, parent: Json | undefined): boolean =>
    node["kind"] === "lit" && parent?.["kind"] === "bin" && !/^(AND|OR)$/.test(String(parent["op"])) && [parent["lhs"], parent["rhs"]].some((side) => (side as Json)["kind"] === "col");
  each("incompatible literal type", "E-TYPE", beside, (node) => Object.assign(node, /^(U?Int|Float|Decimal)/.test(String(node["type"])) ? { type: "String", value: "x" } : { type: "UInt8", value: "1" }));
  // Duplicate an output column name in multi-output project or aggregate nodes.
  const outputs = (node: Json): unknown[][] => (node["kind"] === "project" ? (node["exprs"] as unknown[][]) : node["kind"] === "aggregate" ? [...(node["keys"] as unknown[][]), ...(node["measures"] as unknown[][])] : []);
  each("duplicate output column name", "E-DUPCOL", (node) => outputs(node).length > 1, (node) => void (outputs(node)[1]![0] = outputs(node)[0]![0]));
  // Misspell a bound parameter name.
  const [name] = bindings.keys();
  if (name !== undefined) out.push({ what: "misspelled binding name", code: "E-PARAM", root: (JSON.parse(bytes) as { root: Json }).root, bindings: new Map([...bindings].map(([key, value]) => [key === name ? `${key}x` : key, value])) });
  return out;
}

/** Returns an error string if any single-defect mutation compiles or fails with the wrong code. */
function compiles(c: Case): string | undefined {
  const tables = new Map([[sourceKey(DATABASE, c.table), tableOf(c).cols as readonly Col[]]]);
  for (const m of mutations(c)) {
    const read = loadPlan(plan(m.root), SAFE);
    const first = refusal(() => bind(read.root as never, tables, m.bindings));
    if (!first) return `${m.what} unexpectedly compiled: ${compile(read.root as never, tables, m.bindings).sql}`;
    if (first.code !== m.code) return `${m.what} threw ${first.code}, expected ${m.code}: ${first.message}`;
    const whole = refusal(() => compile(read.root as never, tables, m.bindings));
    if (whole?.message !== first.message) return `${m.what}: compile() error differed from bind()`;
  }
  return undefined;
}

test("S26 [property]: single-defect mutations on generated plans are rejected by pass 1 with the expected §13 error code", () => {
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
  assert.ok(wrong >= plans * 3, `${wrong} mutated plans from ${plans}`);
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

test("#136 [fixture]: advise() flags eq + another comparison on a LowCardinality key column with A-LC-REDUNDANT-KEY", () => {
  const baseTbl = table("market", "lc_tbl", [
    ["sym", "LowCardinality(String)"],
    ["plain", "String"],
    ["nonkey", "LowCardinality(String)"],
    ["px", "Float64"],
  ]);
  const keyTbl = {
    ...baseTbl,
    sortingKey: ["sym", "plain"],
    primaryKey: ["sym", "plain"],
    columns: baseTbl.columns.map((c) =>
      c.name === "sym" || c.name === "plain" ? { ...c, keys: { ...c.keys, sorting: true, primary: true } } : c,
    ),
  };
  const snap = snapshotOf([keyTbl]);
  const cat = catalog(snap) as unknown as { table(d: string, t: string): Row };
  const t0 = cat.table("market", "lc_tbl");
  const lcCodes = (f: Row): string[] => (f.advise() as { code: string }[]).map((a) => a.code).filter((c) => c === "A-LC-REDUNDANT-KEY");

  // Single eq + comparison (le, lt, gt, ge, ne, eq) in one filter or consecutive filters / sortBy.
  for (const op of ["le", "lt", "gt", "ge", "ne", "eq"] as const) {
    assert.deepEqual(lcCodes(t0.filter((r: Row) => [r.sym.eq("K07"), r.sym[op]("K07")])), ["A-LC-REDUNDANT-KEY"], op);
  }
  assert.deepEqual(lcCodes(t0.filter((r: Row) => r.sym.eq("K07")).filter((r: Row) => r.sym.le("K07"))), ["A-LC-REDUNDANT-KEY"]);
  assert.deepEqual(lcCodes(t0.filter((r: Row) => r.sym.eq("K07")).sortBy("sym").filter((r: Row) => r.sym.ge("K01"))), ["A-LC-REDUNDANT-KEY"]);
  // Deduplicates when 3+ comparisons appear in the same stage.
  assert.deepEqual(lcCodes(t0.filter((r: Row) => [r.sym.eq("K07"), r.sym.le("K09"), r.sym.ge("K01")])), ["A-LC-REDUNDANT-KEY"]);
  // Required param triggers A-LC-REDUNDANT-KEY.
  assert.deepEqual(lcCodes(t0.filter((r: Row) => [r.sym.eq(param("s")), r.sym.le("K07")])), ["A-LC-REDUNDANT-KEY"]);
  // Unbound optional param (behind flag) and omitted optional param do NOT trigger; bound optional param DOES trigger.
  const optFilter = t0.filter((r: Row) => [r.sym.eq(param.optional("s")), r.sym.le("K07")]);
  assert.deepEqual(lcCodes(optFilter), []);
  assert.deepEqual(lcCodes(optFilter.bind({ s: undefined })), []);
  assert.deepEqual(lcCodes(optFilter.bind({ s: "K07" })), ["A-LC-REDUNDANT-KEY"]);

  // Non-triggering controls: range/between without eq, OR, eq + isIn, plain String key, non-key LowCardinality, across stage boundary.
  assert.deepEqual(lcCodes(t0.filter((r: Row) => r.sym.between("A", "Z"))), []);
  assert.deepEqual(lcCodes(t0.filter((r: Row) => [r.sym.ge("A"), r.sym.le("Z")])), []);
  assert.deepEqual(lcCodes(t0.filter((r: Row) => r.sym.eq("A").or(r.sym.le("Z")))), []);
  assert.deepEqual(lcCodes(t0.filter((r: Row) => [r.sym.eq("K07"), r.sym.isIn(["K07", "K50"])])), []);
  assert.deepEqual(lcCodes(t0.filter((r: Row) => [r.plain.eq("A"), r.plain.le("Z")])), []);
  assert.deepEqual(lcCodes(t0.filter((r: Row) => [r.nonkey.eq("A"), r.nonkey.le("Z")])), []);
  assert.deepEqual(lcCodes(t0.filter((r: Row) => r.sym.eq("K07")).sortBy("sym").limit(10).filter((r: Row) => r.sym.le("K07"))), []);
});

test("§13 (#395) [fixture]: advise() emits A-KEY-FILTER for unpruned leading sorting-key scans and A-KEY-WRAPPED for non-monotonic key wrappers, respecting Pass 2 pushdown", () => {
  const baseTbl = table("market", "keyed_ticks", [
    ["sym", "String"],
    ["ts", "DateTime('UTC')"],
    ["id", "UInt64"],
    ["px", "Float64"],
  ]);
  const bigTbl = {
    ...baseTbl,
    rows: "500000",
    sortingKey: ["sym", "ts"],
    primaryKey: ["sym", "ts"],
    columns: baseTbl.columns.map((c) =>
      c.name === "sym" || c.name === "ts" ? { ...c, keys: { ...c.keys, sorting: true, primary: true } } : c,
    ),
  };
  const smallTbl = { ...bigTbl, table: "tiny_ticks", rows: "100" };
  const dateLeadTbl = {
    ...table("market", "ts_lead", [["ts", "DateTime('UTC')"], ["id", "UInt64"], ["px", "Float64"]]),
    rows: "250000",
    sortingKey: ["ts DESC", "id"],
    primaryKey: ["ts", "id"],
  };
  const cat = catalog(snapshotOf([bigTbl, smallTbl, dateLeadTbl])) as unknown as { table(d: string, t: string): Row };
  const big = cat.table("market", "keyed_ticks").expect(law.unique("sym", "ts"), { assume: true });
  const tiny = cat.table("market", "tiny_ticks");
  const tsLead = cat.table("market", "ts_lead");
  const keyCodes = (f: Row): string[] =>
    (f.advise() as { code: string }[]).map((a) => a.code).filter((c) => c === "A-KEY-FILTER" || c === "A-KEY-WRAPPED");

  // Unfiltered or non-key filter triggers A-KEY-FILTER.
  assert.deepEqual(keyCodes(big), ["A-KEY-FILTER"]);
  assert.deepEqual(keyCodes(big.filter((r: Row) => r.px.gt(10))), ["A-KEY-FILTER"]);
  assert.deepEqual(keyCodes(big.filter((r: Row) => r.ts.ge("2026-01-01T00:00:00Z"))), ["A-KEY-FILTER"]);
  assert.deepEqual(keyCodes(big.filter((r: Row) => r.sym.ne("AAPL"))), ["A-KEY-FILTER"]);
  assert.deepEqual(keyCodes(big.filter((r: Row) => r.sym.eq("AAPL").or(r.px.gt(10)))), ["A-KEY-FILTER"]);

  // Direct filters on leading key clear A-KEY-FILTER.
  assert.deepEqual(keyCodes(big.filter((r: Row) => r.sym.eq("AAPL"))), []);
  assert.deepEqual(keyCodes(big.filter((r: Row) => r.sym.isIn(["AAPL", "MSFT"]))), []);
  assert.deepEqual(keyCodes(big.filter((r: Row) => r.sym.between("A", "M"))), []);
  assert.deepEqual(keyCodes(big.filter((r: Row) => r.sym.str.startsWith("AA"))), []);
  assert.deepEqual(keyCodes(big.filter((r: Row) => r.sym.eq("AAPL").or(r.sym.eq("MSFT")))), []);
  assert.deepEqual(keyCodes(big.filter((r: Row) => r.sym.eq(param("s")))), []);

  // Optional params: unbound or omitted still emit A-KEY-FILTER; bound clears it.
  const opt = big.filter((r: Row) => r.sym.eq(param.optional("s")));
  assert.deepEqual(keyCodes(opt), ["A-KEY-FILTER"]);
  assert.deepEqual(keyCodes(opt.bind({ s: undefined })), ["A-KEY-FILTER"]);
  assert.deepEqual(keyCodes(opt.bind({ s: "AAPL" })), []);

  // Non-monotonic wrappers emit A-KEY-WRAPPED (leading key, secondary key, and computed aliases).
  assert.deepEqual(keyCodes(big.filter((r: Row) => r.sym.str.lower().eq("aapl"))), ["A-KEY-WRAPPED"]);
  assert.deepEqual(keyCodes(big.filter((r: Row) => r.sym.str.contains("AA"))), ["A-KEY-WRAPPED"]);
  assert.deepEqual(keyCodes(big.filter((r: Row) => r.sym.eq("AAPL").and(r.ts.dt.month().eq(3)))), ["A-KEY-WRAPPED"]);
  assert.deepEqual(keyCodes(big.assign((r: Row) => ({ lo: r.sym.str.lower() })).filter((r: Row) => r.lo.eq("aapl"))), ["A-KEY-WRAPPED"]);
  assert.deepEqual(keyCodes(tsLead.filter((r: Row) => r.ts.ge("2026-01-01T00:00:00Z").and(r.id.add(1).gt(10)))), ["A-KEY-WRAPPED"]);

  // Monotonic wrappers (dt.year, dt.floor) prune without emitting A-KEY-WRAPPED or A-KEY-FILTER.
  assert.deepEqual(keyCodes(tsLead.filter((r: Row) => r.ts.dt.year().eq(2026))), []);
  assert.deepEqual(keyCodes(tsLead.filter((r: Row) => r.ts.dt.floor("1d").ge("2026-01-01T00:00:00Z"))), []);

  // Direct + wrapped on the same key does not emit A-KEY-WRAPPED since the key is already pruned.
  assert.deepEqual(keyCodes(big.filter((r: Row) => r.sym.eq("AAPL").and(r.sym.str.lower().eq("aapl")))), []);

  // Post-window / post-drop filter pushed down by Pass 2 clears A-KEY-FILTER while non-partition filter keeps it.
  const postWin = big
    .assign((r: Row) => ({ ma: r.px.mean().roll({ rows: 5, by: "sym", orderBy: "ts" }), tmp: r.px.add(1) }))
    .drop("tmp");
  assert.deepEqual(keyCodes(postWin.filter((r: Row) => r.sym.eq("AAPL"))), []);
  assert.deepEqual(keyCodes(postWin.filter((r: Row) => r.ma.gt(5))), ["A-KEY-FILTER"]);

  // Single-granule small table (<= 8192 rows) and tables without sortingKey do not emit A-KEY-FILTER.
  assert.deepEqual(keyCodes(tiny.filter((r: Row) => r.px.gt(10))), []);
  assert.deepEqual(keyCodes(trades as unknown as Row), []);

  // Self-join with one filtered and one unfiltered scan flags the unfiltered branch.
  const halfFiltered = big.filter((r: Row) => r.sym.eq("AAPL")).join(big, { on: "sym", suffix: "_r", expect: "m:m" });
  assert.deepEqual(keyCodes(halfFiltered), ["A-KEY-FILTER"]);

  // advise() never alters compiled SQL or planHash.
  const before = big.filter((r: Row) => r.px.gt(10)).sql();
  big.filter((r: Row) => r.px.gt(10)).advise();
  assert.deepEqual(big.filter((r: Row) => r.px.gt(10)).sql(), before);
});

test("§4.1, §13 [fixture]: advise() suppresses A-KEY-FILTER for non-aggregate projections and eligible skip indexes, and treats projection reads as key-pruned for A-WIDE-STRING", () => {
  const baseTbl = table("market", "orders_idx", [
    ["order_id", "UInt64"],
    ["account_no", "String"],
    ["region", "LowCardinality(String)"],
    ["placed_at", "DateTime('UTC')"],
    ["amount", "Float64"],
    ["tier", "String"],
    ["trace_id", "String"],
    ["note", "String"],
    ["search_tag", "String"],
    ["unindexed", "String"],
  ]);
  const indexedTbl = {
    ...baseTbl,
    rows: "500000",
    sortingKey: ["order_id"],
    primaryKey: ["order_id"],
    columns: baseTbl.columns.map((c) =>
      c.name === "order_id" ? { ...c, keys: { ...c.keys, sorting: true, primary: true } } : c,
    ),
    projections: [
      { name: "by_account", orderBy: ["account_no"] },
      { name: "by_day_region", orderBy: ["toDate(placed_at)", "region"] },
      { name: "agg_region", orderBy: [], groupBy: ["region"] },
    ],
    skipIndexes: [
      { name: "idx_amount", expression: "amount", type: "minmax", granularity: 4 },
      { name: "idx_tier", expression: "tier", type: "set(100)", granularity: 2 },
      { name: "idx_trace", expression: "trace_id", type: "bloom_filter(0.01)", granularity: 1 },
      { name: "idx_note", expression: "note", type: "ngrambf_v1(3, 256, 2, 0)", granularity: 1 },
      { name: "idx_tag_low", expression: "lower(search_tag)", type: "tokenbf_v1(256, 2, 0)", granularity: 1 },
      { name: "idx_multi", expression: "(account_no, region)", type: "set(0)", granularity: 1 },
    ],
  };
  const cat = catalog(snapshotOf([indexedTbl])) as unknown as { table(d: string, t: string): Row };
  const orders = cat.table("market", "orders_idx");
  const codes = (f: Row): string[] =>
    (f.advise() as { code: string }[]).map((a) => a.code).filter((c) => c === "A-KEY-FILTER" || c === "A-WIDE-STRING");

  // Baseline: unfiltered or non-indexed filter emits both A-KEY-FILTER and A-WIDE-STRING.
  assert.deepEqual(codes(orders), ["A-KEY-FILTER", "A-WIDE-STRING"]);
  assert.deepEqual(codes(orders.filter((r: Row) => r.unindexed.eq("x"))), ["A-KEY-FILTER", "A-WIDE-STRING"]);

  // Non-aggregate projection (leading bare column or expression): clears both A-KEY-FILTER and A-WIDE-STRING.
  assert.deepEqual(codes(orders.filter((r: Row) => r.account_no.eq("acc_1"))), []);
  assert.deepEqual(codes(orders.filter((r: Row) => r.account_no.isIn(["acc_1", "acc_2"]))), []);
  assert.deepEqual(codes(orders.filter((r: Row) => r.account_no.str.startsWith("acc_"))), []);
  assert.deepEqual(codes(orders.filter((r: Row) => r.account_no.eq(param("acct")))), []);
  assert.deepEqual(codes(orders.filter((r: Row) => r.placed_at.ge("2026-01-01T00:00:00Z")).select("order_id", "unindexed")), []);
  assert.deepEqual(codes(orders.filter((r: Row) => r.placed_at.dt.year().eq(2026))), []);

  // Optional param on projection: unbound/omitted emits A-KEY-FILTER; bound suppresses both.
  const optProj = orders.filter((r: Row) => r.account_no.eq(param.optional("a")));
  assert.deepEqual(codes(optProj), ["A-KEY-FILTER", "A-WIDE-STRING"]);
  assert.deepEqual(codes(optProj.bind({ a: undefined })), ["A-KEY-FILTER", "A-WIDE-STRING"]);
  assert.deepEqual(codes(optProj.bind({ a: "acc_1" })), []);

  // Non-leading projection column, ne, OR with unindexed column, and GROUP BY aggregate projection still emit A-KEY-FILTER.
  assert.deepEqual(codes(orders.filter((r: Row) => r.region.eq("US")).select("order_id")), ["A-KEY-FILTER"]);
  assert.deepEqual(codes(orders.filter((r: Row) => r.account_no.ne("acc_1"))), ["A-KEY-FILTER", "A-WIDE-STRING"]);
  assert.deepEqual(codes(orders.filter((r: Row) => r.account_no.eq("acc_1").or(r.unindexed.eq("y")))), ["A-KEY-FILTER", "A-WIDE-STRING"]);

  // Pass 2 pushdown past assign/drop reaches projection check.
  assert.deepEqual(codes(orders.assign((r: Row) => ({ tmp: r.amount.add(1) })).drop("tmp").filter((r: Row) => r.account_no.eq("acc_1"))), []);

  // Skip index minmax & set: eq, isIn, and range suppress A-KEY-FILTER (but not A-WIDE-STRING when filtering/reading wide strings).
  assert.deepEqual(codes(orders.filter((r: Row) => r.amount.gt(100)).select("order_id")), []);
  assert.deepEqual(codes(orders.filter((r: Row) => r.amount.between(10, 50)).select("order_id")), []);
  assert.deepEqual(codes(orders.filter((r: Row) => r.amount.eq(10)).select("order_id", "unindexed")), ["A-WIDE-STRING"]);
  assert.deepEqual(codes(orders.filter((r: Row) => r.amount.ne(10)).select("order_id")), ["A-KEY-FILTER"]);
  assert.deepEqual(codes(orders.filter((r: Row) => r.tier.isIn(["gold", "silver"])).select("order_id")), ["A-WIDE-STRING"]);
  assert.deepEqual(codes(orders.filter((r: Row) => r.tier.ge("g")).select("order_id")), ["A-WIDE-STRING"]);
  assert.deepEqual(codes(orders.filter((r: Row) => r.tier.ne("gold")).select("order_id")), ["A-KEY-FILTER", "A-WIDE-STRING"]);

  // Skip index bloom_filter: equality and isIn suppress A-KEY-FILTER; range and non-bare wrappers do not.
  assert.deepEqual(codes(orders.filter((r: Row) => r.trace_id.eq("t1")).select("order_id")), ["A-WIDE-STRING"]);
  assert.deepEqual(codes(orders.filter((r: Row) => r.trace_id.isIn(["t1", "t2"])).select("order_id")), ["A-WIDE-STRING"]);
  assert.deepEqual(codes(orders.filter((r: Row) => r.trace_id.gt("t0")).select("order_id")), ["A-KEY-FILTER", "A-WIDE-STRING"]);
  assert.deepEqual(codes(orders.filter((r: Row) => r.trace_id.str.lower().eq("t1")).select("order_id")), ["A-KEY-FILTER", "A-WIDE-STRING"]);

  // Skip index ngrambf_v1 & tokenbf_v1: contains, startsWith, endsWith, like, eq suppress A-KEY-FILTER; non-constant needle or bare lower mismatch does not.
  assert.deepEqual(codes(orders.filter((r: Row) => r.note.str.contains("err")).select("order_id")), ["A-WIDE-STRING"]);
  assert.deepEqual(codes(orders.filter((r: Row) => r.note.str.startsWith("err")).select("order_id")), ["A-WIDE-STRING"]);
  assert.deepEqual(codes(orders.filter((r: Row) => r.note.str.endsWith("err")).select("order_id")), ["A-WIDE-STRING"]);
  assert.deepEqual(codes(orders.filter((r: Row) => r.note.str.like("%err%")).select("order_id")), ["A-WIDE-STRING"]);
  assert.deepEqual(codes(orders.filter((r: Row) => r.note.eq("exact")).select("order_id")), ["A-WIDE-STRING"]);
  assert.deepEqual(codes(orders.filter((r: Row) => r.note.str.lower().str.contains("err")).select("order_id")), ["A-KEY-FILTER", "A-WIDE-STRING"]);
  assert.deepEqual(codes(orders.filter((r: Row) => r.note.eq(r.unindexed)).select("order_id")), ["A-KEY-FILTER", "A-WIDE-STRING"]);
  assert.deepEqual(codes(orders.filter((r: Row) => r.note.str.contains(param("needle"))).select("order_id")), ["A-WIDE-STRING"]);
  assert.deepEqual(codes(orders.filter((r: Row) => r.search_tag.str.lower().str.contains("tag")).select("order_id")), ["A-WIDE-STRING"]);
  assert.deepEqual(codes(orders.filter((r: Row) => r.search_tag.str.lower().eq("tag")).select("order_id")), ["A-WIDE-STRING"]);
  assert.deepEqual(codes(orders.filter((r: Row) => r.search_tag.str.like("%tag%")).select("order_id")), ["A-WIDE-STRING"]);
  assert.deepEqual(codes(orders.filter((r: Row) => r.region.eq("US")).select("order_id")), ["A-KEY-FILTER"]);
});

test("§13 (#510) [fixture]: advise() / prunesKey recognizes constant RHS bounds using addMonths, addDays, startOfQuarter, and lastDayOfMonth without false A-KEY-FILTER", () => {
  const base = table("market", "cal_keyed_510", [
    ["as_of_date", "Date32"],
    ["id", "UInt64"],
    ["px", "Float64"],
  ]);
  const big = {
    ...base,
    rows: "500000",
    sortingKey: ["as_of_date", "id"],
    primaryKey: ["as_of_date", "id"],
    columns: base.columns.map((c) =>
      c.name === "as_of_date" || c.name === "id" ? { ...c, keys: { ...c.keys, sorting: true, primary: true } } : c,
    ),
  };
  const cat = catalog(snapshotOf([big])) as unknown as { table(d: string, t: string): Row };
  const keyed = cat.table("market", "cal_keyed_510");
  const keyCodes = (f: Row): string[] =>
    (f.advise() as { code: string }[]).map((a) => a.code).filter((c) => c === "A-KEY-FILTER" || c === "A-KEY-WRAPPED");

  // Unfiltered or non-key filter triggers A-KEY-FILTER.
  assert.deepEqual(keyCodes(keyed), ["A-KEY-FILTER"]);
  assert.deepEqual(keyCodes(keyed.filter((r: Row) => r.px.gt(0))), ["A-KEY-FILTER"]);

  // Constant RHS bounds using addMonths, addDays, startOfQuarter, lastDayOfMonth prune without A-KEY-FILTER or A-KEY-WRAPPED.
  assert.deepEqual(keyCodes(keyed.filter((r: Row) => r.as_of_date.ge(lit("2026-03-31", t.Date32).addMonths(-1)))), []);
  assert.deepEqual(keyCodes(keyed.filter((r: Row) => r.as_of_date.ge(lit("2026-04-01", t.Date32).addDays(-35)))), []);
  assert.deepEqual(keyCodes(keyed.filter((r: Row) => r.as_of_date.ge(lit("2026-04-15", t.Date32).startOfQuarter()))), []);
  assert.deepEqual(keyCodes(keyed.filter((r: Row) => r.as_of_date.le(lit("2026-03-15", t.Date32).lastDayOfMonth()))), []);
  assert.deepEqual(keyCodes(keyed.filter((r: Row) => r.as_of_date.ge(lit("2026-03-31", t.Date32).addMonths(param("m"))))), []);

  // Monotonic calendar/duration wrappers on LHS (addDays with constant/param, startOfQuarter, plus, minus) prune without A-KEY-WRAPPED/A-KEY-FILTER.
  assert.deepEqual(keyCodes(keyed.filter((r: Row) => r.as_of_date.addDays(-35).ge(lit("2026-02-01", t.Date32)))), []);
  assert.deepEqual(keyCodes(keyed.filter((r: Row) => r.as_of_date.startOfQuarter().ge(lit("2026-01-01", t.Date32)))), []);
  assert.deepEqual(keyCodes(keyed.filter((r: Row) => r.as_of_date.plus("1d").ge(lit("2026-02-01", t.Date32)))), []);
  assert.deepEqual(keyCodes(keyed.filter((r: Row) => r.as_of_date.minus("7d").ge(lit("2026-02-01", t.Date32)))), []);

  // Wrapping the sorting key itself on LHS in a non-monotonic calendar helper or column-dependent addDays(col) emits A-KEY-WRAPPED.
  assert.deepEqual(keyCodes(keyed.filter((r: Row) => r.as_of_date.isEndOfMonth().eq(true))), ["A-KEY-WRAPPED"]);
  assert.deepEqual(keyCodes(keyed.filter((r: Row) => r.as_of_date.addMonths(-1).ge(lit("2026-02-01", t.Date32)))), ["A-KEY-WRAPPED"]);
  assert.deepEqual(keyCodes(keyed.filter((r: Row) => r.as_of_date.addDays(r.px.cast(t.Int64)).ge(lit("2026-02-01", t.Date32)))), ["A-KEY-WRAPPED"]);
});

test("§10, §13, S15, S27 [fixture]: (#529) advise() key pruning for remaining calendar primitives/tz shifts and safe vs refused temporal casts", () => {
  const mk = (extraCols: readonly (readonly [string, string])[] = []) => {
    const base = table("market", "cal_529_bind", [["as_of_date", "Date32"], ["ts", "DateTime64(3, 'UTC')"], ...extraCols]);
    return {
      ...base,
      rows: "250000",
      sortingKey: ["as_of_date", "ts"],
      primaryKey: ["as_of_date", "ts"],
      columns: base.columns.map((c) =>
        c.name === "as_of_date" || c.name === "ts" ? { ...c, keys: { ...c.keys, sorting: true, primary: true } } : c,
      ),
    };
  };
  const cat = catalog(
    snapshotOf([
      mk(),
      table("market", "cal_529_src", [
        ["d", "Date"],
        ["d32", "Date32"],
        ["nd", "Nullable(Date)"],
        ["ts_u", "DateTime('UTC')"],
        ["ts_z", "DateTime64(3, 'America/New_York')"],
        ["ts_p0", "DateTime64(0, 'UTC')"],
        ["ts_unz", "DateTime"],
        ["ts64_unz", "DateTime64(3)"],
        ["nts_z", "Nullable(DateTime64(3, 'UTC'))"],
      ]),
    ]),
  );
  const keyed = cat.table("market", "cal_529_bind") as unknown as {
    filter(fn: (r: Row) => any): { advise(): { code: string }[] };
  };
  const keyCodes = (f: { advise(): { code: string }[] }) => f.advise().map((a) => a.code).filter((c) => c.startsWith("A-KEY-"));

  // Keyed Date32 RHS constant bounds prune cleanly.
  assert.deepEqual(keyCodes(keyed.filter((r: Row) => r.as_of_date.ge(lit("2026-04-15", t.Date32).startOfWeek()))), []);
  assert.deepEqual(keyCodes(keyed.filter((r: Row) => r.as_of_date.ge(lit("2026-04-15", t.Date32).startOfMonth()))), []);
  assert.deepEqual(keyCodes(keyed.filter((r: Row) => r.as_of_date.ge(lit("2026-04-15", t.Date32).startOfYear()))), []);
  assert.deepEqual(keyCodes(keyed.filter((r: Row) => r.as_of_date.le(lit("2026-04-15", t.Date32).endOfQuarter()))), []);
  assert.deepEqual(keyCodes(keyed.filter((r: Row) => r.as_of_date.le(lit("2026-04-15", t.Date32).endOfYear()))), []);
  assert.deepEqual(keyCodes(keyed.filter((r: Row) => r.as_of_date.ge(lit("2026-04-15", t.Date32).addYears(-1)))), []);
  assert.deepEqual(keyCodes(keyed.filter((r: Row) => r.as_of_date.ge(lit("2026-04-15", t.Date32).addWeeks(-2)))), []);
  assert.deepEqual(keyCodes(keyed.filter((r: Row) => r.as_of_date.eq(lit("2026-04-15", t.Date32)).and(r.ts.ge(lit("2026-04-15T00:00:00Z", t.DateTime64(3, "UTC")).addMonths(-1, { tz: "America/New_York" }))))), []);
  assert.deepEqual(keyCodes(keyed.filter((r: Row) => r.as_of_date.eq(lit("2026-04-15", t.Date32)).and(r.ts.ge(lit("2026-04-15T00:00:00Z", t.DateTime64(3, "UTC")).addYears(-1, { tz: "UTC" }))))), []);
  // Wrapped LHS emits A-KEY-WRAPPED.
  assert.deepEqual(keyCodes(keyed.filter((r: Row) => r.as_of_date.startOfWeek().ge(lit("2026-04-13", t.Date32)))), ["A-KEY-WRAPPED"]);
  assert.deepEqual(keyCodes(keyed.filter((r: Row) => r.as_of_date.addYears(-1).ge(lit("2025-01-01", t.Date32)))), ["A-KEY-WRAPPED"]);

  // Safe temporal casts compile cleanly without throwing.
  const src = cat.table("market", "cal_529_src") as unknown as {
    select(fn: (r: Row) => Record<string, unknown>): { sql(): { sql: string } };
  };
  const ok = src.select((r: Row) => ({
    d_d32: r.d.cast(t.Date32),
    nd_d32: r.nd.cast(t.Date32),
    tu_d32: r.ts_u.cast(t.Date32),
    tz_d32: r.ts_z.cast(t.Date32),
    ntz_d32: r.nts_z.cast(t.Date32),
    d_dt: r.d.cast(t.DateTime("UTC")),
    d_dt64: r.d.cast(t.DateTime64(3, "UTC")),
    d32_dt64: r.d32.cast(t.DateTime64(6, "Asia/Tokyo")),
    tu_dt64: r.ts_u.cast(t.DateTime64(3, "America/New_York")),
    tz_dt64_9: r.ts_z.cast(t.DateTime64(9, "UTC")),
    p0_dt: r.ts_p0.cast(t.DateTime("America/New_York")),
    unz_up: r.ts_unz.cast(t.DateTime64(3)),
    unz64_up: r.ts64_unz.cast(t.DateTime64(6)),
    unz_same: r.ts_unz.cast(t.DateTime()),
  }));
  assert.ok(ok.sql().sql.includes("toDate32"));

  const refused = (fn: (r: Row) => unknown) => {
    try {
      src.select((r: Row) => ({ bad: fn(r) })).sql();
      return "ok";
    } catch (e) {
      return (e as ChdfError).code;
    }
  };
  assert.equal(refused((r) => r.d32.cast(t.Date)), "E-CAPABILITY");
  assert.equal(refused((r) => r.ts_u.cast(t.Date)), "E-CAPABILITY");
  assert.equal(refused((r) => r.d32.cast(t.DateTime("UTC"))), "E-CAPABILITY");
  assert.equal(refused((r) => r.ts_unz.cast(t.Date32)), "E-CAPABILITY");
  assert.equal(refused((r) => r.ts64_unz.cast(t.Date32)), "E-CAPABILITY");
  assert.equal(refused((r) => r.d.cast(t.DateTime())), "E-CAPABILITY");
  assert.equal(refused((r) => r.d32.cast(t.DateTime64(3))), "E-CAPABILITY");
  assert.equal(refused((r) => r.ts_u.cast(t.DateTime())), "E-CAPABILITY");
  assert.equal(refused((r) => r.ts_z.cast(t.DateTime("UTC"))), "E-CAPABILITY");
  assert.equal(refused((r) => r.ts_z.cast(t.DateTime64(2, "UTC"))), "E-CAPABILITY");
});

test("S13 [fixture]: (decision 0199, #600) advise() emits A-DECIMAL-SCALE on low-scale decimal divisions, stays silent on literals/non-decimal/wide/Float64 casts, and deduplicates per node", () => {
  type Adv = { readonly code: string; readonly message: string; readonly suggestion?: string };
  type Queryable = {
    groupBy(...keys: string[]): { agg(fn: (r: Row) => Record<string, unknown>): { advise(): readonly Adv[]; toIR(): Plan; sql(): { sql: string } } };
    select(fn: (r: Row) => Record<string, unknown>): { advise(): readonly Adv[]; toIR(): Plan; sql(): { sql: string } };
  };
  const cat = catalog(
    snapshotOf([
      table("market", "orders_600", [
        ["region", "String"],
        ["amount", "Decimal(18, 2)"],
        ["late_amount", "Decimal(18, 2)"],
        ["amount0", "Decimal(18, 0)"],
        ["qty", "Int64"],
      ]),
    ]),
  ) as unknown as { table(db: string, tbl: string): Queryable; frame(p: unknown): { advise(): readonly Adv[] } };
  const orders = cat.table("market", "orders_600");
  const scaleAdvisories = (q: { advise(): readonly Adv[] }) => q.advise().filter((a) => a.code === "A-DECIMAL-SCALE");

  // Fluent Decimal(18, 2) ratio fires A-DECIMAL-SCALE naming 2 decimal places and cast workaround.
  const fluentRatio = orders.groupBy("region").agg((r) => ({ share: r.late_amount.sum().div(r.amount.sum()) }));
  const fluentAdv = scaleAdvisories(fluentRatio);
  assert.equal(fluentAdv.length, 1);
  assert.match(fluentAdv[0]!.message, /\b2 decimal places\b/);
  assert.match(fluentAdv[0]!.suggestion ?? "", /cast\(t\.Decimal\(18, 6\)\)/);
  assert.match(fluentAdv[0]!.suggestion ?? "", /Float64/);

  // Formula form `sum(late_amount) / sum(amount)` produces the same advisory.
  const formulaRatio = orders.groupBy("region").agg(() => ({ share: expr`sum(late_amount) / sum(amount)` }));
  const formulaAdv = scaleAdvisories(formulaRatio);
  assert.equal(formulaAdv.length, 1);
  assert.match(formulaAdv[0]!.message, /\b2 decimal places\b/);

  // Integer dividend over Decimal(18, 0) sum fires naming 0 decimal places.
  const intOverDec0 = orders.groupBy("region").agg((r) => ({ share: count().div(r.amount0.sum()) }));
  const intAdv = scaleAdvisories(intOverDec0);
  assert.equal(intAdv.length, 1);
  assert.match(intAdv[0]!.message, /\b0 decimal places\b/);

  // Casting the dividend to Decimal(18, 6) or Float64 silences the advisory.
  const castDec6 = orders.groupBy("region").agg((r) => ({ share: r.late_amount.sum().cast(t.Decimal(18, 6)).div(r.amount.sum()) }));
  assert.deepEqual(scaleAdvisories(castDec6), []);
  const castF64 = orders.groupBy("region").agg((r) => ({ share: r.late_amount.sum().cast(t.Float64).div(r.amount.sum()) }));
  assert.deepEqual(scaleAdvisories(castF64), []);

  // Literal divisors stay silent.
  assert.deepEqual(scaleAdvisories(orders.select((r) => ({ third: r.amount.div(3) }))), []);
  assert.deepEqual(scaleAdvisories(orders.select((r) => ({ half: r.amount.div("2.00") }))), []);
  assert.deepEqual(scaleAdvisories(orders.select((r) => ({ typed: r.amount.div(lit("3.00", t.Decimal(18, 2))) }))), []);

  // Non-decimal divisor (Decimal / Int) stays silent.
  assert.deepEqual(scaleAdvisories(orders.select((r) => ({ unit: r.amount.div(r.qty) }))), []);

  // Deduplication: the same decimalDiv node shared across two projected columns emits at most one advisory.
  const shared = orders.select((r) => {
    const ratio = r.late_amount.div(r.amount);
    return { a: ratio, b: ratio };
  });
  assert.equal(scaleAdvisories(shared).length, 1);

  // Calling advise() repeatedly on a frame never duplicates advisories.
  assert.equal(scaleAdvisories(fluentRatio).length, 1);
  assert.equal(scaleAdvisories(cat.frame(loadPlan(canonicalize(fluentRatio.toIR()), SAFE))).length, 1);
});

test("S3, S27, L11 [fixture]: (#658) bound composite NaN parameters and loaded IR NaN literals fail E-TYPE, and loaded Tuple(Nullable) plans keep law.notNull sound", () => {
  const snap = snapshotOf([
    table("market", "bind_658", [
      ["id", "Int32"],
      ["nt", "Tuple(Nullable(Int32), String)"],
      ["af", "Array(Float64)"],
      ["tf", "Tuple(Float64, String)"],
      ["mf", "Map(String, Float64)"],
      ["kw", "Tuple(Date Date, String String)"],
    ]),
  ]);
  const cat = catalog(snap);
  const discovered = cat.db.market!.bind_658!;
  // M-11: catalog(snap) discovers Tuple(Date Date, String String) as a named tuple, not opaque
  assert.doesNotThrow(() => discovered.select((r) => ({ d: r.kw!.tupleField("Date"), s: r.kw!.tupleField("String") })).sql());

  const tbl = tableRef("market", "bind_658", {
    id: t.Int32,
    nt: t.Tuple(t.Nullable(t.Int32), t.String),
    af: t.Array(t.Float64),
    tf: t.Tuple(t.Float64, t.String),
    mf: t.Map(t.String, t.Float64),
    kw: t.Tuple({ Date: t.Date, String: t.String }),
  });
  const srcs = new Map([[sourceKey("market", "bind_658"), (tbl as unknown as { cols: readonly Col[] }).cols]]);

  // 1. Bound composite parameters containing NaN fail with E-TYPE in eq() and isIn() (S27)
  const paramNanCases: [string, () => unknown][] = [
    ["Array(Float64) eq param", () => tbl.filter((r) => r.af.eq(param("p"))).bind({ p: [NaN] }).sql()],
    ["Array(Float64) isIn param", () => tbl.filter((r) => r.af.isIn(param("ps"))).bind({ ps: [[1], [NaN]] as never }).sql()],
    ["Tuple(Float64, String) eq param", () => tbl.filter((r) => r.tf.eq(param("p"))).bind({ p: [NaN, "a"] }).sql()],
    ["Map(String, Float64) eq param", () => tbl.filter((r) => r.mf.eq(param("p"))).bind({ p: { k: NaN } as never }).sql()],
  ];
  for (const [label, fn] of paramNanCases) {
    assert.throws(fn, (err: unknown) => err instanceof ChdfError && err.code === "E-TYPE" && /isNaN\(\)/.test(err.suggestion), label);
  }

  // 2. Loaded IR plans with composite NaN literals fail with E-TYPE in Pass 1 (L11, S27)
  const badEqIr = structuredClone(tbl.filter((r) => r.af.eq([1])).toIR()) as unknown as { root: { predicates: [{ rhs: { value: unknown } }] } };
  badEqIr.root.predicates[0].rhs.value = ["NaN"];
  assert.throws(
    () => compile(loadPlan(badEqIr, SAFE).root, srcs, new Map()),
    (err: unknown) => err instanceof ChdfError && err.code === "E-TYPE" && /isNaN\(\)/.test(err.suggestion),
  );

  const badInIr = structuredClone(tbl.filter((r) => r.af.isIn([[1]])).toIR()) as unknown as { root: { predicates: [{ values: [{ value: unknown }] }] } };
  badInIr.root.predicates[0].values[0].value = ["NaN"];
  assert.throws(
    () => compile(loadPlan(badInIr, SAFE).root, srcs, new Map()),
    (err: unknown) => err instanceof ChdfError && err.code === "E-TYPE" && /isNaN\(\)/.test(err.suggestion),
  );

  // 3. Loaded IR plans for Tuple(Nullable) eq/ne/isIn vs eqNullSafe and keyword-named Tuple when() keep law.notNull sound
  const q = tbl.select((r) => ({
    ns: r.nt.eqNullSafe([null, "a"]),
    eq: r.nt.eq([null, "a"]),
    in1: r.nt.isIn([[null, "a"]]),
    in2: r.nt.isIn([[null, "a"], [1, "a"]]),
    inParam: r.nt.isIn(param("ps")),
    wKw: when(r.id.eq(1), r.kw, { Date: "2026-01-01", String: "x" }),
  })).bind({ ps: [[null, "a"], [1, "a"]] as never });
  const compiled = compile(loadPlan(q.toIR(), SAFE).root, srcs, new Map());
  assert.equal(compiled.sql, q.sql().sql);
  assert.doesNotThrow(() => compile(loadPlan(q.expect(law.notNull("ns")).toIR(), SAFE).root, srcs, new Map()));
  for (const col of ["eq", "in1", "in2", "inParam"] as const) {
    assert.throws(
      () => compile(loadPlan(q.expect(law.notNull(col)).toIR(), SAFE).root, srcs, new Map()),
      (err: unknown) => err instanceof ChdfError && err.code === "E-LAW",
      `loaded law.notNull(${col}) must refuse`,
    );
  }
});

test("L11, L12, S25, S27 [fixture]: (#672, decision 0224) schemaless withTotals advisor/roles, expect-unwrapped final/sample proofs & checks, Tuple when() param inference, and itemTupNull notNull soundness", () => {
  // 1. Schemaless tableRef().groupBy().agg().withTotals() suppresses false A-CTE-RESCAN and drops additive roles
  const raw = tableRef("m", "raw_bind_672");
  const rawWt = raw.groupBy("k").agg({ n: count(), total: raw.col("v").sum() }).withTotals();
  assert.equal(rawWt.advise().some((a) => a.code === "A-CTE-RESCAN"), false);

  const rawRoled = tableRef("m", "raw_bind_672", {
    roles: { measures: [["v", { kind: "additive" }]] },
  });
  const rawRoledWt = rawRoled.groupBy("k").agg({ total: rawRoled.col("v").sum() }).withTotals();
  assert.equal(rawRoledWt.roles().roles.measures?.some(([col]) => col === "total") ?? false, false);
  assert.equal(rawRoledWt.advise().some((a) => a.code === "A-CTE-RESCAN"), false);

  // 2. expect().final() and expect().sample() keep proofs, pending checks, and role semantics intact
  const snap = snapshotOf([
    {
      ...table("m", "rmt_672", [
        ["id", "Int32"],
        ["sym", "String"],
        ["ts", "DateTime64(3, 'UTC')"],
        ["val", "Int32"],
      ]),
      engine: "ReplacingMergeTree",
      sortingKey: ["id"],
    },
  ]);
  const db = catalog(snap, {
    roles: [
      { database: "m", table: "rmt_672", roles: { entityKeys: ["id"], eventTime: "ts", appendOnly: true } },
    ],
  }) as unknown as { table(d: string, t: string): Row };
  const rmt = db.table("m", "rmt_672");
  const fExpect = rmt.expect(law.unique("id"), { assume: true }).final();
  assert.equal(fExpect.roles().roles.appendOnly, undefined);
  assert.deepEqual(fExpect.roles().roles.entityKeys, ["id"]);
  assert.ok(fExpect.ledger().laws.some((l: { verdict: string; law: { kind: string } }) => l.verdict === "assumed" && l.law.kind === "unique"));
  assert.doesNotThrow(() => fExpect.sortBy("id").select((r: Row) => ({ p: r.val.lag(1, { orderBy: "id" }) })).sql());
  const fProved = rmt.expect(law.notNull("id")).final();
  assert.ok(fProved.ledger().laws.some((l: { verdict: string; law: { kind: string } }) => l.verdict === "proved" && l.law.kind === "notNull"));

  const sExpect = rmt.expect(law.unique("id"), { check: true }).sample(0.5);
  assert.ok(sExpect.sql().checks.some((c: { law: { kind: string } }) => c.law.kind === "unique"));
  assert.ok(sExpect.advise().some((a: { code: string }) => a.code === "A-SAMPLE-NO-KEY"));

  // 3. isIn([lit(...)]) with Tuple(Nullable) item keeps result Nullable(Bool) and refuses false law.notNull proof
  const tbl = tableRef("m", "tup_bind_672", {
    id: t.Int32,
    tup: t.Tuple(t.Int32, t.String),
    ntup: t.Tuple({ a: t.Int32, b: t.String }),
  });
  const srcs = new Map([[sourceKey("m", "tup_bind_672"), (tbl as unknown as { cols: readonly Col[] }).cols]]);
  const itemNullIn = tbl.select((r) => ({
    m: r.tup.isIn([lit([1, null], t.Tuple(t.Int32, t.Nullable(t.String)))]),
  }));
  assert.throws(
    () => itemNullIn.expect(law.notNull("m")).sql(),
    (err: unknown) => err instanceof ChdfError && err.code === "E-LAW",
  );
  assert.throws(
    () => compile(loadPlan(itemNullIn.expect(law.notNull("m")).toIR(), SAFE).root, srcs, new Map()),
    (err: unknown) => err instanceof ChdfError && err.code === "E-LAW",
  );

  // 4. when() widening named + unnamed Tuple compiles identically from loaded IR
  const wTup = tbl.select((r) => ({
    out: when(r.id.eq(1), r.ntup, lit([9n, null], t.Tuple(t.Int64, t.Nullable(t.String)))),
  }));
  const loadedW = compile(loadPlan(wTup.toIR(), SAFE).root, srcs, new Map());
  assert.equal(loadedW.sql, wTup.sql().sql);
});

