// Does the SQL mean what the spec says? Checked on a real ClickHouse, embedded,
// under each value of the session settings a lowering must not depend on (L9).
// Expected values are pinned literals, worked out by hand from test/fixture.ts.

import assert from "node:assert/strict";
import { test } from "node:test";
import { inspect } from "node:util";
import { ChdfError, ago, agoDate, all, any, aggFn, asc, canonicalize, catalog, coalesce, concat, concatWs, connect, count, cumeDist, denseRank, desc, dictGet, expr, fn, greatest, law, least, lit, loadPlan, now, nthValue, ntile, param, percentRank, planHash, rank, rowNumber, sql, subquery, t, tableRef, toLocal, when, where, window, windowFunnel, wireParams, type BindValue, type CompiledQuery } from "../src/index.ts";
import { STATEMENTS, snapshotOf as pullSnapshotOf, typesOf as pullTypesOf } from "../src/pull.ts";
import { pull } from "../tools/pull.ts";
import { corpus } from "./corpus.ts";
import { setParams, type Row } from "../dogfood/engine.ts";
import { engine, trades, wide } from "./fixture.ts";
import { rng } from "./generate.ts";
import { apart } from "../src/sql.ts";
import { buildConnection } from "../src/connect.ts";
import { defaultCapabilities } from "../src/probe.ts";
import { stripLowCardinality } from "../src/result.ts";
import { parseDtype } from "../src/dtype.ts";
import { snapshotOf, table } from "./snapshots.ts";

const db = engine();
const both = [0, 1] as const;
/** Whether the run is on the old analyzer: a server that still has it, run with `enable_analyzer` 0. A control pins what the server does, and it does another thing there. */
let oldAnalyzer: boolean | undefined;
const onOldAnalyzer = (): boolean => {
  if (oldAnalyzer === undefined) {
    const row = db.query("SELECT value, is_obsolete FROM system.settings WHERE name = 'enable_analyzer'")[0];
    oldAnalyzer = row?.["is_obsolete"] === "0" && row["value"] === "0";
  }
  return oldAnalyzer;
};
const serverAtLeast = (major: number, minor: number): boolean => {
  const [a = 0, b = 0] = db.version().split(".").map(Number);
  return a > major || (a === major && b >= minor);
};

/**
 * 64 symbols K00 to K63 in a table sorted by them, one granule each, with qty the number: what a presence flag is read on (S26).
 * Made once for each type of key: a `String`, and a `LowCardinality(String)`, which the server encodes and compares its own way.
 */
type Keyed = ReturnType<typeof tableRef<{ sym: typeof t.String; qty: typeof t.UInt32 }>>;
const KEYS = ["String", "LowCardinality(String)"] as const;
const keyedTables = new Map<string, Keyed>();
function flagged(key: (typeof KEYS)[number] = "String"): Keyed {
  const made = keyedTables.get(key);
  if (made) return made;
  const name = key === "String" ? "flagged" : "flagged_lc";
  db.exec(`CREATE TABLE market.${name} (sym ${key}, qty UInt32) ENGINE = MergeTree ORDER BY sym SETTINGS index_granularity = 1`);
  db.exec(`INSERT INTO market.${name} SELECT concat('K', leftPad(toString(number), 2, '0')), number FROM numbers(64)`);
  const table: Keyed = tableRef("market", name, { sym: key === "String" ? t.String : t.LowCardinality(t.String), qty: t.UInt32 });
  keyedTables.set(key, table);
  return table;
}

/** Granules the primary key selects, as EXPLAIN prints them: "selected/all". A plan with no condition on the key prints none, and reads them all. */
function granules(frame: { sql(): { sql: string } }, sent: Record<string, unknown>, tail: string, all = "64/64", session: Record<string, string> = {}): string {
  const compiled = frame.sql();
  const plan = db.query(`EXPLAIN indexes = 1 ${compiled.sql} ${tail}`, { ...wireParams(compiled as never), ...sent }, session).map((line) => Object.values(line)[0]).join("\n");
  return /Granules: (\d+\/\d+)/.exec(plan.slice(plan.indexOf("PrimaryKey")))?.[1] ?? all;
}

test("the engine is ClickHouse 26 or later", () => {
  assert.ok(Number(db.version().split(".")[0]) >= 26, db.version());
});

test("filter, groupBy, and agg return expected values", () => {
  const frame = trades
    .groupBy("symbol")
    .agg((r) => ({ n: count(), volume: r.qty.sum(), mean_px: r.price.mean(), fees: r.fee.sum(), with_fee: r.fee.count(), vwap: r.price.mul(r.qty).sum().div(r.qty.sum()) }))
    .sortBy("symbol");
  assert.deepEqual(db.run(frame), [
    { symbol: "QQQ", n: "2", volume: "5", mean_px: "35", fees: "0.25", with_fee: "1", vwap: "36" },
    { symbol: "SPY", n: "2", volume: "6", mean_px: "15", fees: "0.5", with_fee: "1", vwap: "11.666666666666666" },
  ]);
});

test("S4 [fixture]: empty aggregates return 0 for counts/sums and NULL for other reductions regardless of session settings", () => {
  const frame = trades
    .filter((r) => r.qty.gt(1000))
    .agg((r) => ({ n: count(), nf: r.fee.count(), u: r.qty.nunique(), s: r.qty.sum(), fs: r.fee.sum(), mean: r.price.mean(), lo: r.qty.min(), hi: r.price.max(), q: r.price.quantile(0.5) }));
  for (const value of both) {
    assert.deepEqual(db.run(frame, { aggregate_functions_null_for_empty: value }), [
      { n: "0", nf: "0", u: "0", s: "0", fs: "0", mean: null, lo: null, hi: null, q: null },
    ]);
  }
});

test("S3, S11 [fixture]: reductions skip NULL, count() counts rows separately from non-NULL values, and quantiles are exact", () => {
  const frame = trades.agg((r) => ({ rows: count(), fees: r.fee.count(), venues: r.venue.nunique(), median_px: r.price.median(), median_qty: r.qty.quantile(0.5), buys: count().where(r.side.is.BUY), buy_qty: r.qty.sum().where(r.side.is.BUY) }));
  assert.deepEqual(db.run(frame), [{ rows: "4", fees: "2", venues: "2", median_px: "25", median_qty: "2.5", buys: "3", buy_qty: "10" }]);
});

test("S14 [fixture]: div() performs true floating-point division regardless of sql_compatible_division_for_integers", () => {
  // 11 over 4, both integers. `intDiv` gives 2, and so would `/` under an integer-division session.
  const frame = trades.agg((r) => ({ per_row: r.qty.sum().div(count()) }));
  const truly = [{ per_row: "2.75" }];
  // On every server under default settings: the baseline lacks sql_compatible_division_for_integers and must still return 2.75.
  assert.deepEqual(db.run(frame), truly);
  assert.deepEqual(db.typed(frame.sql().sql, wireParams(frame.sql())).types, { per_row: "Float64" });
  // And under each value of the setting, on every server that has it (§14: `run` pins a setting where it exists).
  const pinned = Object.keys(db.existing({ sql_compatible_division_for_integers: 1 })).length;
  assert.equal(pinned, Number(db.query("SELECT count() AS n FROM system.settings WHERE name = 'sql_compatible_division_for_integers'")[0]?.["n"]), "setting pin is dropped only when the server lacks that setting");
  for (const value of both) {
    assert.deepEqual(db.run(frame, { sql_compatible_division_for_integers: value }), truly);
    if (pinned) assert.deepEqual(db.query(`SELECT intDiv(11, 4) AS whole, getSetting('sql_compatible_division_for_integers') AS pin SETTINGS sql_compatible_division_for_integers = ${value}`), [{ whole: "2", pin: value ? "true" : "false" }]);
  }
});

test("S14 [fixture]: neg(), abs(), widen(), and pow() produce exact expected values across session profiles", () => {
  // qty is UInt32: 5, 1, 2, 3. Its negation and its difference are signed and one size up, so neither wraps.
  const frame = trades
    .select((r) => ({ qty: r.qty, neg: r.qty.neg(), off: r.qty.sub(3).abs(), wide: r.qty.widen(), square: r.qty.pow(2), root: r.price.pow(0.5), cube: r.qty.pow(r.qty.widen()), fee: r.fee.neg().abs() }))
    .sortBy("qty");
  // Past the end of Int64 the server wraps, and widening first is how a caller says not to.
  const most = lit(9223372036854775807n, t.Int64);
  const edge = trades.filter((r) => r.qty.eq(5)).select(() => ({ wrapped: most.add(1), widened: most.widen().add(lit(1, t.Int64)), least: lit(-128, t.Int8).abs() }));
  const profiles: Record<string, number>[] = [{}, { cast_keep_nullable: 1, sql_compatible_division_for_integers: 1 }, { enable_analyzer: 0 }];
  for (const settings of profiles) {
    assert.deepEqual(db.run(frame, settings), [
      { qty: "1", neg: "-1", off: "2", wide: "1", square: "1", root: "4.47213595499958", cube: "1", fee: "0.5" },
      { qty: "2", neg: "-2", off: "1", wide: "2", square: "4", root: "5.477225575051661", cube: "4", fee: null },
      { qty: "3", neg: "-3", off: "0", wide: "3", square: "9", root: "6.324555320336759", cube: "27", fee: "0.25" },
      { qty: "5", neg: "-5", off: "2", wide: "5", square: "25", root: "3.1622776601683795", cube: "3125", fee: null },
    ]);
    assert.deepEqual(db.run(edge, settings), [{ wrapped: "-9223372036854775808", widened: "9223372036854775808", least: "128" }]);
  }
});

test("S14, S24 [fixture]: 128/256-bit integer arithmetic with floats, pow(), and UInt64/UInt128 neg() match contracts across session profiles (decisions/0026)", () => {
  // The server has no arithmetic between a wide integer and a float and no pow of one (error 43), and it negates a
  // UInt64 into Int64 and a UInt128 into Int128, which wraps. The compiler converts an operand first. These are the values.
  // 5b, 5c: the largest value of each type and the first past the signed range, where the server alone answers 1 and itself.
  const negated = wide.select((r) => ({ k: r.k, u64: r.u64.neg(), u64n: r.u64n.neg(), u128: r.u128.neg(), u128n: r.u128n.neg() })).sortBy("k");
  // 5a: i128 is 2^100 and u256 is 2^200, which a Float64 holds exactly; a NULL operand gives NULL.
  const beside = wide
    .select((r) => ({ k: r.k, add: r.i128.add(r.f64), sub: r.u128.sub(r.f64), mul: r.f32.mul(r.u256), nulls: r.i256n.sub(r.f64n), literal: r.f64.add(lit(2n ** 100n, t.Int128)) }))
    .sortBy("k");
  // 5d, 5e, 5f: a wide base, a wide exponent, both, a JavaScript number as the exponent, and a NULL exponent under a base that is never NULL.
  const powers = wide
    .select((r) => ({ k: r.k, base: r.u256.pow(r.f32), exponent: r.f64.pow(r.e), both: r.i128.pow(r.e), number: r.i128.pow(2), nulls: r.f64.pow(r.e_n), narrow: r.f64.pow(r.f64n) }))
    .sortBy("k");
  const profiles: Record<string, number>[] = [{}, { cast_keep_nullable: 1, sql_compatible_division_for_integers: 1 }, { enable_analyzer: 0 }];
  for (const settings of profiles) {
    assert.deepEqual(db.run(negated, settings), [
      { k: "1", u64: "-18446744073709551615", u64n: "-9223372036854775808", u128: "-340282366920938463463374607431768211455", u128n: "-170141183460469231731687303715884105728" },
      { k: "2", u64: "0", u64n: null, u128: "-1", u128n: null },
    ]);
    assert.deepEqual(db.run(beside, settings), [
      { k: "1", add: "1.2676506002282294e30", sub: "3.402823669209385e38", mul: "8.034690221294951e59", nulls: "-4.5", literal: "1.2676506002282294e30" },
      { k: "2", add: "-6.75", sub: "0.75", mul: "-20", nulls: null, literal: "1.2676506002282294e30" },
    ]);
    assert.deepEqual(db.run(powers, settings), [
      { k: "1", base: "1.2676506002282294e30", exponent: "15.625", both: "2.037035976334486e90", number: "1.6069380442589903e60", nulls: "6.25", narrow: "3.952847075210474" },
      { k: "2", base: "0.01", exponent: "0.0625", both: "49", number: "49", nulls: null, narrow: null },
    ]);
  }
  // What the conversion is: the wide integer as the server's own toFloat64 of it, and then the server's operator.
  assert.deepEqual(
    db.query("SELECT toFloat64(i128) + f64 AS add, toFloat64(u128) - f64 AS sub, f32 * toFloat64(u256) AS mul, pow(toFloat64(u256), f32) AS base, pow(f64, toFloat64(e)) AS exponent FROM market.wide ORDER BY k"),
    db.run(wide.select((r) => ({ k: r.k, add: r.i128.add(r.f64), sub: r.u128.sub(r.f64), mul: r.f32.mul(r.u256), base: r.u256.pow(r.f32), exponent: r.f64.pow(r.e) })).sortBy("k")).map(({ k: _, ...rest }) => rest),
  );
  // And what it replaces: the wrap, and the refusal.
  assert.deepEqual(db.query("SELECT negate(u64) AS u64, negate(u128) AS u128 FROM market.wide WHERE k = 1"), [{ u64: "1", u128: "1" }]);
  for (const sql of ["i128 + f64", "f32 * u256", "pow(u256, f32)", "pow(f64, e)"]) assert.throws(() => db.query(`SELECT ${sql} FROM market.wide`), /Code: 43\b/, sql);
});

test("§10 alias hygiene: an output name never captures an input column (O-3)", () => {
  // The two gate fixtures of the spec. Unqualified, the first silently filters on the doubled price
  // and the second is an illegal nested aggregate.
  const reassigned = trades.filter((r) => r.price.gt(15)).assign((r) => ({ price: r.price.mul(2) })).select("price").sortBy("price");
  const reduced = trades.agg((r) => ({ qty: r.qty.sum(), px: r.price.mul(r.qty).sum().div(r.qty.sum()) }));
  for (const prefer of both) {
    for (const analyzer of both) {
      const settings = { prefer_column_name_to_alias: prefer, enable_analyzer: analyzer };
      assert.deepEqual(db.run(reassigned, settings), [{ price: "40" }, { price: "60" }, { price: "80" }]);
      assert.deepEqual(db.run(reduced, settings), [{ qty: "11", px: "22.727272727272727" }]);
    }
  }
});

/**
 * Decision 0039: verbs coalesce into a single stage without referencing output aliases; input columns are
 * table-qualified and computed expressions are inlined. Each fixture compares single-stage output against
 * one-verb-per-stage (`apart`) and hand-calculated rows across `prefer_column_name_to_alias` and analyzer settings.
 */
function hygienic(what: string, frame: { sql(): { sql: string; params: readonly unknown[]; unbound: readonly { name: string; required: boolean }[] }; toIR(): { root: unknown } }, rows: Record<string, string | null>[], stages = 1, sent: Record<string, unknown> = {}): void {
  const staged = frame.sql().sql;
  const old = { sql: () => apart(() => frame.sql()) };
  assert.equal(staged.split("SELECT ").length - 1, stages, `${what}: ${stages} stage(s)\n${staged}`);
  let verbs = 0;
  for (let node = frame.toIR().root as { source?: unknown } | undefined; node?.source; node = node.source as { source?: unknown }) verbs++;
  if (verbs > stages) assert.ok(old.sql().sql.split("SELECT ").length - 1 > stages, `${what}: unstaged baseline should have more stages`);
  else assert.ok(old.sql().sql.split("SELECT ").length - 1 >= stages, `${what}: unstaged baseline should have at least as many stages`);
  for (const prefer of both) {
    for (const analyzer of both) {
      const settings = { prefer_column_name_to_alias: prefer, enable_analyzer: analyzer };
      const how = `${what}, prefer_column_name_to_alias ${prefer}, analyzer ${analyzer}`;
      assert.deepEqual(db.run(frame, settings, sent), rows, `${how}\n${staged}`);
      assert.deepEqual(db.run(old, settings, sent), rows, `${how}, staged apart`);
    }
  }
}

test("§10 alias hygiene [fixture]: single-stage spec shadowing fixtures with downstream filter and sort (decision 0039)", () => {
  hygienic("filter(price > 15).assign({ price: price * 2 })", trades.filter((r) => r.price.gt(15)).assign((r) => ({ price: r.price.mul(2) })).select("price").sortBy("price"), [{ price: "40" }, { price: "60" }, { price: "80" }]);
  // wavg has no lowering yet (issue #26): the weighted mean is written out, sum(price * qty) / sum(qty), which is what it lowers to.
  const reduced = trades.agg((r) => ({ qty: r.qty.sum(), px: r.price.mul(r.qty).sum().div(r.qty.sum()) }));
  hygienic("agg({ qty: qty.sum(), px: wavg(price, qty) })", reduced, [{ qty: "11", px: "22.727272727272727" }]);
  // A filter after a grouping with no key opens a stage (decision 0039, point 10): the filter and the sort are over internal names.
  hygienic("the same, then a filter and ORDER BY on qty and px", reduced.filter((r) => [r.qty.gt(10), r.px.gt(20)]).sortBy("qty", "px"), [{ qty: "11", px: "22.727272727272727" }], 2);
});

test("§10 alias hygiene [fixture]: single-stage sortBy followed by shadowing assign (decision 0039)", () => {
  // Sorted by qty (5, 1, 2, 3), then qty is the price: the order is still the input qty's.
  hygienic("sortBy(qty).assign({ qty: price })", trades.select("symbol", "price", "qty").sortBy("qty").assign((r) => ({ qty: r.price })).select("symbol", "qty"), [
    { symbol: "SPY", qty: "20" }, { symbol: "QQQ", qty: "30" }, { symbol: "QQQ", qty: "40" }, { symbol: "SPY", qty: "10" },
  ]);
});

test("§10 alias hygiene [fixture]: two-stage split for cross-shadowed group keys and reductions with HAVING and ORDER BY (decision 0039, point 9)", () => {
  // The key `side` is the symbol, `price` the sum of qty and `qty` the largest price: SPY 6 and 20, QQQ 5 and 40.
  const grouped = trades.select((r) => ({ side: r.symbol, qty: r.qty, price: r.price })).groupBy("side").agg((r) => ({ price: r.qty.sum(), qty: r.price.max() }));
  const kept = grouped.filter((r) => [r.side.ne("XXX"), r.price.ge(5), r.qty.gt(15)]);
  hygienic("sorted by the reduction named price", kept.sortBy({ by: "price", dir: "desc" }), [{ side: "SPY", price: "6", qty: "20" }, { side: "QQQ", price: "5", qty: "40" }], 2);
  hygienic("sorted by the reduction named qty", kept.sortBy({ by: "qty", dir: "desc" }), [{ side: "QQQ", price: "5", qty: "40" }, { side: "SPY", price: "6", qty: "20" }], 2);
  hygienic("sorted by the key named side", kept.sortBy("side"), [{ side: "QQQ", price: "5", qty: "40" }, { side: "SPY", price: "6", qty: "20" }], 2);
  hygienic("HAVING on the reduction named qty alone", grouped.filter((r) => r.qty.lt(30)), [{ side: "SPY", price: "6", qty: "20" }], 2);
  hygienic("HAVING on the key named side alone", grouped.filter((r) => r.side.eq("QQQ")), [{ side: "QQQ", price: "5", qty: "40" }], 2);
});

test("§10 alias hygiene [fixture]: single-stage assign swapping two column names with downstream filter and sort (decision 0039)", () => {
  // price is the input qty and qty the input price: (5, 10), (1, 20), (2, 30), (3, 40); price > 1 and qty < 40 keep two.
  const swapped = trades.select("symbol", "price", "qty").assign((r) => ({ price: r.qty, qty: r.price })).filter((r) => [r.price.gt(1), r.qty.lt(40)]);
  hygienic("sorted by price", swapped.sortBy("price"), [{ symbol: "QQQ", price: "2", qty: "30" }, { symbol: "SPY", price: "5", qty: "10" }]);
  hygienic("sorted by qty, descending", swapped.sortBy({ by: "qty", dir: "desc" }), [{ symbol: "QQQ", price: "2", qty: "30" }, { symbol: "SPY", price: "5", qty: "10" }]);
});

test("§10 alias hygiene [fixture]: single-stage distinct+sort and sort+limit+shadowing projection (decision 0039)", () => {
  hygienic("distinct().sortBy(side, symbol), side being the symbol and symbol the side", trades.select((r) => ({ side: r.symbol, symbol: r.side })).distinct().sortBy("side", "symbol"), [
    { side: "QQQ", symbol: "BUY" }, { side: "SPY", symbol: "BUY" }, { side: "SPY", symbol: "SELL" },
  ]);
  // The two cheapest by price, 10 and 20, then qty is the price and price the qty.
  hygienic("sortBy(price).limit(2).select({ qty: price, price: qty })", trades.sortBy("price").limit(2).select((r) => ({ qty: r.price, price: r.qty })), [{ qty: "10", price: "5" }, { qty: "20", price: "1" }]);
});

test("§10 alias hygiene [fixture]: two-stage split when an output alias shadows a column inside an S5 groupBy or distinct key (decision 0039, point 9)", () => {
  // k is the price, a float key written as its S5 key over the input price, and the reduction beside it is named price.
  hygienic("a group key's S5 key under a reduction named after its column", trades.select((r) => ({ k: r.price, price: r.qty })).groupBy("k").agg((r) => ({ price: r.price.sum() })).sortBy("k"), [
    { k: "10", price: "5" }, { k: "20", price: "1" }, { k: "30", price: "2" }, { k: "40", price: "3" },
  ], 2);
  // fee is the price and price the fee, each a float distinct writes as its S5 key over the other's input column.
  hygienic("distinct's S5 keys over swapped names, then a sort", trades.select((r) => ({ fee: r.price, price: r.fee })).distinct().sortBy("fee"), [
    { fee: "10", price: null }, { fee: "20", price: "0.5" }, { fee: "30", price: null }, { fee: "40", price: "0.25" },
  ], 2);
});

test("§10 alias hygiene [fixture]: dropNull WHERE, groupBy, nunique, and filter after shadowing assign (decision 0039)", () => {
  // venue is the fee and fee the venue; dropNull adds WHERE on the input fee, and the reduction is named fee.
  hygienic("dropNull's WHERE under a reduction named after the key's column", trades.select((r) => ({ venue: r.fee, fee: r.venue })).groupBy("venue", { dropNull: true }).agg((r) => ({ fee: r.fee.count() })).sortBy("venue"), [
    { venue: "0.25", fee: "0" }, { venue: "0.5", fee: "1" },
  ], 2);
  hygienic("a grouping after assign({ qty: price }), its reduction named qty", trades.assign((r) => ({ qty: r.price })).groupBy("symbol").agg((r) => ({ qty: r.qty.sum(), n: count() })).sortBy("symbol"), [
    { symbol: "QQQ", qty: "70", n: "2" }, { symbol: "SPY", qty: "30", n: "2" },
  ]);
  hygienic("nunique of price after assign({ price: fee }), named price", trades.assign((r) => ({ price: r.fee })).agg((r) => ({ price: r.price.nunique() })), [{ price: "2" }]);
  hygienic("a filter after assign({ price: price * 2 })", trades.assign((r) => ({ price: r.price.mul(2) })).filter((r) => r.price.gt(50)).select("price").sortBy("price"), [{ price: "60" }, { price: "80" }]);
});

test("§10 alias hygiene [fixture]: self-referencing shadowing computed columns stay in one stage (decision 0039, point 9)", () => {
  // As people write a grouping: price is the largest price and qty the sum of qty, each reading its own column. QQQ 40 and 5, SPY 20 and 6.
  const grouped = trades.groupBy("symbol").agg((r) => ({ price: r.price.max(), qty: r.qty.sum() })).filter((r) => [r.price.gt(15), r.qty.ge(5)]);
  hygienic("price = max(price), qty = sum(qty), sorted by price", grouped.sortBy({ by: "price", dir: "desc" }), [{ symbol: "QQQ", price: "40", qty: "5" }, { symbol: "SPY", price: "20", qty: "6" }]);
  hygienic("price = max(price), qty = sum(qty), sorted by qty", grouped.sortBy({ by: "qty", dir: "desc" }), [{ symbol: "SPY", price: "20", qty: "6" }, { symbol: "QQQ", price: "40", qty: "5" }]);
  // A reader after the column that reads itself: price is 20, 40, 60, 80 and total 15, 21, 32, 43.
  hygienic("assign({ price: price * 2, total: price + qty })", trades.assign((r) => ({ price: r.price.mul(2), total: r.price.add(r.qty) })).select("price", "total").filter((r) => r.price.gt(30)).sortBy("total"), [
    { price: "40", total: "21" }, { price: "60", total: "32" }, { price: "80", total: "43" },
  ]);
  // A reader before it.
  hygienic("select({ total: price + qty, price: price * 2 })", trades.select((r) => ({ total: r.price.add(r.qty), price: r.price.mul(2) })).filter((r) => r.total.gt(20)).sortBy({ by: "price", dir: "desc" }), [
    { total: "43", price: "80" }, { total: "32", price: "60" }, { total: "21", price: "40" },
  ]);
  // The empty isIn reads its argument as every isIn does (decision 0040), so price reads price and stays in one stage; total is 11, 21, 31, 41.
  hygienic("the empty list reads its argument: assign({ price: price.isIn([]), total: price + 1 })", trades.assign((r) => ({ price: r.price.isIn([]), total: r.price.add(1) })).select("price", "total").filter((r) => r.total.gt(20)).sortBy("total"), [
    { price: "false", total: "21" }, { price: "false", total: "31" }, { price: "false", total: "41" },
  ]);
  // Nothing else reads price: qty is 5, 1, 2, 3 and price 10, 2, 4, 6.
  hygienic("assign({ price: qty * 2 }) where nothing else reads price", trades.select("symbol", "qty").assign((r) => ({ price: r.qty.mul(2) })).filter((r) => r.price.gt(4)).sortBy("price"), [
    { symbol: "QQQ", qty: "3", price: "6" }, { symbol: "SPY", qty: "5", price: "10" },
  ]);
});

test("§10 alias hygiene [fixture]: non-self-referencing shadowing computed column opens a new stage with internal aliases (decision 0039, point 9)", () => {
  // price is qty * 2 (10, 2, 4, 6) and total reads the input price (15, 21, 32, 43).
  hygienic("assign({ price: qty * 2, total: price + qty })", trades.assign((r) => ({ price: r.qty.mul(2), total: r.price.add(r.qty) })).select("price", "total").filter((r) => r.total.gt(20)).sortBy("price"), [
    { price: "2", total: "21" }, { price: "4", total: "32" }, { price: "6", total: "43" },
  ], 2);
  hygienic("a filter on price, then assign({ price: qty * 2 })", trades.filter((r) => r.price.gt(15)).assign((r) => ({ price: r.qty.mul(2) })).select("symbol", "price").filter((r) => r.price.gt(2)).sortBy("price"), [
    { symbol: "QQQ", price: "4" }, { symbol: "QQQ", price: "6" },
  ], 2);
  // Sorted by the input price (10, 20, 30, 40), then price is qty * 2: the order is the input's.
  hygienic("a sort by price, then assign({ price: qty * 2 })", trades.sortBy("price").assign((r) => ({ price: r.qty.mul(2) })).select("symbol", "price"), [
    { symbol: "SPY", price: "10" }, { symbol: "SPY", price: "2" }, { symbol: "QQQ", price: "4" }, { symbol: "QQQ", price: "6" },
  ], 2);
  hygienic("the rename path: filter(price > 15).assign({ p2: qty * 2 }).drop(price).rename({ p2: price })", trades.filter((r) => r.price.gt(15)).assign((r) => ({ p2: r.qty.mul(2) })).drop("price").rename({ p2: "price" }).select("symbol", "price").sortBy("price"), [
    { symbol: "SPY", price: "2" }, { symbol: "QQQ", price: "4" }, { symbol: "QQQ", price: "6" },
  ], 2);
});

test("§10 alias hygiene [fixture]: single-stage post-agg filter with unbound optional parameter flag in HAVING (decision 0039)", () => {
  const frame = trades.groupBy("symbol").agg((r) => ({ qty: r.qty.sum() })).filter((r) => r.qty.ge(param.optional("least"))).sortBy("symbol");
  assert.match(frame.sql().sql, / HAVING \(\{_chdf_set_least:UInt8\} = 0 OR \(ifNull\(sum\(_chdf_0\.`qty`\), 0\) >= \{least:UInt64\}\)\) ORDER BY /);
  hygienic("the flag at 0", frame, [{ symbol: "QQQ", qty: "5" }, { symbol: "SPY", qty: "6" }]);
  hygienic("the flag at 1, least 6", frame, [{ symbol: "SPY", qty: "6" }], 1, setParams(frame, { least: 6 }));
});

test("S27 [fixture]: empty isIn() and parameter keys in GROUP BY / ORDER BY are never treated as positional arguments", () => {
  // The empty list is a parameter of the printer's own, sent empty (decision 0040): in a key it is no literal, so no position. A bare false
  // was (found by the differential run of decision 0039, where a column written again put it in a key).
  const marked = trades.select((r) => ({ symbol: r.symbol, qty: r.qty, none: r.qty.isIn([]) }));
  const sorted = marked.sortBy("none", "qty").select("symbol", "none");
  const grouped = marked.groupBy("none").agg(() => ({ n: count() }));
  assert.match(sorted.sql().sql, / ORDER BY \(_chdf_0\.`qty` IN \{_chdf_p0:Array\(UInt32\)\}\) ASC NULLS LAST, /);
  assert.match(grouped.sql().sql, / GROUP BY \(_chdf_0\.`qty` IN \{_chdf_p0:Array\(UInt32\)\}\)$/);
  for (const enable_positional_arguments of both) {
    for (const enable_analyzer of both) {
      const settings = { enable_positional_arguments, enable_analyzer };
      assert.deepEqual(db.run(sorted, settings), [{ symbol: "SPY", none: "false" }, { symbol: "QQQ", none: "false" }, { symbol: "QQQ", none: "false" }, { symbol: "SPY", none: "false" }]);
      assert.deepEqual(db.run(grouped, settings), [{ none: "false", n: "4" }]);
    }
  }
  // What it replaces: a bare numeric literal in a key is a positional argument under the analyzer (Code: 36 for out-of-range 0).
  // Earlier ClickHouse releases (<= 26.8.51 / <= 26.11.6) also rejected bare `ORDER BY false` with Code: 36; ClickHouse 26.8.56+
  // and 26.11.11+ fixed `ORDER BY false` (#347), while bare `ORDER BY 0` remains a live positional-argument hazard across all versions.
  const bareZero = "SELECT symbol, false AS b FROM market.trades ORDER BY 0 SETTINGS enable_positional_arguments = 1";
  if (!onOldAnalyzer()) assert.throws(() => db.query(bareZero), /Code: 36\b.*Positional argument/s);
  // Every other value is a parameter, and a parameter in a key is the constant it holds and never a position: a column that is
  // a number, written again as a key (decision 0039), is `{_chdf_p0:UInt8}` there. Read as a position, the 2 would sort by the
  // price and give 40 first, and the 1 would group by the symbol and give two groups.
  const numbered = trades.select((r) => ({ symbol: r.symbol, price: r.price, k: lit(2, t.UInt8) })).sortBy({ by: "k", dir: "desc" }, "symbol", "price").limit(3);
  const constant = trades.select((r) => ({ symbol: r.symbol, k: lit(1, t.UInt8) })).groupBy("k").agg(() => ({ n: count() }));
  assert.match(numbered.sql().sql, / ORDER BY \{_chdf_p0:UInt8\} DESC NULLS LAST, /);
  assert.match(constant.sql().sql, / GROUP BY \{_chdf_p0:UInt8\}$/);
  for (const enable_positional_arguments of both) {
    for (const enable_analyzer of both) {
      const settings = { enable_positional_arguments, enable_analyzer };
      assert.deepEqual(db.run(numbered, settings), [{ symbol: "QQQ", price: "30", k: "2" }, { symbol: "QQQ", price: "40", k: "2" }, { symbol: "SPY", price: "10", k: "2" }]);
      assert.deepEqual(db.run(constant, settings), [{ k: "1", n: "4" }]);
    }
  }
});

test("§10 staging [fixture]: projecting derived columns after whole-table agg still returns a single row (decision 0039, point 6)", () => {
  // In one stage with no reduction left as written, the server folds the empty range to false, and the query no longer aggregates (#159).
  const derived = trades.agg((r) => ({ s: r.qty.sum() })).assign((r) => ({ t: r.s.between(7, 0) }));
  for (const frame of [derived.select("t"), derived.drop("s"), derived.drop("s").rename({ t: "u" })]) {
    const [row, ...more] = db.run(frame);
    assert.equal(more.length, 0, frame.sql().sql);
    assert.deepEqual(Object.values(row!), ["false"]);
  }
  assert.deepEqual(db.run(trades.agg((r) => ({ s: r.qty.sum() })).select((r) => ({ t: r.s.gt(100).and(r.s.lt(5)) }))), [{ t: "false" }]);
});

test("S4, S14 [fixture]: keyless agg() with foldable compound reduction comparisons returns 1 row on populated and empty tables (#159)", () => {
  // Without compiler isolation, ClickHouse < 26.11.1.1609 optimize_redundant_comparisons folds unsatisfiable comparisons over
  // reductions (e.g. sum(qty) > 7 AND sum(qty) < 0) to constant false, dropping all aggregates so the query returns N rows (or 0 on empty).
  for (const frame of [
    trades.agg((r) => ({ b: r.qty.sum().gt(7).and(r.qty.sum().lt(0)) })),
    trades.agg((r) => ({ b: r.qty.sum().eq(7).and(r.qty.sum().eq(0)) })),
    trades.agg((r) => ({ b: r.qty.sum().between(7, 0) })),
  ]) {
    assert.equal(frame.sql().sql.split("SELECT ").length - 1, 2, frame.sql().sql);
    assert.deepEqual(db.run(frame), [{ b: "false" }], frame.sql().sql);
  }
  assert.deepEqual(db.run(trades.agg((r) => ({ b: r.qty.sum().gt(7).and(r.qty.sum().lt(0)).not() }))), [{ b: "true" }]);

  // Bare aggregate measure alongside a compound measure stays single-stage and still returns 1 row.
  const bareSibling = trades.agg((r) => ({ n: count(), b: r.qty.sum().gt(7).and(r.qty.sum().lt(0)) }));
  assert.equal(bareSibling.sql().sql.split("SELECT ").length - 1, 1, bareSibling.sql().sql);
  assert.deepEqual(db.run(bareSibling), [{ n: "4", b: "false" }]);

  // Populated and empty tables across arithmetic, casts, fillNull, coalesce, greatest, least, decimal div, ln, round, and aggFn.
  db.exec("DROP TABLE IF EXISTS market.agg159_pop");
  db.exec("DROP TABLE IF EXISTS market.agg159_empty");
  db.exec("CREATE TABLE market.agg159_pop (qty Int32, price Nullable(Float64), dec Decimal(18, 2)) ENGINE = Memory");
  db.exec("CREATE TABLE market.agg159_empty (qty Int32, price Nullable(Float64), dec Decimal(18, 2)) ENGINE = Memory");
  db.exec("INSERT INTO market.agg159_pop VALUES (1, 10, 1.50), (2, 20, 2.50), (3, NULL, 3.00), (4, 30, 4.00)");

  try {
    const cat = catalog(pull(db, ["market"], { pulledAt: "2026-12-15T00:00:00Z", stats: false })) as any;
    const runAll = (tblName: "agg159_pop" | "agg159_empty") => {
      const tbl = tableRef("market", tblName, { qty: t.Int32, price: t.Nullable(t.Float64), dec: t.Decimal(18, 2) });
      const q = tbl.agg((r) => ({
        gtLt: r.qty.sum().gt(7).and(r.qty.sum().lt(0)),
        eqEq: r.qty.sum().eq(7).and(r.qty.sum().eq(0)),
        btw: r.qty.sum().between(7, 0),
        coal: coalesce(r.price.mean(), r.qty.sum().cast(t.Float64)),
        gr: greatest(r.qty.sum(), count().cast(t.Int64).add(5n)),
        ls: least(r.qty.sum(), count().cast(t.Int64).add(5n)),
        fn: r.price.mean().fillNull(99.5),
        dv: r.qty.sum().div(2),
        dd: r.dec.sum().div(2),
        cs: r.qty.sum().cast(t.Float64).add(0.5),
        asF: r.qty.sum().add(1).as(t.Int64),
        rnd: r.price.mean().fillNull(1.234).round(1),
        lnv: r.qty.sum().add(1).ln(),
      }));
      const qAggFn = cat.db.market[tblName].agg((r: any) => ({
        af: aggFn.sumOrNull!(r.qty).as(t.Nullable(t.Int64)).fillNull(0n).gt(7).and(aggFn.sumOrNull!(r.qty).as(t.Nullable(t.Int64)).fillNull(0n).lt(0)),
        cnt: aggFn.count(r.qty).as(t.UInt64).gt(7).and(aggFn.count(r.qty).as(t.UInt64).lt(0)),
      }));
      return { row: db.run(q), aggFnRow: db.run(qAggFn) };
    };

    const pop = runAll("agg159_pop");
    assert.equal(pop.row.length, 1);
    assert.equal(pop.row[0]!["gtLt"], "false");
    assert.equal(pop.row[0]!["eqEq"], "false");
    assert.equal(pop.row[0]!["btw"], "false");
    assert.equal(pop.row[0]!["coal"], "20");
    assert.equal(pop.row[0]!["gr"], "10");
    assert.equal(pop.row[0]!["ls"], "9");
    assert.equal(pop.row[0]!["fn"], "20");
    assert.equal(pop.row[0]!["dv"], "5");
    assert.equal(pop.row[0]!["dd"], "5.5");
    assert.equal(pop.row[0]!["cs"], "10.5");
    assert.equal(pop.row[0]!["asF"], "11");
    assert.equal(pop.row[0]!["rnd"], "20");
    assert.ok(Math.abs(Number(pop.row[0]!["lnv"]) - Math.log(11)) < 1e-6);
    assert.deepEqual(pop.aggFnRow, [{ af: "false", cnt: "false" }]);

    const emp = runAll("agg159_empty");
    assert.equal(emp.row.length, 1);
    assert.equal(emp.row[0]!["gtLt"], "false");
    assert.equal(emp.row[0]!["eqEq"], "false");
    assert.equal(emp.row[0]!["btw"], "false");
    assert.equal(emp.row[0]!["coal"], "0");
    assert.equal(emp.row[0]!["gr"], "5");
    assert.equal(emp.row[0]!["ls"], "0");
    assert.equal(emp.row[0]!["fn"], "99.5");
    assert.equal(emp.row[0]!["dv"], "0");
    assert.equal(emp.row[0]!["dd"], "0");
    assert.equal(emp.row[0]!["cs"], "0.5");
    assert.equal(emp.row[0]!["asF"], "1");
    assert.equal(emp.row[0]!["rnd"], "1.2");
    assert.equal(emp.row[0]!["lnv"], "0");
    assert.deepEqual(emp.aggFnRow, [{ af: "false", cnt: "false" }]);
  } finally {
    db.exec("DROP TABLE IF EXISTS market.agg159_pop");
    db.exec("DROP TABLE IF EXISTS market.agg159_empty");
  }
});

/**
 * Two tables whose columns have names an expression could have: `0`, which is what 26.8 without the analyzer names a filter that
 * folds to false, and `false`, the literal the empty isIn is written as. Three rows each, b never NULL.
 */
const unsafeTables = (() => {
  let made: { zero: ReturnType<typeof tableRef<{ "0": typeof t.Bool; b: typeof t.Float64; g: typeof t.String }>>; named: ReturnType<typeof tableRef<{ false: typeof t.UInt8; b: typeof t.Float64; g: typeof t.String }>> } | undefined;
  return () => {
    if (made) return made;
    db.exec("CREATE TABLE market.unsafe_zero (`0` Bool, b Float64, g String) ENGINE = Memory");
    db.exec("INSERT INTO market.unsafe_zero VALUES (true, 1.5, 'x'), (false, 2.5, 'y'), (true, 3.5, 'y')");
    db.exec("CREATE TABLE market.unsafe_false (`false` UInt8, b Float64, g String) ENGINE = Memory");
    db.exec("INSERT INTO market.unsafe_false VALUES (1, 1.5, 'x'), (0, 2.5, 'y'), (1, 3.5, 'y')");
    made = {
      zero: tableRef("market", "unsafe_zero", { "0": t.Bool, b: t.Float64, g: t.String }),
      named: tableRef("market", "unsafe_false", { false: t.UInt8, b: t.Float64, g: t.String }),
    };
    return made;
  };
})();

test("§10 staging [fixture]: tables with columns named '0' or 'false' isolate scans so constant-folded filters cannot bind to them (decision 0039, point 10)", () => {
  const { zero, named } = unsafeTables();
  for (const [what, table] of [["a column named 0", zero], ["a column named false", named]] as const) {
    const frame = table as unknown as typeof zero;
    // b is never NULL and the list is empty: no row, though each folds to a constant.
    hygienic(`${what}: isNull() of a column that cannot be NULL`, frame.filter((r) => r.b.isNull()), [], 2);
    hygienic(`${what}: the empty list, written`, frame.filter((r) => r.b.isIn([])), [], 2);
    hygienic(`${what}: a list bound empty`, frame.filter((r) => r.b.isIn(param("l"))).bind({ l: [] }), [], 2);
    // The optional parameter omitted when it runs: its criterion goes, and what is left, b IS NULL, holds of no row. Set to 2.5, one row.
    const flagged = frame.filter((r) => r.b.eq(param.optional("p")).or(r.b.isNull())).select("g", "b");
    hygienic(`${what}: an optional parameter's flag form, at 0`, flagged, [], 2);
    hygienic(`${what}: the same flag at 1, p 2.5`, flagged, [{ g: "y", b: "2.5" }], 2, setParams(flagged, { p: 2.5 }));
    // After a grouping, on its key: HAVING that folds. And a count of every row with a filter that folds.
    hygienic(`${what}: a filter on a group key after a grouping`, frame.groupBy("g").agg(() => ({ n: count() })).filter((r) => r.g.isIn([])), [], 2);
    hygienic(`${what}: count() of every row, then a filter that folds`, frame.agg(() => ({ n: count() })).filter((r) => r.n.isIn([])), [], 3);
    // And what does not fold is right too: two rows have b over 2.
    hygienic(`${what}: a filter that does not fold`, frame.filter((r) => r.b.gt(2)).select("g", "b").sortBy("b"), [{ g: "y", b: "2.5" }, { g: "y", b: "3.5" }], 2);
  }
});

test("§10 staging [fixture]: filter after ungrouped agg opens a new stage instead of folding into HAVING (decision 0039, point 10)", () => {
  // count() of trades is 4. A filter that folds to false leaves no row; one that holds leaves the row.
  hygienic("agg({ n: count() }).filter(n in [])", trades.agg(() => ({ n: count() })).filter((r) => r.n.isIn([])), [], 2);
  hygienic("agg({ n: count() }).filter(n > 2)", trades.agg(() => ({ n: count() })).filter((r) => r.n.gt(2)), [{ n: "4" }], 2);
  // The same predicate before the grouping is a count over no rows: one row of 0, which is meant.
  hygienic("filter(qty in []).agg({ n: count() })", trades.filter((r) => r.qty.isIn([])).agg(() => ({ n: count() })), [{ n: "0" }]);
});

test("S3, S11 [fixture]: nunique() on a Nullable column excludes NULL over grouped or distinct stages regardless of optimize_uniq_to_count (decision 0040)", () => {
  // venue is NYSE, ARCA, NULL, NULL: two values.
  const frames = [
    ["over a grouping by venue", trades.groupBy("venue").agg(() => ({ n: count() })).agg((r) => ({ u: r.venue.nunique() }))],
    ["over distinct venues", trades.select("venue").distinct().agg((r) => ({ u: r.venue.nunique() }))],
    ["over valueCounts of venue", trades.valueCounts("venue").agg((r) => ({ u: r.value.nunique() }))],
    ["in one stage", trades.agg((r) => ({ u: r.venue.nunique() }))],
  ] as const;
  for (const [what, frame] of frames) {
    assert.match(frame.sql().sql, /uniqExactIf\(/, what);
    for (const enable_analyzer of both) for (const optimize_uniq_to_count of both) assert.deepEqual(db.run(frame as never, { enable_analyzer, optimize_uniq_to_count }), [{ u: "2" }], `${what}, analyzer ${enable_analyzer}, optimize_uniq_to_count ${optimize_uniq_to_count}`);
  }
});

test("§10 lowering [fixture]: isNull() and notNull() on non-Nullable columns work in WHERE and filtered reductions under both analyzers (decision 0040)", () => {
  // A Memory table of the generated shape: b is a DateTime64 that is never NULL, and c is 2 in two rows, x's and z's. A server compiles
  // an expression once it has met it three times (compile_expressions), and error 44 is what the compiled, folded `(b IS NULL)` does
  // under the old analyzer (experiment E18, compiled.ts): so each is asked as the server stands and compiled at first sight.
  db.exec("CREATE TABLE market.lowering_null (s String, b DateTime64(3), c Int8) ENGINE = Memory");
  db.exec("INSERT INTO market.lowering_null VALUES ('x', '2026-01-01 00:00:00', 2), ('y', '2026-01-01 00:00:01', 3), ('z', '2026-01-01 00:00:02', 2)");
  const table = tableRef("market", "lowering_null", { s: t.String, b: t.DateTime64(3), c: t.Int8 });
  const frame = table.filter((r) => [r.b.notNull(), r.c.eq(param("p"))]).bind({ p: 2 }).agg((r) => ({ k: r.s.nunique().where(r.b.notNull()), z: count().where(r.b.isNull()) }));
  // Tested over toNullable, so the server tests each row and nothing is a constant in one place and a column in another (decision 0040).
  assert.match(frame.sql().sql, /\(toNullable\(_chdf_0\.`b`\) IS NULL\)/);
  for (const enable_analyzer of both) {
    for (const compiled of [{}, { min_count_to_compile_expression: 0 }] as Record<string, number>[]) {
      assert.deepEqual(db.run(frame, { enable_analyzer, ...compiled }), [{ k: "2", z: "0" }], `analyzer ${enable_analyzer} ${JSON.stringify(compiled)}`);
    }
  }
});

test("S27 [fixture]: projected empty isIn() works with both folding and row-keeping WHERE filters under both analyzers (decision 0040)", () => {
  // No row: the list is empty. qty over 2 keeps 5 and 3, and v is false in each (#78).
  const marked = trades.assign((r) => ({ v: r.qty.isIn([]) }));
  for (const enable_analyzer of both) {
    assert.deepEqual(db.run(marked.filter((r) => [r.qty.gt(0), r.qty.isIn([])]).select("qty", "v"), { enable_analyzer }), [], `analyzer ${enable_analyzer}`);
    assert.deepEqual(db.run(marked.filter((r) => r.qty.gt(2)).select("qty", "v").sortBy("qty"), { enable_analyzer }), [{ qty: "3", v: "false" }, { qty: "5", v: "false" }], `analyzer ${enable_analyzer}`);
  }
});

test("S4 [fixture]: whole-table agg whose only measure is isNull() or empty isIn() of a reduction always returns one row under both analyzers (decision 0040)", () => {
  // trades has four rows; its empty twin none. qty's sum is never NULL and no number is in the empty list: false in the one row.
  db.exec("CREATE TABLE market.trades_none AS market.trades");
  const none = tableRef("market", "trades_none", { qty: t.UInt32, fee: t.Nullable(t.Float64) });
  for (const [what, table] of [["over rows", trades], ["over none", none]] as const) {
    const frame = table as unknown as typeof none;
    for (const enable_analyzer of both) {
      assert.deepEqual(db.run(frame.agg((r) => ({ z: r.qty.sum().isNull() })), { enable_analyzer }), [{ z: "false" }], `${what}: isNull of a sum, analyzer ${enable_analyzer}`);
      assert.deepEqual(db.run(frame.agg((r) => ({ z: r.qty.sum().isIn([]) })), { enable_analyzer }), [{ z: "false" }], `${what}: an empty isIn of a sum, analyzer ${enable_analyzer}`);
      assert.deepEqual(db.run(frame.agg(() => ({ z: count().isIn([]) })), { enable_analyzer }), [{ z: "false" }], `${what}: an empty isIn of count(), analyzer ${enable_analyzer}`);
    }
  }
});

test("S27 [fixture]: grouping by Nullable isIn() (literal empty, bound empty, or non-empty) alongside a measure on the same column works under both analyzers (seed 3550, decision 0040)", () => {
  // Rows (NULL, 1), (2, 2), (3, 3) of (n, c), and an empty twin. No value is in the empty list, NULL included: one group, false, whose
  // sum of n is 2 + 3. In [2]: NULL is NULL's own group (the sum of no value is 0), 2 is in it, 3 is not.
  db.exec("CREATE TABLE market.guarded (n Nullable(Int8), c Int8) ENGINE = Memory");
  db.exec("INSERT INTO market.guarded VALUES (NULL, 1), (2, 2), (3, 3)");
  db.exec("CREATE TABLE market.guarded_none AS market.guarded");
  const of = (name: string) => tableRef("market", name, { n: t.Nullable(t.Int8), c: t.Int8 });
  const byKey = (rows: readonly Record<string, unknown>[]) => [...rows].sort((a, b) => String(a["b"]).localeCompare(String(b["b"])));
  for (const [name, due] of [["guarded", true], ["guarded_none", false]] as const) {
    const table = of(name);
    const written = table.assign((r) => ({ b: r.n.isIn([]) })).groupBy("b").agg((r) => ({ s: r.n.sum(), k: count() }));
    const bound = table.assign((r) => ({ b: r.n.isIn(param("l")) })).groupBy("b").agg((r) => ({ s: r.n.sum(), k: count() }));
    // The guard as the printer writes it: no operand that decides it alone, so nothing folds (decision 0040, #145).
    assert.match(written.sql().sql, /GROUP BY \(\(\(_chdf_0\.`n` IN \{_chdf_p0:Array\(Int8\)\}\) OR \(isNull\(_chdf_0\.`n`\) AND NULL\)\) AND materialize\(notEmpty\(\{_chdf_p0:Array\(Int8\)\}\)\)\)$/);
    for (const enable_analyzer of both) {
      for (const transform_null_in of both) {
        // Guard holds S27 semantics under both transform_null_in = 0 and transform_null_in = 1 (#145).
        const settings = { enable_analyzer, transform_null_in };
        const empty = due ? [{ b: "false", s: "5", k: "3" }] : [];
        assert.deepEqual(db.run(written, settings), empty, `${name}: the written empty list, analyzer ${enable_analyzer}, transform_null_in ${transform_null_in}`);
        assert.deepEqual(db.run(bound.bind({ l: [] }), settings), empty, `${name}: a list bound empty, analyzer ${enable_analyzer}, transform_null_in ${transform_null_in}`);
        const holding = due ? [{ b: "false", s: "3", k: "1" }, { b: "true", s: "2", k: "1" }, { b: null, s: "0", k: "1" }] : [];
        assert.deepEqual(byKey(db.run(bound.bind({ l: [2] }), settings)), byKey(holding), `${name}: a list bound to [2], analyzer ${enable_analyzer}, transform_null_in ${transform_null_in}`);
      }
    }
  }
});

test("§10 lowering [fixture]: non-Nullable isNull() and empty isIn() filters still reference their column so an undeclared '0' column cannot hijack them (decision 0040)", () => {
  // Rows (1, 1, x), (2, 2, y), (0, 3, z) of (`0`, b, s): b is never NULL and no b is in the empty list, so no row passes either filter.
  db.exec("CREATE TABLE market.undeclared_zero (`0` UInt8, b UInt8, s String) ENGINE = Memory");
  db.exec("INSERT INTO market.undeclared_zero VALUES (1, 1, 'x'), (2, 2, 'y'), (0, 3, 'z')");
  const table = tableRef("market", "undeclared_zero", { b: t.UInt8, s: t.String });
  for (const enable_analyzer of both) {
    assert.deepEqual(db.run(table.filter((r) => r.b.isNull()).agg(() => ({ n: count() })), { enable_analyzer }), [{ n: "0" }], `isNull, analyzer ${enable_analyzer}`);
    assert.deepEqual(db.run(table.filter((r) => r.b.isIn([])).agg(() => ({ n: count() })), { enable_analyzer }), [{ n: "0" }], `an empty isIn, analyzer ${enable_analyzer}`);
  }
  // What a lowering cannot help (spec §17, #162): where the only criterion that names b is removed because its parameter was omitted
  // (S26), what is left is the user's comparison of two literals, the statement names no column, and the old analyzer counts the rows
  // whose 0 is not zero. 0 is due; 26.8 with the analyzer off counts 2 (measured on port 28125). If this fails there, the server no
  // longer does it, and only that half goes.
  const oldAnalyzerHere = db.query("SELECT is_obsolete FROM system.settings WHERE name = 'enable_analyzer'")[0]?.["is_obsolete"] === "0";
  const removed = table.filter((r) => r.b.eq(param.optional("p", t.UInt8)).or(lit(1, t.UInt8).eq(lit(2, t.UInt8)))).agg(() => ({ n: count() })).bind({ p: undefined });
  for (const enable_analyzer of both) assert.deepEqual(db.run(removed, { enable_analyzer }), [{ n: oldAnalyzerHere && enable_analyzer === 0 ? "2" : "0" }], `the criterion removed, analyzer ${enable_analyzer}`);
});

/**
 * Two tables a join is checked on (S6 to S9). The left: a key that can be NULL, a float key with 0, -0, NaN and NULL, and the
 * largest UInt64. The right: the key 1 twice, a NULL key, a float key with -0, 0, NaN and 1.5, and an Int64 with -1, which is the
 * largest UInt64 where a key is brought to one of the two types and wraps.
 */
const joinTables = (() => {
  let made = false;
  return () => {
    if (!made) {
      db.exec("CREATE TABLE market.jl (id UInt8, k Nullable(Int32), f Nullable(Float64), u UInt64) ENGINE = Memory");
      db.exec("INSERT INTO market.jl VALUES (1, 1, 0., 18446744073709551615), (2, 2, -0., 1), (3, NULL, nan, 2), (4, 4, NULL, 3)");
      db.exec("CREATE TABLE market.jr (k Nullable(Int32), f Nullable(Float64), i Int64, v String, n UInt8) ENGINE = Memory");
      db.exec("INSERT INTO market.jr VALUES (1, -0., -1, 'one', 1), (1, 0., 1, 'uno', 2), (NULL, nan, 2, 'none', 3), (5, 1.5, 3, 'five', 4)");
      made = true;
    }
    return {
      l: tableRef("market", "jl", { id: t.UInt8, k: t.Nullable(t.Int32), f: t.Nullable(t.Float64), u: t.UInt64 }),
      r: tableRef("market", "jr", { k: t.Nullable(t.Int32), f: t.Nullable(t.Float64), i: t.Int64, v: t.String, n: t.UInt8 }),
    };
  };
})();

/** Every way a server may be told to join: each algorithm, each default strictness, each value of join_use_nulls. */
const JOIN_SETTINGS = ["default", "hash", "parallel_hash", "partial_merge", "full_sorting_merge", "grace_hash"].flatMap((join_algorithm) =>
  ["ALL", "ANY"].flatMap((join_default_strictness) => both.map((join_use_nulls) => ({ join_algorithm, join_default_strictness, join_use_nulls }))),
);

test("S6, S7, S8, S9 [fixture]: inner/left/semi/anti joins handle duplicate keys, NULL keys, and unmatched right NULLs identically across all join settings", () => {
  const { l, r } = joinTables();
  const cut = (rows: Record<string, unknown>[]) => rows.map((row) => Object.values(row).join(" "));
  for (const settings of JOIN_SETTINGS) {
    const said = JSON.stringify(settings);
    // The key 1 is twice on the right, so the left row with it is there twice (S7: ALL, whatever the default); 2, NULL and 4 meet
    // nothing (S6), and their right columns are NULL, not an empty string or 0 (S8). The keys are one column, the left's (S9).
    assert.deepEqual(db.run(l.join(r, { on: "k", how: "left" }).select("id", "k", "v", "n", "f_right").sortBy("id", "n"), settings), [
      { id: "1", k: "1", v: "one", n: "1", f_right: "-0" }, { id: "1", k: "1", v: "uno", n: "2", f_right: "0" },
      { id: "2", k: "2", v: null, n: null, f_right: null }, { id: "3", k: null, v: null, n: null, f_right: null }, { id: "4", k: "4", v: null, n: null, f_right: null },
    ], said);
    assert.deepEqual(cut(db.run(l.join(r, { on: "k" }).select("id", "v").sortBy("id", "v"), settings)), ["1 one", "1 uno"], said);
    // NULL-safe, the NULL keys meet.
    assert.deepEqual(cut(db.run(l.join(r, { on: "k", nullsEqual: true }).select("id", "v").sortBy("id", "v"), settings)), ["1 one", "1 uno", "3 none"], said);
    // A float key is compared as eq compares it (S27): 0 and -0 meet both zeros, and NaN and NULL meet nothing.
    assert.deepEqual(cut(db.run(l.join(r, { on: "f" }).select("id", "v").sortBy("id", "v"), settings)), ["1 one", "1 uno", "2 one", "2 uno"], said);
    // A semi join gives a left row that met one once, and an anti join those that met none, the NULL key among them.
    assert.deepEqual(cut(db.run(l.join(r, { on: "k", how: "semi" }).select("id").sortBy("id"), settings)), ["1"], said);
    assert.deepEqual(cut(db.run(l.join(r, { on: "k", how: "anti" }).select("id").sortBy("id"), settings)), ["2", "3", "4"], said);
    assert.deepEqual(cut(db.run(l.join(r, { on: "k", how: "anti", nullsEqual: true }).select("id").sortBy("id"), settings)), ["2", "4"], said);
    assert.deepEqual(cut(db.run(l.join(r, { on: "f", how: "semi" }).select("id").sortBy("id"), settings)), ["1", "2"], said);
    // A condition on the right side is part of what meets: a left row whose matches it refuses keeps its NULLs, or is in the anti join.
    assert.deepEqual(db.run(l.join(r, { on: "k", how: "left", where: (_l, rr) => rr.n.gt(1) }).select("id", "v").sortBy("id"), settings), [
      { id: "1", v: "uno" }, { id: "2", v: null }, { id: "3", v: null }, { id: "4", v: null },
    ], said);
    assert.deepEqual(cut(db.run(l.join(r, { on: "k", how: "semi", where: (_l, rr) => rr.n.gt(2) }).select("id"), settings)), [], said);
    assert.deepEqual(cut(db.run(l.join(r, { on: "k", how: "anti", where: (_l, rr) => rr.n.gt(2) }).select("id").sortBy("id"), settings)), ["1", "2", "3", "4"], said);
    // In an inner join a condition may read both sides.
    assert.deepEqual(cut(db.run(l.join(r, { on: "k", where: (ll, rr) => ll.id.lt(rr.n) }).select("id", "v"), settings)), ["1 uno"], said);
    // Keys of two integer types are each brought to one that holds both: the largest UInt64 is not the Int64 -1.
    assert.deepEqual(cut(db.run(l.join(r.select("i", "v").rename({ i: "u" }), { on: "u" }).select("id", "v").sortBy("id"), settings)), ["2 uno", "3 none", "4 five"], said);
    // A side that is a reduction, and a join of a join: each side is a subquery of its own, and the names are as S9 gives them.
    assert.deepEqual(db.run(l.join(r.groupBy("k").agg(() => ({ c: count() })), { on: "k", how: "left", expect: "m:1" }).select("id", "c").sortBy("id"), settings), [
      { id: "1", c: "2" }, { id: "2", c: null }, { id: "3", c: null }, { id: "4", c: null },
    ], said);
    assert.deepEqual(cut(db.run(l.join(r, { on: "k" }).join(r.select("v", "n"), { on: "v" }).select("id", "v", "n", "n_right").sortBy("id", "n"), settings)), ["1 one 1 1", "1 uno 2 2"], said);
  }
  // The right columns of a left join can be NULL, and say so; the keys are the left's.
  const typed = db.typed(l.join(r, { on: "k", how: "left" }).sql().sql);
  assert.deepEqual(typed.types, { id: "UInt8", k: "Nullable(Int32)", f: "Nullable(Float64)", u: "UInt64", f_right: "Nullable(Float64)", i: "Nullable(Int64)", v: "Nullable(String)", n: "Nullable(UInt8)" });
  // The controls: what the server does with a float key and with strictness as it comes. Compared by its bits, 0 meets 0, -0 meets
  // -0, and NaN meets NaN; and ANY gives the left row with the key 1 once.
  assert.deepEqual(cut(db.query("SELECT L.id, R.v FROM market.jl AS L INNER JOIN market.jr AS R ON L.f = R.f ORDER BY L.id, R.v SETTINGS join_algorithm = 'hash'")), serverAtLeast(26, 12) ? ["1 one", "1 uno", "2 one", "2 uno", "3 none"] : ["1 uno", "2 one", "3 none"]);
  assert.deepEqual(cut(db.query("SELECT L.id, R.v FROM market.jl AS L ANY LEFT JOIN market.jr AS R ON L.k = R.k WHERE L.id = 1")).length, 1);
});

/**
 * Two tables whose columns of one name are of two types that compare (S27), the pairs A11b lowers (#196). Each pair holds a value
 * the server's own conversion of the two keys to one type would meet wrongly, or not at all: an Int64 past 2^53 beside the float
 * it rounds to, the largest UInt64 beside a Float32, a decimal with a fraction beside an integer, an Enum's label beside text that
 * differs only in case, a Date32 before 1970, one instant in two zones and two precisions; and NaN, NULL and -0.
 */
const pairTables = (() => {
  let made = false;
  return () => {
    if (!made) {
      db.exec("CREATE TABLE market.kl (id UInt8, i Nullable(Int64), u UInt64, d Decimal(9, 2), p Decimal(9, 2), e Enum8('open' = 1, 'paid' = 2), day Date, at DateTime('UTC'), f Nullable(Float64)) ENGINE = Memory");
      db.exec(`INSERT INTO market.kl VALUES
        (1, 3, 3, 3.00, 1.50, 'open', '2026-01-01', '2026-01-01 00:00:00', 1.),
        (2, 9007199254740993, 18446744073709551615, 3.50, 2.25, 'paid', '2149-06-06', '2026-01-01 00:00:01', nan),
        (3, NULL, 0, -12.00, 0.00, 'open', '1970-01-01', '1970-01-01 00:00:00', NULL),
        (4, -1, 16777217, 0.01, -1.00, 'paid', '2024-02-29', '2106-02-07 06:28:15', -0.)`);
      db.exec("CREATE TABLE market.kr (v String, i Nullable(Float64), u Float32, d Nullable(Int64), p Decimal(18, 4), e String, day Date32, at DateTime64(3, 'Asia/Tokyo'), f Nullable(Float64)) ENGINE = Memory");
      db.exec(`INSERT INTO market.kr VALUES
        ('a', 3., 3., 3, 1.5, 'open', '2026-01-01', '2026-01-01 09:00:00.000', 0.),
        ('b', 9007199254740992., 18446744073709551616., NULL, 2.2501, 'Open', '1969-12-31', '2026-01-01 09:00:01.001', nan),
        ('c', nan, nan, -12, 0, 'x', '2149-06-06', '1970-01-01 09:00:00.000', NULL),
        ('d', -1., 16777216., 0, -1, 'paid', '2024-02-29', '2106-02-07 15:28:15.000', 1.),
        ('e', NULL, 0.5, 4, -1, 'open', '2026-01-01', '2026-01-01 09:00:01.000', -0.)`);
      made = true;
    }
    return {
      l: tableRef("market", "kl", { id: t.UInt8, i: t.Nullable(t.Int64), u: t.UInt64, d: t.Decimal(9, 2), p: t.Decimal(9, 2), e: t.Enum("open", "paid"), day: t.Date, at: t.DateTime("UTC"), f: t.Nullable(t.Float64) }),
      r: tableRef("market", "kr", { v: t.String, i: t.Nullable(t.Float64), u: t.Float32, d: t.Nullable(t.Int64), p: t.Decimal(18, 4), e: t.String, day: t.Date32, at: t.DateTime64(3, "Asia/Tokyo"), f: t.Nullable(t.Float64) }),
    };
  };
})();

test("S6, S27 [fixture]: cross-type join keys (int/float/decimal, Enum/String, Date/Date32, mixed DateTime) match per eq() across all join settings", () => {
  const { l, r } = pairTables();
  const oldAnalyzer = db.query("SELECT is_obsolete FROM system.settings WHERE name = 'enable_analyzer'")[0]?.["is_obsolete"] === "0";
  // Each pair of rows that meets, as the left row's id and the right row's letter, or - where the left row met nothing.
  const pairs = (frame: any, settings: Record<string, string | number>): string[] => db.run(frame.select("id", "v").sortBy("id", "v"), settings).map((row) => `${row["id"]}${row["v"] ?? "-"}`);
  for (const settings of JOIN_SETTINGS) {
    const said = JSON.stringify(settings);
    const on = (key: "i" | "u" | "d" | "p" | "e" | "day" | "at", nullsEqual = false): string[] => pairs(l.join(r.select("v", key), { on: key, nullsEqual }), settings);
    // An Int64 meets the float that is its value: not 2^53 + 1 beside 2^53, nor NaN; NULL-safe, NULL meets NULL and NaN still nothing.
    assert.deepEqual(on("i"), ["1a", "4d"], said);
    assert.deepEqual(on("i", true), ["1a", "3e", "4d"], said);
    // A UInt64 beside a Float32: not 2^64 - 1 beside 2^64, 2^24 + 1 beside 2^24, 0 beside 0.5.
    assert.deepEqual(on("u"), ["1a"], said);
    // A decimal meets the integer that is its value, and one with a fraction meets nothing, NULL-safe not even NULL.
    assert.deepEqual(on("d"), ["1a", "3c"], said);
    assert.deepEqual(on("d", true), ["1a", "3c"], said);
    // Decimals of other places by their value: 1.50 is 1.5000, and 2.25 is not 2.2501.
    assert.deepEqual(on("p"), ["1a", "3c", "4d", "4e"], said);
    // An Enum by its label, which "Open" is not.
    assert.deepEqual(on("e"), ["1a", "1e", "2d", "3a", "3e", "4d"], said);
    // A Date beside a Date32 by its day: the last Date there is meets it, and 1969-12-31 meets nothing.
    assert.deepEqual(on("day"), ["1a", "1e", "2c", "4d"], said);
    // A DateTime in UTC beside a DateTime64(3) in Tokyo by the instant: one second is not a second and a millisecond, and the last
    // second a DateTime holds meets.
    assert.deepEqual(on("at"), ["1a", "2e", "3c", "4d"], said);
    // A float key, NULL-safe: NULL meets NULL, -0 meets both zeros, and NaN meets nothing, in a left join and an anti join too.
    assert.deepEqual(pairs(l.join(r.select("v", "f"), { on: "f", nullsEqual: true }), settings), ["1d", "3c", "4a", "4e"], said);
    assert.deepEqual(pairs(l.join(r.select("v", "f"), { on: "f", how: "left", nullsEqual: true }), settings), ["1d", "2-", "3c", "4a", "4e"], said);
    assert.deepEqual(db.run(l.join(r.select("f"), { on: "f", how: "anti", nullsEqual: true }).select("id"), settings), [{ id: "2" }], said);
  }
  // A key not compared as it is is a column its side computes, and not an expression of ON: the old analyzer computes one in ON as a
  // column of its side's block, so the same constant where the SELECT needs a constant is a column there (error 44). Here the scale
  // 4 of the key beside a Decimal(18, 4) is the scale of the product the weighted mean of a Decimal(9, 2) sums.
  for (const enable_analyzer of oldAnalyzer ? both : [1]) {
    assert.deepEqual(db.run(l.join(r.select("v", "p"), { on: "p" }).agg((row) => ({ w: row.p.wavg(row.p) })), { enable_analyzer }), [{ w: "-8.5" }], `analyzer ${enable_analyzer}`);
  }
  // The controls: the server's own conversion of the keys to one type. A Date and a Date32 meet as eq says, but an Int64 or a
  // UInt64 has no supertype with a float (error 386, and 53 with the old analyzer).
  assert.deepEqual(db.query("SELECT L.id, R.v FROM market.kl AS L INNER JOIN market.kr AS R ON L.day = R.day ORDER BY L.id, R.v").map((row) => `${row["id"]}${row["v"]}`), ["1a", "1e", "2c", "4d"]);
  for (const key of ["i", "u"]) assert.throws(() => db.query(`SELECT L.id FROM market.kl AS L INNER JOIN market.kr AS R ON L.${key} = R.${key}`), /Code: (386|53)\b/, key);
});

test("S6, S8 [fixture]: left-, right-, and two-sided join where predicates treat NULL as false across all join settings", () => {
  const { l, r } = pairTables();
  for (const settings of JOIN_SETTINGS) {
    const said = JSON.stringify(settings);
    const ids = (frame: any): string[] => db.run(frame.select("id").sortBy("id"), settings).map((row) => String(row["id"]));
    // On the label, where the left row's id is past 2: the first two meet nothing, and keep their row with NULL beside it.
    assert.deepEqual(db.run(l.join(r.select("v", "e"), { on: "e", how: "left", where: (ll) => ll.id.gt(2) }).select("id", "v").sortBy("id", "v"), settings).map((row) => `${row["id"]}${row["v"] ?? "-"}`), ["1-", "2-", "3a", "3e", "4d"], said);
    assert.deepEqual(ids(l.join(r.select("e"), { on: "e", how: "semi", where: (ll) => ll.id.gt(2) })), ["3", "4"], said);
    assert.deepEqual(ids(l.join(r.select("e"), { on: "e", how: "anti", where: (ll) => ll.id.gt(2) })), ["1", "2"], said);
    // A condition that is NULL holds no more than one that is false: f is NULL in the third row, NaN in the second and -0 in the fourth.
    assert.deepEqual(ids(l.join(r.select("day"), { on: "day", how: "anti", where: (ll) => ll.f.gt(0) })), ["2", "3", "4"], said);
    // Beside a condition on the right side, each in its place.
    assert.deepEqual(db.run(l.join(r.select("v", "e"), { on: "e", how: "left", where: (ll, rr) => [ll.id.gt(1), rr.v.ne("e")] }).select("id", "v").sortBy("id", "v"), settings).map((row) => `${row["id"]}${row["v"] ?? "-"}`), ["1-", "2d", "3a", "4d"], said);
  }
  // Two-sided where on left, semi, anti, and full joins now lowers via single-pass windows (decision 0094).
  for (const settings of JOIN_SETTINGS) {
    const said = JSON.stringify(settings);
    const leftTwo = db.run(l.join(r.select("v", "e", "d"), { on: "e", how: "left", where: (ll, rr) => ll.d.lt(rr.d) }).select("id", "v").sortBy("id", "v"), settings).map((row) => `${row["id"]}${row["v"] ?? "-"}`);
    // l: 1(open,d=3.00), 2(paid,d=3.50), 3(open,d=-12.00), 4(paid,d=0.01); r: a(open,d=3), d(paid,d=0), e(open,d=4).
    // Matches ll.d < rr.d: 1e (3<4), 3a (-12<3), 3e (-12<4); rows 2 and 4 unmatched -> 2-, 4-.
    assert.deepEqual(leftTwo, ["1e", "2-", "3a", "3e", "4-"], said);
  }
});

test("S6, S27 [fixture]: #222 and A11c cross-type equality and join keys (Enum, FixedString, IPv4/IPv6, wide integers vs floats) across all join settings", () => {
  db.exec(`CREATE TABLE market.a11cl (
    id UInt8,
    e Enum8('open' = 1, 'paid' = 2),
    ef Enum8('ab' = 1, 'xy' = 2),
    s String,
    f3 FixedString(3),
    ip Nullable(IPv4),
    i128 Nullable(Int128),
    u128 UInt128,
    i256 Int256,
    u256 UInt256
  ) ENGINE = Memory`);
  db.exec(`INSERT INTO market.a11cl VALUES
    (1, 'open', 'ab', 'ab\\0\\0', 'ab',  '1.2.3.4',         0,                                                                             0,                                                                              0,                                                                              0),
    (2, 'paid', 'xy', 'a\\0b\\0', 'a\\0b', '0.0.0.0',         1267650600228229401496703205376,                                               1267650600228229401496703205376,                                                -57896044618658097711785492504343953926634992332820282019728792003956564819968, 1267650600228229401496703205376),
    (3, 'open', 'ab', 'ab',     'abc', '255.255.255.255', 1267650600228229401496703205377,                                               170141183460469231731687303715884105728,                                        57896044618658097711785492504343953926634992332820282019728792003956564819967,  115792089237316195423570985008687907853269984665640564039457584007913129639935),
    (4, 'paid', 'xy', 'zz',     'zz',  NULL,              -170141183460469231731687303715884105728,                                      1,                                                                              -1,                                                                             1),
    (5, 'open', 'ab', '',       '',    '10.0.0.1',        NULL,                                                                          2,                                                                              2,                                                                              2)`);
  db.exec(`CREATE TABLE market.a11cr (
    v String,
    e Enum8('paid' = 1, 'open' = 2, 'other' = 3),
    ef FixedString(4),
    s FixedString(4),
    f3 FixedString(5),
    ip Nullable(IPv6),
    i128 Nullable(Float64),
    u128 Float32,
    i256 Float64,
    u256 Float64
  ) ENGINE = Memory`);
  // Store large finite float under NULL in i128 to exercise underNull safety (decision 0045).
  db.exec(`INSERT INTO market.a11cr VALUES
    ('a', 'open',  'ab',    'ab',    'ab',    '::ffff:1.2.3.4',         -0.,                        -0.,                      0.,                         -0.),
    ('b', 'paid',  'xy',    'a\\0b', 'a\\0b', '::ffff:0.0.0.0',         1267650600228229401496703205376., 1267650600228229401496703205376., -57896044618658097711785492504343953926634992332820282019728792003956564819968., 1267650600228229401496703205376.),
    ('c', 'other', 'zz',    'abc',   'abc',   '::ffff:255.255.255.255', -170141183460469231731687303715884105728., 170141183460469231731687303715884105728., 57896044618658097711785492504343953926634992332820282019728792003956564819968., 115792089237316195423570985008687907853269984665640564039457584007913129639936.),
    ('d', 'open',  'ab\\0', '',      '',      '::',                     nan,                        inf,                      -1.5,                       -1.),
    ('e', 'paid',  'xy\\0', 'ab\\0', 'zz',    NULL,                     if(1, NULL, 1e308),         1.5,                      nan,                        inf)`);
  const l = tableRef("market", "a11cl", {
    id: t.UInt8, e: t.Enum("open", "paid"), ef: t.Enum("ab", "xy"), s: t.String, f3: t.FixedString(3),
    ip: t.Nullable(t.IPv4), i128: t.Nullable(t.Int128), u128: t.UInt128, i256: t.Int256, u256: t.UInt256,
  });
  const r = tableRef("market", "a11cr", {
    v: t.String, e: t.Enum("paid", "open", "other"), ef: t.FixedString(4), s: t.FixedString(4), f3: t.FixedString(5),
    ip: t.Nullable(t.IPv6), i128: t.Nullable(t.Float64), u128: t.Float32, i256: t.Float64, u256: t.Float64,
  });
  // Direct eq/ne between different Enums, Enum/FixedString, and IPv4/IPv6 (#222): row 1 matches a, row 2 matches b.
  assert.deepEqual(
    db.run(l.join(r.select("v", "e", "ef", "ip"), { on: "e", suffix: "_r", where: (ll, rr) => [ll.ef.eq(rr.ef), ll.ip.eq(rr.ip)] }).select("id", "v").sortBy("id", "v")),
    [{ id: "1", v: "a" }, { id: "2", v: "b" }],
  );
  const pairs = (frame: any, settings: Record<string, string | number>): string[] =>
    db.run(frame.select("id", "v").sortBy("id", "v"), settings).map((row) => `${row["id"] ?? "-"}${row["v"] ?? "-"}`);
  for (const settings of JOIN_SETTINGS) {
    const said = JSON.stringify(settings);
    // Enum8('open'=1,'paid'=2) beside Enum8('paid'=1,'open'=2,'other'=3) matches by label, not numeric code!
    assert.deepEqual(pairs(l.join(r.select("v", "e"), { on: "e" }), settings), ["1a", "1d", "2b", "2e", "3a", "3d", "4b", "4e", "5a", "5d"], said);
    // Enum beside FixedString(4) strips trailing NULs.
    assert.deepEqual(pairs(l.join(r.select("v", "ef"), { on: "ef" }), settings), ["1a", "1d", "2b", "2e", "3a", "3d", "4b", "4e", "5a", "5d"], said);
    // String beside FixedString(4): 'ab\0\0' matches 'ab' and 'ab\0', 'a\0b\0' matches 'a\0b' (interior NUL kept!), '' matches ''.
    assert.deepEqual(pairs(l.join(r.select("v", "s"), { on: "s" }), settings), ["1a", "1e", "2b", "3a", "3e", "5d"], said);
    // FixedString(3) beside FixedString(5).
    assert.deepEqual(pairs(l.join(r.select("v", "f3"), { on: "f3" }), settings), ["1a", "2b", "3c", "4e", "5d"], said);
    // IPv4 beside IPv6 (RFC 4291): 0.0.0.0 meets ::ffff:0.0.0.0 and NOT ::; nullsEqual matches NULL with NULL.
    assert.deepEqual(pairs(l.join(r.select("v", "ip"), { on: "ip" }), settings), ["1a", "2b", "3c"], said);
    assert.deepEqual(pairs(l.join(r.select("v", "ip"), { on: "ip", nullsEqual: true }), settings), ["1a", "2b", "3c", "4e"], said);
    // Int128 beside Nullable(Float64) with underNull: 0==-0, 2^100==2^100, 2^100+1 != 2^100, -2^127==-2^127, NaN meets nothing; nullsEqual matches 5 with e (NOT d!).
    assert.deepEqual(pairs(l.join(r.select("v", "i128"), { on: "i128" }), settings), ["1a", "2b", "4c"], said);
    assert.deepEqual(pairs(l.join(r.select("v", "i128"), { on: "i128", nullsEqual: true }), settings), ["1a", "2b", "4c", "5e"], said);
    // UInt128 beside Float32: 0==-0, 2^100==2^100, 2^127==2^127; inf and 1.5 meet nothing.
    assert.deepEqual(pairs(l.join(r.select("v", "u128"), { on: "u128" }), settings), ["1a", "2b", "3c"], said);
    // Int256 beside Float64: 0==0, -2^255==-2^255; +2^255 (row c, past Int256 max 2^255-1), -1.5, NaN meet nothing.
    assert.deepEqual(pairs(l.join(r.select("v", "i256"), { on: "i256" }), settings), ["1a", "2b"], said);
    // UInt256 beside Float64: 0==-0, 2^100==2^100; 2^256 (row c, past UInt256 max 2^256-1), -1, inf meet nothing.
    assert.deepEqual(pairs(l.join(r.select("v", "u256"), { on: "u256" }), settings), ["1a", "2b"], said);
    // Full outer join on IPv4/IPv6 widens merged key cleanly (NULLS LAST puts unmatched right rows after left rows).
    assert.deepEqual(pairs(l.join(r.select("v", "ip"), { on: "ip", how: "full" }), settings), ["1a", "2b", "3c", "4-", "5-", "-d", "-e"], said);
  }
});

test("S6, S8, L12 [fixture]: A11c two-sided where on left, semi, anti, and full joins (duplicates, NULLs in where, nullsEqual, knownAt: later) under every join algorithm and join_use_nulls", () => {
  db.exec("CREATE TABLE market.twol (id UInt8, k Nullable(Int32), x Nullable(Int32), at Nullable(DateTime('UTC'))) ENGINE = Memory");
  // Duplicate left rows (ids 1 & 2 share k=1, x=10), row 3 has x=NULL (where evaluates NULL -> false!), row 4 has k=2 (no match passes where), row 5 has k=NULL.
  db.exec(`INSERT INTO market.twol VALUES
    (1, 1, 10, '2026-01-01 10:00:00'),
    (2, 1, 10, '2026-01-01 10:00:00'),
    (3, 1, NULL, '2026-01-01 10:00:00'),
    (4, 2, 5, '2026-01-01 10:00:00'),
    (5, NULL, 10, '2026-01-01 10:00:00')`);
  db.exec("CREATE TABLE market.twor (v String, k Nullable(Int32), y Nullable(Int32), at Nullable(DateTime('UTC'))) ENGINE = Memory");
  db.exec(`INSERT INTO market.twor VALUES
    ('a', 1, 5, '2026-01-01 12:00:00'),
    ('b', 1, 8, '2026-01-01 09:00:00'),
    ('c', 1, 20, '2026-01-01 13:00:00'),
    ('d', 2, 10, '2026-01-01 11:00:00'),
    ('e', 3, 1, '2026-01-01 11:00:00'),
    ('f', NULL, 5, '2026-01-01 14:00:00')`);
  const l = tableRef("market", "twol", { id: t.UInt8, k: t.Nullable(t.Int32), x: t.Nullable(t.Int32), at: t.Nullable(t.DateTime("UTC")) }).withRoles({ knownAt: { column: "at" } });
  const r = tableRef("market", "twor", { v: t.String, k: t.Nullable(t.Int32), y: t.Nullable(t.Int32), at: t.Nullable(t.DateTime("UTC")) }).withRoles({ knownAt: { column: "at" } });
  for (const settings of JOIN_SETTINGS) {
    const said = JSON.stringify(settings);
    const fmt = (frame: any): string[] => db.run(frame.select("id", "v").sortBy("id", "v"), settings).map((row) => `${row["id"] ?? "-"}${row["v"] ?? "-"}`);
    const ids = (frame: any): string[] => db.run(frame.select("id").sortBy("id"), settings).map((row) => String(row["id"]));
    // where: l.x > r.y
    // left: ids 1 & 2 match a(5) and b(8) (not c(20)); id 3 (x=NULL -> NULL -> false) emits 3-; id 4 (5 > 10 false) emits 4-; id 5 (k=NULL) emits 5-.
    assert.deepEqual(fmt(l.join(r.select("v", "k", "y"), { on: "k", how: "left", where: (ll, rr) => ll.x.gt(rr.y) })), ["1a", "1b", "2a", "2b", "3-", "4-", "5-"], said);
    // semi: ids 1 and 2, each ONCE despite two matching right rows!
    assert.deepEqual(ids(l.join(r.select("k", "y"), { on: "k", how: "semi", where: (ll, rr) => ll.x.gt(rr.y) })), ["1", "2"], said);
    // anti: ids 3, 4, 5, each ONCE despite three right rows for k=1!
    assert.deepEqual(ids(l.join(r.select("k", "y"), { on: "k", how: "anti", where: (ll, rr) => ll.x.gt(rr.y) })), ["3", "4", "5"], said);
    // full: left rows + unmatched right rows c (k=1, failed where), d (k=2, failed where), e (k=3), f (k=NULL), sorted NULLS LAST.
    assert.deepEqual(fmt(l.join(r.select("v", "k", "y"), { on: "k", how: "full", where: (ll, rr) => ll.x.gt(rr.y) })), ["1a", "1b", "2a", "2b", "3-", "4-", "5-", "-c", "-d", "-e", "-f"], said);
    // nullsEqual: true with two-sided where -> id 5 (k=NULL, x=10) matches f (k=NULL, y=5)!
    assert.deepEqual(fmt(l.join(r.select("v", "k", "y"), { on: "k", how: "left", nullsEqual: true, where: (ll, rr) => ll.x.gt(rr.y) })), ["1a", "1b", "2a", "2b", "3-", "4-", "5f"], said);
    assert.deepEqual(fmt(l.join(r.select("v", "k", "y"), { on: "k", how: "full", nullsEqual: true, where: (ll, rr) => ll.x.gt(rr.y) })), ["1a", "1b", "2a", "2b", "3-", "4-", "5f", "-c", "-d", "-e"], said);
    // left join with two-sided where AND knownAt: "later": matched rows take later at (1a -> 12:00, 1b -> 10:00), unmatched rows keep left at (3- -> 10:00, 4- -> 10:00).
    assert.deepEqual(
      db.run(l.join(r, { on: "k", how: "left", knownAt: "later", where: (ll, rr) => ll.x.gt(rr.y) }).select("id", "v", "at").sortBy("id", "v"), settings).map((row) => `${row["id"]}${row["v"] ?? "-"}@${String(row["at"]).slice(11, 16)}`),
      ["1a@12:00", "1b@10:00", "2a@12:00", "2b@10:00", "3-@10:00", "4-@10:00", "5-@10:00"],
      said,
    );
  }
});

test("L12, S8 [fixture]: join({ knownAt: \"later\" }) takes the later timestamp (propagating NULL, keeping left on unmatched rows, preserving role) across join_use_nulls and greatest NULL settings", () => {
  db.exec("CREATE TABLE market.kal (id UInt8, k Int32, at Nullable(DateTime('UTC'))) ENGINE = Memory");
  db.exec("INSERT INTO market.kal VALUES (1, 1, '2026-01-01 10:00:00'), (2, 2, '2026-01-01 10:00:00'), (3, 3, '2026-01-01 12:00:00'), (4, 4, '2026-01-01 09:00:00'), (5, 5, NULL)");
  db.exec("CREATE TABLE market.kar (k Int32, at Nullable(DateTime('UTC')), v String) ENGINE = Memory");
  db.exec("INSERT INTO market.kar VALUES (1, '2026-01-01 11:00:00', 'a'), (2, '2026-01-01 09:00:00', 'b'), (4, NULL, 'd'), (5, '2026-01-01 08:00:00', 'e')");
  const l = tableRef("market", "kal", { id: t.UInt8, k: t.Int32, at: t.Nullable(t.DateTime("UTC")) }).withRoles({ knownAt: { column: "at" } });
  const r = tableRef("market", "kar", { k: t.Int32, at: t.Nullable(t.DateTime("UTC")), v: t.String }).withRoles({ knownAt: { column: "at" } });
  const legacy = db.query("SELECT count() AS n FROM system.settings WHERE name = 'least_greatest_legacy_null_behavior'")[0]?.["n"] === "1" ? both : [undefined];
  for (const how of ["inner", "left"] as const) {
    const joined = l.join(r, { on: "k", how, knownAt: "later" });
    // The role stays on the left side's column.
    assert.deepEqual(joined.roles().roles.knownAt, { column: "at" }, how);
    for (const join_use_nulls of both) {
      for (const flag of legacy) {
        const settings = { join_use_nulls, ...(flag === undefined ? {} : { least_greatest_legacy_null_behavior: flag }) };
        assert.deepEqual(db.run(joined.select("id", "at").sortBy("id"), settings).map((row) => `${row["id"]} ${row["at"]}`), [
          "1 2026-01-01 11:00:00", "2 2026-01-01 10:00:00", ...(how === "left" ? ["3 2026-01-01 12:00:00"] : []), "4 null", "5 null",
        ], `${how} ${JSON.stringify(settings)}`);
      }
    }
  }
  // A filter on the column reads the later of the two, not the left side's own, with pass 2 as without it: 10:00 on the left of
  // row 1 is 11:00 after the join (#246).
  for (const how of ["inner", "left"] as const) {
    const later = l.join(r, { on: "k", how, knownAt: "later" }).filter((w: any) => w.at.ge("2026-01-01T11:00:00Z")).select("id").sortBy("id");
    for (const rewrites of [true, false]) {
      const compiled = later.sql({ rewrites });
      assert.deepEqual(db.query(compiled.sql, wireParams(compiled)).map((row) => row["id"]), how === "inner" ? ["1"] : ["1", "3"], `${how}, rewrites ${rewrites}`);
    }
  }
  // The control: the server's own greatest skips NULL unless told otherwise, so it alone is not the later of the two.
  if (legacy.length === 2) assert.deepEqual(db.query("SELECT greatest(toDateTime('2026-01-01 09:00:00', 'UTC'), CAST(NULL AS Nullable(DateTime('UTC')))) AS g SETTINGS least_greatest_legacy_null_behavior = 0")[0], { g: "2026-01-01 09:00:00" });
  // Compatible nullability mix (DateTime('UTC') + Nullable(DateTime('UTC'))) promotes cleanly to Nullable(DateTime('UTC')) (#525).
  const plain = tableRef("market", "kal", { id: t.UInt8, k: t.Int32, at: t.DateTime("UTC") }).withRoles({ knownAt: { column: "at" } });
  const mixedNull = plain.leftJoin(r, { on: "k", knownAt: "later" });
  assert.equal(mixedNull.info().fields.find((f) => f.name === "at")!.nullable, true);
  assert.deepEqual(
    db.run(mixedNull.select("id", "at").sortBy("id")).map((row) => `${row["id"]} ${row["at"]}`),
    ["1 2026-01-01 11:00:00", "2 2026-01-01 10:00:00", "3 2026-01-01 12:00:00", "4 null", "5 null"],
  );
  // Incompatible temporal kinds or distinct timezones remain refused with E-TYPE (S15, S27).
  const ny = tableRef("market", "kal_ny", { id: t.UInt8, k: t.Int32, at: t.DateTime("America/New_York") }).withRoles({ knownAt: { column: "at" } });
  assert.throws(() => ny.join(r, { on: "k", knownAt: "later" }), /^ChdfError: E-TYPE: join\(\{ knownAt: "later" \}\) requires compatible knownAt types: both time columns must share the same timezone/);
  const dCol = tableRef("market", "kal_d", { id: t.UInt8, k: t.Int32, at: t.Date }).withRoles({ knownAt: { column: "at" } });
  assert.throws(() => dCol.join(r, { on: "k", knownAt: "later" }), /^ChdfError: E-TYPE: join\(\{ knownAt: "later" \}\) requires compatible knownAt types: both columns must have compatible date or time types/);
});

test("S27 [fixture]: String vs FixedString and different-width FixedString comparisons pad the shorter side with NUL bytes", () => {
  db.exec("CREATE TABLE market.pad (id UInt8, s String, f FixedString(3), g FixedString(4)) ENGINE = Memory");
  db.exec("INSERT INTO market.pad VALUES (1, 'a', 'a', 'a'), (2, 'ab\\0', 'ab', 'ab'), (3, 'abc', 'abc', 'abcd'), (4, 'a\\0b', 'a', 'a\\0b'), (5, 'ab\\0\\0', 'ab', 'ac')");
  const pad = tableRef("market", "pad", { id: t.UInt8, s: t.String, f: t.FixedString(3), g: t.FixedString(4) });
  const ids = (frame: any): string[] => db.run(frame.select("id").sortBy("id")).map((row) => String(row["id"]));
  // 'a' is 'a\0\0', 'ab\0' and 'ab\0\0' are 'ab\0', and 'a\0b' is no 'a\0\0'.
  assert.deepEqual(ids(pad.filter((r) => r.s.eq(r.f))), ["1", "2", "3", "5"]);
  assert.deepEqual(ids(pad.filter((r) => r.s.lt(r.f))), []);
  assert.deepEqual(ids(pad.filter((r) => r.s.gt(r.f))), ["4"]);
  assert.deepEqual(ids(pad.filter((r) => r.f.eq(r.g))), ["1", "2"]);
  assert.deepEqual(ids(pad.filter((r) => r.f.lt(r.g))), ["3", "4", "5"]);
  // A literal beside a FixedString takes its type, and is padded as it is (S25).
  assert.deepEqual(ids(pad.filter((r) => r.f.eq("ab"))), ["2", "5"]);
});

test("S2 [fixture]: NULLs sort last in both directions", () => {
  const venues = (dir: "asc" | "desc") => db.run(trades.select("venue").sortBy({ by: "venue", dir })).map((row) => row["venue"]);
  assert.deepEqual(venues("asc"), ["ARCA", "NYSE", null, null]);
  assert.deepEqual(venues("desc"), ["NYSE", "ARCA", null, null]);
});

test("S5 [fixture]: NULL is a group key, unless dropped", () => {
  const byVenue = (dropNull: boolean) => db.run(trades.groupBy("venue", { dropNull }).agg(() => ({ n: count() })).sortBy("venue"));
  assert.deepEqual(byVenue(false), [{ venue: "ARCA", n: "1" }, { venue: "NYSE", n: "1" }, { venue: null, n: "2" }]);
  assert.deepEqual(byVenue(true), [{ venue: "ARCA", n: "1" }, { venue: "NYSE", n: "1" }]);
});

test("S15 [fixture]: inRange() is half-open [from, to) to exact subsecond precision", () => {
  const n = (from: string, to: string) => db.run(trades.filter((r) => r.ts.inRange(from, to)).agg(() => ({ n: count() })))[0]?.["n"];
  assert.equal(n("2026-10-05T14:31:00Z", "2026-10-05T14:33:00.500Z"), "2");
  assert.equal(n("2026-10-05T14:31:00Z", "2026-10-05T14:33:00.501Z"), "3");
  assert.equal(n("2026-10-05T16:31:00+02:00", "2026-10-05T14:31:00.001Z"), "1");
});

/** The four ways a time column is zoned: not at all, in a zone that is not UTC, and each again at a finer precision. */
const ZONED = [
  ["plain", "DateTime", t.DateTime()],
  ["tokyo", "DateTime('Asia/Tokyo')", t.DateTime("Asia/Tokyo")],
  ["fine", "DateTime64(3)", t.DateTime64(3)],
  ["ny", "DateTime64(6, 'America/New_York')", t.DateTime64(6, "America/New_York")],
] as const;

test("S15, S25 [fixture]: UTC-typed instant parameters match zoned and unzoned columns accurately and use primary-key pruning across session timezones and date formats", () => {
  // 48 rows an hour apart from 2026-10-05T14:30:00Z, written from epoch numbers, which no zone can move, and sorted by the instant, one granule each.
  const sessions = ["UTC", "America/New_York", "Asia/Kolkata"];
  const formats = ["basic", "best_effort", "best_effort_us"];
  const row = (s: number, n: number) => [{ s: String(s), n: String(n) }];
  for (const [name, text, type] of ZONED) {
    const seconds = "1791210600 + number * 3600";
    db.exec(`CREATE TABLE market.zoned_${name} (k UInt32, at ${text}) ENGINE = MergeTree ORDER BY at SETTINGS index_granularity = 1`);
    db.exec(`INSERT INTO market.zoned_${name} SELECT number, CAST(${text.startsWith("DateTime64") ? `toDecimal64(${seconds}, ${text[11]})` : seconds} AS ${text}) FROM numbers(48)`);
    const zoned = tableRef("market", `zoned_${name}`, { k: t.UInt32, at: type });
    const total = (frame: typeof zoned) => frame.agg((r) => ({ s: r.k.sum(), n: count() }));
    const utc = text.startsWith("DateTime64") ? `DateTime64(${text[11]}, 'UTC')` : "DateTime('UTC')";
    // Six hours from 20:30 UTC are the rows 6 to 11. Every way an instant is sent: a literal, a list of them, a parameter bound where the
    // plan is compiled, one typed with a zone of its own, and an optional one left to whoever runs the query.
    const range = total(zoned.filter((r) => r.at.inRange("2026-10-05T20:30:00Z", "2026-10-06T02:30:00Z")));
    const listed = total(zoned.filter((r) => r.at.isIn(["2026-10-05T17:30:00Z", "2026-10-07T08:30:00+02:00"])));
    const bound = total(zoned.filter((r) => [r.at.ge(param("from")), r.at.isIn(param("these"))])).bind({ from: "2026-10-05T20:30:00Z", these: ["2026-10-05T17:30:00Z", new Date("2026-10-06T01:30:00Z")] });
    const typed = total(zoned.filter((r) => r.at.lt(param("to", t.DateTime("Asia/Tokyo"))))).bind({ to: "2026-10-05T20:30:00Z" });
    const optional = total(zoned.filter((r) => r.at.ge(param.optional("from"))));
    // The slot is the column's precision in UTC, in the SQL and in what the query reports of its parameters.
    assert.equal(/ WHERE (.*)$/.exec(range.sql().sql)?.[1], `((_chdf_0.\`at\` >= {_chdf_p0:${utc}}) AND (_chdf_0.\`at\` < {_chdf_p1:${utc}}))`, name);
    assert.deepEqual(range.sql().params.map((one) => one.type), [utc, utc], name);
    assert.deepEqual(bound.sql().params.map((one) => [one.name, one.type]), [["from", utc], ["these", `Array(${utc})`]], name);
    assert.deepEqual(typed.sql().params.map((one) => one.type), ["DateTime('UTC')"], name);
    assert.deepEqual(optional.sql().unbound, [{ name: "from", type: utc, required: false, many: false }], name);
    for (const zone of sessions) {
      for (const format of formats) {
        // Settings of the request, as a client sets them: they hold while the parameters are read, which is where a zone could move an instant.
        const session = { session_timezone: zone, date_time_input_format: format };
        const which = `${text}, a session in ${zone} reading dates as ${format}`;
        assert.deepEqual(db.run(range, {}, {}, session), row(51, 6), which);
        assert.deepEqual(db.run(listed, {}, {}, session), row(43, 2), which);
        assert.deepEqual(db.run(bound, {}, {}, session), row(11, 1), which);
        assert.deepEqual(db.run(typed, {}, {}, session), row(15, 6), which);
        // Omitted, the parameter still travels: the first instant of the epoch, which a number could not carry. Set, it is the rows from 40 on.
        assert.deepEqual(db.run(optional, {}, {}, session), row(1128, 48), which);
        assert.deepEqual(db.run(optional, {}, setParams(optional, { from: "2026-10-07T06:30:00Z" }), session), row(348, 8), which);
        // The key is read: six rows of 48 are six granules or seven.
        assert.match(granules(range, {}, "", "48/48", session), /^[67]\/48$/, which);
      }
    }
  }
  // The control: the same text in a slot of the column's own type is read in the session's zone, or in the column's, and selects
  // other rows. So this test can see a slot that is not typed in UTC.
  const text = { a: "2026-10-05 20:30:00", b: "2026-10-06 02:30:00" };
  assert.deepEqual(db.query("SELECT toString(sum(k)) AS s FROM market.zoned_plain WHERE at >= {a:DateTime} AND at < {b:DateTime}", text, { session_timezone: "America/New_York" }), [{ s: "75" }]);
  assert.deepEqual(db.query("SELECT toString(sum(k)) AS s FROM market.zoned_tokyo WHERE at >= {a:DateTime('Asia/Tokyo')} AND at < {b:DateTime('Asia/Tokyo')}", text), [{ s: "3" }]);
});

test("S15 [fixture]: last() and ago() resolve relative times in DateTime64(9, 'UTC'), support cached() grids and primary-key pruning across session timezones (#229, decision 0068)", () => {
  // The rows of the test above: 48, an hour apart from 2026-10-05T14:30:00Z, row k at 14:30 + k hours, one granule each.
  const sessions = ["UTC", "America/New_York", "Asia/Kolkata"];
  const formats = ["basic", "best_effort", "best_effort_us"];
  const row = (s: number, n: number) => [{ s: String(s), n: String(n) }];
  for (const [name, text, type] of ZONED) {
    const seconds = "1791210600 + number * 3600";
    db.exec(`CREATE TABLE market.relative_${name} (k UInt32, at ${text}) ENGINE = MergeTree ORDER BY at SETTINGS index_granularity = 1`);
    db.exec(`INSERT INTO market.relative_${name} SELECT number, CAST(${text.startsWith("DateTime64") ? `toDecimal64(${seconds}, ${text[11]})` : seconds} AS ${text}) FROM numbers(48)`);
    const zoned = tableRef("market", `relative_${name}`, { k: t.UInt32, at: type }).withRoles({ eventTime: "at" });
    const total = (frame: typeof zoned) => frame.agg((r) => ({ s: r.k.sum(), n: count() }));
    // As of 02:30 the last six hours are 20:30 to 02:30, the rows 6 to 11; half a second later they are the rows 7 to 12.
    const last = total(zoned.last("6h"));
    const since = total(zoned.filter((r) => r.at.ge(ago("90m"))));
    // On a grid of an hour, 02:59:59 is 02:00: the rows 6 to 11 again, 20:30 to 01:30.
    const cached = total(zoned.last("6h")).cached("1h");
    const run = (frame: { sql(options?: { now?: string }): CompiledQuery }, now: string, session: Record<string, string>): Row[] => {
      const compiled = frame.sql({ now });
      return db.query(compiled.sql, wireParams(compiled), session);
    };
    // What the SQL names, and what is left to bind where no now is given.
    assert.equal(/ WHERE (.*)$/.exec(last.sql().sql)?.[1]?.replace(/ GROUP BY.*$/, ""), "((_chdf_0.`at` >= {_chdf_ago0:DateTime64(9, 'UTC')}) AND (_chdf_0.`at` < {_chdf_now:DateTime64(9, 'UTC')}))", name);
    assert.deepEqual(last.sql().relative, [{ name: "_chdf_ago0", type: "DateTime64(9, 'UTC')", back: { kind: "fixed", ns: "21600000000000" } }, { name: "_chdf_now", type: "DateTime64(9, 'UTC')", back: { kind: "fixed", ns: "0" } }], name);
    assert.equal(last.sql({ now: "2026-10-06T02:30:00Z" }).asOf, "2026-10-06T02:30:00Z", name);
    assert.equal(cached.sql({ now: "2026-10-06T02:59:59Z" }).asOf, "2026-10-06T02:00:00Z", name);
    // Whoever runs the query sends the text of each instant in UTC, at nanoseconds.
    const sent = { _chdf_ago0: "2026-10-05 20:30:00.000000000", _chdf_now: "2026-10-06 02:30:00.000000000" };
    for (const zone of sessions) {
      for (const format of formats) {
        const session = { session_timezone: zone, date_time_input_format: format };
        const which = `${text}, a session in ${zone} reading dates as ${format}`;
        assert.deepEqual(run(last, "2026-10-06T02:30:00Z", session), row(51, 6), which);
        assert.deepEqual(run(last, "2026-10-06T02:30:00.5Z", session), row(57, 6), which);
        assert.deepEqual(run(last, "2026-10-06T04:30:00+02:00", session), row(51, 6), which);
        assert.deepEqual(run(since, "2026-10-06T02:30:00Z", session), row(1073, 37), which);
        assert.deepEqual(run(cached, "2026-10-06T02:59:59Z", session), row(51, 6), which);
        assert.deepEqual(db.run(last, {}, sent, session), row(51, 6), which);
        // The key is read: six rows of 48 are six granules or seven.
        assert.match(granules(last, sent, "", "48/48", session), /^[67]\/48$/, which);
      }
    }
  }
  // A length that reaches before 1677 cannot be sent, and says so where now is given.
  assert.throws(() => tableRef("market", "relative_plain", { k: t.UInt32, at: t.DateTime() }).filter((r) => r.at.ge(ago("200000d"))).sql({ now: "2026-10-06T02:30:00Z" }), /^ChdfError: E-TYPE: 2026-10-06T02:30:00Z minus 17280000000000000000 ns is before the range of DateTime64\(9, 'UTC'\)/);
});

test("S15 [fixture]: last() on Date/Date32 interprets each date as 00:00 in UTC or explicit tz with half-open bounds and primary-key pruning (#249, decision 0069)", () => {
  // Sixty dates from 2026-11-01, k = 0 to 59, of a Date and of a Date32, one granule each.
  db.exec("CREATE TABLE market.dated (k UInt32, d Date, d32 Date32) ENGINE = MergeTree ORDER BY d SETTINGS index_granularity = 1");
  db.exec("INSERT INTO market.dated SELECT number, toDate('2026-11-01') + number, toDate32('2026-11-01') + number FROM numbers(60)");
  const dated = tableRef("market", "dated", { k: t.UInt32, d: t.Date, d32: t.Date32 });
  const total = (frame: typeof dated) => frame.agg((r) => ({ s: r.k.sum(), n: count() }));
  const row = (s: number, n: number) => [{ s: String(s), n: String(n) }];
  // By hand: now is 08:00 UTC on 2026-11-30, which is midnight in Los Angeles. Seven days back, the dates that have begun in UTC
  // are 11-24 to 11-30 (k 23 to 29); in Los Angeles 11-23 to 11-29 (k 22 to 28), as 11-30 begins at now. In Kolkata and on
  // Kiritimati a date begins the day before in UTC, at 18:30 and at 10:00: 11-24 to 11-30. A nanosecond later Los Angeles has
  // begun 11-30 and is past the beginning of 11-23. At 02:00, one day back, UTC has begun 11-30 alone (k 29) and Los Angeles,
  // at 18:00 on 11-29, 11-29 alone (k 28).
  const cases: readonly (readonly [string, string, string | undefined, readonly [number, number]])[] = [
    ["2026-11-30T08:00:00Z", "7d", undefined, [182, 7]],
    ["2026-11-30T08:00:00Z", "7d", "UTC", [182, 7]],
    ["2026-11-30T08:00:00Z", "7d", "America/Los_Angeles", [175, 7]],
    ["2026-11-30T08:00:00Z", "7d", "Asia/Kolkata", [182, 7]],
    ["2026-11-30T08:00:00Z", "7d", "Pacific/Kiritimati", [182, 7]],
    ["2026-11-30T08:00:00.000000001Z", "7d", "America/Los_Angeles", [182, 7]],
    ["2026-11-30T02:00:00Z", "1d", undefined, [29, 1]],
    ["2026-11-30T02:00:00Z", "1d", "America/Los_Angeles", [28, 1]],
  ];
  for (const on of ["d", "d32"] as const) {
    for (const [now, back, tz, [sum, n]] of cases) {
      const frame = total(dated.last(back as `${number}d`, { on, ...(tz === undefined ? {} : { tz }) }));
      const compiled = frame.sql({ now });
      for (const zone of ["UTC", "America/New_York", "Asia/Kolkata"]) {
        for (const format of ["basic", "best_effort"]) {
          const session = { session_timezone: zone, date_time_input_format: format };
          assert.deepEqual(db.query(compiled.sql, wireParams(compiled), session), row(sum, n), `${on}, ${back} as of ${now} in ${tz ?? "the default"}, a session in ${zone} reading ${format}`);
        }
      }
    }
    // The key is read: seven dates of sixty.
    const week = total(dated.last("7d", { on, tz: "America/Los_Angeles" }));
    const sent = { _chdf_ago0: "2026-11-23 08:00:00.000000000", _chdf_now: "2026-11-30 08:00:00.000000000" };
    if (on === "d") assert.match(granules(week, sent, "", "60/60", { session_timezone: "Asia/Kolkata" }), /^[78]\/60$/);
  }
});

test("S15 [fixture]: projected timestamp literals and parameters preserve their declared type and instant across session timezones", () => {
  // Its slot is typed in UTC, so where its type is read the printer brings it back: a CAST for a type that names a zone, and
  // through a number, which has no zone, for one that names none. A comparison takes the slot as it is.
  const at = "2026-10-05T14:30:00.250Z";
  const one = trades.filter((r) => r.qty.eq(5));
  const written = (type: unknown) => /^SELECT (.*) AS `v` FROM/.exec(one.select(() => ({ v: lit("2026-10-05T14:30:00Z" as never, type as never) })).sql().sql)?.[1]?.replace(/_chdf_p\d+/, "p");
  assert.equal(written(t.DateTime("UTC")), "{p:DateTime('UTC')}");
  assert.equal(written(t.DateTime("Asia/Tokyo")), "CAST({p:DateTime('UTC')} AS DateTime('Asia/Tokyo'))");
  assert.equal(written(t.DateTime()), "CAST(toUnixTimestamp({p:DateTime('UTC')}) AS DateTime)");
  assert.equal(written(t.DateTime64(3)), "CAST(CAST({p:DateTime64(3, 'UTC')} AS Decimal(38, 3)) AS DateTime64(3))");
  assert.equal(written(t.DateTime64(6, "America/New_York")), "CAST({p:DateTime64(6, 'UTC')} AS DateTime64(6, 'America/New_York'))");
  for (const [, text, type] of [...ZONED, ["", "DateTime('UTC')", t.DateTime("UTC")], ["", "DateTime64(9)", t.DateTime64(9)], ["", "DateTime64(0)", t.DateTime64(0)], ["", "DateTime64(0, 'Asia/Kolkata')", t.DateTime64(0, "Asia/Kolkata")]] as const) {
    const precision = text.startsWith("DateTime64") ? Number(text[11]) : 0;
    const value = precision ? at : at.replace(".250", "");
    const ticks = String(1791210600n * 10n ** BigInt(precision) + (precision ? 250n * 10n ** BigInt(precision - 3) : 0n));
    const frames = [one.select(() => ({ v: lit(value as never, type as never) })), one.select(() => ({ v: param("p", type as never) })).bind({ p: value })];
    for (const frame of frames) {
      const compiled = frame.sql();
      for (const zone of ["UTC", "America/New_York", "Asia/Kolkata"]) {
        for (const keep of both) {
          const got = db.query(`SELECT toTypeName(v) AS type, toString(${text.startsWith("DateTime64") ? "reinterpretAsInt64(v)" : "toUnixTimestamp(v)"}) AS ticks FROM (${compiled.sql}) SETTINGS cast_keep_nullable = ${keep}`, wireParams(compiled), { session_timezone: zone });
          assert.deepEqual(got, [{ type: text, ticks }], `${text}, a session in ${zone}, cast_keep_nullable ${keep}: ${compiled.sql}`);
        }
      }
    }
  }
  // The ends of each type come through the conversion too: the first and last second of a DateTime, the years 1 and 9999, and the ends of 64 bits of nanoseconds.
  for (const [type, value, ticks] of [
    [t.DateTime(), "1970-01-01T00:00:00Z", "0"], [t.DateTime(), "2106-02-07T06:28:15Z", "4294967295"], [t.DateTime("Asia/Tokyo"), "1970-01-01T00:00:00Z", "0"],
    [t.DateTime64(3), new Date(-62135596800000), "-62135596800000"], [t.DateTime64(3), "1969-12-31T23:59:59.500Z", "-500"], [t.DateTime64(6, "America/New_York"), "9999-12-31T23:59:59.999999Z", "253402300799999999"],
    [t.DateTime64(9), "1677-09-21T00:12:43.145224192Z", "-9223372036854775808"], [t.DateTime64(9), "2262-04-11T23:47:16.854775807Z", "9223372036854775807"],
  ] as const) {
    const compiled = one.select(() => ({ v: lit(value as never, type as never) })).sql();
    const got = db.query(`SELECT toTypeName(v) AS type, toString(${type.text.startsWith("DateTime64") ? "reinterpretAsInt64(v)" : "toUnixTimestamp(v)"}) AS ticks FROM (${compiled.sql})`, wireParams(compiled), { session_timezone: "America/New_York" });
    assert.deepEqual(got, [{ type: type.text, ticks }], `${inspect(value)} as ${type.text}`);
  }
});

test("S25, S26 [fixture]: parameters bind by type and omitted optional parameters remove their predicates", () => {
  const frame = trades.filter((r) => [r.side.eq(param("side")), r.symbol.isIn(param.optional("symbols")), r.qty.between(param.optional("lo"), param.optional("hi"))]).agg(() => ({ n: count() }));
  const n = (values: Record<string, BindValue>) => db.run(frame.bind(values))[0]?.["n"];
  assert.equal(n({ side: "BUY", symbols: undefined, lo: undefined, hi: undefined }), "3");
  assert.equal(n({ side: "BUY", symbols: ["QQQ"], lo: undefined, hi: undefined }), "2");
  assert.equal(n({ side: "BUY", symbols: ["QQQ", "SPY"], lo: 3, hi: undefined }), "2");
  assert.equal(n({ side: "BUY", symbols: undefined, lo: 2, hi: 3 }), "2");
});

test("S26 [fixture]: ClickHouse folds constant presence flags before primary-key pruning and rejects unset parameter substitutions", () => {
  // What the presence-flag lowering of spec §10 will rely on (experiment E8, decision 0018). 64 symbols, one granule each.
  db.exec("CREATE TABLE market.keyed (sym String, qty UInt32) ENGINE = MergeTree ORDER BY sym SETTINGS index_granularity = 1");
  db.exec("INSERT INTO market.keyed SELECT concat('K', leftPad(toString(number), 2, '0')), number FROM numbers(64)");
  const flag = "{_chdf_set_sym:UInt8}";
  const beside = { and: `(${flag} = 0 OR sym = {sym:String})`, or: `(${flag} = 1 AND sym = {sym:String})`, unfoldable: `(materialize(${flag}) = 0 OR sym = {sym:String})` };
  const set = { _chdf_set_sym: 1, sym: "K07" };
  const omitted = { _chdf_set_sym: 0, sym: "" };
  for (const analyzer of both) {
    const tail = `SETTINGS enable_analyzer = ${analyzer}`;
    const sum = (where: string, params: Record<string, unknown>) => db.query(`SELECT ifNull(sum(qty), 0) AS s FROM market.keyed WHERE ${where} ${tail}`, params)[0]?.["s"];
    /** Granules the primary key selects, as EXPLAIN prints them: "selected/all". */
    const granules = (where: string, params: Record<string, unknown>) => {
      const plan = db.query(`EXPLAIN indexes = 1 SELECT sum(qty) AS s FROM market.keyed WHERE ${where} ${tail}`, params).map((row) => Object.values(row)[0]).join("\n");
      return /Granules: (\d+\/\d+)/.exec(plan.slice(plan.indexOf("PrimaryKey")))?.[1];
    };
    const specialised = granules("sym = {sym:String}", { sym: "K07" });
    assert.match(specialised ?? "", /^[12]\/64$/, `analyzer ${analyzer}`);
    // Set: the flagged form selects what the specialised form selects, beside an `and` and beside an `or`.
    assert.equal(granules(beside.and, set), specialised, `analyzer ${analyzer}`);
    assert.equal(granules(beside.or, set), specialised, `analyzer ${analyzer}`);
    assert.equal(sum(beside.and, set), "7");
    assert.equal(sum(beside.or, set), "7");
    // Omitted: true beside an `and`, false beside an `or`.
    assert.equal(sum(beside.and, omitted), "2016");
    assert.equal(sum(beside.or, omitted), "0");
    // The control: a flag that is not a constant gives the same rows and loses the key, so this test can see a form that does not fold.
    assert.equal(sum(beside.unfoldable, set), "7");
    assert.equal(granules(beside.unfoldable, set), "64/64", `analyzer ${analyzer}`);
  }
  // An omitted parameter still needs a value: the substitution is checked before anything is folded.
  assert.throws(() => db.query(`SELECT sum(qty) AS s FROM market.keyed WHERE ${beside.and}`, { _chdf_set_sym: 0 }), /Substitution `sym` is not set/);
  assert.throws(() => db.query(`SELECT sum(qty) AS s FROM market.keyed WHERE ${beside.and}`, { sym: "K07" }), /Substitution `_chdf_set_sym` is not set/);
});

test("S26 [fixture]: unbound optional parameters lower with presence flags matching specialized query results and primary-key granule counts", () => {
  // What `sql()` writes for spec §10's presence flags, on real values.
  const p = (name: string) => param.optional(name);
  const total = (frame: Keyed) => frame.agg((r) => ({ s: r.qty.sum(), n: count() }));
  const row = (s: number, n: number) => [{ s: String(s), n: String(n) }];
  /** A frame, the values that set its parameters, and the pinned answer for each set of them that is sent: "" is none. */
  type Case = readonly [what: string, frame: ReturnType<typeof total>, values: Record<string, BindValue>, answers: Record<string, ReturnType<typeof row>>];
  const cases = (keyed: Keyed): readonly Case[] => [
    ["beside an and", total(keyed.filter((r) => r.sym.eq(p("a")))), { a: "K07" }, { "": row(2016, 64), a: row(7, 1) }],
    ["beside an or", total(keyed.filter((r) => r.sym.eq(p("a")).or(r.sym.eq("K01")))), { a: "K07" }, { "": row(1, 1), a: row(8, 2) }],
    ["under a not", total(keyed.filter((r) => r.sym.eq(p("a")).not())), { a: "K07" }, { "": row(2016, 64), a: row(2009, 63) }],
    // A range under a not, where what the key is given shows: the symbols below K10 are ten granules, and a flag under the not would read all 64 (experiment E14).
    ["a range under a not", total(keyed.filter((r) => r.sym.ge(p("a")).not())), { a: "K10" }, { "": row(2016, 64), a: row(45, 10) }],
    ["a range under a not, beside an or", total(keyed.filter((r) => r.sym.ge(p("a")).not().or(r.sym.eq("K60")))), { a: "K10" }, { "": row(60, 1), a: row(105, 11) }],
    ["a list", total(keyed.filter((r) => r.sym.isIn(p("a")))), { a: ["K07", "K08"] }, { "": row(2016, 64), a: row(15, 2) }],
    ["a range, each bound on its own", total(keyed.filter((r) => r.sym.between(p("a"), p("b")))), { a: "K10", b: "K12" }, { "": row(2016, 64), a: row(1971, 54), b: row(78, 13), "a,b": row(33, 3) }],
    ["two parameters in one criterion, which goes when either does", total(keyed.filter((r) => r.qty.add(param.optional("a", t.UInt32)).lt(param.optional("b", t.UInt64)))), { a: 5, b: 20 }, { "": row(2016, 64), a: row(2016, 64), b: row(2016, 64), "a,b": row(105, 15) }],
    ["an or with an operand that stays, under a not", total(keyed.filter((r) => r.sym.eq(p("a")).or(r.sym.eq("K01")).not())), { a: "K07" }, { "": row(2015, 63), a: row(2008, 62) }],
    ["one parameter in two criteria", total(keyed.filter((r) => [r.sym.ge(p("a")), r.sym.le(p("a")).or(r.qty.gt(60))])), { a: "K30" }, { "": row(186, 3), a: row(216, 4) }],
    ["an and with an operand that stays, beside an or", total(keyed.filter((r) => r.sym.ge(p("a")).and(r.qty.lt(40)).or(r.sym.eq(p("b")).and(r.qty.gt(1))))), { a: "K38", b: "K50" }, { "": row(2016, 64), a: row(2015, 62), b: row(830, 41), "a,b": row(127, 3) }],
    ["a reduction's where", keyed.agg((r) => ({ s: r.qty.sum().where(r.sym.eq(p("a"))), n: count().where(r.sym.eq(p("a")).not()) })), { a: "K07" }, { "": row(2016, 64), a: row(7, 63) }],
    // What the two forms alone cannot say, and a guard on the flags does (decision 0032), each where it is written for. An or whose
    // every operand may go is gone once they have, which is true beside an and; the forms alone would make it false.
    ["an or whose every operand may go, beside an and", total(keyed.filter((r) => r.sym.eq(p("a")).or(r.sym.eq(p("b"))))), { a: "K07", b: "K09" }, { "": row(2016, 64), a: row(7, 1), b: row(9, 1), "a,b": row(16, 2) }],
    ["such an or beside a predicate that stays", total(keyed.filter((r) => [r.sym.eq(p("a")).or(r.sym.eq(p("b"))), r.qty.gt(8)])), { a: "K07", b: "K09" }, { "": row(1980, 55), a: row(0, 0), b: row(9, 1), "a,b": row(9, 1) }],
    ["such an or under a not", total(keyed.filter((r) => r.sym.eq(p("a")).or(r.sym.eq(p("b"))).not())), { a: "K07", b: "K09" }, { "": row(2016, 64), a: row(2009, 63), b: row(2007, 63), "a,b": row(2000, 62) }],
    // An and whose every operand may go is false beside an or once they have, and the or keeps its other operand; the forms alone would make it true.
    ["an and whose every operand may go, beside an or with an operand that stays", total(keyed.filter((r) => r.sym.ge(p("a")).and(r.sym.le(p("b"))).or(r.sym.eq("K01")))), { a: "K10", b: "K12" }, { "": row(1, 1), a: row(1972, 55), b: row(78, 13), "a,b": row(34, 4) }],
    ["such an and under a not", total(keyed.filter((r) => r.sym.ge(p("a")).and(r.sym.le(p("b"))).not())), { a: "K10", b: "K12" }, { "": row(2016, 64), a: row(45, 10), b: row(1938, 51), "a,b": row(1983, 61) }],
    // The guard over more flags: three operands, a guarded and inside a guarded or, and a criterion behind two flags beside one behind a third.
    ["three operands behind one guard", total(keyed.filter((r) => r.sym.eq(p("a")).or(r.sym.eq(p("b"))).or(r.sym.eq(p("c"))))), { a: "K07", b: "K09", c: "K11" }, { "": row(2016, 64), a: row(7, 1), b: row(9, 1), c: row(11, 1), "a,b": row(16, 2), "a,c": row(18, 2), "b,c": row(20, 2), "a,b,c": row(27, 3) }],
    ["a guarded and inside a guarded or", total(keyed.filter((r) => r.sym.eq(p("a")).and(r.qty.lt(p("b"))).or(r.sym.eq(p("c"))))), { a: "K07", b: 20, c: "K50" }, { "": row(2016, 64), a: row(7, 1), b: row(190, 20), c: row(50, 1), "a,b": row(7, 1), "a,c": row(57, 2), "b,c": row(240, 21), "a,b,c": row(57, 2) }],
    ["a criterion behind two flags beside one behind a third", total(keyed.filter((r) => r.qty.add(param.optional("a", t.UInt32)).lt(param.optional("b", t.UInt64)).or(r.sym.eq(p("c"))))), { a: 5, b: 20, c: "K50" }, { "": row(2016, 64), a: row(2016, 64), b: row(2016, 64), c: row(50, 1), "a,b": row(105, 15), "a,c": row(50, 1), "b,c": row(50, 1), "a,b,c": row(155, 16) }],
  ];
  for (const key of KEYS) {
    for (const analyzer of both) {
      const tail = `SETTINGS enable_analyzer = ${analyzer}`;
      for (const [what, frame, values, answers] of cases(flagged(key))) {
        assert.deepEqual(frame.sql().unbound.map((u) => [u.name, u.required]), Object.keys(values).map((name) => [name, false]), what);
        assert.equal(Object.keys(answers).length, 1 << Object.keys(values).length, `${what}: an answer for every set of its parameters`);
        for (const [names, answer] of Object.entries(answers)) {
          const which = `${what}, sent: ${names || "none"}, a ${key} key, analyzer ${analyzer}`;
          const set = Object.fromEntries(Object.entries(values).filter(([name]) => names.split(",").includes(name)));
          const sent = setParams(frame, set);
          // The same frame with each parameter bound or omitted where it is compiled: the query that S26 removes criteria from.
          const specialised = frame.bind(Object.fromEntries(Object.keys(values).map((name) => [name, set[name]])));
          assert.deepEqual(db.run(frame, { enable_analyzer: analyzer }, sent), answer, which);
          assert.deepEqual(db.run(specialised, { enable_analyzer: analyzer }), answer, which);
          assert.equal(granules(frame, sent, tail), granules(specialised, {}, tail), which);
        }
      }
      // The key is read: one symbol is one granule or two of the 64, and nothing sent reads them all.
      const [, one, value] = cases(flagged(key))[0]!;
      assert.match(granules(one, setParams(one, value), tail), /^[12]\/64$/, `a ${key} key, analyzer ${analyzer}`);
      assert.equal(granules(one, {}, tail), "64/64", `a ${key} key, analyzer ${analyzer}`);
      // And behind a guard: two symbols of an or are two granules or up to four, and a range of three behind a guarded and is three or four with its neighbour.
      const [, either, symbols] = cases(flagged(key)).find(([what]) => what === "an or whose every operand may go, beside an and")!;
      assert.match(granules(either, setParams(either, symbols), tail), /^[234]\/64$/, `a ${key} key, analyzer ${analyzer}`);
      assert.equal(granules(either, {}, tail), "64/64", `a ${key} key, analyzer ${analyzer}`);
      const [, range, bounds] = cases(flagged(key)).find(([what]) => what === "an and whose every operand may go, beside an or with an operand that stays")!;
      assert.match(granules(range, setParams(range, bounds), tail), /^[4-6]\/64$/, `a ${key} key, analyzer ${analyzer}`);
      assert.match(granules(range, {}, tail), /^[12]\/64$/, `a ${key} key, analyzer ${analyzer}`);
      // And under a not: the ten symbols below K10 are ten granules or eleven, where a flag under the not would read them all.
      const [, below, bound] = cases(flagged(key)).find(([what]) => what === "a range under a not")!;
      assert.match(granules(below, setParams(below, bound), tail), /^1[01]\/64$/, `a ${key} key, analyzer ${analyzer}`);
    }
  }
  // The text itself: the four spellings of spec §10, and no other spelling of a flag.
  const keyed = flagged();
  const where = (what: string) => / WHERE (.*)$/.exec(cases(keyed).find(([name]) => name === what)![1].sql().sql)?.[1];
  const [fa, fb] = ["{_chdf_set_a:UInt8}", "{_chdf_set_b:UInt8}"];
  assert.equal(where("beside an and"), `(${fa} = 0 OR (_chdf_0.\`sym\` = {a:String}))`);
  assert.equal(where("beside an or"), `((${fa} = 1 AND (_chdf_0.\`sym\` = {a:String})) OR (_chdf_0.\`sym\` = {_chdf_p0:String}))`);
  assert.equal(where("an or whose every operand may go, beside an and"), `((${fa} = 0 AND ${fb} = 0) OR ((${fa} = 1 AND (_chdf_0.\`sym\` = {a:String})) OR (${fb} = 1 AND (_chdf_0.\`sym\` = {b:String}))))`);
  assert.equal(
    where("an and whose every operand may go, beside an or with an operand that stays"),
    `(((${fa} = 1 OR ${fb} = 1) AND ((${fa} = 0 OR (_chdf_0.\`sym\` >= {a:String})) AND (${fb} = 0 OR (_chdf_0.\`sym\` <= {b:String})))) OR (_chdf_0.\`sym\` = {_chdf_p0:String}))`,
  );
  // Whoever runs it sends every flag, and a value for a parameter that is omitted too: the server reads each substitution.
  const [, frame] = cases(keyed)[0]!;
  assert.deepEqual(wireParams(frame.sql()), { _chdf_set_a: "0", a: "" });
  assert.throws(() => db.query(frame.sql().sql, { _chdf_set_a: "0" }), /Substitution `a` is not set/);
  // A guard asks only the flags that are left. With one of the two bound, or omitted where the plan is compiled, an operand stays or the or is one criterion.
  const either = total(keyed.filter((r) => r.sym.eq(p("a")).or(r.sym.eq(p("b")))));
  const half = either.bind({ b: "K09" });
  assert.deepEqual(db.run(half, {}, setParams(half, { a: "K07" })), row(16, 2));
  assert.deepEqual(db.run(half), row(9, 1));
  assert.deepEqual(db.run(either.bind({ b: undefined })), row(2016, 64));
});

test("S26 [property]: generated boolean predicate trees with optional parameters match specialized queries in both rows and granule pruning", () => {
  // The server is to make the removal S26 makes (spec §10). Every tree a seed draws is run flagged, once for each set of its
  // parameters, beside the same frame with those bound and the others omitted where it is compiled. Nothing drawn is refused.
  const values: Record<string, BindValue> = { a: "K07", b: 20, c: "K50" };
  type R = Keyed["c"];
  let [guarded, negated, compared, keyRead] = [0, 0, 0, 0];
  const redundant = Object.keys(db.existing({ optimize_redundant_comparisons: 0 })).length ? ", optimize_redundant_comparisons = 0" : "";
  for (const [nth, key] of KEYS.entries()) {
    const keyed = flagged(key);
    // A seed for each key, so that the trees on one are not the trees on the other.
    const next = rng(26 + nth);
    const pick = <T>(from: readonly T[]): T => from[Math.floor(next() * from.length)]!;
    const criterion = (r: R) => pick([() => r.sym.eq(param.optional("a")), () => r.sym.ge(param.optional("a")), () => r.qty.lt(param.optional("b")), () => r.sym.le(param.optional("c")), () => r.qty.add(param.optional("b", t.UInt32)).gt(70), () => r.sym.eq("K01"), () => r.qty.gt(40)])();
    const tree = (r: R, depth: number): ReturnType<typeof criterion> => {
      const roll = next();
      if (depth === 0 || roll < 0.25) return criterion(r);
      if (roll < 0.4) return tree(r, depth - 1).not();
      return roll < 0.7 ? tree(r, depth - 1).and(tree(r, depth - 1)) : tree(r, depth - 1).or(tree(r, depth - 1));
    };
    for (let drawn = 0; drawn < 30; drawn++) {
      const frame = keyed.filter((r) => Array.from({ length: 1 + Math.floor(next() * 2) }, () => tree(r, 3))).agg((r) => ({ s: r.qty.sum(), n: count(), lo: r.sym.min() }));
      const compiled = frame.sql();
      const which = `tree ${drawn}, a ${key} key`;
      // A flag is only ever compared with 0 or with 1, and none stands under a not.
      assert.ok(!compiled.sql.replace(/\{_chdf_set_\w+:UInt8\} = [01]\b/g, "").includes("_chdf_set_"), `${which}: a flag in a spelling that is not one of the four\n${compiled.sql}`);
      for (let at = compiled.sql.indexOf("(NOT "); at >= 0; at = compiled.sql.indexOf("(NOT ", at + 1)) {
        let [depth, to] = [0, at];
        do depth += compiled.sql[to] === "(" ? 1 : compiled.sql[to] === ")" ? -1 : 0; while (depth > 0 && ++to < compiled.sql.length);
        assert.ok(!compiled.sql.slice(at, to).includes("_chdf_set_"), `${which}: a flag under a not\n${compiled.sql}`);
      }
      if (/_chdf_set_\w+:UInt8\} = 0\)? AND |_chdf_set_\w+:UInt8\} = 1\)? OR /.test(compiled.sql)) guarded++;
      if (compiled.sql.includes("(NOT ")) negated++;
      const names = compiled.unbound.map((u) => u.name);
      for (let set = 0; set < 1 << names.length; set++) {
        const sent = Object.fromEntries(names.filter((_, i) => set & (1 << i)).map((name) => [name, values[name]!]));
        const specialised = frame.bind(Object.fromEntries(names.map((name) => [name, sent[name]])));
        const what = `${which}, sent: ${Object.keys(sent).join(",") || "none"}\n${compiled.sql}`;
        const rows = db.run(specialised);
        assert.deepEqual(db.run(frame, {}, setParams(frame, sent)), rows, what);
        // The key, with the analyzer on for one tree and off for the next. The server's own pass on redundant comparisons is off for both queries: it
        // rewrites the specialised one where two comparisons on a column make one of them redundant, which folds a contradiction
        // to nothing read and, on a LowCardinality key, hides the key (experiment E14, issue #136), and it does not see through a
        // flag. With it off, what differs is one case: a predicate on the key that contradicts itself, where the flagged
        // query selects no granule and the specialised one a single one. Neither has a row, and the flagged one never reads more.
        const analyzer = both[drawn % 2]!;
        const tail = `SETTINGS enable_analyzer = ${analyzer}${redundant}`;
        const [got, want] = [granules(frame, setParams(frame, sent), tail), granules(specialised, {}, tail)];
        const read = (text: string) => Number(text.split("/")[0]);
        assert.ok(got === want || (rows[0]?.["n"] === "0" && read(got) <= read(want)), `${what}\nanalyzer ${analyzer}: ${got} granules, and the specialised query reads ${want}`);
        if (read(want) < 60) keyRead++;
        compared++;
      }
    }
  }
  // What the draw is worth: trees that need a guard, trees with a not, and comparisons where the specialised query reads under 60 of the 64 granules.
  assert.ok(guarded >= 12 && negated >= 20 && compared >= 200 && keyRead >= 100, `${guarded} trees with a guard, ${negated} with a not, ${compared} comparisons, ${keyRead} of them where the key cuts the read`);
});

test("S26 [fixture]: omitted optional parameters drop predicates from reduction where() clauses", () => {
  // Found by the differential test (test/reference.test.ts): this used to refuse, and to advise the bind that had been made.
  const frame = trades.agg((r) => ({ all: count().where(r.qty.gt(param.optional("lo"))), buys: r.qty.sum().where(r.side.is.BUY.and(r.qty.le(param.optional("hi")))), either: count().where(r.qty.gt(param.optional("lo")).or(r.side.is.SELL)) }));
  assert.deepEqual(db.run(frame.bind({ lo: undefined, hi: undefined })), [{ all: "4", buys: "10", either: "1" }]);
  assert.deepEqual(db.run(frame.bind({ lo: 2, hi: undefined })), [{ all: "2", buys: "10", either: "3" }]);
  assert.deepEqual(db.run(frame.bind({ lo: undefined, hi: 2 })), [{ all: "4", buys: "2", either: "1" }]);
});

// ---- issue #110: results the spec left open, as decision 0036 rules them ------------------------------------------------

/**
 * Six floats a reader sees as three values (NaN, 0, 1), with the bits the server keeps them by: NaN as written, NaN with
 * its sign bit set (what 0/0 is on some machines), NaN with another payload, 0, -0 and 1. Beside them a NULL, and the
 * same as a Float32. What a float key, distinct and nunique are checked on (S5), and what NaN sorts and reduces on (S2, S3).
 */
const floatsTable = (() => {
  let made = false;
  return () => {
    if (!made) {
      db.exec("CREATE TABLE market.floats110 (k UInt8, x Float64, n Nullable(Float64), s Float32) ENGINE = Memory");
      db.exec(`INSERT INTO market.floats110 SELECT number + 1,
        [nan, reinterpretAsFloat64(reinterpretAsUInt64(nan) + 9223372036854775808), reinterpretAsFloat64(reinterpretAsUInt64(nan) + 1), 0., -0., 1., 1.][number + 1],
        [nan, NULL, reinterpretAsFloat64(reinterpretAsUInt64(nan) + 1), 0., -0., 1., NULL][number + 1],
        [toFloat32(nan), reinterpretAsFloat32(reinterpretAsUInt32(toFloat32(nan)) + 2147483648), toFloat32(nan), toFloat32(0), toFloat32(-0.), toFloat32(1), toFloat32(1)][number + 1]
        FROM numbers(7)`);
      made = true;
    }
    return tableRef("market", "floats110", { k: t.UInt8, x: t.Float64, n: t.Nullable(t.Float64), s: t.Float32 });
  };
})();

test("S5 [fixture]: NaN payloads merge into one key and -0 merges with 0 across groupBy, distinct, nunique, valueCounts, and distinctValues", () => {
  const floats = floatsTable();
  // The control: the server keeps a float key by its bits, so the three values of x are six keys, and of s five.
  assert.deepEqual(db.query("SELECT uniqExact(x) AS x, uniqExact(s) AS s, (SELECT count() FROM (SELECT DISTINCT x FROM market.floats110)) AS d FROM market.floats110"), [{ x: "6", s: "5", d: serverAtLeast(26, 12) ? "5" : "6" }]);
  // Over scalars, distinct and a sort are one stage, each float written as its key (decision 0039).
  assert.equal(floats.select("x", "s").distinct().sortBy("x").sql().sql.split("SELECT ").length - 1, 1);
  for (const enable_analyzer of both) {
    const settings = { enable_analyzer };
    const groups = (by: "x" | "n" | "s") => db.run(floats.groupBy(by).agg(() => ({ c: count() })).sortBy(by), settings);
    assert.deepEqual(groups("x"), [{ x: "0", c: "2" }, { x: "1", c: "2" }, { x: "nan", c: "3" }]);
    assert.deepEqual(groups("n"), [{ n: "0", c: "2" }, { n: "1", c: "1" }, { n: "nan", c: "2" }, { n: null, c: "2" }]);
    assert.deepEqual(groups("s"), [{ s: "0", c: "2" }, { s: "1", c: "2" }, { s: "nan", c: "3" }]);
    assert.deepEqual(db.run(floats.select("x", "s").distinct().sortBy("x"), settings), [{ x: "0", s: "0" }, { x: "1", s: "1" }, { x: "nan", s: "nan" }]);
    assert.deepEqual(db.run(floats.agg((r) => ({ x: r.x.nunique(), n: r.n.nunique(), s: r.s.nunique(), w: r.x.nunique().where(r.k.le(5)) })), settings), [{ x: "3", n: "3", s: "3", w: "2" }]);
    assert.deepEqual(db.run(floats.valueCounts("x", { order: "value" }), settings), [{ value: "0", count: "2" }, { value: "1", count: "2" }, { value: "nan", count: "3" }]);
    assert.deepEqual(db.run(floats.distinctValues("n"), settings), [{ value: "0" }, { value: "1" }, { value: "nan" }, { value: null }]);
  }
  // The key keeps its type and its nullability, and a dropped NULL key is still dropped.
  const typed = floats.groupBy(["x", "n", "s"], { dropNull: true }).agg(() => ({ c: count() }));
  // Read from the answer itself, not by wrapping chdf's SQL in a query of the test's own (decision 0039, what is not decided).
  const described = db.typed(typed.sql().sql, wireParams(typed.sql()));
  assert.deepEqual([described.types, described.rows.length], [{ x: "Float64", n: "Nullable(Float64)", s: "Float32", c: "UInt64" }, 3]);
});

test("S5 [fixture]: floats nested inside Array or Map keys retain bit identity in groupBy, distinct, and nunique (S5 applies to top-level float keys only)", () => {
  db.exec("CREATE TABLE market.inside110 (k UInt8, a Array(Float64), m Map(String, Float64)) ENGINE = Memory");
  db.exec(`INSERT INTO market.inside110 SELECT number + 1,
    [[nan], [reinterpretAsFloat64(reinterpretAsUInt64(nan) + 9223372036854775808)], [reinterpretAsFloat64(reinterpretAsUInt64(nan) + 1)], [0.], [-0.], [1.]][number + 1],
    map('v', [nan, reinterpretAsFloat64(reinterpretAsUInt64(nan) + 9223372036854775808), reinterpretAsFloat64(reinterpretAsUInt64(nan) + 1), 0., -0., 1.][number + 1])
    FROM numbers(6)`);
  const inside = tableRef("market", "inside110", { k: t.UInt8, a: t.Array(t.Float64), m: t.Map(t.String, t.Float64) });
  // A sort joins a DISTINCT stage only when every output is a scalar (decision 0039): beside ORDER BY, 26.8 tells the rows of
  // DISTINCT apart by comparing them, which makes these six maps three. So distinctValues of the map is two stages, and over scalars one.
  assert.equal(inside.distinctValues("m").sql().sql.split("SELECT ").length - 1, 2);
  assert.equal(inside.distinctValues("k").sql().sql.split("SELECT ").length - 1, 1);
  assert.equal(inside.select("k", "m").sortBy("k").sql().sql.split("SELECT ").length - 1, 1);
  // Six arrays a reader sees as three, [NaN], [0] and [1], and the same as maps: six keys, where a float key is three (decision 0036, provisional).
  for (const enable_analyzer of both) {
    const settings = { enable_analyzer };
    const nestedGroups = serverAtLeast(26, 12) ? 5 : 6;
    assert.equal(db.run(inside.groupBy("a").agg(() => ({ c: count() })), settings).length, nestedGroups);
    assert.equal(db.run(inside.groupBy("m").agg(() => ({ c: count() })), settings).length, nestedGroups);
    assert.equal(db.run(inside.select("a").distinct(), settings).length, nestedGroups);
    assert.equal(db.run(inside.distinctValues("m"), settings).length, nestedGroups);
    // Where joining a stage could let the server compare what it would otherwise hash (decision 0039): a grouping with a sort on
    // its key or on a reduction in its stage, and DISTINCT with LIMIT. Measured here on the embedded engine; the matrix measures 26.8.
    assert.equal(db.run(inside.groupBy("a").agg(() => ({ c: count() })).sortBy("a"), settings).length, nestedGroups);
    assert.equal(db.run(inside.groupBy("m").agg(() => ({ c: count() })).sortBy("c"), settings).length, nestedGroups);
    assert.equal(db.run(inside.select("a").distinct().limit(10), settings).length, nestedGroups);
    assert.equal(db.run(inside.select("m").distinct().limit(10), settings).length, nestedGroups);
    assert.deepEqual(db.run(inside.agg((r) => ({ a: r.a.nunique(), m: r.m.nunique() })), settings), [{ a: "6", m: "6" }]);
  }
});

test("S2, S3 [fixture]: NaN sorts adjacent to NULL in both directions; min/max/quantile skip NaN, sum/mean propagate NaN, and counts include it", () => {
  const floats = floatsTable();
  // n at rows 1, 3, 4, 6 and 7 is two NaNs of different bits, 0, 1 and NULL.
  const sorted = (dir: "asc" | "desc", nulls: "first" | "last", enable_analyzer: 0 | 1) =>
    db.run(floats.filter((r) => r.k.isIn([1, 3, 4, 6, 7])).select("n").sortBy({ by: "n", dir, nulls }), { enable_analyzer }).map((row) => row["n"]);
  for (const enable_analyzer of both) {
    assert.deepEqual(sorted("asc", "last", enable_analyzer), ["0", "1", "nan", "nan", null]);
    assert.deepEqual(sorted("desc", "last", enable_analyzer), ["1", "0", "nan", "nan", null]);
    assert.deepEqual(sorted("asc", "first", enable_analyzer), [null, "nan", "nan", "0", "1"]);
    assert.deepEqual(sorted("desc", "first", enable_analyzer), [null, "nan", "nan", "1", "0"]);
  }
  // Over NaN, 1, 3 with the NaN in each position, and over NaN alone.
  db.exec("CREATE TABLE market.nan3 (g UInt8, a Float64) ENGINE = Memory");
  db.exec("INSERT INTO market.nan3 VALUES (1, nan), (1, 1), (1, 3), (2, 1), (2, nan), (2, 3), (3, 1), (3, 3), (3, nan), (4, nan), (4, nan)");
  const nan3 = tableRef("market", "nan3", { g: t.UInt8, a: t.Float64 });
  for (const settings of [{}, { aggregate_functions_null_for_empty: 1 }, { enable_analyzer: 0 }] as Record<string, number>[]) {
    assert.deepEqual(db.run(nan3.groupBy("g").agg((r) => ({ lo: r.a.min(), hi: r.a.max(), med: r.a.median(), q: r.a.quantile(0.25), s: r.a.sum(), m: r.a.mean(), c: r.a.count(), u: r.a.nunique() })).sortBy("g"), settings), [
      { g: "1", lo: "1", hi: "3", med: "2", q: "1.5", s: "nan", m: "nan", c: "3", u: "3" },
      { g: "2", lo: "1", hi: "3", med: "2", q: "1.5", s: "nan", m: "nan", c: "3", u: "3" },
      { g: "3", lo: "1", hi: "3", med: "2", q: "1.5", s: "nan", m: "nan", c: "3", u: "3" },
      { g: "4", lo: "nan", hi: "nan", med: "nan", q: "nan", s: "nan", m: "nan", c: "2", u: "1" },
    ]);
  }
});

test("S27 [fixture]: float isIn() matches both 0 and -0 (literal or bound) and never matches NaN under both analyzers", () => {
  const floats = floatsTable();
  const ks = (frame: { sql(): unknown }, enable_analyzer: 0 | 1) => db.run(frame as never, { enable_analyzer }).map((row) => row["k"]).sort();
  // The control: the server's IN tells -0 from 0 where = does not.
  assert.deepEqual(db.query("SELECT groupArray(k) AS eq, (SELECT groupArray(k) FROM (SELECT k FROM market.floats110 WHERE x IN (-0.) ORDER BY k)) AS listed FROM (SELECT k FROM market.floats110 WHERE x = -0. ORDER BY k)"), [{ eq: "[4,5]", listed: serverAtLeast(26, 12) ? "[4,5]" : "[5]" }]);
  for (const enable_analyzer of both) {
    for (const zero of [0, -0]) {
      assert.deepEqual(ks(floats.filter((r) => r.x.eq(zero)).select("k"), enable_analyzer), ["4", "5"], `eq(${Object.is(zero, -0) ? "-0" : "0"})`);
      assert.deepEqual(ks(floats.filter((r) => r.x.isIn([zero, 1])).select("k"), enable_analyzer), ["4", "5", "6", "7"]);
      assert.deepEqual(ks(floats.filter((r) => r.x.isIn(param("l"))).bind({ l: [zero] }).select("k"), enable_analyzer), ["4", "5"]);
      assert.deepEqual(ks(floats.filter((r) => r.s.isIn([zero])).select("k"), enable_analyzer), ["4", "5"]);
      assert.deepEqual(ks(floats.filter((r) => r.n.isIn(param("l"))).bind({ l: [zero] }).select("k"), enable_analyzer), ["4", "5"]);
      assert.deepEqual(ks(floats.filter((r) => r.x.isIn([zero]).not()).select("k"), enable_analyzer), ["1", "2", "3", "6", "7"]);
    }
    // Both zeros written already: nothing is added, and the answer is the same.
    assert.deepEqual(ks(floats.filter((r) => r.x.isIn([0, -0])).select("k"), enable_analyzer), ["4", "5"]);
  }
});

test("S27 [fixture]: non-literal list entries in loaded plans match both 0 and -0 against floats under both analyzers", () => {
  floatsTable();
  const model = catalog(snapshotOf([table("market", "floats110", [["k", "UInt8"], ["x", "Float64"], ["n", "Nullable(Float64)"], ["s", "Float32"]])]));
  const planOf = (on: string, values: object[]) => loadPlan(JSON.stringify({ irVersion: "0.5.0", root: { kind: "project", mode: "select", exprs: [["k", { kind: "col", name: "k" }]], source: { kind: "filter", source: { kind: "scan", database: "market", table: "floats110", final: false }, predicates: [{ kind: "in", arg: { kind: "col", name: on }, values }] } } }), { mode: "safe" });
  const ks = (frame: { sql(): unknown }, enable_analyzer: 0 | 1, sent: Record<string, unknown> = {}) => db.run(frame as never, { enable_analyzer }, sent).map((row) => row["k"]).sort();
  for (const enable_analyzer of both) {
    for (const zero of [0, -0]) {
      for (const on of ["x", "n", "s"]) {
        assert.deepEqual(ks(model.frame(planOf(on, [{ kind: "param", name: "z" }])).bind({ z: zero }), enable_analyzer), ["4", "5"], `${on}, bound ${Object.is(zero, -0) ? "-0" : "0"}`);
      }
      assert.deepEqual(ks(model.frame(planOf("x", [{ kind: "param", name: "z", type: "Float64" }, { kind: "param", name: "y" }])).bind({ z: zero, y: 1 }), enable_analyzer), ["4", "5", "6", "7"]);
      assert.deepEqual(ks(model.frame(planOf("x", [{ kind: "lit", type: "Float64", value: "2" }, { kind: "param", name: "z" }])).bind({ z: zero }), enable_analyzer), ["4", "5"]);
      const late = model.frame(planOf("x", [{ kind: "param", name: "z", optional: true }]));
      assert.deepEqual(ks(late, enable_analyzer, setParams(late, { z: zero })), ["4", "5"], "sent later");
      assert.deepEqual(ks(late, enable_analyzer), ["1", "2", "3", "4", "5", "6", "7"], "omitted");
    }
  }
  // The control: the server's IN of one parameter keeps only the zero sent.
  assert.deepEqual(db.query("SELECT groupArray(k) AS ks FROM (SELECT k FROM market.floats110 WHERE x IN ({z:Float64}) ORDER BY k)", { z: "-0" }), [{ ks: serverAtLeast(26, 12) ? "[4,5]" : "[5]" }]);
});

test("S27 [fixture]: parenthesized OR chains of float eq() are not rewritten by ClickHouse to IN, preserving 0 == -0 (#130)", () => {
  const floats = floatsTable();
  for (const enable_analyzer of both) {
    // Every or is two operands in parentheses, which the server does not read as one chain.
    const chain = floats.filter((r) => r.x.eq(-0).or(r.x.eq(1)).or(r.x.eq(2))).select("k");
    assert.match(chain.sql().sql, /\(\(\(_chdf_0\.`x` = \{_chdf_p0:Float64\}\) OR \(_chdf_0\.`x` = \{_chdf_p1:Float64\}\)\) OR \(_chdf_0\.`x` = \{_chdf_p2:Float64\}\)\)/);
    assert.deepEqual(db.run(chain, { enable_analyzer }).map((row) => row["k"]).sort(), ["4", "5", "6", "7"]);
  }
  // The server's defect, as it is: the same three equalities written flat are rewritten by the analyzer, and lose the 0. The old
  // analyzer, run with it off, does not rewrite them so, and keeps it (measured on port 28125, 26.8). If this fails the server no
  // longer does what it did, and only this line goes.
  const flat = db.query("SELECT groupArray(k) AS ks FROM (SELECT k FROM market.floats110 WHERE x = -0. OR x = 1 OR x = 2 ORDER BY k)");
  assert.deepEqual(flat, [{ ks: (onOldAnalyzer() || serverAtLeast(26, 12)) ? "[4,5,6,7]" : "[5,6,7]" }]);
});

test("S27 [fixture]: empty isIn() returns false even for NULL (so negated keeps all rows), while non-empty isIn() returns NULL for NULL under both transform_null_in settings (#145)", () => {
  db.exec("CREATE TABLE market.nulls110 (k UInt8, v Nullable(Int32), s LowCardinality(Nullable(String))) ENGINE = Memory");
  db.exec("INSERT INTO market.nulls110 VALUES (1, NULL, NULL), (2, 1, 'a'), (3, 2, 'b')");
  const nulls = tableRef("market", "nulls110", { k: t.UInt8, v: t.Nullable(t.Int32), s: t.LowCardinality(t.Nullable(t.String)) });
  // The control: the server's IN of an empty bound list is NULL for NULL, and under transform_null_in = 1 NULL IN (1) becomes false.
  assert.deepEqual(db.query("SELECT groupArray(ifNull(toString(v IN {l:Array(Int32)}), 'NULL')) AS is_in FROM (SELECT v FROM market.nulls110 ORDER BY k)", { l: "[]" }), [{ is_in: "['NULL','0','0']" }]);
  assert.deepEqual(db.query("SELECT groupArray(ifNull(toString(v IN (1)), 'NULL')) AS is_in FROM (SELECT v FROM market.nulls110 ORDER BY k)", undefined, { transform_null_in: "1" }), [{ is_in: "['0','1','0']" }]);
  const shown = (list: number[], settings: Record<string, number>) => {
    const frame = nulls.select((r) => ({ k: r.k, written: r.v.isIn(list), bound: r.v.isIn(param("l")) })).bind({ l: list }).sortBy("k");
    return db.run(frame, settings).map((row) => `${row["written"] ?? "NULL"} ${row["bound"] ?? "NULL"}`);
  };
  const kept = (list: number[], settings: Record<string, number>) => db.run(nulls.filter((r) => r.v.isIn(param("l")).not()).bind({ l: list }).select("k"), settings).map((row) => row["k"]).sort();
  const keptWritten = (list: number[], settings: Record<string, number>) => db.run(nulls.filter((r) => r.v.isIn(list).not()).select("k"), settings).map((row) => row["k"]).sort();
  for (const enable_analyzer of both) {
    for (const transform_null_in of both) {
      const settings = { enable_analyzer, transform_null_in };
      // Empty, written or bound, the list is a parameter sent empty, guarded beside a value that can be NULL: false, never NULL (decision 0040, #78).
      assert.deepEqual(shown([], settings), ["false false", "false false", "false false"]);
      assert.deepEqual(shown([1], settings), ["NULL NULL", "true true", "false false"]);
      assert.deepEqual(kept([], settings), ["1", "2", "3"]);
      assert.deepEqual(kept([1], settings), ["3"]);
      assert.deepEqual(keptWritten([], settings), ["1", "2", "3"]);
      assert.deepEqual(keptWritten([1], settings), ["3"]);
      // Compound nullable expression & LowCardinality(Nullable(String)) under transform_null_in (#145).
      assert.deepEqual(
        db.run(nulls.filter((r) => r.v.add(0).isIn([1]).not()).select("k"), settings).map((r) => r["k"]).sort(),
        ["3"],
      );
      assert.deepEqual(
        db.run(nulls.filter((r) => r.s.isIn(["a"]).not()).select("k"), settings).map((r) => r["k"]).sort(),
        ["3"],
      );
      // Left for whoever runs it, the list is the same criterion behind its flag.
      const late = nulls.filter((r) => r.v.isIn(param.optional("l")).not()).select("k");
      assert.deepEqual(db.run(late, settings, setParams(late, { l: [] })).map((row) => row["k"]).sort(), ["1", "2", "3"]);
      // S26 around the guard, on a value that can be NULL: omitted, the criterion is gone and every row stays, beside an and and under a
      // not alike; given, it is the guarded list. v is NULL, 1, 2 for k 1, 2, 3.
      const flagged = nulls.filter((r) => r.v.isIn(param.optional("l"))).select("k");
      const rows = (frame: typeof late, values: Record<string, unknown>) => db.run(frame, settings, setParams(frame, values)).map((row) => row["k"]).sort();
      assert.deepEqual(rows(flagged, {}), ["1", "2", "3"]);
      assert.deepEqual(rows(flagged, { l: [] }), []);
      assert.deepEqual(rows(flagged, { l: [1] }), ["2"]);
      assert.deepEqual(rows(late, {}), ["1", "2", "3"]);
      assert.deepEqual(rows(late, { l: [1] }), ["3"]);
    }
  }
});

test("S14 [fixture]: integer mean() avoids overflow across all integer widths regardless of session settings", () => {
  db.exec("CREATE TABLE market.means110 (g UInt8, i8 Int8, u16 UInt16, i32 Int32, u32 UInt32, i64 Int64, u64 UInt64, i128 Int128, u128 UInt128, i256 Int256, u256 UInt256, n Nullable(Int64)) ENGINE = Memory");
  // Group 1: each type's largest value, twice. Group 2: three times 2^53 + 1 and 1, whose mean is exactly 6755399441055745.
  db.exec(`INSERT INTO market.means110 SELECT 1, 127, 65535, 2147483647, 4294967295, 9223372036854775807, 18446744073709551615,
    toInt128('170141183460469231731687303715884105727'), toUInt128('340282366920938463463374607431768211455'),
    toInt256('57896044618658097711785492504343953926634992332820282019728792003956564819967'),
    toUInt256('115792089237316195423570985008687907853269984665640564039457584007913129639935'), NULL FROM numbers(2)`);
  db.exec("INSERT INTO market.means110 SELECT 2, 1, 1, 1, 1, [9007199254740993, 9007199254740993, 9007199254740993, 1][number + 1], 1, 1, 1, 1, 1, NULL FROM numbers(4)");
  const means = tableRef("market", "means110", { g: t.UInt8, i8: t.Int8, u16: t.UInt16, i32: t.Int32, u32: t.UInt32, i64: t.Int64, u64: t.UInt64, i128: t.Int128, u128: t.UInt128, i256: t.Int256, u256: t.UInt256, n: t.Nullable(t.Int64) });
  const cols = ["i8", "u16", "i32", "u32", "i64", "u64", "i128", "u128", "i256", "u256", "n"] as const;
  const frame = means.groupBy("g").agg((r) => Object.fromEntries(cols.map((c) => [c, r[c].mean()])) as Record<(typeof cols)[number], ReturnType<typeof r.i8.mean>>).sortBy("g");
  // The control: the server's own mean wraps from 64 bits up. The mean of two Int64 maxima is -1.
  assert.deepEqual(db.query("SELECT avgOrNull(i64) AS i64, avgOrNull(i128) AS i128, avgOrNull(u256) AS u256 FROM market.means110 WHERE g = 1"), [{ i64: "-1", i128: "-1", u256: "5.78960446186581e76" }]);
  for (const settings of [{}, { aggregate_functions_null_for_empty: 1 }, { enable_analyzer: 0 }] as Record<string, number>[]) {
    assert.deepEqual(db.run(frame, settings), [
      // Of 256 bits there is nothing wider: the mean is over the values as Float64, which here is exact to the last place shown (§17).
      { g: "1", i8: "127", u16: "65535", i32: "2147483647", u32: "4294967295", i64: "9223372036854776000", u64: "18446744073709552000", i128: "1.7014118346046923e38", u128: "3.402823669209385e38", i256: "5.78960446186581e76", u256: "1.157920892373162e77", n: null },
      { g: "2", i8: "1", u16: "1", i32: "1", u32: "1", i64: "6755399441055745", u64: "1", i128: "1", u128: "1", i256: "1", u256: "1", n: null },
    ]);
    // Over no row it is NULL (S4).
    assert.deepEqual(db.run(means.filter((r) => r.g.eq(9)).agg((r) => ({ m: r.i64.mean(), w: r.i64.mean().where(r.g.eq(1)) })), settings), [{ m: null, w: null }]);
  }
  assert.equal(db.typed(frame.sql().sql, wireParams(frame.sql())).types["i64"], "Nullable(Float64)");
});

test("S13 [fixture]: Decimal sum() up to 38 digits is exact or fails with ClickHouse error 407 regardless of session settings", () => {
  db.exec("CREATE TABLE market.decimals110 (g UInt8, d38 Decimal(38, 10), d19 Decimal(19, 4), d18 Decimal(18, 4)) ENGINE = Memory");
  db.exec(`INSERT INTO market.decimals110 VALUES
    (1, '9999999999999999999999999999.9999999999', '999999999999999.9999', '99999999999999.9999'),
    (1, '9999999999999999999999999999.9999999999', '999999999999999.9999', '99999999999999.9999'),
    (2, '9999999999999999999999999999.9999999999', '-999999999999999.9999', '0.0001'),
    (2, '-0.0000000001', '0.0001', '0.0001'),
    (3, '9999999999999999999999999999.9999999999', '0', '0'), (3, '1', '0', '0'),
    (4, '9999999999999999999999999999.9999999999', '0', '0'), (4, '7014118346046923173168730371.5884105728', '0', '0'),
    (5, '9999999999999999999999999999.9999999999', '0', '0'), (5, '7014118346046923173168730371.5884105729', '0', '0'),
    (6, '-9999999999999999999999999999.9999999999', '0', '0'), (6, '-7014118346046923173168730371.5884105729', '0', '0'),
    (7, '-9999999999999999999999999999.9999999999', '0', '0'), (7, '-7014118346046923173168730371.5884105730', '0', '0')`);
  const decimals = tableRef("market", "decimals110", { g: t.UInt8, d38: t.Decimal(38, 10), d19: t.Decimal(19, 4), d18: t.Decimal(18, 4) });
  // The control: the server's sum of two Decimal(38, 10) maxima wraps, with no error.
  assert.deepEqual(db.query("SELECT toString(sum(d38)) AS s FROM market.decimals110 WHERE g = 1"), [{ s: "-14028236692093846346337460743.1768211458" }]);
  for (const settings of [{}, { aggregate_functions_null_for_empty: 1 }, { enable_analyzer: 0 }] as Record<string, number>[]) {
    // What fits is exact, at the type the contracts give: 38 digits at the input's scale.
    const fits = decimals.filter((r) => r.g.eq(2)).agg((r) => ({ d38: r.d38.sum(), d19: r.d19.sum(), d18: r.d18.sum(), where: r.d38.sum().where(r.d38.lt("0")) }));
    assert.deepEqual(db.run(fits, settings), [{ d38: "9999999999999999999999999999.9999999998", d19: "-999999999999999.9998", d18: "0.0002", where: "-0.0000000001" }]);
    const { d38, d19, d18 } = db.typed(fits.sql().sql, wireParams(fits.sql())).types;
    assert.deepEqual({ d38, d19, d18 }, { d38: "Decimal(38, 10)", d19: "Decimal(38, 4)", d18: "Decimal(38, 4)" });
    // A 19-digit input that leaves 19 digits still fits in 38; two 38-digit maxima do not, and the query fails (error 407, which chdf reports as E-SERVER).
    assert.deepEqual(db.run(decimals.filter((r) => r.g.eq(1)).agg((r) => ({ d19: r.d19.sum(), d18: r.d18.sum() })), settings), [{ d19: "1999999999999999.9998", d18: "199999999999999.9998" }]);
    assert.throws(() => db.run(decimals.filter((r) => r.g.eq(1)).agg((r) => ({ d38: r.d38.sum() })), settings), /Code: 407\b/);
    // What a Decimal(38, 10) holds is its 128 bits, a little past 38 digits: as far as 2^127 - 1 raw units the sum is exact and
    // can show 39 digits, and one unit past it is error 407. So is the least, -2^127, and one below it.
    const band = (g: number) => db.run(decimals.filter((r) => r.g.eq(g)).agg((r) => ({ d38: r.d38.sum() })), settings);
    assert.deepEqual(band(3), [{ d38: "10000000000000000000000000000.9999999999" }]);
    assert.deepEqual(band(4), [{ d38: "17014118346046923173168730371.5884105727" }]);
    assert.throws(() => band(5), /Code: 407\b/);
    assert.deepEqual(band(6), [{ d38: "-17014118346046923173168730371.5884105728" }]);
    assert.throws(() => band(7), /Code: 407\b/);
    // Over no row it is 0 (S4).
    assert.deepEqual(db.run(decimals.filter((r) => r.g.eq(9)).agg((r) => ({ d38: r.d38.sum() })), settings), [{ d38: "0" }]);
  }
});

// ---- issue #32: numerics (decisions/0045, experiment E20) ------------------------------------------------------------

/**
 * The settings a decimal's or a whole division's lowering must not depend on (L9): the server's check of decimal overflow off, which
 * is what lets its own arithmetic wrap; the branch of an `if` that is not taken computed all the same; every expression compiled
 * at first sight; and the old analyzer, where a server has it.
 */
const NUMERIC: readonly Record<string, string | number>[] = [{}, { decimal_check_overflow: 0 }, { short_circuit_function_evaluation: "disable" }, { min_count_to_compile_expression: 0 }, { enable_analyzer: 0 }];
const typesOf = (frame: { sql(): { sql: string } }): Record<string, string> => db.typed(frame.sql().sql, wireParams(frame.sql() as never)).types;

test("S13 [fixture]: Decimal add(), sub(), and mul() with decimals or integers are exact or fail with error 407 across numeric settings", () => {
  db.exec("CREATE TABLE market.exact32 (k UInt8, d9 Decimal(9, 2), d18 Decimal(18, 4), d38 Decimal(38, 10), n18 Nullable(Decimal(18, 4)), i32 Int32, u64 UInt64, i128 Int128) ENGINE = Memory");
  db.exec(`INSERT INTO market.exact32 VALUES
    (1, '1.50', '100.01', '2.5', NULL, -8, 3, 7),
    (2, '-12.25', '0.0001', '9999999999999999999999999999.9999999999', '1.5', 2, 18446744073709551615, 170141183460469231731687303715884105727),
    (3, '0', '0', '7014118346046923173168730371.5884105728', NULL, 0, 0, 0),
    (4, '0', '0', '7014118346046923173168730371.5884105729', NULL, 0, 0, 0)`);
  const exact = tableRef("market", "exact32", { k: t.UInt8, d9: t.Decimal(9, 2), d18: t.Decimal(18, 4), d38: t.Decimal(38, 10), n18: t.Nullable(t.Decimal(18, 4)), i32: t.Int32, u64: t.UInt64, i128: t.Int128 });
  const MOST = lit("9999999999999999999999999999.9999999999", t.Decimal(38, 10));
  // The controls: what the server's own operators do with such operands. A product of two decimals of 38 digits wraps, a sum of
  // two of different places wraps where one is rescaled, both with no error, and an integer beside a decimal is taken at the
  // decimal's width, whatever its own.
  assert.deepEqual(
    db.query("SELECT toString(toDecimal128('99999999999999999999999999999999999999', 0) * toDecimal128('99', 0)) AS wrapped, toString(toDecimal128('9999999999999999999999999999', 10) + toDecimal128('0.5', 38)) AS rescaled, toTypeName(toDecimal32('1.5', 2) + toInt256(1)) AS beside"),
    [{ wrapped: "31811359292784559562136384478721867677", rescaled: "-0.31075470245259662574659006577307025408", beside: "Decimal(9, 2)" }],
  );
  // Operands of at most 64 bits: a decimal beside a decimal, an integer either side, a NULL, and a value, which takes the type beside it (S23).
  const narrow = (k: number) => exact.filter((r) => r.k.eq(k)).select((r) => ({ sum: r.d9.add(r.d18), difference: r.d18.sub(r.d9), product: r.d9.mul(r.d18), by: r.d18.mul(r.i32), of: r.i32.mul(r.d9), beside: r.d9.add(r.u64), missing: r.d18.add(r.n18), doubled: r.d9.mul(2), more: r.d9.sub("0.75") }));
  // With an operand of 38 digits or 128 bits: in 76 digits, and back.
  const wide = (k: number) => exact.filter((r) => r.k.eq(k)).select((r) => ({ difference: r.d18.sub(r.d38), square: r.d38.mul(r.d38), beside: r.d38.add(r.i128), top: r.d38.add(MOST) }));
  for (const settings of NUMERIC) {
    assert.deepEqual(db.run(narrow(1), settings), [{ sum: "101.51", difference: "98.51", product: "150.015", by: "-800.08", of: "-12", beside: "4.5", missing: null, doubled: "3", more: "0.75" }]);
    assert.deepEqual(db.run(narrow(2), settings), [{ sum: "-12.2499", difference: "12.2501", product: "-0.001225", by: "0.0002", of: "-24.5", beside: "18446744073709551602.75", missing: "1.5001", doubled: "-24.5", more: "-13" }]);
    assert.deepEqual(db.run(wide(1), settings), [{ difference: "97.51", square: "6.25", beside: "9.5", top: "10000000000000000000000000002.4999999999" }]);
    // The largest Decimal(38, 10): squared, beside the largest Int128 and doubled it leaves the 128 bits of the result, and the query fails (error 407).
    const one = (k: number, column: "difference" | "square" | "beside" | "top") => db.run(wide(k).select(column), settings);
    assert.deepEqual(one(2, "difference"), [{ difference: "-9999999999999999999999999999.9998999999" }]);
    for (const column of ["square", "beside", "top"] as const) assert.throws(() => one(2, column), /Code: 407\b/, column);
    // What a Decimal(38, S) holds is its 128 bits: as far as 2^127 - 1 units the sum is exact, and one unit past it fails.
    assert.deepEqual(one(3, "top"), [{ top: "17014118346046923173168730371.5884105727" }]);
    assert.throws(() => one(4, "top"), /Code: 407\b/);
  }
  // The types: 38 digits, with the places of the operand with more for a sum, and of both for a product (S13).
  assert.deepEqual(typesOf(narrow(1)), { sum: "Decimal(38, 4)", difference: "Decimal(38, 4)", product: "Decimal(38, 6)", by: "Decimal(38, 4)", of: "Decimal(38, 2)", beside: "Decimal(38, 2)", missing: "Nullable(Decimal(38, 4))", doubled: "Decimal(38, 4)", more: "Decimal(38, 2)" });
  assert.deepEqual(typesOf(wide(1)), { difference: "Decimal(38, 10)", square: "Decimal(38, 20)", beside: "Decimal(38, 10)", top: "Decimal(38, 10)" });
  // widen() is the next size at its widest precision, with the same places: and a product of three Decimal(38, 10) then has room.
  const widened = exact.filter((r) => r.k.eq(1)).select((r) => ({ a: r.d9.widen(), b: r.d18.widen(), c: r.d38.widen(), cube: r.d38.widen().mul(r.d38).mul(r.d38).mul(r.d38) }));
  assert.deepEqual(db.run(widened), [{ a: "1.5", b: "100.01", c: "2.5", cube: "39.0625" }]);
  assert.deepEqual(typesOf(widened), { a: "Decimal(18, 2)", b: "Decimal(38, 4)", c: "Decimal(76, 10)", cube: "Decimal(76, 40)" });
});

test("S13 [fixture]: Decimal div() rounds half away from zero (or truncates when requested), returns NULL on zero divisor, and fails with 407 on overflow", () => {
  db.exec("CREATE TABLE market.quotients32 (k UInt8, p Decimal(18, 4), q Int32, nq Nullable(Int32), r Decimal(38, 10), s Decimal(38, 38), u UInt64) ENGINE = Memory");
  db.exec(`INSERT INTO market.quotients32 VALUES
    (1, '100.01', 8, 8, '1', '0.5', 18446744073709551615),
    (2, '-100.01', 8, NULL, '1', '0.5', 1),
    (3, '50.05', 1001, 1001, '1', '0.5', 1),
    (4, '100.0499', 1999, 1999, '1', '0.5', 1),
    (5, '7', 0, 0, '1', '0.5', 1),
    (6, '7', -3, -3, '1', '0.5', 1),
    (7, '0.0001', 2, 2, '1701411834604692317316873.0371588410', '0.00000000000000000000000000000000000003', 1),
    (8, '-0.0001', 2, 2, '1', '0', 1),
    (9, '100.01', 8, 8, '1', '0.00000000000000000000000000000000000003', 1),
    (10, '0.0001', 2, 2, '1701411834604692317316873.0371588411', '0.5', 1)`);
  const columns = { k: t.UInt8, p: t.Decimal(18, 4), q: t.Int32, nq: t.Nullable(t.Int32), r: t.Decimal(38, 10), s: t.Decimal(38, 38), u: t.UInt64 };
  const quotients = tableRef("market", "quotients32", columns);
  // The controls. The server's own quotient truncates, fails on a zero divisor, refuses a dividend of fewer places than its divisor
  // and gives an integer over a decimal no places at all; `divideDecimal` fails on a NULL divisor too, on the engines where a NULL
  // is still a zero underneath. So the lowering rounds on a guard digit, over a divisor that is NULL where it was zero.
  assert.deepEqual(db.query("SELECT toString(toDecimal64('100.01', 4) / toInt32(8)) AS truncated, toString(toInt32(8) / toDecimal64('100.01', 4)) AS whole"), [{ truncated: "12.5012", whole: "0.0799" }]);
  assert.throws(() => db.query("SELECT toDecimal64('7', 4) / materialize(toInt32(0))"), /Code: 153\b/);
  assert.throws(() => db.query("SELECT toDecimal64('1', 4) / toDecimal64('3', 8)"), /Code: 69\b/);
  // p / q is in 128 bits, r / p in 256, and p / s by divideDecimal: what the types say the dividend with its places added can hold.
  const made = quotients.select((r) => ({ k: r.k, per: r.p.div(r.q), missing: r.p.div(r.nq), inverse: r.q.div(r.p), fine: r.r.div(r.p), small: r.p.div(r.s), half: r.p.div(2), unsigned: r.u.div(r.p) })).sortBy("k");
  const due = [
    { k: "1", per: "12.5013", missing: "12.5013", inverse: "0.08", fine: "0.0099990001", small: "200.02", half: "50.005", unsigned: "184448995837511764.9735" },
    { k: "2", per: "-12.5013", missing: null, inverse: "-0.08", fine: "-0.0099990001", small: "-200.02", half: "-50.005", unsigned: "-0.01" },
    { k: "3", per: "0.05", missing: "0.05", inverse: "20", fine: "0.01998002", small: "100.1", half: "25.025", unsigned: "0.02" },
    // 0.050049974…, just below a tie: rounded at five places first it would be 0.05005, and then 0.0501.
    { k: "4", per: "0.05", missing: "0.05", inverse: "19.98", fine: "0.0099950125", small: "200.0998", half: "50.025", unsigned: "0.01" },
    { k: "5", per: null, missing: null, inverse: "0", fine: "0.1428571429", small: "14", half: "3.5", unsigned: "0.1429" },
    { k: "6", per: "-2.3333", missing: "-2.3333", inverse: "-0.4286", fine: "0.1428571429", small: "14", half: "3.5", unsigned: "0.1429" },
    // Ties: 0.00005 is 0.0001, and -0.00005 is -0.0001. And the largest quotients a Decimal(38, S) holds: 2^127 - 5728 units at ten
    // places, and 38 threes at four.
    { k: "7", per: "0.0001", missing: "0.0001", inverse: "20000", fine: "17014118346046923173168730371.58841", small: "3333333333333333333333333333333333.3333", half: "0.0001", unsigned: "10000" },
    { k: "8", per: "-0.0001", missing: "-0.0001", inverse: "-20000", fine: "-10000", small: null, half: "-0.0001", unsigned: "-10000" },
  ];
  for (const settings of NUMERIC) {
    assert.deepEqual(db.run(made.filter((r) => r.k.le(8)), settings), due, JSON.stringify(settings));
    // A quotient past the 128 bits of its type fails the query (error 407), by each of the ways one comes to be past them: 100.01 over
    // 3e-38, by divideDecimal, and 2^127 + 4272 units at ten places, in 256 bits. The columns beside it are not touched.
    assert.deepEqual(db.run(made.filter((r) => r.k.eq(9)).select("per", "missing", "inverse", "fine", "half", "unsigned"), settings), [{ per: "12.5013", missing: "12.5013", inverse: "0.08", fine: "0.0099990001", half: "50.005", unsigned: "0.01" }]);
    assert.deepEqual(db.run(made.filter((r) => r.k.eq(10)).select("per", "missing", "inverse", "small", "half", "unsigned"), settings), [{ per: "0.0001", missing: "0.0001", inverse: "20000", small: "0.0002", half: "0.0001", unsigned: "10000" }]);
    for (const [k, column] of [[9, "small"], [10, "fine"]] as const) assert.throws(() => db.run(made.filter((r) => r.k.eq(k)).select(column), settings), /Code: 407\b/, column);
  }
  assert.deepEqual(typesOf(made.filter((r) => r.k.le(8))), { k: "UInt8", per: "Nullable(Decimal(38, 4))", missing: "Nullable(Decimal(38, 4))", inverse: "Nullable(Decimal(38, 4))", fine: "Nullable(Decimal(38, 10))", small: "Nullable(Decimal(38, 4))", half: "Nullable(Decimal(38, 4))", unsigned: "Nullable(Decimal(38, 4))" });
  // Truncation has no builder: a plan that arrived as data states it (contracts: `DecimalRounding`), by each of the three ways.
  const model = catalog(snapshotOf([table("market", "quotients32", Object.entries(columns).map(([name, type]) => [name, type.text] as [string, string]))]));
  const written = JSON.stringify(made.filter((r) => r.k.le(8)).select("k", "per", "fine", "small").toIR());
  assert.equal(written.split('"rounding":"half_away_from_zero"').length - 1, 7, "each of the seven quotients says how it is rounded");
  const truncated = model.frame(loadPlan(written.replaceAll('"rounding":"half_away_from_zero"', '"rounding":"truncate"'), { mode: "safe" }));
  for (const settings of NUMERIC) {
    assert.deepEqual(db.run(truncated as never, settings), [
      { k: "1", per: "12.5012", fine: "0.009999", small: "200.02" }, { k: "2", per: "-12.5012", fine: "-0.009999", small: "-200.02" }, { k: "3", per: "0.05", fine: "0.0199800199", small: "100.1" },
      { k: "4", per: "0.05", fine: "0.0099950124", small: "200.0998" }, { k: "5", per: null, fine: "0.1428571428", small: "14" }, { k: "6", per: "-2.3333", fine: "0.1428571428", small: "14" },
      { k: "7", per: "0", fine: "17014118346046923173168730371.58841", small: "3333333333333333333333333333333333.3333" }, { k: "8", per: "0", fine: "-10000", small: null },
    ], JSON.stringify(settings));
  }
});

test("S13 [fixture]: Decimal mean() and wavg() stay Decimal with exact rounding and NULL on empty or zero-weight groups", () => {
  db.exec("CREATE TABLE market.means32 (g UInt8, p Decimal(18, 4), w Nullable(Int32), d Decimal(38, 10), dw Decimal(18, 4)) ENGINE = Memory");
  db.exec(`INSERT INTO market.means32 VALUES
    (1, '100.01', 1, '9999999999999999999999999999.9999999999', '0.5'), (1, '100.02', 2, '9999999999999999999999999999.9999999999', '1.5'), (1, '100.04', NULL, '9999999999999999999999999999.9999999999', '2'),
    (2, '0.0001', 1, '1', '1'), (2, '0.0002', 1, '2', '1'),
    (3, '-0.0001', 1, '-1', '1'), (3, '-0.0002', 1, '-2', '1'),
    (4, '5', 2, '5', '1'), (4, '7', -2, '7', '3'),
    (5, '1', NULL, '0.0000000001', '0'),
    (6, '2', 3, '2', '1'), (6, '2', 3, '2', '1'), (6, '4', 5, '4', '1')`);
  const means = tableRef("market", "means32", { g: t.UInt8, p: t.Decimal(18, 4), w: t.Nullable(t.Int32), d: t.Decimal(38, 10), dw: t.Decimal(18, 4) });
  // The controls: the server's avg of a decimal is a Float64, and it has no avgWeighted of one, by an integer or by a decimal.
  assert.deepEqual(db.query("SELECT toTypeName(avg(p)) AS mean FROM market.means32 SETTINGS aggregate_functions_null_for_empty = 0"), [{ mean: "Float64" }]);
  for (const weight of ["toInt32(1)", "dw"]) assert.throws(() => db.query(`SELECT avgWeighted(p, ${weight}) FROM market.means32`), /Code: 43\b/, weight);
  const frame = means.groupBy("g").agg((r) => ({ mean: r.p.mean(), wavg: r.p.wavg(r.w), by: r.p.wavg(r.dw), wide: r.d.mean(), where: r.p.mean().where(r.w.gt(1)), distinct: r.p.mean().distinct(), float: r.w.wavg(r.p) })).sortBy("g");
  const due = [
    // 300.07 / 3 is 100.02333…; weighted by 1 and 2 where the weight is present, 300.05 / 3 is 100.01666…; by 0.5, 1.5 and 2, 400.115 / 4
    // is 100.02875, a tie. Three of the largest Decimal(38, 10) have a mean, the value, though their sum is past 128 bits.
    { g: "1", mean: "100.0233", wavg: "100.0167", by: "100.0288", wide: "9999999999999999999999999999.9999999999", where: "100.02", distinct: "100.0233", float: "1.5000249962505625" },
    // 0.00015 is a tie, and -0.00015 too: half away from zero.
    { g: "2", mean: "0.0002", wavg: "0.0002", by: "0.0002", wide: "1.5", where: null, distinct: "0.0002", float: "1" },
    { g: "3", mean: "-0.0002", wavg: "-0.0002", by: "-0.0002", wide: "-1.5", where: null, distinct: "-0.0002", float: "1" },
    // Weights 2 and -2 sum to zero: no divisor, NULL. By 1 and 3 it is 26 / 4.
    { g: "4", mean: "6", wavg: null, by: "6.5", wide: "6", where: "5", distinct: "6", float: "-0.3333333333333333" },
    // No weight is present: NULL. A weight of zero alone: NULL.
    { g: "5", mean: "1", wavg: null, by: null, wide: "0.0000000001", where: null, distinct: "1", float: null },
    // 2, 2 and 4: 8 / 3 is 2.6667, and over the distinct values 6 / 2. Weighted by 3, 3 and 5: 32 / 11 is 2.9091. An integer by a
    // decimal weight is a Float64 (S11): 3, 3 and 5 by 2, 2 and 4 is 32 / 8.
    { g: "6", mean: "2.6667", wavg: "2.9091", by: "2.6667", wide: "2.6666666667", where: "2.6667", distinct: "3", float: "4" },
  ];
  for (const settings of [...NUMERIC, { aggregate_functions_null_for_empty: 1 }, { min_count_to_compile_expression: 0, min_count_to_compile_aggregate_expression: 0 }] as Record<string, string | number>[]) {
    assert.deepEqual(db.run(frame, settings), due, JSON.stringify(settings));
    // Over no row every one of them is NULL (S4), with no key and with one.
    assert.deepEqual(db.run(means.filter((r) => r.g.eq(9)).agg((r) => ({ mean: r.p.mean(), wavg: r.p.wavg(r.w), wide: r.d.mean() })), settings), [{ mean: null, wavg: null, wide: null }]);
    assert.deepEqual(db.run(means.filter((r) => r.g.eq(9)).groupBy("g").agg((r) => ({ mean: r.p.mean() })), settings), []);
  }
  assert.deepEqual(typesOf(frame), { g: "UInt8", mean: "Nullable(Decimal(38, 4))", wavg: "Nullable(Decimal(38, 4))", by: "Nullable(Decimal(38, 4))", wide: "Nullable(Decimal(38, 10))", where: "Nullable(Decimal(38, 4))", distinct: "Nullable(Decimal(38, 4))", float: "Nullable(Float64)" });
});

test("S13 [fixture]: Decimal arithmetic, div(), mean(), and wavg() ignore garbage payload bytes under NULL operands and never spuriously overflow", () => {
  const MOST9 = "toDecimal32('9999999.99', 2)";
  const MOST38 = "toDecimal128('9999999999999999999999999999.9999999999', 10)";
  const MOST76 = "toDecimal256('999999999999999999999999999999999999999999999999999999999999999999999999.9999', 4)";
  const U128 = "toUInt128('340282366920938463463374607431768211455')";
  const U256 = "toUInt256('115792089237316195423570985008687907853269984665640564039457584007913129639935')";
  db.exec("CREATE TABLE market.under32 (k UInt8, n9 Nullable(Decimal(9, 2)), n38 Nullable(Decimal(38, 10)), n76 Nullable(Decimal(76, 4)), d38 Decimal(38, 10), d18 Decimal(18, 4), u UInt128, u256 UInt256, nu256 Nullable(UInt256), n18 Nullable(Decimal(18, 4))) ENGINE = Memory");
  // Row 1 holds a NULL in each Nullable column, made over a column: the largest value of the type stays stored under it, as it
  // does under the NULL that nullIf or if made of a value. Beside it, the columns that cannot be NULL hold the largest values.
  const held = (most: string, plain: string): string => `if(number = 1, ${most}, ${plain})`;
  db.exec(`INSERT INTO market.under32 SELECT number AS k,
    if(number = 1, NULL, ${held(MOST9, "toDecimal32('1.5', 2)")}), if(number = 1, NULL, ${held(MOST38, "toDecimal128('1.5', 10)")}), if(number = 1, NULL, ${held(MOST76, "toDecimal256('1.5', 4)")}),
    ${held(MOST38, "toDecimal128('2', 10)")}, ${held("toDecimal64('0.0001', 4)", "toDecimal64('2', 4)")}, ${held(U128, "toUInt128(3)")}, ${held(U256, "toUInt256(3)")}, if(number = 1, NULL, ${held(U256, "toUInt256(3)")}),
    if(number = 1, NULL, ${held("toDecimal64('0.0001', 4)", "toDecimal64('2', 4)")})
    FROM numbers(2)`);
  // The controls. The table holds what was put under its NULLs, and the server computes over it: the difference of the NULL and
  // the largest UInt128, brought back to 128 bits as the first lowering wrote it, fails the query for a row that is NULL.
  assert.deepEqual(db.query("SELECT isNull(n9) AS none, toString(assumeNotNull(n9)) AS under9, toString(assumeNotNull(n38)) AS under38, toString(assumeNotNull(nu256)) AS under256 FROM market.under32 WHERE k = 1"), [{ none: "1", under9: "9999999.99", under38: "9999999999999999999999999999.9999999999", under256: "115792089237316195423570985008687907853269984665640564039457584007913129639935" }]);
  assert.throws(() => db.query("SELECT toDecimal128(toDecimal256(n9, 2) - toDecimal256(u, 0), 2) AS v FROM market.under32 WHERE k = 1"), /Code: 407\b/);
  // A divisor is another matter. The server's own division computes nothing for a row whose divisor is NULL, whatever is stored
  // under it: the largest dividend over the 0.0001 under n18's NULL would be past 128 bits, as it is over that value as it
  // stands, and it is NULL. So a quotient is brought back under its NULL only where the dividend can be NULL.
  assert.throws(() => db.query("SELECT toDecimal128(toDecimal256(d38, 11) / toDecimal256(assumeNotNull(n18), 4), 10) AS v FROM market.under32 WHERE k = 1"), /Code: 407\b/);
  assert.deepEqual(db.query("SELECT toString(assumeNotNull(n18)) AS under, toDecimal128(toDecimal256(d38, 11) / toDecimal256(n18, 4), 10) AS v FROM market.under32 WHERE k = 1"), [{ under: "0.0001", v: null }]);
  const under = tableRef("market", "under32", { k: t.UInt8, n9: t.Nullable(t.Decimal(9, 2)), n38: t.Nullable(t.Decimal(38, 10)), n76: t.Nullable(t.Decimal(76, 4)), d38: t.Decimal(38, 10), d18: t.Decimal(18, 4), u: t.UInt128, u256: t.UInt256, nu256: t.Nullable(t.UInt256), n18: t.Nullable(t.Decimal(18, 4)) });
  // Each way a lowering is written where an operand can be NULL: brought back from 256 bits (a difference, a sum, a product), with
  // an operand of more than 128 bits, a quotient in 256 bits brought back to 128, one by divideDecimal over a UInt256 and under
  // one, a NULL divisor, and a comparison.
  const rows = under.select((r) => ({
    k: r.k, difference: r.n9.sub(r.u), sum: r.d38.add(r.n38), product: r.n38.mul(r.d38), wide: r.n76.add(r.u256), other: r.u256.sub(r.n9),
    quotient: r.n38.div(r.d18), over: r.n9.div(r.u256), by: r.d38.div(r.n76), whole: r.u256.div(r.n9), both: r.n76.div(r.nu256), tiny: r.d38.div(r.n18), less: r.n38.lt(r.u256), same: r.n9.eq(r.nu256),
  })).sortBy("k");
  // `tiny` is in 256 bits and brought back to 128 as it stands: its dividend cannot be NULL.
  assert.match(under.select((r) => ({ tiny: r.d38.div(r.n18) })).sql().sql, /^SELECT toDecimal128\(round\(\(toDecimal256\(/);
  const reduced = under.groupBy("k").agg((r) => ({ mean: r.n38.mean(), wavg: r.n38.wavg(r.u), wide: r.n9.wavg(r.nu256), by: r.d38.wavg(r.n76) })).sortBy("k");
  for (const settings of NUMERIC) {
    assert.deepEqual(db.run(rows, settings), [
      { k: "0", difference: "-1.5", sum: "3.5", product: "3", wide: "4.5", other: "1.5", quotient: "0.75", over: "0.5", by: "1.3333333333", whole: "2", both: "0.5", tiny: "1", less: "true", same: "false" },
      { k: "1", difference: null, sum: null, product: null, wide: null, other: null, quotient: null, over: null, by: null, whole: null, both: null, tiny: null, less: null, same: null },
    ], JSON.stringify(settings));
    assert.deepEqual(db.run(reduced, settings), [{ k: "0", mean: "1.5", wavg: "1.5", wide: "1.5", by: "2" }, { k: "1", mean: null, wavg: null, wide: null, by: null }], JSON.stringify(settings));
  }
});

test("S13, S27 [fixture]: typed compiler constants (toUInt8) avoid old-analyzer parameter aliasing in decimal reductions and group keys", () => {
  db.exec("CREATE TABLE market.behind32 (k Int16, p Decimal(18, 4), q Decimal(38, 10), n Nullable(Decimal(9, 2)), w Decimal(76, 4), i Int32, u UInt64, nu Nullable(UInt256)) ENGINE = Memory");
  db.exec("INSERT INTO market.behind32 VALUES (100, 1.5, 2.25, 3.5, 4.5, 3, 7, 9), (101, 2.5, 1.25, NULL, 0.5, -2, 2, NULL), (102, -3.5, 0.5, 1.25, 1.5, 5, 3, 4)");
  // The controls: what the server does with a bare constant. A parameter is substituted as a conversion of a literal, and for a
  // signed type that literal is a signed one. On a server that has the old analyzer, with it, a literal of the same text in an
  // aggregate's argument is bound to that constant: a scale is then refused, and a 0 beside an unsigned integer makes a Variant,
  // which sum reads as another number. With the analyzer, and on a server that has no other, the literal is its own.
  const hasOld = db.query("SELECT is_obsolete FROM system.settings WHERE name = 'enable_analyzer'")[0]?.["is_obsolete"] === "0";
  const scale = "SELECT toString(sum(toDecimal128(p, 4))) AS v FROM market.behind32 WHERE k > {h:Int16} SETTINGS enable_analyzer = 0";
  const places = "SELECT toString(max(divideDecimal(p, p, 5))) AS v FROM market.behind32 WHERE k > {h:Int16} SETTINGS enable_analyzer = 0";
  const zero = (what: string): string => `SELECT ${what} AS v FROM market.behind32 WHERE k > {h:Int16} SETTINGS enable_analyzer = 0`;
  if (hasOld) {
    assert.throws(() => db.query(scale, { h: "4" }), /Code: 43\b.*scale Int8/s);
    assert.throws(() => db.query(places, { h: "5" }), /Code: 43\b.*Int8/s);
    const variantCommon = /^(1|true)$/i.test(db.query("SELECT getSetting('use_variant_as_common_type') AS v")[0]?.["v"] ?? "");
    if (variantCommon) {
      assert.deepEqual(db.query(zero("any(toTypeName(if(k = 101, 0, u)))"), { h: "0" }), [{ v: "Variant(Int8, UInt64)" }]);
      assert.notDeepEqual(db.query(zero("toString(sum(if(k = 101, 0, u)))"), { h: "0" }), [{ v: "10" }]);
    } else {
      assert.throws(() => db.query(zero("any(toTypeName(if(k = 101, 0, u)))"), { h: "0" }), /Code: 386\b/);
    }
  } else {
    assert.deepEqual(db.query(scale, { h: "4" }), [{ v: "0.5" }]);
    assert.deepEqual(db.query(places, { h: "5" }), [{ v: "1" }]);
    assert.deepEqual(db.query(zero("any(toTypeName(if(k = 101, 0, u)))"), { h: "0" }), [{ v: "UInt64" }]);
  }
  // Another value of the parameter, an unsigned type, the analyzer, and the constant as chdf writes it: each is right everywhere.
  assert.deepEqual(db.query(scale, { h: "5" }), [{ v: "0.5" }]);
  assert.deepEqual(db.query(scale.replace("Int16", "UInt16"), { h: "4" }), [{ v: "0.5" }]);
  assert.deepEqual(db.query(scale.replace("enable_analyzer = 0", "enable_analyzer = 1"), { h: "4" }), [{ v: "0.5" }]);
  assert.deepEqual(db.query(scale.replace("(p, 4)", "(p, toUInt8(4))"), { h: "4" }), [{ v: "0.5" }]);
  assert.deepEqual(db.query(zero("toString(sum(if(k = 101, toUInt8(0), u)))"), { h: "0" }), [{ v: "10" }]);

  const table = tableRef("market", "behind32", { k: t.Int16, p: t.Decimal(18, 4), q: t.Decimal(38, 10), n: t.Nullable(t.Decimal(9, 2)), w: t.Decimal(76, 4), i: t.Int32, u: t.UInt64, nu: t.Nullable(t.UInt256) });
  // Every row passes the filter, and it leaves behind a signed constant of every text from 0 to 40: each scale, each guard digit,
  // and the 0 and the 1 that stand in for an operand.
  const sent = Object.fromEntries(Array.from({ length: 41 }, (_, i) => [`h${i}`, i]));
  const behind = table.filter((r) => Array.from({ length: 41 }, (_, i) => r.k.gt(param(`h${i}`)))).bind(sent);
  assert.match(behind.sql().sql, /\{h40:Int16\}/);
  // Each way a lowering writes a constant: the scale of an operand (128 bits, 256 and back, with a NULL under it, past 128 bits
  // with 0 for an operand), a quotient by the server's own and by divideDecimal with 0 over 1 for an unsigned operand, the sum,
  // the mean and the wavg with a weight of 0, a comparison, and a widening.
  const reduced = behind.agg((r) => ({
    pi: r.p.mul(r.i).sum(), qp: r.q.mul(r.p).sum(), np: r.n.add(r.u).max(), wn: r.w.add(r.nu).max(),
    pdi: r.p.div(r.i).max(), qdp: r.q.div(r.p).max(), wdp: r.w.div(r.p).max(), ndn: r.n.div(r.nu).max(),
    qm: r.q.mean(), pw: r.p.wavg(r.u), nw: r.n.wavg(r.nu), lt: count().where(r.p.lt(r.i)), ge: count().where(r.p.ge(r.q)), qs: r.q.sum(), wide: r.p.widen().max(),
  }));
  const due = [{ pi: "-18", qp: "4.75", np: "10.5", wn: "13.5", pdi: "0.5", qdp: "1.5", wdp: "3", ndn: "0.39", qm: "1.3333333333", pw: "0.4167", nw: "2.81", lt: "2", ge: "1", qs: "4", wide: "2.5" }];
  const keyed = behind.assign((r) => ({ g: r.p.mul(r.i) })).groupBy("g").agg(() => ({ n: count() })).sortBy("g");
  // The filter and the reduction are one SELECT, which is where the server binds: a stage between them would hide the defect.
  assert.match(reduced.sql().sql, /^SELECT (?:(?!SELECT).)*WHERE \(_chdf_0\.`k` > \{h0:Int16\}\)/s);
  for (const settings of [...NUMERIC, { enable_analyzer: 0, min_count_to_compile_expression: 0 }, { enable_analyzer: 0, short_circuit_function_evaluation: "disable" }] as Record<string, string | number>[]) {
    assert.deepEqual(db.run(reduced, settings), due, JSON.stringify(settings));
    assert.deepEqual(db.run(keyed, settings), [{ g: "-17.5", n: "1" }, { g: "-5", n: "1" }, { g: "4.5", n: "1" }], JSON.stringify(settings));
  }
  // As first written, every constant bare: the same statement is refused where the old analyzer is.
  const compiled = reduced.sql();
  const first = `${compiled.sql.replace(/toUInt8\((\d+)\)/g, "$1")} SETTINGS enable_analyzer = 0`;
  if (hasOld) assert.throws(() => db.query(first, wireParams(compiled as never)), /Code: 43\b/);
  else assert.deepEqual(db.query(first, wireParams(compiled as never)), due);
});

test("S14 [fixture]: floordiv() floors toward -Infinity and mod() takes divisor sign, returning NULL on /0 or signed MIN / -1", () => {
  db.exec("CREATE TABLE market.whole32 (k UInt8, a Int32, b Int32, u UInt8, v UInt8, x Float64, y Float64, f Float32, i Int8, j Int8, n Nullable(Int64), m Int64, w Int256, z Int256) ENGINE = Memory");
  db.exec(`INSERT INTO market.whole32 VALUES
    (1, 7, 2, 7, 2, 7.5, 2, 7.5, 7, 2, 7, 2, 7, 2),
    (2, -7, 2, 7, 0, -7.5, 2, -7.5, -128, -1, NULL, 2, -7, 2),
    (3, 7, -2, 255, 2, 7.5, -2, 7.5, -128, 1, 7, -2, 7, -2),
    (4, -7, -2, 0, 5, -7.5, -2, -7.5, 127, -1, -7, -2, -7, -2),
    (5, 7, 0, 9, 3, 7.5, 0, 7.5, 0, 0, 7, 0, 7, 0),
    (6, -2147483648, -1, 6, 3, inf, 2, 0.5, -6, 3, -9223372036854775808, -1, -57896044618658097711785492504343953926634992332820282019728792003956564819968, -1),
    (7, -2147483648, 2, 1, 255, 6, 3, 1e10, 6, -3, -9223372036854775808, 2, -57896044618658097711785492504343953926634992332820282019728792003956564819968, 3)`);
  const whole = tableRef("market", "whole32", { k: t.UInt8, a: t.Int32, b: t.Int32, u: t.UInt8, v: t.UInt8, x: t.Float64, y: t.Float64, f: t.Float32, i: t.Int8, j: t.Int8, n: t.Nullable(t.Int64), m: t.Int64, w: t.Int256, z: t.Int256 });
  // The controls: the server's quotient rounds toward zero and its remainder has the dividend's sign, and both fail on a zero divisor.
  assert.deepEqual(db.query("SELECT intDiv(toInt32(-7), toInt32(2)) AS q, modulo(toInt32(-7), toInt32(2)) AS r"), [{ q: "-3", r: "-1" }]);
  assert.throws(() => db.query("SELECT intDiv(toInt32(7), materialize(toInt32(0)))"), /Code: 153\b/);
  const frame = whole.select((r) => ({ k: r.k, q: r.a.floordiv(r.b), r: r.a.mod(r.b), uq: r.u.floordiv(r.v), ur: r.u.mod(r.v), xq: r.x.floordiv(r.y), xr: r.x.mod(r.y), fq: r.f.floordiv(r.b), fr: r.f.mod(3), iq: r.i.floordiv(r.j), ir: r.i.mod(r.j), nq: r.n.floordiv(r.m), nr: r.n.mod(r.m), wq: r.w.floordiv(r.z), wr: r.w.mod(r.z), three: r.a.floordiv(3) })).sortBy("k");
  const due = [
    { k: "1", q: "3", r: "1", uq: "3", ur: "1", xq: "3", xr: "1.5", fq: "3", fr: "1.5", iq: "3", ir: "1", nq: "3", nr: "1", wq: "3", wr: "1", three: "2" },
    // -7 over 2 is -3.5: its floor is -4, and what that leaves is 1, of the divisor's sign. 7 over the UInt8 0 is NULL.
    { k: "2", q: "-4", r: "1", uq: null, ur: null, xq: "-4", xr: "0.5", fq: "-4", fr: "1.5", iq: null, ir: null, nq: null, nr: null, wq: "-4", wr: "1", three: "-3" },
    { k: "3", q: "-4", r: "-1", uq: "127", ur: "1", xq: "-4", xr: "-0.5", fq: "-4", fr: "1.5", iq: "-128", ir: "0", nq: "-4", nr: "-1", wq: "-4", wr: "-1", three: "2" },
    { k: "4", q: "3", r: "-1", uq: "0", ur: "0", xq: "3", xr: "-1.5", fq: "3", fr: "1.5", iq: "-127", ir: "0", nq: "3", nr: "-1", wq: "3", wr: "-1", three: "-3" },
    // A zero divisor: NULL, of an integer and of a float alike.
    { k: "5", q: null, r: null, uq: "3", ur: "0", xq: null, xr: null, fq: null, fr: "1.5", iq: null, ir: null, nq: null, nr: null, wq: null, wr: null, three: "2" },
    // The least value by -1, whose quotient leaves the type: NULL, at 32, 64 and 256 bits. An infinity over 2 is an infinity, and what it leaves is NaN.
    { k: "6", q: null, r: null, uq: "2", ur: "0", xq: "inf", xr: "nan", fq: "-1", fr: "0.5", iq: "-2", ir: "0", nq: null, nr: null, wq: null, wr: null, three: "-715827883" },
    { k: "7", q: "-1073741824", r: "0", uq: "0", ur: "1", xq: "2", xr: "0", fq: "5000000000", fr: "1", iq: "-2", ir: "0", nq: "-4611686018427387904", nr: "0", wq: "-19298681539552699237261830834781317975544997444273427339909597334652188273323", wr: "1", three: "-715827883" },
  ];
  for (const settings of NUMERIC) assert.deepEqual(db.run(frame, settings), due, JSON.stringify(settings));
  // Each has the dividend's type, and can be NULL.
  assert.deepEqual(typesOf(frame), { k: "UInt8", q: "Nullable(Int32)", r: "Nullable(Int32)", uq: "Nullable(UInt8)", ur: "Nullable(UInt8)", xq: "Nullable(Float64)", xr: "Nullable(Float64)", fq: "Nullable(Float32)", fr: "Nullable(Float32)", iq: "Nullable(Int8)", ir: "Nullable(Int8)", nq: "Nullable(Int64)", nr: "Nullable(Int64)", wq: "Nullable(Int256)", wr: "Nullable(Int256)", three: "Nullable(Int32)" });
});

test("S27 [fixture]: Decimal comparisons with integers and differently scaled decimals are exact across numeric settings (#160)", () => {
  db.exec("CREATE TABLE market.beside32 (k UInt8, d9 Decimal(9, 2), d18 Decimal(18, 4), d38 Decimal(38, 10), d76 Decimal(76, 20), i32 Int32, i64 Int64, u64 UInt64, i128 Int128, i256 Int256, s38 Decimal(38, 38), n9 Nullable(Decimal(9, 2))) ENGINE = Memory");
  db.exec(`INSERT INTO market.beside32 VALUES
    (1, '1.5', '1.5', '1.5', '1.5', 2147483646, -9223372036854775808, 18446744073709551615, 170141183460469231731687303715884105727, 57896044618658097711785492504343953926634992332820282019728792003956564819967, '0.5', '1.5'),
    (2, '3', '3', '3', '3', 3, 3, 3, 3, 3, '0.99999999999999999999999999999999999999', NULL),
    (3, '-2.5', '-2.5', '-2.5', '-2.5', -3, -3, 0, -2, -3, '-0.5', '-2.5'),
    (4, '0.5', '0.5', '9999999999999999999999999999', '0.5', 0, 1, 1, 0, 1, '0.5', '0.5')`);
  const beside = tableRef("market", "beside32", { k: t.UInt8, d9: t.Decimal(9, 2), d18: t.Decimal(18, 4), d38: t.Decimal(38, 10), d76: t.Decimal(76, 20), i32: t.Int32, i64: t.Int64, u64: t.UInt64, i128: t.Int128, i256: t.Int256, s38: t.Decimal(38, 38), n9: t.Nullable(t.Decimal(9, 2)) });
  // The controls: the server scales the integer to the decimal, and refuses where that leaves the decimal's width; two decimals
  // of different places it rescales in the wider of their widths, and with its overflow check off answers wrongly.
  assert.throws(() => db.query("SELECT toDecimal32('1.5', 2) < materialize(toInt64('-9223372036854775808'))"), /Code: 407\b/);
  assert.deepEqual(db.query("SELECT toDecimal128('9999999999999999999999999999', 10) < toDecimal128('0.5', 38) AS less SETTINGS decimal_check_overflow = 0"), [{ less: "1" }]);
  const DECIMALS = ["d9", "d18", "d38", "d76"] as const;
  const INTS = ["i32", "i64", "u64", "i128", "i256"] as const;
  const OPS = ["eq", "ne", "lt", "le", "gt", "ge"] as const;
  const TURNED = { eq: "eq", ne: "ne", lt: "gt", le: "ge", gt: "lt", ge: "le" } as const;
  type Cells = Record<string, { [op: string]: (other: unknown) => unknown }>;
  // Every decimal beside every integer, under each operator, the decimal first and the integer first: one answer for each of the
  // five integers, written as a digit. Each decimal column holds the same value, so the four give one answer.
  const frame = (first: "decimal" | "integer") => beside.select((r) => ({ k: r.k, ...Object.fromEntries(DECIMALS.flatMap((d) => OPS.flatMap((op) => INTS.map((i) => [`${d} ${op} ${i}`, first === "decimal" ? (r as unknown as Cells)[d]![op]!((r as unknown as Cells)[i]) : (r as unknown as Cells)[i]![TURNED[op]]!((r as unknown as Cells)[d])])))) })).sortBy("k");
  // 1.5 beside 2147483646, the least Int64 and the largest UInt64, Int128 and Int256; 3 beside 3; -2.5 beside -3, -3, 0, -2 and -3.
  const due: Record<string, Record<(typeof OPS)[number], string>> = {
    "1": { eq: "00000", ne: "11111", lt: "10111", le: "10111", gt: "01000", ge: "01000" },
    "2": { eq: "11111", ne: "00000", lt: "00000", le: "11111", gt: "00000", ge: "11111" },
    "3": { eq: "00000", ne: "11111", lt: "00110", le: "00110", gt: "11001", ge: "11001" },
  };
  for (const settings of NUMERIC) {
    for (const first of ["decimal", "integer"] as const) {
      const rows = db.run(frame(first).filter((r) => r.k.le(3)), settings);
      for (const row of rows) for (const d of DECIMALS) for (const op of OPS) assert.equal(INTS.map((i) => (row[`${d} ${op} ${i}`] === "true" ? "1" : row[`${d} ${op} ${i}`] === "false" ? "0" : String(row[`${d} ${op} ${i}`]))).join(""), due[row["k"]!]![op], `${JSON.stringify(settings)}: row ${row["k"]}, ${d} ${op}, the ${first} first`);
    }
    // Two decimals of different places: 0.5 and 1.5 at two, four and ten places beside 0.5 at 38, and 10^28 - 1 beside it, which 26.8
    // answers wrongly as it stands. A NULL on one side is NULL.
    const places = beside.select((r) => ({ k: r.k, a: r.d9.gt(r.s38), b: r.d18.le(r.s38), c: r.d38.lt(r.s38), d: r.s38.lt(r.d38), e: r.d9.eq(r.d18), f: r.d18.ne(r.d38), g: r.n9.ge(r.s38), h: r.n9.lt(r.i64), same: r.d9.eq(r.n9) })).sortBy("k");
    assert.deepEqual(db.run(places, settings), [
      { k: "1", a: "true", b: "false", c: "false", d: "true", e: "true", f: "false", g: "true", h: "false", same: "true" },
      { k: "2", a: "true", b: "false", c: "false", d: "true", e: "true", f: "false", g: null, h: null, same: null },
      { k: "3", a: "false", b: "true", c: "true", d: "false", e: "true", f: "false", g: "false", h: "false", same: "true" },
      { k: "4", a: "false", b: "true", c: "false", d: "true", e: "true", f: "true", g: "true", h: "true", same: "true" },
    ], JSON.stringify(settings));
  }
});

test("§4.4: valueCounts() and distinctValues() compile and run as ordinary frames", () => {
  assert.deepEqual(db.run(trades.valueCounts("symbol")), [{ value: "QQQ", count: "2" }, { value: "SPY", count: "2" }]);
  assert.deepEqual(db.run(trades.valueCounts("side")), [{ value: "BUY", count: "3" }, { value: "SELL", count: "1" }]);
  assert.deepEqual(db.run(trades.distinctValues("venue")), [{ value: "ARCA" }, { value: "NYSE" }, { value: null }]);
  assert.deepEqual(db.run(trades.distinctValues("venue", { dropNull: true })), [{ value: "ARCA" }, { value: "NYSE" }]);
});

test("S19, S25, S26 [fixture]: search option matches String, LowCardinality, FixedString, and Enum labels by Unicode characters with optional case sensitivity and parameter omission", () => {
  db.exec("CREATE TABLE market.words (id UInt8, s String, lc LowCardinality(Nullable(String)), fx FixedString(6), e Enum8('Élan' = 1, 'ÉTÉ' = 2, 'beta' = 3)) ENGINE = Memory");
  db.load("market.words", [
    { id: 1, s: "Éclair", lc: "Straße", fx: "ab", e: "Élan" },
    { id: 2, s: "éCOLE", lc: null, fx: "abc", e: "ÉTÉ" },
    { id: 3, s: "eclat", lc: "STRASSE", fx: "xab", e: "beta" },
    { id: 4, s: "Ωmega", lc: "ωmega", fx: "ΩΩ", e: "beta" },
    { id: 5, s: "50%_off", lc: "x", fx: "q", e: "beta" },
  ]);
  const words = tableRef("market", "words", { id: t.UInt8, s: t.String, lc: t.LowCardinality(t.Nullable(t.String)), fx: t.FixedString(6), e: t.Enum("Élan", "ÉTÉ", "beta") });
  const values = (rows: readonly Record<string, unknown>[]) => rows.map((row) => row["value"]);
  for (const settings of [{}, { enable_analyzer: 0 }] as Record<string, number>[]) {
    const run = (frame: Parameters<typeof db.run>[0]) => db.run(frame, settings);
    // Lower case beyond ASCII, on both sides: É and é are one letter, and e is another. Bytewise order, so É before é.
    assert.deepEqual(values(run(words.distinctValues("s", { search: "ÉC" }))), ["Éclair", "éCOLE"]);
    assert.deepEqual(values(run(words.distinctValues("s", { search: "éC", ignoreCase: false }))), ["éCOLE"]);
    assert.deepEqual(values(run(words.distinctValues("s", { search: "LA", match: "contains" }))), ["eclat", "Éclair"]);
    assert.deepEqual(values(run(words.distinctValues("s", { search: "ωM" }))), ["Ωmega"]);
    // A needle is text, never a pattern: % and _ are themselves (L8).
    assert.deepEqual(values(run(words.distinctValues("s", { search: "%_", match: "contains" }))), ["50%_off"]);
    assert.deepEqual(values(run(words.distinctValues("s", { search: "_" }))), []);
    // NULL has no text, so a search leaves it out, and the empty search keeps every other value.
    assert.deepEqual(values(run(words.distinctValues("lc", { search: "str" }))), ["STRASSE", "Straße"]);
    assert.deepEqual(values(run(words.distinctValues("lc", { search: "" }))), ["STRASSE", "Straße", "x", "ωmega"]);
    assert.deepEqual(run(words.valueCounts("lc", { search: "ΩM" })), [{ value: "ωmega", count: "1" }]);
    // A FixedString is matched with its padding, which is after the text: a prefix and a substring are found as written.
    assert.deepEqual(run(words.distinctValues("fx", { search: "AB" }).agg(() => ({ n: count() }))), [{ n: "2" }]);
    assert.deepEqual(run(words.distinctValues("fx", { search: "b", match: "contains" }).agg(() => ({ n: count() }))), [{ n: "3" }]);
    assert.deepEqual(run(words.distinctValues("fx", { search: "ab", ignoreCase: false }).agg(() => ({ n: count() }))), [{ n: "2" }]);
    assert.deepEqual(run(words.distinctValues("fx", { search: "ab", match: "contains", ignoreCase: false }).agg(() => ({ n: count() }))), [{ n: "3" }]);
    assert.deepEqual(run(words.distinctValues("fx", { search: "ωω", match: "contains" }).agg(() => ({ n: count() }))), [{ n: "1" }]);
    // The padding is zero bytes, and it is text too, which toString would drop (#212). "ab" padded to six bytes begins "ab\0" and
    // "abc" does not; "q" has five zero bytes after it; three zero bytes are in every value but "ΩΩ", whose four bytes leave two; one
    // is in all five.
    assert.deepEqual(run(words.distinctValues("fx", { search: "AB\u0000" }).agg(() => ({ n: count() }))), [{ n: "1" }]);
    assert.deepEqual(run(words.distinctValues("fx", { search: "Q\u0000\u0000\u0000\u0000\u0000" }).agg(() => ({ n: count() }))), [{ n: "1" }]);
    assert.deepEqual(run(words.distinctValues("fx", { search: "\u0000\u0000\u0000", match: "contains" }).agg(() => ({ n: count() }))), [{ n: "4" }]);
    assert.deepEqual(run(words.distinctValues("fx", { search: "\u0000", match: "contains" }).agg(() => ({ n: count() }))), [{ n: "5" }]);
    // An Enum is searched by its labels, and listed in its order.
    assert.deepEqual(values(run(words.distinctValues("e", { search: "é" }))), ["Élan", "ÉTÉ"]);
    assert.deepEqual(run(words.valueCounts("e", { search: "ET", match: "contains" })), [{ value: "beta", count: "3" }]);
    assert.deepEqual(run(words.valueCounts("e", { search: "tÉ", match: "contains" })), [{ value: "ÉTÉ", count: "1" }]);
    // A parameter is text, of type String, with no domain. Omitted, the search goes; bound, it is the search.
    const typeahead = words.distinctValues("e", { search: param.optional("q") });
    assert.deepEqual(typeahead.sql().unbound.map((p) => [p.name, p.type, p.required]), [["q", "String", false]]);
    assert.deepEqual(values(run(typeahead)), ["Élan", "ÉTÉ", "beta"]);
    assert.deepEqual(values(run(typeahead.bind({ q: "B" }))), ["beta"]);
    assert.deepEqual(values(run(typeahead.bind({ q: undefined }))), ["Élan", "ÉTÉ", "beta"]);
    assert.deepEqual(values(run(words.distinctValues("s", { search: param("q") }).bind({ q: "'; DROP TABLE market.words; --" }))), []);
  }
  // The lower case is Unicode's, as JavaScript gives it, which is what the reference interpreter computes: a final sigma, a dotted I.
  db.exec("CREATE TABLE market.cased (s String) ENGINE = Memory");
  const mixed = ["ΟΔΟΣ", "İ", "ẞ", "ǅ", "SPY", "été 日本"];
  db.load("market.cased", mixed.map((s) => ({ s })));
  const cased = tableRef("market", "cased", { s: t.String });
  const lowered = Object.fromEntries(db.run(cased.select((r) => ({ s: r.s, l: r.s.str.lower() }))).map((row) => [row["s"], row["l"]]));
  assert.deepEqual(lowered, Object.fromEntries(mixed.map((s) => [s, s.toLowerCase()])));
  const code = (make: () => unknown): string => { try { make(); return "compiled"; } catch (error) { return (error as { code: string }).code; } };
  assert.equal(code(() => words.distinctValues("id", { search: "1" })), "E-TYPE");
  assert.equal(code(() => words.distinctValues("s", { search: 1 as never })), "E-TYPE");
  assert.equal(code(() => words.distinctValues("s", { search: param("q", t.String) as never })), "E-TYPE");
  assert.equal(code(() => words.valueCounts("s", { search: "a", match: "suffix" as never })), "E-TYPE");
  assert.equal(code(() => words.valueCounts("s", { ignoreCase: "yes" as never })), "E-TYPE");
  assert.equal(code(() => words.distinctValues("s", { search: param("q") }).bind({ q: 3 }).sql()), "E-TYPE");
});

test("L8, L11 [fixture]: fn, aggFn, and sql escape hatches validate against the catalog function list, parameterize all values, and respect safe-mode loading (§5.5)", () => {
  // The catalog of the trades, pulled from this engine with its functions: what a call is checked against (§3.1 rule 8).
  const model = catalog(pull(db, ["market"], { pulledAt: "2026-11-29T00:00:00Z", stats: false })) as any;
  const ours = model.db.market.trades;
  const values = (rows: readonly Record<string, unknown>[], column: string) => rows.map((row) => row[column]);
  for (const settings of [{}, { enable_analyzer: 0 }] as Record<string, number>[]) {
    const run = (frame: Parameters<typeof db.run>[0]) => db.run(frame, settings);
    const scalar = ours.select((r: any) => ({ m: fn.toYYYYMM!(r.ts).as(t.UInt32), low: fn.lower!(r.symbol), next: fn.plus!(r.qty, param("k", t.UInt32)).as(t.UInt64) })).bind({ k: 1 });
    assert.match(scalar.sql().sql, /^SELECT toYYYYMM\(_chdf_0\.`ts`\) AS `m`, lower\(_chdf_0\.`symbol`\) AS `low`, plus\(_chdf_0\.`qty`, \{k:UInt32\}\) AS `next` FROM /);
    assert.deepEqual(run(scalar.sortBy("next")).map((row) => [row["m"], row["low"], row["next"]]), [["202610", "spy", "2"], ["202610", "qqq", "3"], ["202610", "qqq", "4"], ["202610", "spy", "6"]]);
    // A stated Bool filters, and a stated number takes the operators of its type.
    assert.deepEqual(values(run(ours.filter((r: any) => fn.startsWith!(r.symbol, "Q").as(t.Bool)).select((r: any) => ({ twice: fn.toYYYYMM!(r.ts).as(t.UInt32).mul(2) }))), "twice"), ["405220", "405220"]);
    // A server aggregate, with combinators after it; and a fragment over a reduction, which is one.
    const reduced = ours.groupBy("symbol").agg((r: any) => ({ venues: aggFn.uniqExact!(r.venue).as(t.UInt64), big: aggFn.sumIf!(r.qty, r.qty.gt(2)), none: aggFn.sumOrNull!(r.price), half: sql`${r.qty.sum()} / 2.0`.as(t.Float64) })).sortBy("symbol");
    assert.deepEqual(run(reduced), [{ symbol: "QQQ", venues: "0", big: "3", none: "70", half: "2.5" }, { symbol: "SPY", venues: "2", big: "5", none: "30", half: "3" }]);
    // A fragment is the program's text; what it interpolates is a node, and a value a parameter: no value is in the text (L8).
    // A lone surrogate has no UTF-8 encoding, and is refused as a value anywhere: the rest arrive as they are.
    for (const hostile of corpus.filter((one) => !/\p{Surrogate}/u.test(one))) {
      const made = ours.select((r: any) => ({ s: sql`concat(${r.symbol}, ${hostile})`, f: fn.concat!(r.symbol, hostile) })).limit(1);
      assert.doesNotMatch(made.sql().sql, /DROP|canary/, JSON.stringify(hostile));
      const [row] = run(ours.filter((r: any) => r.symbol.eq("QQQ")).select((r: any) => ({ s: sql`concat(${r.symbol}, ${hostile})`, f: fn.concat!(r.symbol, hostile) })).limit(1));
      assert.deepEqual([row!["s"], row!["f"]], [`QQQ${hostile}`, `QQQ${hostile}`], JSON.stringify(hostile));
    }
  }
  // Held to the server's list: an aggregate called as a scalar would make the query an aggregation, and a scalar is no aggregate.
  const code = (make: () => unknown): string => { try { (make() as { sql(): unknown }).sql(); return "compiled"; } catch (error) { return (error as { code: string }).code; } };
  assert.equal(code(() => ours.select((r: any) => ({ s: fn.sum!(r.price) }))), "E-TYPE");
  assert.equal(code(() => ours.groupBy("symbol").agg((r: any) => ({ s: aggFn.lower!(r.symbol) }))), "E-TYPE");
  assert.equal(code(() => ours.select((r: any) => ({ s: fn.toYYYMM!(r.ts) }))), "E-NAME");
  assert.equal(code(() => ours.groupBy("symbol").agg((r: any) => ({ s: aggFn.uniqExactStateIf!(r.venue, r.qty.gt(1)) }))), "compiled");
  // A frame with no catalog has no list to hold a call to: it compiles none.
  assert.equal(code(() => trades.select((r: any) => ({ s: fn.lower!(r.symbol) }))), "E-NAME");
  // Each call and fragment is listed where only the server can type it, and is a ledger entry chdf cannot see into.
  const opaque = ours.select((r: any) => ({ m: fn.toYYYYMM!(r.ts).as(t.UInt32), q: sql`${r.price} + 1` }));
  assert.deepEqual(opaque.sql().opaque, [["root", "exprs", 0, 1, "arg"], ["root", "exprs", 1, 1]]);
  assert.deepEqual(opaque.ledger().entries.map((entry: { verdict: string; source: string }) => `${entry.verdict} ${entry.source}`), ["assumed as", "opaque fn", "opaque sql"]);
  // Read back: safe mode refuses the fragment, and the call where it is not allowed; a call it allows compiles on the catalog (L11).
  const plan = canonicalize(ours.select((r: any) => ({ m: fn.toYYYYMM!(r.ts).as(t.UInt32) })).toIR());
  assert.throws(() => loadPlan(canonicalize(opaque.toIR()), { mode: "safe", allowFunctions: ["toYYYYMM"] }), /raw SQL fragments are forbidden in safe mode/);
  assert.throws(() => loadPlan(plan, { mode: "safe" }), /function toYYYYMM is not in allowFunctions/);
  assert.deepEqual(values(db.run(model.frame(loadPlan(plan, { mode: "safe", allowFunctions: ["toYYYYMM"] }))), "m"), ["202610", "202610", "202610", "202610"]);
});

test("L8 [fixture]: hostile values and hostile names reach the server intact", () => {
  const hostile = ["it's", 'say "hi"', "back\\slash", "tab\there", "line\nbreak", "\\N", "naïve ☃", "`tick`", "'; DROP TABLE market.trades; --", "{x:String}"];
  db.exec("CREATE TABLE market.notes (id UInt32, note String) ENGINE = Memory");
  db.load("market.notes", hostile.map((note, id) => ({ id, note })));
  const notes = tableRef("market", "notes", { id: t.UInt32, note: t.String });
  for (const [id, note] of hostile.entries()) {
    assert.deepEqual(db.run(notes.filter((r) => r.note.eq(note)).select("id")), [{ id: String(id) }], JSON.stringify(note));
  }
  assert.equal(db.run(notes.filter((r) => r.note.isIn(hostile)).agg(() => ({ n: count() })))[0]?.["n"], String(hostile.length));

  db.exec("CREATE TABLE market.`od\\`d` (`http.route` String, `2024` UInt8, `then` String, `sel\\`ect` UInt8) ENGINE = Memory");
  db.exec("INSERT INTO market.`od\\`d` VALUES ('/a', 1, 'x', 7)");
  const odd = tableRef("market", "od`d", { "http.route": t.String, "2024": t.UInt8, then: t.String, "sel`ect": t.UInt8 });
  assert.deepEqual(db.run(odd.filter((r) => r["2024"].eq(1)).select("http.route", "then", "sel`ect")), [{ "http.route": "/a", then: "x", "sel`ect": "7" }]);
});

test("§3.1 rule 3, L8: canonical literal encodings survive wire transport for every supported type", () => {
  // The value as written, its canonical text, and the server's own text for what it received.
  const cases: readonly (readonly [type: unknown, value: unknown, canon: string, server: string])[] = [
    [t.Int8, -128, "-128", "-128"],
    [t.UInt64, 18446744073709551615n, "18446744073709551615", "18446744073709551615"],
    [t.Int256, -(2n ** 255n), "-57896044618658097711785492504343953926634992332820282019728792003956564819968", "-57896044618658097711785492504343953926634992332820282019728792003956564819968"],
    [t.UInt256, 2n ** 256n - 1n, "115792089237316195423570985008687907853269984665640564039457584007913129639935", "115792089237316195423570985008687907853269984665640564039457584007913129639935"],
    [t.Float64, 0.1, "0.1", "0.1"],
    [t.Float64, 1e21, "1e+21", "1e21"],
    [t.Float64, 5e-324, "5e-324", "5e-324"],
    [t.Float64, -0, "-0", "-0"],
    [t.Float64, NaN, "NaN", "nan"],
    [t.Float64, Infinity, "Infinity", "inf"],
    [t.Float64, -Infinity, "-Infinity", "-inf"],
    [t.Float32, 0.1, "0.1", "0.1"],
    [t.Float32, 16777217, "16777216", "16777216"],
    [t.Float32, 3.4028234663852886e38, "3.4028235e+38", "3.4028235e38"],
    [t.Decimal(18, 4), "001.5", "1.5000", "1.5"],
    [t.Decimal(18, 4), "-0", "0.0000", "0"],
    [t.Decimal(76, 38), "-12345678901234567890123456789012345678.12345678901234567890123456789012345678", "-12345678901234567890123456789012345678.12345678901234567890123456789012345678", "-12345678901234567890123456789012345678.12345678901234567890123456789012345678"],
    [t.Bool, true, "true", "true"],
    [t.Bool, false, "false", "false"],
    [t.String, "naïve ☃ 𝄞\t\n\\N'`\0", "naïve ☃ 𝄞\t\n\\N'`\0", "naïve ☃ 𝄞\t\n\\N'`\0"],
    [t.String, "", "", ""],
    [t.FixedString(4), "ab", "ab\0\0", "ab\0\0"],
    [t.Enum("BUY", "SELL"), "SELL", "SELL", "SELL"],
    [t.Date, "2026-10-05", "20731", "2026-10-05"],
    [t.Date, "2149-06-06", "65535", "2149-06-06"],
    [t.Date32, "1900-01-01", "-25567", "1900-01-01"],
    [t.DateTime("UTC"), "2026-10-05T16:30:00+02:00", "1791210600", "2026-10-05 14:30:00"],
    [t.DateTime("UTC"), "2106-02-07T06:28:15Z", "4294967295", "2106-02-07 06:28:15"],
    [t.DateTime64(3, "UTC"), "2026-10-05T14:30:00.25Z", "1791210600250", "2026-10-05 14:30:00.250"],
    [t.DateTime64(9, "UTC"), "2026-10-05T14:30:00.123456789Z", "1791210600123456789", "2026-10-05 14:30:00.123456789"],
    [t.DateTime64(3, "UTC"), "1969-12-31T23:59:58.500Z", "-1500", "1969-12-31 23:59:58.500"],
    // What a number could not carry (decision 0032): the server refused a DateTime sent as a number below 10 000 and a
    // DateTime64 from 1 000 to 9 999, and read "-0.500" as half a second after the epoch. As text each is itself.
    [t.DateTime("UTC"), "1970-01-01T00:00:00Z", "0", "1970-01-01 00:00:00"],
    [t.DateTime("UTC"), "1970-01-01T02:46:39Z", "9999", "1970-01-01 02:46:39"],
    [t.DateTime64(3, "UTC"), "1970-01-01T00:00:00Z", "0", "1970-01-01 00:00:00.000"],
    [t.DateTime64(3, "UTC"), "1970-01-01T00:16:40Z", "1000000", "1970-01-01 00:16:40.000"],
    [t.DateTime64(3, "UTC"), "1970-01-01T02:46:39.999Z", "9999999", "1970-01-01 02:46:39.999"],
    [t.DateTime64(3, "UTC"), "1969-12-31T23:59:59.500Z", "-500", "1969-12-31 23:59:59.500"],
    [t.DateTime64(3, "UTC"), "1969-12-31T23:59:59.999Z", "-1", "1969-12-31 23:59:59.999"],
    // The ends of what the text can say, which src/value.ts holds a literal to: the years 1 and 9999, and for nanoseconds the ends of 64 bits.
    [t.DateTime64(3, "UTC"), new Date(-62135596800000), "-62135596800000", "0001-01-01 00:00:00.000"],
    // The same first instant from a string, and a year below 100, which `Date.UTC` reads as 19xx (issue #140).
    [t.DateTime64(3, "UTC"), "0001-01-01T00:00:00Z", "-62135596800000", "0001-01-01 00:00:00.000"],
    [t.DateTime64(3, "UTC"), "0050-06-15T12:00:00.5+01:00", "-60575000399500", "0050-06-15 11:00:00.500"],
    [t.DateTime64(6, "UTC"), "9999-12-31T23:59:59.999999Z", "253402300799999999", "9999-12-31 23:59:59.999999"],
    [t.DateTime64(9, "UTC"), "1677-09-21T00:12:43.145224192Z", "-9223372036854775808", "1677-09-21 00:12:43.145224192"],
    [t.DateTime64(9, "UTC"), "2262-04-11T23:47:16.854775807Z", "9223372036854775807", "2262-04-11 23:47:16.854775807"],
    [t.UUID, "61F0C404-5CB3-11E7-907B-A6006AD3DBA0", "61f0c404-5cb3-11e7-907b-a6006ad3dba0", "61f0c404-5cb3-11e7-907b-a6006ad3dba0"],
    [t.IPv4, "192.168.0.1", "192.168.0.1", "192.168.0.1"],
    [t.IPv6, "2001:DB8:0:0:0:0:0:1", "2001:db8::1", "2001:db8::1"],
    [t.IPv6, "1:0:0:2:0:0:3:4", "1::2:0:0:3:4", "1::2:0:0:3:4"],
    [t.IPv6, "0:0:0:0:0:ffff:102:304", "::ffff:1.2.3.4", "::ffff:1.2.3.4"],
    [t.IPv6, "64:ff9b::1.2.3.4", "64:ff9b::102:304", "64:ff9b::102:304"],
  ];
  for (const [type, value, canon, server] of cases) {
    const frame = trades.filter((r) => r.qty.eq(5)).select(() => ({ v: lit(value as never, type as never) }));
    const what = `${inspect(value)} as ${(type as { text: string }).text}`;
    assert.equal(frame.sql().params.at(-1)?.value, canon, what);
    assert.deepEqual(db.run(frame), [{ v: server }], what);
    // An instant is also held to its ticks, as the server stores them: text that came back as it went could have been misread both ways.
    const instant = /^DateTime(64)?/.exec((type as { text: string }).text);
    if (instant) assert.deepEqual(db.query(`SELECT toString(${instant[1] ? "reinterpretAsInt64(v)" : "toUnixTimestamp(v)"}) AS ticks FROM (${frame.sql().sql})`, wireParams(frame.sql())), [{ ticks: canon }], what);
  }
  // Past either end a literal is refused before it is sent: the server would clamp a text outside a type's range without a word.
  for (const [type, value] of [[t.DateTime("UTC"), "2106-02-07T06:28:16Z"], [t.DateTime("UTC"), "1969-12-31T23:59:59Z"], [t.DateTime64(3, "UTC"), new Date(-62135596800001)], [t.DateTime64(9, "UTC"), "2262-04-11T23:47:16.854775808Z"],
    [t.DateTime64(3, "UTC"), "0000-12-31T23:59:59.999Z"], [t.DateTime("UTC"), "0050-01-01T00:00:00Z"]] as const) {
    assert.throws(() => lit(value as never, type as never), /^ChdfError: E-TYPE: .* is outside the range of DateTime/, `${inspect(value)} as ${type.text}`);
  }
  assert.deepEqual(db.query("SELECT toString(toUnixTimestamp({a:DateTime('UTC')})) AS below, toString(toUnixTimestamp({b:DateTime('UTC')})) AS above", { a: "1900-01-01 00:00:00", b: "2300-01-01 00:00:00" }), [{ below: "0", above: "4294967295" }], "if this fails, ClickHouse no longer silently clamps out-of-range DateTime parameters");
});

test("L8 [fixture]: Float64 and Float32 literals and lists round-trip bit-for-bit across the wire (decisions/0023)", () => {
  // A float travels as its canonical text, in a slot of its own type. That is exact only if the server reads float
  // text exactly: ClickHouse 26.3 did not (of floats drawn like these, three in ten arrived one unit in the last place
  // off, and 5e-324 arrived as 0: issue #89, decisions/0014), and the baseline, 26.8, does. This is the pin of that, on
  // every server chdf supports: it asks the server for the bits of what it received. The generator is fixed: the same
  // values on every run and every server.
  let seed = 0x9e3779b9;
  const next = (): number => {
    seed = (seed + 0x6d2b79f5) | 0;
    let z = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    z = (z + Math.imul(z ^ (z >>> 7), 61 | z)) ^ z;
    return (z ^ (z >>> 14)) >>> 0;
  };
  const view = new DataView(new ArrayBuffer(8));
  const double = (bits: bigint): number => (view.setBigUint64(0, bits), view.getFloat64(0));
  const single = (bits: number): number => (view.setUint32(0, bits), view.getFloat32(0));
  const bits64 = (x: number): bigint => (view.setFloat64(0, x), view.getBigUint64(0));
  const bits32 = (x: number): bigint => (view.setFloat32(0, x), BigInt(view.getUint32(0)));

  // Float64: the edges of the denormals, of the normals and of the range; values ClickHouse 26.3 was measured to misread
  // as text; decimal-looking values at every size; and bit patterns drawn evenly, which is exponents drawn evenly.
  const doubles = new Map<bigint, number>();
  const add64 = (x: number): void => void (Number.isFinite(x) && x !== 0 && doubles.set(bits64(x), x));
  for (let i = 1n; i <= 16n; i++) for (const edge of [0n, 0x000fffffffffffffn - 16n, 0x0010000000000000n - 1n, 0x7fefffffffffffffn - 16n]) add64(double(edge + i));
  for (const known of [5e-324, 1e126, 9.283e-67, 1.0939578188041527e-196, 4.760398168582469e-8, 9.999999999999999e-307, 1.7976931348623147e308, 0.1, 1e21, 2 ** 53 + 2]) add64(known);
  for (let e = -1074; e <= 1023; e += 7) add64(2 ** e);
  for (let i = 0; i < 300; i++) add64(Number(`${next() % 100000}e${(next() % 600) - 300}`));
  while (doubles.size < 2000) add64((next() & 1 ? -1 : 1) * double(((BigInt(next()) << 32n) | BigInt(next())) & 0x7fffffffffffffffn));
  // Float32, the same way.
  const singles = new Map<bigint, number>();
  const add32 = (x: number): void => void (Number.isFinite(x) && x !== 0 && singles.set(bits32(x), x));
  for (let i = 1; i <= 16; i++) for (const edge of [0, 0x007fffff - 16, 0x00800000 - 1, 0x7f7fffff - 16]) add32(single(edge + i));
  for (const known of [1e-45, 3e-45, 8.835837e-39, 2.7164316e38, 2.759e-34, 0.1]) add32(Math.fround(known));
  for (let i = 0; i < 300; i++) add32(Math.fround(Number(`${next() % 100000}e${(next() % 80) - 45}`)));
  while (singles.size < 2000) add32((next() & 1 ? -1 : 1) * single(next() & 0x7fffffff));

  // Alone: each value as a literal, 250 to a query, and the server's own account of its bits.
  const alone = (values: ReadonlyMap<bigint, number>, type: typeof t.Float64 | typeof t.Float32, width: 32 | 64): void => {
    const special = type === t.Float64 ? [NaN, Infinity, -Infinity, 0, -0] : [];
    const all: [bigint, number][] = [...values, ...special.map((x): [bigint, number] => [bits64(x), x])];
    for (let at = 0; at < all.length; at += 250) {
      const batch = all.slice(at, at + 250);
      const compiled = trades.filter((r) => r.qty.eq(5)).select(() => Object.fromEntries(batch.map(([, x], i) => [`v${i}`, lit(x, type)]))).sql();
      const row = db.query(`SELECT ${batch.map((_, i) => `reinterpretAsUInt${width}(\`v${i}\`) AS \`v${i}\``).join(", ")} FROM (${compiled.sql})`, wireParams(compiled))[0];
      for (const [i, [bits, x]] of batch.entries()) assert.equal(row?.[`v${i}`], String(bits), `${inspect(x)} as ${type.text}`);
    }
  };
  alone(doubles, t.Float64, 64);
  alone(singles, t.Float32, 32);

  // In a list: a table that holds each value by its bits. A list of all of them finds every row, and a list of
  // each value's two neighbours finds none: a value that arrived one unit off would be one of those.
  db.exec("CREATE TABLE market.bits (id UInt32, d UInt64, s UInt32) ENGINE = Memory");
  const d = [...doubles.keys()];
  const s = [...singles.keys()];
  db.exec(`INSERT INTO market.bits VALUES ${d.map((bits, id) => `(${id}, ${bits}, ${s[id]})`).join(", ")}`);
  db.exec("CREATE TABLE market.floats (id UInt32, d Float64, s Float32) ENGINE = Memory");
  db.exec("INSERT INTO market.floats SELECT id, reinterpretAsFloat64(d), reinterpretAsFloat32(s) FROM market.bits");
  const floats = tableRef("market", "floats", { id: t.UInt32, d: t.Float64, s: t.Float32 });
  const found = (on: "d" | "s", list: readonly number[]): string | null | undefined =>
    db.run(floats.filter((r) => r[on].isIn(param("list"))).bind({ list: [...list] }).agg(() => ({ n: count() })))[0]?.["n"];
  const beside = (held: ReadonlyMap<bigint, number>, from: (bits: bigint) => number): number[] =>
    [...held.keys()].flatMap((bits) => [bits - 1n, bits + 1n]).filter((bits) => !held.has(bits)).map(from).filter((x) => Number.isFinite(x) && x !== 0);
  assert.equal(found("d", [...doubles.values()]), String(d.length));
  assert.equal(found("s", [...singles.values()]), String(s.length));
  const nearD = beside(doubles, double);
  const nearS = beside(singles, (bits) => single(Number(bits)));
  assert.ok(nearD.length > 3800 && nearS.length > 3800, "nearly every sample float should have adjacent bit patterns absent from the table");
  assert.equal(found("d", nearD), "0");
  assert.equal(found("s", nearS), "0");
  // And a level between 0 and 1, where an aggregate function takes it: a constant to the server, old analyzer and new.
  for (const enable_analyzer of both) {
    assert.deepEqual(db.run(trades.agg((r) => ({ q: r.price.quantile(0.25) })), { enable_analyzer }), [{ q: "17.5" }]);
  }
});

test("L8, S25 [fixture]: bound parameter arrays reach ClickHouse with their exact element types (rejecting NaN in isIn)", () => {
  const qty = (list: BindValue, on: "qty" | "price" | "symbol" | "ts") =>
    db.run(trades.filter((r) => (r[on] as typeof r.qty).isIn(param("list"))).bind({ list }).select("qty").sortBy("qty")).map((row) => row["qty"]);
  assert.deepEqual(qty([1, 5, 4_000_000_000], "qty"), ["1", "5"]);
  // A NaN in the list is refused (S27): the server's IN finds a NaN by its bits where = finds none. A NaN that is bound where
  // nothing compares it still reaches the server as itself.
  assert.deepEqual(qty([10, 40, -Infinity, 1e21, -0], "price"), ["3", "5"]);
  assert.throws(() => qty([10, NaN], "price"), /^ChdfError: E-TYPE: Element of parameter "list" is NaN/);
  const nan = trades.filter((r) => r.qty.eq(5)).select(() => ({ v: param("v", t.Float64) })).bind({ v: NaN });
  assert.deepEqual(db.query(`SELECT isNaN(v) AS nan, hex(reinterpretAsUInt64(v)) AS bits FROM (${nan.sql().sql})`, wireParams(nan.sql())), [{ nan: "1", bits: "7FF8000000000000" }]);
  assert.deepEqual(qty(["QQQ", "it's", "a,b", "[", "\\"], "symbol"), ["2", "3"]);
  assert.deepEqual(qty(["2026-10-05T14:33:00.500Z", new Date("2026-10-05T14:30:00Z")], "ts"), ["3", "5"]);
  assert.deepEqual(qty([], "qty"), []);
});

test("L8 [fixture]: every valid injection-corpus string round-trips intact as a String or Enum literal", () => {
  db.exec("CREATE TABLE market.canary (n UInt8) ENGINE = Memory");
  db.exec("INSERT INTO market.canary VALUES (1)");
  const values = corpus.filter((entry) => !/\p{Surrogate}/u.test(entry));
  for (const entry of values) {
    assert.deepEqual(db.run(trades.filter((r) => r.qty.eq(5)).select(() => ({ v: lit(entry, t.String) }))), [{ v: entry }], JSON.stringify(entry));
  }
  // As the labels of a closed domain they are type text, and still arrive whole.
  const labels = values.filter((entry) => entry !== "");
  const label = t.Enum(...(labels as [string, ...string[]]));
  for (const entry of labels) {
    assert.deepEqual(db.run(trades.filter((r) => r.qty.eq(5)).select(() => ({ v: lit(entry as never, label) }))), [{ v: entry }], JSON.stringify(entry));
  }
  assert.deepEqual(db.query("SELECT n FROM market.canary"), [{ n: "1" }]);
});

test("L8 [fixture]: every valid injection-corpus identifier round-trips intact as an alias and table column", () => {
  const names = corpus.filter((entry) => entry !== "" && !entry.includes("\0") && !/\p{Surrogate}/u.test(entry));
  // As an alias.
  for (const name of names) {
    assert.deepEqual(db.run(trades.filter((r) => r.qty.eq(5)).select((r) => ({ [name]: r.qty }))), [{ [name]: "5" }], JSON.stringify(name));
  }
  // As the columns of a table that really has them, all at once.
  const tick = (name: string) => "`" + name.replace(/\\/g, "\\\\").replace(/`/g, "\\`") + "`";
  db.exec(`CREATE TABLE market.hostile (${names.map((name) => `${tick(name)} UInt8`).join(", ")}) ENGINE = Memory`);
  db.exec(`INSERT INTO market.hostile VALUES (${names.map((_, i) => i % 200).join(", ")})`);
  const hostile = tableRef("market", "hostile", Object.fromEntries(names.map((name) => [name, t.UInt8])));
  assert.deepEqual(db.run(hostile.filter((r) => r[names[0]!]!.eq(0))), [Object.fromEntries(names.map((name, i) => [name, String(i % 200)]))]);
  assert.deepEqual(db.query("SELECT n FROM market.canary"), [{ n: "1" }]);
});

// ---- reductions of scope none (decision 0041, experiment E19) -----------------------------------------------------------

/** Every value each lowering must not depend on: both analyzers, both values of aggregate_functions_null_for_empty, and every expression and aggregate compiled at first sight (E18, E19). */
const REDUCTION_SETTINGS: readonly Record<string, number>[] = both.flatMap((enable_analyzer) => both.flatMap((aggregate_functions_null_for_empty) =>
  ([{}, { min_count_to_compile_expression: 0, min_count_to_compile_aggregate_expression: 0 }] as Record<string, number>[]).map((compiled) => ({ enable_analyzer, aggregate_functions_null_for_empty, ...compiled }))));
/** What a statistic is, written as a number, "nan", an infinity, or null: a float within twelve places of it (S11, decision 0041). */
type Due = number | string | null;
function near(rows: readonly Record<string, string | null>[], due: readonly Record<string, Due>[], what: string): void {
  assert.equal(rows.length, due.length, `${what}: ${JSON.stringify(rows)}`);
  rows.forEach((row, i) => {
    for (const [name, want] of Object.entries(due[i]!)) {
      const got = row[name] ?? null;
      const ok = want === null || got === null ? got === want
        : typeof want === "string" ? (want === "nan" ? /^-?nan$/.test(got) : got === want)
        : Number(got) === want || Math.abs(Number(got) - want) <= 1e-12 * Math.max(Math.abs(want), Math.abs(Number(got)));
      assert.ok(ok, `${what}, row ${i}, ${name}: got ${JSON.stringify(got)}, expected ${JSON.stringify(want)}`);
    }
  });
}

const stats = (() => {
  let made = false;
  return () => {
    if (!made) {
      db.exec("CREATE TABLE market.stats (g String, x Nullable(Float64), y Nullable(Float64), i Int64, w Nullable(Int32)) ENGINE = Memory");
      db.exec(`INSERT INTO market.stats VALUES ('one', 3, 5, 7, 2), ('two', 1, 2, 1, 1), ('two', 3, NULL, 3, NULL),
        ('four', 1, 2, 1, 1), ('four', 2, 4, 2, 1), ('four', 3, 5, 3, 1), ('four', 4, 9, 4, 2), ('nan', nan, 1, 0, 1), ('nan', 2, 2, 0, 1), ('inf', inf, 1, 0, 1)`);
      db.exec("CREATE TABLE market.stats_none AS market.stats");
      made = true;
    }
    const columns = { g: t.String, x: t.Nullable(t.Float64), y: t.Nullable(t.Float64), i: t.Int64, w: t.Nullable(t.Int32) };
    return { stats: tableRef("market", "stats", columns), none: tableRef("market", "stats_none", columns) };
  };
})();
const measured = (r: any) => ({
  v1: r.x.var(), v0: r.x.var({ ddof: 0 }), vi: r.i.var(), s1: r.x.std(), s0: r.x.std({ ddof: 0 }),
  c1: r.x.cov(r.y), c0: r.x.cov(r.y, { ddof: 0 }), r: r.x.corr(r.y), wx: r.x.wavg(r.w), wi: r.i.wavg(r.w), m2: r.x.sum({ minCount: 2 }), sn: r.w.sumOrNull(),
});

test("S12, S3, S4, S21 [fixture]: var, std, cov, corr, wavg, sum({ minCount }), and sumOrNull handle thresholds, NULLs, NaN/Inf, and empty inputs across settings (decision 0041)", () => {
  const { stats: table, none } = stats();
  const frame = table.groupBy("g").agg(measured as never).sortBy("g");
  // By hand, group by group (x; the pairs of x and y; the pairs of x and w):
  //   four: x 1..4, mean 2.5, squared deviations 5: 5/3, 5/4; with y 2, 4, 5, 9 the co-moment is 11: 11/3, 11/4, corr 11/√130;
  //         wavg (1 + 2 + 3 + 8) / 5; i is x; m2 10; w sums to 5.
  //   inf:  one value, inf: the sample statistics have no divisor; under ddof 0 it is (x - x)² = NaN; wavg inf·1/1.
  //   nan:  x NaN and 2: every statistic NaN; i is 0 and 0, so its variance is 0 and its wavg 0; m2 counts 2 values, and is NaN.
  //   one:  3, with y 5 and w 2: the sample statistics NULL, the population ones 0; wavg 3, and 7 over i.
  //   two:  x 1 and 3: 2 and 1, √2 and 1; the only pair with y is (1, 2), so cov and corr have one pair: NULL, and 0 under ddof 0;
  //         the only pair with w is (1, 1): wavg 1; i 1 and 3, variance 2; m2 4; w sums to 1.
  const due: Record<string, Due>[] = [
    { g: "four", v1: 5 / 3, v0: 1.25, vi: 5 / 3, s1: Math.sqrt(5 / 3), s0: Math.sqrt(1.25), c1: 11 / 3, c0: 2.75, r: 11 / Math.sqrt(130), wx: 2.8, wi: 2.8, m2: 10, sn: "5" },
    { g: "inf", v1: null, v0: "nan", vi: null, s1: null, s0: "nan", c1: null, c0: "nan", r: null, wx: "inf", wi: 0, m2: null, sn: "1" },
    { g: "nan", v1: "nan", v0: "nan", vi: 0, s1: "nan", s0: "nan", c1: "nan", c0: "nan", r: "nan", wx: "nan", wi: 0, m2: "nan", sn: "2" },
    { g: "one", v1: null, v0: 0, vi: null, s1: null, s0: 0, c1: null, c0: 0, r: null, wx: 3, wi: 7, m2: null, sn: "2" },
    { g: "two", v1: 2, v0: 1, vi: 2, s1: Math.SQRT2, s0: 1, c1: null, c0: 0, r: null, wx: 1, wi: 1, m2: 4, sn: "1" },
  ];
  // Over no rows a reduction of every row still makes its row (S4): every one of these is NULL in it.
  const empty: Record<string, Due>[] = [{ v1: null, v0: null, vi: null, s1: null, s0: null, c1: null, c0: null, r: null, wx: null, wi: null, m2: null, sn: null }];
  for (const settings of REDUCTION_SETTINGS) {
    near(db.run(frame, settings), due, `grouped, ${JSON.stringify(settings)}`);
    near(db.run(none.agg(measured as never), settings), empty, `over no rows, ${JSON.stringify(settings)}`);
    near(db.run(table.groupBy("g").agg(measured as never).filter((r: any) => r.g.eq("none")), settings), [], `no group, ${JSON.stringify(settings)}`);
  }
  // The types are what pass 1 says (spec/data/types.json, the contracts' FloatOf and SumOf): read from the answer itself.
  const compiled = frame.sql();
  const types = db.typed(compiled.sql, wireParams(compiled)).types;
  assert.deepEqual(types, Object.fromEntries((frame as unknown as { cols: readonly { name: string; rt: { text: string; nullable: boolean } }[] }).cols.map((c) => [c.name, c.rt.nullable ? `Nullable(${c.rt.text})` : c.rt.text])));
  assert.equal(types["v1"], "Nullable(Float64)");
  assert.equal(types["sn"], "Nullable(Int64)");
});

test("S21 [fixture]: cov(), corr(), and wavg() operate on joint non-NULL pairs rather than marginal non-NULL values (decision 0041)", () => {
  db.exec("CREATE TABLE market.joint (x Nullable(Float64), y Nullable(Float64)) ENGINE = Memory");
  db.exec("INSERT INTO market.joint VALUES (1, NULL), (NULL, 2), (2, 3), (4, 7)");
  const joint = tableRef("market", "joint", { x: t.Nullable(t.Float64), y: t.Nullable(t.Float64) });
  // The pairs (2, 3) and (4, 7): deviations (-1, -2) and (1, 2), so a co-moment of 4: 4/1 and 4/2; variances 2 and 8, corr 1; wavg
  // (2·3 + 4·7) / (3 + 7). Over each argument's own values x would count 3 and the weights sum to 12.
  const frame = joint.agg((r) => ({ c1: r.x.cov(r.y), c0: r.x.cov(r.y, { ddof: 0 }), r: r.x.corr(r.y), w: r.x.wavg(r.y) }));
  for (const settings of REDUCTION_SETTINGS) near(db.run(frame, settings), [{ c1: 4, c0: 2, r: 1, w: 3.4 }], JSON.stringify(settings));
});

test("S5 [fixture]: distinct() on reductions deduplicates after where() with NaN-folding and -0 == 0 normalization (decision 0041)", () => {
  db.exec("CREATE TABLE market.distincts (g String, x Nullable(Float64), y Float64, k UInt8) ENGINE = Memory");
  db.exec(`INSERT INTO market.distincts VALUES ('z', 1, 2, 1), ('z', 1, 2, 1), ('z', 2, 3, 1), ('z', 0, 1, 1), ('z', -0., 1, 1), ('z', 1000, 1000, 0),
    ('n', nan, 5, 1), ('n', reinterpretAsFloat64(bitOr(reinterpretAsUInt64(nan), 9223372036854775808)), 5, 1), ('n', 1, 1, 1)`);
  const table = tableRef("market", "distincts", { g: t.String, x: t.Nullable(t.Float64), y: t.Float64, k: t.UInt8 });
  const frame = table.groupBy("g").agg((r) => {
    const kept = (m: any) => m.where(r.k.eq(1)).distinct();
    return {
      n: kept(r.x.count()), s: kept(r.x.sum()), m: kept(r.x.mean()), v1: kept(r.x.var()), v0: kept(r.x.var({ ddof: 0 })), q: kept(r.x.median()),
      m3: kept(r.x.sum({ minCount: 3 })), m4: kept(r.x.sum({ minCount: 4 })), c1: kept(r.x.cov(r.y)), r: kept(r.x.corr(r.y)), w: kept(r.x.wavg(r.y)), u: kept(r.x.nunique()), lo: kept(r.x.min()),
    };
  }).sortBy("g");
  // n: {NaN, 1} once NaN is one value: two values; their sum, mean and variances NaN; the median and the least skip NaN: 1; three are
  //    fewer than three values; the pairs (NaN, 5) and (1, 1): NaN everywhere.
  // z: the kept rows' x are {0, 1, 2} once -0 is 0 (by their bits four values, mean 0.75): 3, 3, 1, variances 1 and 2/3, median 1;
  //    the pairs {(1, 2), (2, 3), (0, 1)}: deviations (0, 0), (1, 1), (-1, -1), so cov 2/2 and corr 1; wavg (2 + 6 + 0) / (2 + 3 + 1).
  const due: Record<string, Due>[] = [
    { g: "n", n: "2", s: "nan", m: "nan", v1: "nan", v0: "nan", q: 1, m3: null, m4: null, c1: "nan", r: "nan", w: "nan", u: "2", lo: 1 },
    { g: "z", n: "3", s: 3, m: 1, v1: 1, v0: 2 / 3, q: 1, m3: 3, m4: null, c1: 1, r: 1, w: 8 / 6, u: "3", lo: 0 },
  ];
  for (const settings of REDUCTION_SETTINGS) near(db.run(frame, settings), due, JSON.stringify(settings));
});

test("S14 [fixture]: integer wavg() avoids 64-bit overflow at Int64/UInt64 extremes by computing in Float64 (decision 0041)", () => {
  db.exec("CREATE TABLE market.weights (x Int64, w Int64, u UInt64, v UInt64) ENGINE = Memory");
  db.exec("INSERT INTO market.weights VALUES (9223372036854775807, 9223372036854775807, 18446744073709551615, 18446744073709551615), (9223372036854775807, 9223372036854775807, 0, 1)");
  const table = tableRef("market", "weights", { x: t.Int64, w: t.Int64, u: t.UInt64, v: t.UInt64 });
  // 2^63 - 1 weighted by itself twice is 2^63 - 1; (2^64 - 1)² + 0 over 2^64 weights. In 64 bits the first product wraps to 1.
  for (const settings of REDUCTION_SETTINGS) near(db.run(table.agg((r) => ({ a: r.x.wavg(r.w), b: r.u.wavg(r.v) })), settings), [{ a: 2 ** 63 - 1, b: (2 ** 64 - 1) ** 2 / 2 ** 64 }], JSON.stringify(settings));
});

test("S11, S14 [fixture]: wavg() converts integer arguments to Float64 while distinct wavg() deduplicates exact integer pairs past 2^53 (decision 0041, E19)", () => {
  db.exec("CREATE TABLE market.rounding (g String, x Int64, w Int64, f Float64) ENGINE = Memory");
  db.exec(`INSERT INTO market.rounding VALUES ('cancel', 7, -9223372036854775807, 0.5), ('cancel', 3, 9223372036854775806, 1.5),
    ('past', 1, 9007199254740993, 0.5), ('past', 0, 1, 1.5),
    ('pairs', 9007199254740992, 1, 0.5), ('pairs', 9007199254740993, 1, 0.5), ('pairs', 0, 2, 0.5), ('pairs', 0, 2, 0.5)`);
  const table = tableRef("market", "rounding", { g: t.String, x: t.Int64, w: t.Int64, f: t.Float64 });
  const frame = table.groupBy("g").agg((r) => ({ a: r.x.wavg(r.w), d: r.x.wavg(r.w).distinct(), m: r.f.wavg(r.x) })).sortBy("g");
  // An integer is written as a Float64, and under distinct in 256 bits, which the function takes as one (E19, weights.ts).
  assert.match(frame.sql().sql, /avgWeightedOrNull\(toFloat64\(_chdf_0\.`x`\), toFloat64\(_chdf_0\.`w`\)\) AS `a`, avgWeightedDistinctOrNull\(toInt256\(_chdf_0\.`x`\), toInt256\(_chdf_0\.`w`\)\) AS `d`, avgWeightedOrNull\(_chdf_0\.`f`, toFloat64\(_chdf_0\.`x`\)\) AS `m`/);
  // By hand, group by group:
  //   cancel: the weights -(2^63 - 1) and 2^63 - 2 sum to -1 and Σ(x·w) is 1 - 2^65, so the exact sums give 2^65 - 1. As Float64 each
  //           weight is 2^63: Σ(x·w) is -7·2^63 + 3·2^63 and the weights sum to 0, which is -inf. f weighted by x: (3.5 + 4.5) / 10.
  //   past:   the weights 2^53 + 1 and 1 sum to 2^53 + 2, and (2^53 + 1) / (2^53 + 2) is 0.9999999999999999. As Float64 the first
  //           weight is 2^53 and one more does not move it: 2^53 / 2^53 is 1. f weighted by x: 0.5 / 1.
  //   pairs:  x 2^53 and 2^53 + 1 are one Float64. Every row: (2^53 + 2^53) / 6. The distinct pairs are three as integers, (2^53, 1),
  //           (2^53 + 1, 1) and (0, 2): (2^53 + 2^53) / 4, which is 2^52; taken apart as Float64 they would be two, and 2^53 / 3.
  //           f weighted by x: every f is 0.5.
  const due: Record<string, Due>[] = [
    { g: "cancel", a: "-inf", d: "-inf", m: 0.8 },
    { g: "pairs", a: 2 ** 54 / 6, d: "4503599627370496", m: 0.5 },
    { g: "past", a: "1", d: "1", m: 0.5 },
  ];
  for (const settings of REDUCTION_SETTINGS) near(db.run(frame, settings), due, JSON.stringify(settings));
});

test("S2, S3, S4, L9 [fixture]: (§5.3) argMax()/argMin() cover LTV, priority tuples, .where(), NULL/NaN/empty, Bool/Decimal/Enum/UUID/IP/Array/Map/Tuple, keyless #159, and windows (#511)", () => {
  db.exec(`
    CREATE TABLE market.argmax_loans_511 (
      loan_id LowCardinality(String),
      as_of Nullable(Date32),
      ingested DateTime64(3, 'UTC'),
      series Nullable(String),
      curr_ltv Nullable(Float64),
      orig_ltv Nullable(Float64),
      treasury Nullable(Decimal(18, 4)),
      wt Nullable(Float64),
      active Bool,
      tier Enum8('A' = 1, 'B' = 2, 'C' = 3),
      uid UUID,
      addr IPv4,
      tags Array(Int32),
      meta Map(String, Int32),
      pair Tuple(Int32, String)
    ) ENGINE = Memory
  `);
  db.exec(`
    INSERT INTO market.argmax_loans_511 VALUES
      ('L1', '2026-01-01', '2026-01-01 00:00:00.000', 'DGS5',  65.5, 80.0, '4.1000', 2.0,  true,  'B', '00000000-0000-0000-0000-000000000002', '10.0.0.2', [1, 2], map('a', 1), (1, 'b')),
      ('L1', '2026-01-02', '2026-01-01 01:00:00.000', 'DGS10', 70.0, NULL, '4.2500', nan,  false, 'A', '00000000-0000-0000-0000-000000000001', '10.0.0.1', [3],    map('b', 2), (2, 'a')),
      ('L1', '2026-01-03', '2026-01-01 02:00:00.000', 'DGS10', -1.0, 75.0, '4.3500', 1.0,  true,  'B', '00000000-0000-0000-0000-000000000003', '10.0.0.3', [4],    map('c', 3), (3, 'c')),
      ('L1', NULL,         '2026-01-01 05:00:00.000', 'DGS10', 99.0, 99.0, '9.9900', 0.5,  false, 'C', '00000000-0000-0000-0000-000000000004', '10.0.0.4', [9],    map('z', 9), (9, 'z')),
      ('L2', NULL,         '2026-01-01 00:00:00.000', 'DGS5',  NULL, 50.0, NULL,     nan,  false, 'A', '00000000-0000-0000-0000-000000000005', '10.0.0.5', [],     map(),       (0, 'x'))
  `);

  const tbl = tableRef("market", "argmax_loans_511", {
    loan_id: t.LowCardinality(t.String),
    as_of: t.Nullable(t.Date32),
    ingested: t.DateTime64(3, "UTC"),
    series: t.Nullable(t.String),
    curr_ltv: t.Nullable(t.Float64),
    orig_ltv: t.Nullable(t.Float64),
    treasury: t.Nullable(t.Decimal(18, 4)),
    wt: t.Nullable(t.Float64),
    active: t.Bool,
    tier: t.Enum("A", "B", "C"),
    uid: t.UUID,
    addr: t.IPv4,
    tags: t.Array(t.Int32),
    meta: t.Map(t.String, t.Int32),
    pair: t.Tuple(t.Int32, t.String),
  });

  const q = tbl
    .groupBy("loan_id")
    .agg((r) => ({
      curr_ltv: r.curr_ltv.argMax(r.as_of).where(r.curr_ltv.notNull().and(r.curr_ltv.gt(0))),
      orig_ltv: r.orig_ltv.argMax(r.as_of),
      earliest_ltv: r.curr_ltv.argMin(r.as_of).where(r.curr_ltv.gt(0)),
      treasury_pref: r.treasury.argMax([r.series.eq("DGS10"), r.ingested]),
      tuple_skip_null: r.treasury.argMin([r.as_of, r.ingested]),
      by_enum: r.treasury.argMax(r.tier),
      by_uuid: r.treasury.argMax(r.uid),
      by_ip: r.treasury.argMin(r.addr),
      by_float_nan_mx: r.treasury.argMax([r.wt, r.ingested]),
      by_float_nan_mn: r.treasury.argMin([r.wt, r.ingested]),
      active_latest: r.active.argMax(r.ingested),
      tags_latest: r.tags.argMax(r.ingested),
      meta_empty: r.meta.argMin(r.ingested).where(r.curr_ltv.gt(999)),
      pair_empty: r.pair.argMax(r.ingested).where(r.curr_ltv.gt(999)),
    }))
    .sortBy("loan_id");

  const expected = [
    {
      loan_id: "L1",
      curr_ltv: "70",
      orig_ltv: "75",
      earliest_ltv: "65.5",
      treasury_pref: "9.99",
      tuple_skip_null: "4.1",
      by_enum: "9.99",
      by_uuid: "9.99",
      by_ip: "4.25",
      by_float_nan_mx: "4.1",
      by_float_nan_mn: "9.99",
      active_latest: "false",
      tags_latest: "[9]",
      meta_empty: "{}",
      pair_empty: null,
    },
    {
      loan_id: "L2",
      curr_ltv: null,
      orig_ltv: null,
      earliest_ltv: null,
      treasury_pref: null,
      tuple_skip_null: null,
      by_enum: null,
      by_uuid: null,
      by_ip: null,
      by_float_nan_mx: null,
      by_float_nan_mn: null,
      active_latest: "false",
      tags_latest: "[]",
      meta_empty: "{}",
      pair_empty: null,
    },
  ];
  for (const settings of REDUCTION_SETTINGS) assert.deepEqual(db.run(q, settings), expected, JSON.stringify(settings));

  // Keyless compound expression (#159) + L9 uint8Bool check, empty-frame S4 check, and windows.
  const keyless = tbl.agg((r) => ({
    gt5: r.treasury.argMax([r.series.eq("DGS10"), r.ingested]).gt(5),
    eq_active: r.active.argMax(r.ingested).eq(false),
    empty_mx: r.treasury.argMax(r.ingested).where(r.curr_ltv.gt(999)),
  }));
  for (const settings of REDUCTION_SETTINGS) {
    assert.deepEqual(db.run(keyless, settings), [{ gt5: "true", eq_active: "true", empty_mx: null }], JSON.stringify(settings));
  }

  const windowed = tbl
    .expect(law.unique("loan_id", "ingested"), { assume: true })
    .assign((r) => ({
      w_over: r.treasury.argMax([r.as_of, r.ingested]).over({ by: r.loan_id }),
      w_cum: r.curr_ltv.argMin(r.ingested).where(r.curr_ltv.gt(0)).cum({ by: r.loan_id, orderBy: ["ingested"] }),
      w_roll: r.curr_ltv.argMax(r.ingested).roll({ by: r.loan_id, on: r.ingested, window: "2h" }),
    }))
    .filter((r) => r.loan_id.eq("L1"))
    .select("ingested", "w_over", "w_cum", "w_roll")
    .sortBy("ingested");
  for (const settings of REDUCTION_SETTINGS) {
    assert.deepEqual(db.run(windowed, settings), [
      { ingested: "2026-01-01 00:00:00.000", w_over: "4.35", w_cum: "65.5", w_roll: "65.5" },
      { ingested: "2026-01-01 01:00:00.000", w_over: "4.35", w_cum: "65.5", w_roll: "70" },
      { ingested: "2026-01-01 02:00:00.000", w_over: "4.35", w_cum: "65.5", w_roll: "-1" },
      { ingested: "2026-01-01 05:00:00.000", w_over: "4.35", w_cum: "65.5", w_roll: "99" },
    ], JSON.stringify(settings));
  }
});

test("S2, S3, S4 [fixture]: (§5.3) argMax()/argMin()/first()/last() match ClickHouse across single-float NaN edge cases, composite Array/Map/Tuple/JSON nullability, union(), and roll() guards (#521)", async () => {
  db.exec(`
    CREATE TABLE market.argmax_521_t (
      g Int32,
      ord Int32,
      ts DateTime64(3, 'UTC'),
      nts Nullable(DateTime64(3, 'UTC')),
      v Nullable(String),
      k32 Float32,
      k64 Float64,
      kn Nullable(Float64),
      arr Array(Int32),
      mp Map(String, Int32),
      tup Tuple(Int32, String),
      doc JSON
    ) ENGINE = Memory
  `);
  db.exec(`
    INSERT INTO market.argmax_521_t VALUES
      (1, 1, '2026-01-01 00:00:00.000', NULL,                       'a_nan',     nan,  nan,  nan,  [1, 2], map('a', 1), tuple(1, 'x'), '{"k":1}'),
      (1, 2, '2026-01-01 01:00:00.000', '2026-01-01 01:00:00.000',  'b_ninf',    -inf, -inf, -inf, [3],    map('b', 2), tuple(2, 'y'), '{"k":2}'),
      (2, 1, '2026-01-01 00:00:00.000', '2026-01-01 00:00:00.000',  'a_pinf',    inf,  inf,  inf,  [4],    map('c', 3), tuple(3, 'z'), '{"k":3}'),
      (2, 2, '2026-01-01 01:00:00.000', '2026-01-01 01:00:00.000',  'b_nan',     nan,  nan,  nan,  [5],    map('d', 4), tuple(4, 'w'), '{"k":4}'),
      (3, 1, '2026-01-01 00:00:00.000', '2026-01-01 00:00:00.000',  'only_nan',  -nan, -nan, -nan, [6],    map('e', 5), tuple(5, 'u'), '{"k":5}'),
      (4, 1, '2026-01-01 00:00:00.000', '2026-01-01 00:00:00.000',  'a_nullk',   0,    0,    NULL, [7],    map('f', 6), tuple(6, 't'), '{"k":6}'),
      (4, 2, '2026-01-01 01:00:00.000', '2026-01-01 01:00:00.000',  'b_nan',     nan,  nan,  nan,  [8],    map('g', 7), tuple(7, 's'), '{"k":7}'),
      (5, 1, '2026-01-01 00:00:00.000', '2026-01-01 00:00:00.000',  NULL,        nan,  nan,  nan,  [9],    map('h', 8), tuple(8, 'r'), '{"k":8}'),
      (5, 2, '2026-01-01 01:00:00.000', '2026-01-01 01:00:00.000',  'ok',        nan,  nan,  nan,  [10],   map('i', 9), tuple(9, 'q'), '{"k":9}'),
      (6, 1, '2026-01-01 00:00:00.000', NULL,                       'only_null', 0,    0,    NULL, [11],   map('j', 10), tuple(10, 'p'), '{"k":10}')
  `);
  db.exec(`CREATE TABLE market.argmax_union_521_t (arr Array(Int32), mp Map(String, Int32)) ENGINE = Memory`);
  db.exec(`INSERT INTO market.argmax_union_521_t VALUES ([99], map('z', 9))`);

  const baseTbl = tableRef("market", "argmax_521_t", {
    g: t.Int32,
    ord: t.Int32,
    ts: t.DateTime64(3, "UTC"),
    nts: t.Nullable(t.DateTime64(3, "UTC")),
    v: t.Nullable(t.String),
    k32: t.Float32,
    k64: t.Float64,
    kn: t.Nullable(t.Float64),
    arr: t.Array(t.Int32),
    mp: t.Map(t.String, t.Int32),
    tup: t.Tuple(t.Int32, t.String),
    doc: t.JSON,
  });
  const tbl = baseTbl.expect(law.unique("g", "ord"), { assume: true });
  const unionPeer = tableRef("market", "argmax_union_521_t", {
    arr: t.Array(t.Int32),
    mp: t.Map(t.String, t.Int32),
  });

  // 1. Single float keys natively prefer finite/±Inf over NaN across Float64, Float32, Nullable(Float64), .where(), and windows.
  const qNan = tbl
    .groupBy("g")
    .agg((r) => ({
      am64: r.v.argMax(r.k64),
      an64: r.v.argMin(r.k64),
      am32: r.v.argMax(r.k32),
      an32: r.v.argMin(r.k32),
      amn: r.v.argMax(r.kn),
      ann: r.v.argMin(r.kn),
      amn_if: r.v.argMax(r.kn).where(r.ord.ge(1)),
      ann_if: r.v.argMin(r.kn).where(r.ord.ge(1)),
    }))
    .sortBy("g");

  for (const settings of REDUCTION_SETTINGS) {
    assert.deepEqual(db.run(qNan, settings), [
      { g: "1", am64: "b_ninf", an64: "b_ninf", am32: "b_ninf", an32: "b_ninf", amn: "b_ninf", ann: "b_ninf", amn_if: "b_ninf", ann_if: "b_ninf" },
      { g: "2", am64: "a_pinf", an64: "a_pinf", am32: "a_pinf", an32: "a_pinf", amn: "a_pinf", ann: "a_pinf", amn_if: "a_pinf", ann_if: "a_pinf" },
      { g: "3", am64: "only_nan", an64: "only_nan", am32: "only_nan", an32: "only_nan", amn: "only_nan", ann: "only_nan", amn_if: "only_nan", ann_if: "only_nan" },
      { g: "4", am64: "a_nullk", an64: "a_nullk", am32: "a_nullk", an32: "a_nullk", amn: "b_nan", ann: "b_nan", amn_if: "b_nan", ann_if: "b_nan" },
      { g: "5", am64: "ok", an64: "ok", am32: "ok", an32: "ok", amn: "ok", ann: "ok", amn_if: "ok", ann_if: "ok" },
      { g: "6", am64: "only_null", an64: "only_null", am32: "only_null", an32: "only_null", amn: null, ann: null, amn_if: null, ann_if: null },
    ], JSON.stringify(settings));
  }

  // 2. Composite outputs: Array/Map stay non-nullable ([]/{} on empty) and union cleanly; Tuple/JSON become Nullable (null on empty).
  const qComp = tbl.filter((r) => r.g.eq(1)).agg((r) => ({
    arr_ok: r.arr.argMax(r.ord),
    arr_empty: r.arr.argMax(r.ord).where(r.ord.gt(99)),
    arr_first_empty: r.arr.first({ orderBy: r.ord }).where(r.ord.gt(99)),
    mp_ok: r.mp.argMin(r.ord),
    mp_empty: r.mp.argMin(r.ord).where(r.ord.gt(99)),
    mp_last_empty: r.mp.last({ orderBy: r.ord }).where(r.ord.gt(99)),
    tup_ok: r.tup.argMax(r.ord),
    tup_empty: r.tup.argMax(r.ord).where(r.ord.gt(99)),
    tup_first_empty: r.tup.first({ orderBy: r.ord }).where(r.ord.gt(99)),
    doc_ok: r.doc.argMax(r.ord),
    doc_empty: r.doc.argMax(r.ord).where(r.ord.gt(99)),
    doc_first_empty: r.doc.first({ orderBy: r.ord }).where(r.ord.gt(99)),
  }));
  const fieldNulls = Object.fromEntries(qComp.info().fields.map((f) => [f.name, f.nullable]));
  assert.deepEqual(
    [fieldNulls["arr_empty"], fieldNulls["arr_first_empty"], fieldNulls["mp_empty"], fieldNulls["mp_last_empty"], fieldNulls["tup_empty"], fieldNulls["tup_first_empty"], fieldNulls["doc_empty"], fieldNulls["doc_first_empty"]],
    [false, false, false, false, true, true, true, true],
  );
  const qCompCheck = qComp.assign((r) => ({ doc_k_ok: r.doc_ok.jsonPath("k", t.Int64), doc_k_empty: r.doc_empty.jsonPath("k", t.Int64) })).drop("doc_ok");
  for (const settings of REDUCTION_SETTINGS) {
    assert.deepEqual(db.run(qCompCheck, settings), [
      {
        arr_ok: "[3]",
        arr_empty: "[]",
        arr_first_empty: "[]",
        mp_ok: "{'a':1}",
        mp_empty: "{}",
        mp_last_empty: "{}",
        tup_ok: "(2,'y')",
        tup_empty: null,
        tup_first_empty: null,
        doc_empty: null,
        doc_first_empty: null,
        doc_k_ok: "2",
        doc_k_empty: null,
      },
    ], JSON.stringify(settings));
  }

  // Array/Map argMax/first outputs union directly with non-nullable Array/Map table columns without E-TYPE.
  const qUnion = tbl
    .filter((r) => r.g.eq(1))
    .agg((r) => ({ arr: r.arr.argMax(r.ord), mp: r.mp.first({ orderBy: r.ord }) }))
    .union(unionPeer);
  assert.equal(db.run(qUnion).length, 2);

  // Rolling windows over Tuple and JSON succeed cleanly; rolling over Array or Map fails at compile time with E-CAPABILITY.
  const qRollComp = tbl
    .filter((r) => r.g.eq(1))
    .assign((r) => ({
      tup_rows: r.tup.argMax(r.ord).roll({ rows: 2, by: r.g, orderBy: [r.g, r.ord], minPeriods: 2 }),
      tup_time: r.tup.argMax(r.ord).roll({ window: "2h", on: r.nts, by: r.g }),
      doc_rows: r.doc.argMax(r.ord).roll({ rows: 2, by: r.g, orderBy: [r.g, r.ord], minPeriods: 2 }),
    }))
    .assign((r) => ({ doc_rows_k: r.doc_rows.jsonPath("k", t.Int64) }))
    .select("ord", "tup_rows", "tup_time", "doc_rows", "doc_rows_k")
    .sortBy("ord");
  for (const settings of REDUCTION_SETTINGS) {
    const rows = db.run(qRollComp, settings);
    assert.deepEqual(
      rows.map(({ doc_rows: _docRows, ...rest }) => rest),
      [
        { ord: "1", tup_rows: null, tup_time: null, doc_rows_k: null },
        { ord: "2", tup_rows: "(2,'y')", tup_time: "(2,'y')", doc_rows_k: "2" },
      ],
      JSON.stringify(settings),
    );
    assert.equal(rows[0]!["doc_rows"], null, JSON.stringify(settings));
    // compatibility=25.5 defaults output_format_json_quote_64bit_integers=1 so ClickHouse formats JSON Int64 as "2".
    assert.match(rows[1]!["doc_rows"] ?? "", /^\{"k":(?:"2"|2)\}$/, JSON.stringify(settings));
  }

  const codeOf = (make: () => unknown): string => {
    try {
      (make() as { sql(): unknown }).sql();
      return "compiled";
    } catch (err) {
      return (err as { code: string }).code;
    }
  };
  assert.equal(codeOf(() => tbl.assign((r) => ({ bad: r.arr.argMax(r.ord).roll({ rows: 2, by: r.g, orderBy: [r.g, r.ord] }) })).sql()), "E-CAPABILITY");
  assert.equal(codeOf(() => tbl.assign((r) => ({ bad: r.mp.first({ orderBy: r.ord }).roll({ window: "1h", on: r.ts, by: r.g }) })).sql()), "E-CAPABILITY");

  // Live connect() Arrow collection over Tuple/Array/Map + JSONEachRow collection over JSON yield zero schemaDrift.
  const ch = await connect({ url: "http://127.0.0.1:8123", transport: db.transport(), databases: ["market"] });
  try {
    const liveTbl = ch.attach(baseTbl).expect(law.unique("g", "ord"), { assume: true });
    const arrowRes = await liveTbl
      .filter((r) => r.g.eq(1))
      .agg((r) => ({
        arr_empty: r.arr.argMax(r.ord).where(r.ord.gt(99)),
        mp_empty: r.mp.argMin(r.ord).where(r.ord.gt(99)),
        tup_ok: r.tup.argMax(r.ord),
        tup_empty: r.tup.first({ orderBy: r.ord }).where(r.ord.gt(99)),
      }))
      .collect();
    assert.equal(arrowRes.meta.schemaDrift, undefined);
    assert.deepEqual(arrowRes.col("arr_empty").get(0), []);
    assert.deepEqual(arrowRes.col("mp_empty").get(0), new Map());
    assert.deepEqual(arrowRes.col("tup_ok").get(0), [2, "y"]);
    assert.equal(arrowRes.col("tup_empty").get(0), null);

    // Non-empty first/last with .where() on Array/Map/Tuple uses -OrNullIf and decodes with zero schemaDrift over Arrow (#521).
    const firstWhereRes = await liveTbl
      .filter((r) => r.g.eq(1))
      .agg((r) => ({
        arr_first_where: r.arr.first({ orderBy: r.ord }).where(r.ord.gt(99)),
        mp_last_where: r.mp.last({ orderBy: r.ord }).where(r.ord.gt(99)),
        tup_first_where: r.tup.first({ orderBy: r.ord }).where(r.ord.eq(1)),
      }))
      .collect();
    assert.equal(firstWhereRes.meta.schemaDrift, undefined);
    assert.deepEqual(firstWhereRes.col("arr_first_where").get(0), []);
    assert.deepEqual(firstWhereRes.col("mp_last_where").get(0), new Map());
    assert.deepEqual(firstWhereRes.col("tup_first_where").get(0), [1, "x"]);
  } finally {
    await ch.disconnect();
  }
});

test("S12, S11 [fixture]: var(), std(), cov(), and corr() evaluate Decimal(18) and Decimal(38) inputs as Float64 (decision 0041)", () => {
  db.exec("CREATE TABLE market.decimals (x Decimal(18, 4), y Nullable(Decimal(38, 10))) ENGINE = Memory");
  db.exec("INSERT INTO market.decimals VALUES (1.5, 2), (2.5, 3), (4, 7), (100, NULL)");
  const table = tableRef("market", "decimals", { x: t.Decimal(18, 4), y: t.Nullable(t.Decimal(38, 10)) });
  const frame = table.agg((r) => ({
    v1: r.y.var(), v0: r.y.var({ ddof: 0 }), s1: r.y.std(), c1: r.x.cov(r.y), c0: r.x.cov(r.y, { ddof: 0 }), r: r.x.corr(r.y), d: r.x.cov(r.y).distinct(),
  }));
  // y is 2, 3 and 7: mean 4, squared deviations 4 + 1 + 9: 14/2 and 14/3. The pairs are the three rows where y is present (S21): x
  // 1.5, 2.5 and 4 has mean 8/3 and deviations -7/6, -1/6 and 4/3, so a co-moment of 7/3 + 1/6 + 4 = 6.5: 6.5/2 and 6.5/3; the
  // squared deviations of x sum to 19/6, so corr is 6.5 / √(19/6 · 14). Every pair is distinct.
  const due: Record<string, Due>[] = [{ v1: 7, v0: 14 / 3, s1: Math.sqrt(7), c1: 3.25, c0: 6.5 / 3, r: 6.5 / Math.sqrt((19 / 6) * 14), d: 3.25 }];
  for (const settings of REDUCTION_SETTINGS) near(db.run(frame, settings), due, JSON.stringify(settings));
});

test("§10 staging [fixture]: lowered statistical measures work in HAVING, ORDER BY, and post-agg projections with expected stage counts (decision 0039)", () => {
  // trades: SPY at 10 and 20, QQQ at 30 and 40: each a sample variance of 50; all four prices 166 2/3.
  const grouped = trades.groupBy("symbol").agg((r) => ({ v: r.price.var(), s: r.price.std({ ddof: 0 }) }));
  const having = grouped.filter((r) => r.v.gt(40)).sortBy("symbol");
  const sorted = grouped.sortBy({ by: "v", dir: "desc" }, "symbol");
  const every = trades.agg((r) => ({ v: r.price.var() }));
  // A projection that keeps the measure joins its stage; one that keeps only an expression over it opens one (decision 0039, point 6).
  const kept = every.assign((r) => ({ twice: r.v.mul(2) }));
  const moved = every.select((r) => ({ twice: r.v.mul(2) }));
  const stagesOf = (frame: { sql(): { sql: string } }) => frame.sql().sql.split("SELECT ").length - 1;
  assert.deepEqual([having, sorted, kept, moved].map(stagesOf), [1, 1, 1, 2]);
  assert.match(having.sql().sql, / HAVING \(if\(count\(_chdf_0\.`price`\) >= 2, varSampStable\(_chdf_0\.`price`\), NULL\) > /);
  for (const settings of REDUCTION_SETTINGS) {
    near(db.run(having, settings), [{ symbol: "QQQ", v: 50, s: 5 }, { symbol: "SPY", v: 50, s: 5 }], `HAVING, ${JSON.stringify(settings)}`);
    near(db.run(sorted, settings), [{ symbol: "QQQ", v: 50 }, { symbol: "SPY", v: 50 }], `ORDER BY, ${JSON.stringify(settings)}`);
    near(db.run(kept, settings), [{ v: 500 / 3, twice: 1000 / 3 }], `a projection that keeps the measure, ${JSON.stringify(settings)}`);
    near(db.run(moved, settings), [{ twice: 1000 / 3 }], `a projection that does not, ${JSON.stringify(settings)}`);
  }
});

// ---- first, last and ewm (decision 0058) ----------------------------------------------------------------------------------------

/**
 * Six rows that `n` tells apart, with keys of every kind S2 orders its own way: a float with NULL, NaN, both zeros and an infinity, an
 * Enum whose numbers are not the order of its labels, UUIDs that sort by their second half, addresses, and text with NULLs; and a
 * value that is NULL in two rows, and a time that is NULL in one and ties in two.
 */
const orderedTable = (() => {
  let made = false;
  const columns = { g: t.String, n: t.UInt8, k: t.Nullable(t.Float64), e: t.Enum({ b: 1, a: 2, c: -3 }), u: t.UUID, i: t.IPv6, s: t.Nullable(t.String), x: t.Nullable(t.Int32), ts: t.Nullable(t.DateTime64(3, "UTC")) };
  return () => {
    if (!made) {
      db.exec("CREATE TABLE market.ordered (g String, n UInt8, k Nullable(Float64), e Enum8('b' = 1, 'a' = 2, 'c' = -3), u UUID, i IPv6, s Nullable(String), x Nullable(Int32), ts Nullable(DateTime64(3, 'UTC'))) ENGINE = Memory");
      db.exec(`INSERT INTO market.ordered VALUES
        ('a', 1, NULL, 'a', '00000000-0000-0001-0000-000000000000', '::1', 'b', NULL, '2026-01-01 00:00:00'),
        ('a', 2, nan, 'b', '00000000-0000-0000-0000-000000000002', 'ffff::', NULL, 20, '2026-01-01 01:00:00'),
        ('a', 3, 1, 'c', '00000001-0000-0000-0000-000000000000', '::ffff:1.2.3.4', 'a', 30, NULL),
        ('a', 4, -0., 'a', '00000000-0000-0000-0000-000000000001', '2001::', 'c', 40, '2026-01-01 02:30:00'),
        ('a', 5, 0, 'b', '00000000-0000-0000-0000-000000000003', '::2', NULL, NULL, '2026-01-01 03:00:00'),
        ('a', 6, -inf, 'c', '00000002-0000-0000-0000-000000000000', '::', 'b', 60, '2026-01-01 03:00:00')`);
      made = true;
    }
    // n tells the rows apart: stated, so that an order with n in it is total (S1, §8.3).
    // e uses explicit numeric codes matching the table DDL (#211, decision 0108).
    return tableRef("market", "ordered", columns).expect(law.unique("n"), { assume: true });
  };
})();

test("S1, S2, S3, S4 [fixture]: first() and last() pick non-NULL ordered values across S2 NULL/NaN/Enum/UUID/IPv6 sort keys and return NULL when empty (decision 0058)", () => {
  const table = orderedTable();
  // n identifies the row a pick came from. By hand, from the rows above:
  //   k asc, NULLs last:   -inf (6), -0 and 0 (4, 5: one value, by n), 1 (3), NaN (2), NULL (1)
  //   k asc, NULLs first:  NULL (1), NaN (2), -inf (6), 4, 5, 1 (3)
  //   k desc, NULLs last:  1 (3), 0 and -0 (5, 4: by n desc), -inf (6), NaN (2), NULL (1)
  //   k desc, NULLs first: NULL (1), NaN (2), 1 (3), 5, 4, -inf (6)
  //   e: c = -3 (3, 6), b = 1 (2, 5), a = 2 (1, 4)
  //   u by its second eight bytes, then its first: 1, 3, 6, 4, 2, 5
  //   i by its number: :: (6), ::1 (1), ::2 (5), ::ffff:1.2.3.4 (3), 2001:: (4), ffff:: (2)
  //   s desc, NULLs last, n desc: 'c' (4), 'b' (6, 1), 'a' (3), NULL (5, 2)
  //   x by n, skipping NULL: 20 first, 60 last; from n = 3, 30; up to n = 4, 40.
  const by = (...keys: unknown[]) => ({ orderBy: keys });
  const measures = (r: any) => ({
    x0: r.x.first(by("n")), x1: r.x.last(by("n")), x2: r.x.first(by("n")).where(r.n.ge(3)), x3: r.x.last(by("n")).where(r.n.le(4)),
    ka0: r.n.first(by("k", "n")), ka1: r.n.last(by("k", "n")),
    kf0: r.n.first(by({ by: "k", nulls: "first" }, "n")), kf1: r.n.last(by({ by: "k", nulls: "first" }, "n")),
    kd0: r.n.first(by({ by: "k", dir: "desc" }, { by: "n", dir: "desc" })), kd1: r.n.last(by({ by: "k", dir: "desc" }, { by: "n", dir: "desc" })),
    kdf0: r.n.first(by({ by: "k", dir: "desc", nulls: "first" }, { by: "n", dir: "desc" })), kdf1: r.n.last(by({ by: "k", dir: "desc", nulls: "first" }, { by: "n", dir: "desc" })),
    e0: r.n.first(by("e", "n")), e1: r.n.last(by("e", "n")),
    u0: r.n.first(by("u", "n")), u1: r.n.last(by("u", "n")),
    i0: r.n.first(by("i", "n")), i1: r.n.last(by("i", "n")),
    s0: r.n.first(by({ by: "s", dir: "desc" }, { by: "n", dir: "desc" })), s1: r.n.last(by({ by: "s", dir: "desc" }, { by: "n", dir: "desc" })),
    // NaN is a value, and the value of the first row that has one (S3).
    k0: r.k.first(by("n")), k1: r.k.last(by({ by: "n", dir: "desc" })),
  });
  const due = { x0: "20", x1: "60", x2: "30", x3: "40", ka0: "6", ka1: "1", kf0: "1", kf1: "3", kd0: "3", kd1: "1", kdf0: "1", kdf1: "6", e0: "3", e1: "4", u0: "1", u1: "5", i0: "6", i1: "2", s0: "4", s1: "2", k0: "nan", k1: "nan" };
  const none = Object.fromEntries(Object.keys(due).map((name) => [name, null]));
  for (const settings of REDUCTION_SETTINGS) {
    assert.deepEqual(db.run(table.groupBy("g").agg(measures as never), settings), [{ g: "a", ...due }], JSON.stringify(settings));
    // Over no rows a reduction of every row still makes its row, and every pick in it is NULL (S4).
    assert.deepEqual(db.run(table.filter((r: any) => r.n.gt(9)).agg(measures as never), settings), [none], `over no rows, ${JSON.stringify(settings)}`);
  }
  // A pick has the type of what it picks, and can be NULL (contracts: first and last).
  const compiled = table.agg((r: any) => ({ n: r.n.first(by("n")), u: r.u.last(by("n")), k: r.k.first(by("n")) })).sql();
  assert.deepEqual(db.typed(compiled.sql, wireParams(compiled)).types, { n: "Nullable(UInt8)", u: "Nullable(UUID)", k: "Nullable(Float64)" });
});

test("S1, S3, S4 [fixture]: ewm() computes row-count and time-decay exponentially weighted means, skipping NULLs, propagating NaN, and returning NULL when empty (decision 0058)", () => {
  const table = orderedTable();
  const ewm = (xs: readonly number[], ds: readonly number[], h: number): number => {
    const ws = ds.map((d) => 2 ** (-d / h));
    return xs.reduce((sum, x, i) => sum + x * ws[i]!, 0) / ws.reduce((sum, w) => sum + w, 0);
  };
  // The values by n are 20 (2), 30 (3), 40 (4), 60 (6). In rows, by n: 3, 2, 1 and 0 rows after; by n desc: 60, 40, 30, 20.
  // In time by ts and n: row 3 has no time, so 20 at 1:00, 40 at 2:30 and 60 at 3:00, 2 h, 30 min and nothing before the last.
  // NaN at n = 2 carries into every weighted sum it is in.
  const measures = (r: any) => ({
    r1: r.x.ewm({ halflife: { rows: 1 }, orderBy: "n" }),
    r2: r.x.ewm({ halflife: { rows: 2 }, orderBy: { by: "n", dir: "desc" } }),
    t1: r.x.ewm({ halflife: "1h", orderBy: ["ts", "n"] }),
    w: r.x.ewm({ halflife: { rows: 1 }, orderBy: "n" }).where(r.n.ge(3)),
    nan: r.k.ewm({ halflife: { rows: 1 }, orderBy: "n" }),
  });
  const due: Record<string, Due> = { r1: ewm([20, 30, 40, 60], [3, 2, 1, 0], 1), r2: ewm([60, 40, 30, 20], [3, 2, 1, 0], 2), t1: ewm([20, 40, 60], [2, 0.5, 0], 1), w: ewm([30, 40, 60], [2, 1, 0], 1), nan: "nan" };
  assert.equal(due["r1"], 48);
  for (const settings of REDUCTION_SETTINGS) {
    near(db.run(table.groupBy("g").agg(measures as never).select("r1", "r2", "t1", "w", "nan"), settings), [due], JSON.stringify(settings));
    near(db.run(table.filter((r: any) => r.n.gt(9)).agg(measures as never), settings), [{ r1: null, r2: null, t1: null, w: null, nan: null }], `over no rows, ${JSON.stringify(settings)}`);
  }
  const compiled = table.agg(measures as never).sql();
  assert.deepEqual(Object.values(db.typed(compiled.sql, wireParams(compiled)).types), Array(5).fill("Nullable(Float64)"));
});

/**
 * Four rows that `n` tells apart, with a key of every type that can go against the first key of an order (#210), each at the ends of
 * its range: the smallest in row 1 and the largest in row 2. Rows 3 and 4 stand either side of zero or of the epoch, where a key turned
 * over by the wrong function would cross: a Date32 and a DateTime64 before 1970, a decimal and an Int128 below zero, a UInt64 above
 * 2^63, the two zeros of a Float32, and an Enum16's negative numbers. `g` is one value, so the second key decides.
 */
const turnedTable = (() => {
  let made = false;
  const columns = { g: t.String, n: t.UInt8, b: t.Bool, d: t.Date, d32: t.Date32, dt: t.DateTime("UTC"), t64: t.DateTime64(3, "UTC"), dec: t.Decimal(9, 2), ip: t.IPv4, big: t.Int128, u64: t.UInt64, f32: t.Float32, e16: t.Enum("lo", "m", "z", "hi") };
  return () => {
    if (!made) {
      db.exec("CREATE TABLE market.turned (g String, n UInt8, b Bool, d Date, d32 Date32, dt DateTime('UTC'), t64 DateTime64(3, 'UTC'), dec Decimal(9, 2), ip IPv4, big Int128, u64 UInt64, f32 Float32, e16 Enum16('lo' = -32768, 'm' = -1, 'z' = 0, 'hi' = 32767)) ENGINE = Memory");
      db.exec(`INSERT INTO market.turned VALUES
        ('a', 1, false, '1970-01-01', '1900-01-01', '1970-01-01 00:00:00', '1900-01-01 00:00:00.000', -5.5, '0.0.0.0', -170141183460469231731687303715884105728, 0, -inf, 'lo'),
        ('a', 2, true, '2149-06-06', '2299-12-31', '2106-02-07 06:28:15', '2262-01-01 00:00:00.000', 9999999.99, '255.255.255.255', 170141183460469231731687303715884105727, 18446744073709551615, inf, 'hi'),
        ('a', 3, true, '2000-01-01', '1969-12-31', '2000-01-01 00:00:00', '1969-12-31 23:59:59.999', 0, '10.0.0.1', 0, 1, 0, 'z'),
        ('a', 4, false, '1999-12-31', '1970-01-01', '1999-12-31 23:59:59', '1970-01-01 00:00:00.000', -0.01, '9.255.255.255', -1, 9223372036854775808, -0., 'm')`);
      made = true;
    }
    return tableRef("market", "turned", columns).expect(law.unique("n"), { assume: true });
  };
})();

test("S1, S2, S5 [fixture]: first(), last(), and ewm() handle mixed asc/desc orderBy keys across all types, boundaries, NULLs, NaNs, and tie-breakers (#210)", () => {
  const by = (...keys: unknown[]) => ({ orderBy: keys });
  // Of the turned table, by hand: each key descending puts row 2 first and row 1 last, and over rows 3 and 4 it puts first the row
  // whose key is larger: 3 for the Date, the DateTime, the decimal, the address, the Int128 and the Enum, and 4 for the Date32,
  // the DateTime64 and the UInt64. The zeros of the Float32 tie, and the Bool ties over rows 2 and 3, so n decides: 3 first,
  // ascending. With the first key descending and the key ascending, the other way round, and n descending.
  const turned = turnedTable();
  const names = ["b", "d", "d32", "dt", "t64", "dec", "ip", "big", "u64", "f32", "e16"] as const;
  const keyed = (r: any) => Object.fromEntries(names.flatMap((c) => [
    [`${c}_f`, r.n.first(by("g", { by: c, dir: "desc" }, "n"))],
    [`${c}_l`, r.n.last(by("g", { by: c, dir: "desc" }, "n"))],
    [`${c}_w`, r.n.first(by("g", { by: c, dir: "desc" }, "n")).where(r.n.ge(3))],
    [`${c}_r`, r.n.first(by({ by: "g", dir: "desc" }, c, { by: "n", dir: "desc" }))],
    [`${c}_rw`, r.n.last(by({ by: "g", dir: "desc" }, c, { by: "n", dir: "desc" })).where(r.n.ge(3))],
  ]));
  const larger: Record<(typeof names)[number], string> = { b: "3", d: "3", d32: "4", dt: "3", t64: "4", dec: "3", ip: "3", big: "3", u64: "4", f32: "3", e16: "3" };
  const turnedDue = Object.fromEntries(names.flatMap((c) => [
    [`${c}_f`, "2"], [`${c}_l`, c === "b" ? "4" : "1"], [`${c}_w`, larger[c]],
    // Ascending, ties by n descending: the smallest first, which for the Bool is row 4 of rows 1 and 4, and the larger last, which
    // for the tied zeros is row 3.
    [`${c}_r`, c === "b" ? "4" : "1"], [`${c}_rw`, larger[c]],
  ]));
  // Of the ordered table (the rows above): s ascending, NULLs last, puts 'a' (3), 'b' (1, 6), 'c' (4), NULL (2, 5).
  //   k descending against it, NULLs last: within 'b', -inf (6) before NULL (1); within NULL, 0 (5) before NaN (2). NULLs first: 1, 6 and 2, 5.
  //   With s descending and k ascending against it: within 'b', -inf (6) before NULL (1); within NULL, 0 (5) before NaN (2). NULLs first: 1, 6 and 2, 5.
  //   e descending against g: a = 2 (1, 4), b = 1 (2, 5), c = -3 (3, 6). x descending, NULLs last: 60 (6) ... NULL (1, 5); NULLs first: 1 ... 20 (2).
  //   e ascending, then ts descending against it with NULLs first: 3, 6 | 5, 2 | 4, 1; NULLs last: 6, 3 | 5, 2 | 4, 1.
  //   g descending, ts ascending against it, n descending: rows 5 and 6 tie at 3:00, and n puts 6 first.
  const ordered = orderedTable();
  const measures = (r: any) => ({
    ks0: r.n.first(by("s", { by: "k", dir: "desc" }, "n")), ks1: r.n.last(by("s", { by: "k", dir: "desc" }, "n")),
    kb0: r.n.first(by("s", { by: "k", dir: "desc" }, "n")).where(r.s.eq("b")), kb1: r.n.first(by("s", { by: "k", dir: "desc", nulls: "first" }, "n")).where(r.s.eq("b")),
    kn0: r.n.first(by("s", { by: "k", dir: "desc" }, "n")).where(r.s.isNull()), kn1: r.n.first(by("s", { by: "k", dir: "desc", nulls: "first" }, "n")).where(r.s.isNull()),
    kd0: r.n.first(by({ by: "s", dir: "desc" }, "k", { by: "n", dir: "desc" })).where(r.s.eq("b")), kd1: r.n.first(by({ by: "s", dir: "desc" }, { by: "k", nulls: "first" }, { by: "n", dir: "desc" })).where(r.s.eq("b")),
    kd2: r.n.first(by({ by: "s", dir: "desc" }, "k", { by: "n", dir: "desc" })).where(r.s.isNull()), kd3: r.n.first(by({ by: "s", dir: "desc" }, { by: "k", nulls: "first" }, { by: "n", dir: "desc" })).where(r.s.isNull()),
    e0: r.n.first(by("g", { by: "e", dir: "desc" }, "n")), e1: r.n.last(by("g", { by: "e", dir: "desc" }, "n")),
    x0: r.n.first(by("g", { by: "x", dir: "desc" }, "n")), x1: r.n.last(by("g", { by: "x", dir: "desc" }, "n")),
    x2: r.n.first(by("g", { by: "x", dir: "desc", nulls: "first" }, "n")), x3: r.n.last(by("g", { by: "x", dir: "desc", nulls: "first" }, "n")),
    t0: r.n.first(by("e", { by: "ts", dir: "desc", nulls: "first" }, "n")), t1: r.n.first(by("e", { by: "ts", dir: "desc" }, "n")), t2: r.n.last(by("e", { by: "ts", dir: "desc" }, "n")),
    t3: r.n.first(by({ by: "g", dir: "desc" }, "ts", { by: "n", dir: "desc" })).where(r.n.ge(5)), t4: r.n.last(by({ by: "g", dir: "desc" }, "ts", { by: "n", dir: "desc" })).where(r.n.ge(5)),
  });
  const due = { ks0: "3", ks1: "2", kb0: "6", kb1: "1", kn0: "5", kn1: "2", kd0: "6", kd1: "1", kd2: "5", kd3: "2", e0: "1", e1: "6", x0: "6", x1: "5", x2: "1", x3: "2", t0: "3", t1: "6", t2: "1", t3: "6", t4: "5" };
  // An ewm whose order goes both ways is the ewm of that order: n descending after g, and n descending after a time.
  const ewm = (xs: readonly number[], ds: readonly number[], h: number): number => {
    const ws = ds.map((d) => 2 ** (-d / h));
    return xs.reduce((sum, x, i) => sum + x * ws[i]!, 0) / ws.reduce((sum, w) => sum + w, 0);
  };
  const smoothed = (r: any) => ({
    r2: r.x.ewm({ halflife: { rows: 2 }, orderBy: ["g", { by: "n", dir: "desc" }] }),
    t1: r.x.ewm({ halflife: "1h", orderBy: ["ts", { by: "n", dir: "desc" }] }),
  });
  for (const settings of REDUCTION_SETTINGS) {
    assert.deepEqual(db.run(turned.groupBy("g").agg(keyed as never), settings), [{ g: "a", ...turnedDue }], `turned, ${JSON.stringify(settings)}`);
    assert.deepEqual(db.run(ordered.groupBy("g").agg(measures as never), settings), [{ g: "a", ...due }], `ordered, ${JSON.stringify(settings)}`);
    near(db.run(ordered.groupBy("g").agg(smoothed as never).select("r2", "t1"), settings), [{ r2: ewm([60, 40, 30, 20], [3, 2, 1, 0], 2), t1: ewm([20, 40, 60], [2, 0.5, 0], 1) }], `ewm, ${JSON.stringify(settings)}`);
  }
});

test("S5, S18, S21 [fixture]: over() partitioned windows obey S5 float/NULL keys, joint vs perLeaf support, and pre/post-window filter staging (#253)", () => {
  db.exec("CREATE TABLE market.windowed (n UInt8, g Nullable(String), f Nullable(Float64), x Nullable(Float64), y Nullable(Float64)) ENGINE = Memory");
  db.exec("INSERT INTO market.windowed VALUES (1, 'a', 0, 1, 10), (2, 'a', -0., 2, NULL), (3, NULL, nan, 3, 30), (4, NULL, nan, NULL, 40), (5, 'b', 0, 5, 50)");
  const w = tableRef("market", "windowed", { n: t.UInt8, g: t.Nullable(t.String), f: t.Nullable(t.Float64), x: t.Nullable(t.Float64), y: t.Nullable(t.Float64) });
  // By hand. By g: 'a' is rows 1 and 2, NULL rows 3 and 4, 'b' row 5. By f: 0 and -0 are one value, rows 1, 2 and 5, and the two
  // NaNs one, rows 3 and 4. The ratio of sums over g: of 'a' over the rows where both x and y are, row 1, 1/10, and leaf by leaf
  // (1 + 2)/10; of NULL 3/30, and 3/(30 + 40); of 'b' 5/50.
  const measures = w
    .assign((r) => ({
      s_g: r.x.sum().over({ by: "g" }),
      s_f: r.x.sum().over({ by: "f" }),
      c: count().over(),
      m: r.x.max().over({ by: ["g", "f"] }),
      joint: r.x.sum().div(r.y.sum()).over({ by: "g" }),
      leaf: r.x.sum().div(r.y.sum()).over({ by: "g", support: "perLeaf" }),
    }))
    .select("n", "s_g", "s_f", "c", "m", "joint", "leaf")
    .sortBy("n");
  // A filter before the window restricts what it reads, and one after it what it gives: row 2 out, before and after.
  const before = w.filter((r) => r.n.ne(2)).assign((r) => ({ s: r.x.sum().over({ by: "g" }) })).select("n", "s").sortBy("n");
  const after = w.assign((r) => ({ s: r.x.sum().over({ by: "g" }) })).filter((r) => r.n.ne(2)).select("n", "s").sortBy("n");
  for (const settings of REDUCTION_SETTINGS) {
    const which = JSON.stringify(settings);
    near(db.run(measures, settings), [
      { n: 1, s_g: 3, s_f: 8, c: 5, m: 2, joint: 0.1, leaf: 0.3 },
      { n: 2, s_g: 3, s_f: 8, c: 5, m: 2, joint: 0.1, leaf: 0.3 },
      { n: 3, s_g: 3, s_f: 3, c: 5, m: 3, joint: 0.1, leaf: 3 / 70 },
      { n: 4, s_g: 3, s_f: 3, c: 5, m: 3, joint: 0.1, leaf: 3 / 70 },
      { n: 5, s_g: 5, s_f: 8, c: 5, m: 5, joint: 0.1, leaf: 0.1 },
    ], which);
    assert.deepEqual(db.run(before, settings).map((row) => row["s"]), ["1", "3", "3", "5"], which);
    assert.deepEqual(db.run(after, settings).map((row) => row["s"]), ["3", "3", "3", "5"], which);
  }
});

test("S1, S2, S21 [fixture]: cum() running windows follow S2 NULL/NaN ordering in both directions and joint vs perLeaf composite support (#254)", () => {
  db.exec("CREATE TABLE market.running (n UInt8, g String, k Nullable(Float64), x Nullable(Float64), y Nullable(Float64)) ENGINE = Memory");
  db.exec("INSERT INTO market.running VALUES (1, 'a', 3, 1, 10), (2, 'a', NULL, NULL, 20), (3, 'a', 1, 4, 40), (4, 'b', nan, 8, 80), (5, 'b', -1, 32, 320), (6, 'b', 2, 16, 160)");
  // n tells the rows apart, so an order that ends with it is total (S1); k tells them apart too, so n never decides.
  const w = tableRef("market", "running", { n: t.UInt8, g: t.String, k: t.Nullable(t.Float64), x: t.Nullable(t.Float64), y: t.Nullable(t.Float64) }).expect(law.unique("n"), { assume: true });
  const by = (dir: "asc" | "desc", nulls: "first" | "last") => [{ by: "k", dir, nulls }, "n"];
  // By hand. Ascending, NULLs last: 'a' is rows 3, 1, 2 and 'b' rows 5, 6, 4 (NaN after the values, before NULL). NULLs first:
  // 'a' 2, 3, 1 and 'b' 4, 5, 6. Descending over every row, NULLs last: 1, 6, 3, 5, then the NaN, 4, then the NULL, 2. Descending,
  // NULLs first: 'a' 2, 1, 3 and 'b' 4, 6, 5. The ratio of sums by g, ascending: 0.1 wherever x and y are both; leaf by leaf, row 2
  // adds 20 under y and nothing over it, 5/70.
  const running = w
    .assign((r) => ({
      s: r.x.sum().cum({ by: "g", orderBy: by("asc", "last") }),
      s_first: r.x.sum().cum({ by: "g", orderBy: by("asc", "first") }),
      d: r.x.sum().cum({ orderBy: by("desc", "last") }),
      c: count().cum({ by: "g", orderBy: by("desc", "first") }),
      joint: r.x.sum().div(r.y.sum()).cum({ by: "g", orderBy: by("asc", "last") }),
      leaf: r.x.sum().div(r.y.sum()).cum({ by: "g", orderBy: by("asc", "last"), support: "perLeaf" }),
    }))
    .select("n", "s", "s_first", "d", "c", "joint", "leaf")
    .sortBy("n");
  for (const settings of REDUCTION_SETTINGS) {
    near(db.run(running, settings), [
      { n: 1, s: 5, s_first: 5, d: 1, c: 2, joint: 0.1, leaf: 0.1 },
      { n: 2, s: 5, s_first: 0, d: 61, c: 1, joint: 0.1, leaf: 5 / 70 },
      { n: 3, s: 4, s_first: 4, d: 21, c: 3, joint: 0.1, leaf: 0.1 },
      { n: 4, s: 56, s_first: 8, d: 61, c: 1, joint: 0.1, leaf: 0.1 },
      { n: 5, s: 32, s_first: 40, d: 53, c: 3, joint: 0.1, leaf: 0.1 },
      { n: 6, s: 48, s_first: 56, d: 17, c: 2, joint: 0.1, leaf: 0.1 },
    ], JSON.stringify(settings));
  }
});

test("S1, S2, S4, S21 [fixture]: roll({ rows }) windows obey partition ordering, minPeriods on joint sample, and joint vs perLeaf support (#255)", () => {
  db.exec("CREATE TABLE market.rolling (n UInt8, g String, k Nullable(Float64), x Nullable(Float64), y Nullable(Float64)) ENGINE = Memory");
  db.exec("INSERT INTO market.rolling VALUES (1, 'a', 3, 1, 10), (2, 'a', NULL, NULL, 20), (3, 'a', 1, 4, 40), (4, 'b', nan, 8, 80), (5, 'b', -1, 32, 320), (6, 'b', 2, 16, 160)");
  const w = tableRef("market", "rolling", { n: t.UInt8, g: t.String, k: t.Nullable(t.Float64), x: t.Nullable(t.Float64), y: t.Nullable(t.Float64) }).expect(law.unique("n"), { assume: true });
  const by = (dir: "asc" | "desc") => [{ by: "k", dir }, "n"];
  // By hand. Ascending by g: 'a' is rows 3, 1, 2 and 'b' rows 5, 6, 4, the NaN after the values and the NULL last. Descending over
  // every row: 1, 6, 3, 5, 4, 2. Over two rows with minPeriods 2, a frame with one value of x is NULL: the first of each partition,
  // and row 2, beside row 1. Leaf by leaf the ratio still counts the joint sample: the frame of row 2 has one row where x and y
  // both are, so it is NULL, where the joint ratio over that frame is row 1's, 0.1.
  const rolling = w
    .assign((r) => ({
      s2: r.x.sum().roll({ rows: 2, by: "g", orderBy: by("asc") }),
      m2: r.x.sum().roll({ rows: 2, by: "g", orderBy: by("asc"), minPeriods: 2 }),
      r3: r.x.sum().roll({ rows: 3, orderBy: by("desc") }),
      c: r.x.count().roll({ rows: 2, by: "g", orderBy: by("asc") }),
      joint: r.x.sum().div(r.y.sum()).roll({ rows: 2, by: "g", orderBy: by("asc"), minPeriods: 1 }),
      leaf: r.x.sum().div(r.y.sum()).roll({ rows: 2, by: "g", orderBy: by("asc"), minPeriods: 2, support: "perLeaf" }),
    }))
    .select("n", "s2", "m2", "r3", "c", "joint", "leaf")
    .sortBy("n");
  for (const settings of REDUCTION_SETTINGS) {
    near(db.run(rolling, settings), [
      { n: 1, s2: 5, m2: 5, r3: 1, c: 2, joint: 0.1, leaf: 0.1 },
      { n: 2, s2: 1, m2: null, r3: 40, c: 1, joint: 0.1, leaf: null },
      { n: 3, s2: 4, m2: null, r3: 21, c: 1, joint: 0.1, leaf: null },
      { n: 4, s2: 24, m2: 24, r3: 44, c: 2, joint: 0.1, leaf: 0.1 },
      { n: 5, s2: 32, m2: null, r3: 52, c: 1, joint: 0.1, leaf: null },
      { n: 6, s2: 48, m2: 48, r3: 17, c: 2, joint: 0.1, leaf: 0.1 },
    ], JSON.stringify(settings));
  }
});

test("S1, S2, S5 [fixture]: rowNumber(), rank(), and denseRank() under over() obey S2 NULL/NaN ordering and treat -0 and 0 as tied (#256)", () => {
  db.exec("CREATE TABLE market.ranked (n UInt8, g String, x Nullable(Float64)) ENGINE = Memory");
  db.exec("INSERT INTO market.ranked VALUES (1, 'a', 1), (2, 'a', 1), (3, 'a', NULL), (4, 'a', nan), (5, 'a', nan), (6, 'a', -0.), (7, 'a', 0), (8, 'b', 2), (9, 'b', NULL), (10, 'b', 2)");
  const w = tableRef("market", "ranked", { n: t.UInt8, g: t.String, x: t.Nullable(t.Float64) }).expect(law.unique("n"), { assume: true });
  // By hand. In 'a', ascending with NULLs last: the zeros (6, 7), the ones (1, 2), the NaNs (4, 5), the NULL (3). In 'b': the twos
  // (8, 10), the NULL (9). Over every row, descending with NULLs first: the NULLs (3, 9), the NaNs (4, 5), the twos, the ones, the zeros.
  const ranked = w
    .assign(() => ({
      i: rowNumber({ orderBy: "n" }).over({ by: "g" }),
      r: rank({ orderBy: "x" }).over({ by: "g" }),
      d: denseRank({ orderBy: "x" }).over({ by: "g" }),
      rd: rank({ orderBy: [{ by: "x", dir: "desc", nulls: "first" }] }).over(),
      dd: denseRank({ orderBy: [{ by: "x", dir: "desc", nulls: "first" }] }).over(),
    }))
    .select("n", "i", "r", "d", "rd", "dd")
    .sortBy("n");
  for (const settings of REDUCTION_SETTINGS) {
    near(db.run(ranked, settings), [
      { n: 1, i: 1, r: 3, d: 2, rd: 7, dd: 4 },
      { n: 2, i: 2, r: 3, d: 2, rd: 7, dd: 4 },
      { n: 3, i: 3, r: 7, d: 4, rd: 1, dd: 1 },
      { n: 4, i: 4, r: 5, d: 3, rd: 3, dd: 2 },
      { n: 5, i: 5, r: 5, d: 3, rd: 3, dd: 2 },
      { n: 6, i: 6, r: 1, d: 1, rd: 9, dd: 5 },
      { n: 7, i: 7, r: 1, d: 1, rd: 9, dd: 5 },
      { n: 8, i: 1, r: 1, d: 1, rd: 5, dd: 3 },
      { n: 9, i: 2, r: 3, d: 2, rd: 1, dd: 1 },
      { n: 10, i: 3, r: 1, d: 1, rd: 5, dd: 3 },
    ], JSON.stringify(settings));
  }
});

test("S1, S5 [fixture]: post-groupBy float keys satisfy total-order requirements for first()/last() with S5 merging and S2 ordering (decision 0058)", () => {
  const floats = floatsTable();
  // Of x: NaN in three bit patterns (k 1 to 3, max 3), 0 and -0 (4, 5: max 5), 1 (6, 7: max 7). Of n: NaN (1, 3: 3), NULL (2, 7: 7), 0 and -0 (4, 5: 5), 1 (6).
  const of = (key: "x" | "n") => floats.groupBy(key).agg((r: any) => ({ m: r.k.max() }));
  const picks = (key: "x" | "n") => (r: any) => ({
    a0: r.m.first({ orderBy: key }), a1: r.m.last({ orderBy: key }),
    d0: r.m.first({ orderBy: { by: key, dir: "desc" } }), f0: r.m.first({ orderBy: { by: key, nulls: "first" } }),
  });
  for (const settings of REDUCTION_SETTINGS) {
    assert.deepEqual(db.run(of("x").agg(picks("x") as never), settings), [{ a0: "5", a1: "3", d0: "7", f0: "3" }], `x, ${JSON.stringify(settings)}`);
    assert.deepEqual(db.run(of("n").agg(picks("n") as never), settings), [{ a0: "5", a1: "7", d0: "6", f0: "7" }], `n, ${JSON.stringify(settings)}`);
  }
  // Proved by the algebra: the order rested on nothing assumed.
  assert.deepEqual(of("x").agg(picks("x") as never).ledger(), { laws: [], entries: [] });
});

// ---- A18: remaining expression lowerings, casts, and approximate reductions (#240) ----

test("S19 [fixture]: A18 string and byte built-ins operate by character vs byte and keep FixedString padding (#240)", () => {
  db.exec("CREATE TABLE market.a18_str (k UInt8, s String, ns Nullable(String), fs FixedString(4)) ENGINE = Memory");
  db.exec("INSERT INTO market.a18_str VALUES (1, 'café', 'été 日本', 'ab'), (2, 'a_b%c.d', NULL, 'xy\\0z')");
  const tbl = tableRef("market", "a18_str", { k: t.UInt8, s: t.String, ns: t.Nullable(t.String), fs: t.FixedString(4) });
  const q = tbl
    .select((r) => ({
      k: r.k,
      slen: r.s.str.len(),
      blen: r.s.bytes.len(),
      up: r.s.str.upper(),
      sl: r.s.str.slice(2, 3),
      bsl: r.s.bytes.slice(1, 3),
      ew: r.s.str.endsWith("é"),
      lk1: r.s.str.like("caf_"),
      lk2: r.s.str.like("caf__"),
      lk_esc: r.s.str.like("a\\_b\\%c.d"),
      nlen: r.ns.str.len(),
      nup: r.ns.str.upper(),
      fslen: r.fs.str.len(),
      fblen: r.fs.bytes.len(),
      fup: r.fs.str.upper(),
      few: r.fs.str.endsWith("\0\0"),
      fsl: r.fs.str.slice(1, 3),
      fbsl: r.fs.bytes.slice(1, 3),
    }))
    .sortBy("k");
  for (const settings of REDUCTION_SETTINGS) {
    assert.deepEqual(db.run(q, settings), [
      { k: "1", slen: "4", blen: "5", up: "CAFÉ", sl: "afé", bsl: "caf", ew: "true", lk1: "true", lk2: "false", lk_esc: "false", nlen: "6", nup: "ÉTÉ 日本", fslen: "4", fblen: "4", fup: "AB\0\0", few: "true", fsl: "ab\0", fbsl: "ab\0" },
      { k: "2", slen: "7", blen: "7", up: "A_B%C.D", sl: "_b%", bsl: "a_b", ew: "false", lk1: "false", lk2: "false", lk_esc: "true", nlen: null, nup: null, fslen: "4", fblen: "4", fup: "XY\0Z", few: "false", fsl: "xy\0", fbsl: "xy\0" },
    ], JSON.stringify(settings));
  }
});

test("S27 [fixture]: A18 array built-ins (incl. lambdas with outer captures and column named v0) and map at()/keys() (#240)", () => {
  db.exec("CREATE TABLE market.a18_comp (k UInt8, v0 Int32, a Array(Int32), na Array(Nullable(Int32)), fa Array(Float64), m Map(String, Int32), nm Map(String, Nullable(String))) ENGINE = Memory");
  db.exec("INSERT INTO market.a18_comp VALUES (1, 10, [1, 2, 3], [1, NULL, 5], [1.0, -0.0, nan], map('a', 7, 'b', 9), map('x', 'hi', 'y', NULL)), (2, 20, [], [], [], map(), map())");
  const tbl = tableRef("market", "a18_comp", {
    k: t.UInt8,
    v0: t.Int32,
    a: t.Array(t.Int32),
    na: t.Array(t.Nullable(t.Int32)),
    fa: t.Array(t.Float64),
    m: t.Map(t.String, t.Int32),
    nm: t.Map(t.String, t.Nullable(t.String)),
  });
  const q = tbl
    .select((r) => ({
      k: r.k,
      alen: r.a.arr.len(),
      a1: r.a.arr.at(1),
      alast: r.a.arr.at(-1),
      a0: r.a.arr.at(0),
      aoob: r.a.arr.at(9),
      has2: r.a.arr.contains(2),
      has9: r.a.arr.contains(9),
      hasZero: r.fa.arr.contains(0.0),
      mapped: r.a.arr.map((x) => x.add(r.v0)),
      filtered: r.na.arr.filter((x) => x.gt(2)),
      mhit: r.m.at("a"),
      mmiss: r.m.at("missing"),
      nmhit: r.nm.at("x"),
      nmnull: r.nm.at("y"),
      nmmiss: r.nm.at("z"),
      mks: r.m.keys(),
    }))
    .sortBy("k");
  for (const settings of REDUCTION_SETTINGS) {
    assert.deepEqual(db.run(q, settings), [
      { k: "1", alen: "3", a1: "1", alast: "3", a0: null, aoob: null, has2: "true", has9: "false", hasZero: "true", mapped: "[11,12,13]", filtered: "[5]", mhit: "7", mmiss: null, nmhit: "hi", nmnull: null, nmmiss: null, mks: "['a','b']" },
      { k: "2", alen: "0", a1: null, alast: null, a0: null, aoob: null, has2: "false", has9: "false", hasZero: "false", mapped: "[]", filtered: "[]", mhit: null, mmiss: null, nmhit: null, nmnull: null, nmmiss: null, mks: "[]" },
    ], JSON.stringify(settings));
  }
});

test("A18 [fixture]: when(), fillNull(), isNaN(), nanToNull(), and Frame.nanToNull() preserve exact nullability and NaN/NULL rules (#240)", () => {
  db.exec("CREATE TABLE market.a18_cond (k UInt8, n Nullable(Int32), f Float64, nf Nullable(Float64)) ENGINE = Memory");
  db.exec("INSERT INTO market.a18_cond VALUES (1, 10, 1.5, nan), (2, NULL, nan, -0.0), (3, 0, inf, NULL)");
  const tbl = tableRef("market", "a18_cond", { k: t.UInt8, n: t.Nullable(t.Int32), f: t.Float64, nf: t.Nullable(t.Float64) });
  const q = tbl
    .select((r) => ({
      k: r.k,
      filled: r.n.fillNull(-1),
      w1: when([[r.n.gt(5), lit("big", t.String)], [r.n.eq(0), lit("zero", t.String)]], lit("else", t.String)),
      w2: when([[r.n.gt(5), lit("big", t.String)]]),
      // Nullable first branch + non-null otherwise must NOT drop otherwise (regression test for expr.ts when()).
      w3: when([[r.k.eq(1), r.n]], lit(99, t.Int32)),
      fnan: r.f.isNaN(),
      nfnan: r.nf.isNaN(),
      fc: r.f.nanToNull(),
      nfc: r.nf.nanToNull(),
    }))
    .sortBy("k");
  const compiled = q.sql();
  const described = db.typed(compiled.sql, wireParams(compiled));
  assert.equal(described.types["filled"], "Int32", "fillNull with non-null fill returns non-nullable Int32");
  for (const settings of REDUCTION_SETTINGS) {
    assert.deepEqual(db.run(q, settings), [
      { k: "1", filled: "10", w1: "big", w2: "big", w3: "10", fnan: "false", nfnan: "true", fc: "1.5", nfc: null },
      { k: "2", filled: "-1", w1: "else", w2: null, w3: "99", fnan: "true", nfnan: "false", fc: null, nfc: "-0" },
      { k: "3", filled: "0", w1: "zero", w2: null, w3: "99", fnan: "false", nfnan: null, fc: "inf", nfc: null },
    ], JSON.stringify(settings));
  }
  assert.deepEqual(db.run(tbl.nanToNull().sortBy("k")), [
    { k: "1", n: "10", f: "1.5", nf: null },
    { k: "2", n: null, f: null, nf: "-0" },
    { k: "3", n: "0", f: "inf", nf: null },
  ]);

  // Decision 0118 (#356): bare JS literal outcomes (string, boolean, number, bigint, and mixed Expr+literal)
  const bareQ = tbl
    .select((r) => ({
      k: r.k,
      ws: when([[r.n.gt(5), "big"], [r.n.eq(0), "zero"]], "else"),
      wb: when([[r.n.gt(5), true]], false),
      wf: when([[r.n.gt(5), 1.5]], 0),
      wi: when([[r.n.gt(5), 10n]], 0n),
      wm: when([[r.k.eq(1), r.n]], 99),
      wmFirstLit: when([[r.k.eq(2), 99]], r.n),
    }))
    .sortBy("k");
  const bareCompiled = bareQ.sql();
  const bareDesc = db.typed(bareCompiled.sql, wireParams(bareCompiled));
  assert.equal(
    serverAtLeast(26, 12) ? bareDesc.types["ws"]?.replace(/^LowCardinality\((.*)\)$/, "$1") : bareDesc.types["ws"],
    "String",
  );
  assert.equal(bareDesc.types["wb"], "Bool");
  assert.equal(bareDesc.types["wf"], "Float64");
  assert.equal(bareDesc.types["wi"], "Int64");
  assert.deepEqual(db.run(bareQ), [
    { k: "1", ws: "big", wb: "true", wf: "1.5", wi: "10", wm: "10", wmFirstLit: "10" },
    { k: "2", ws: "else", wb: "false", wf: "0", wi: "0", wm: "99", wmFirstLit: "99" },
    { k: "3", ws: "zero", wb: "false", wf: "0", wi: "0", wm: "99", wmFirstLit: "0" },
  ]);
});

test("A18 [fixture]: casts beyond widening (Float32, narrowing ints, string->number, Date->Date32) fail loudly out of range and reject silent-clamp casts with E-CAPABILITY (#240)", () => {
  db.exec("CREATE TABLE market.a18_cast (k UInt8, i Int32, ni Nullable(Int32), f Float64, s String, ns Nullable(String), d Decimal(9, 2), dt Date, dt32 Date32) ENGINE = Memory");
  db.exec("INSERT INTO market.a18_cast VALUES (1, 100, 127, 1.5, '42', '3.5', 12.75, '2026-01-01', '1969-12-31'), (2, 200, NULL, 1e300, 'abc', 'aa', -3.25, '1970-01-01', '2026-01-01')");
  const tbl = tableRef("market", "a18_cast", { k: t.UInt8, i: t.Int32, ni: t.Nullable(t.Int32), f: t.Float64, s: t.String, ns: t.Nullable(t.String), d: t.Decimal(9, 2), dt: t.Date, dt32: t.Date32 });
  const ok = tbl
    .filter((r) => r.k.eq(1))
    .select((r) => ({
      i8: r.i.cast(t.Int8),
      ni8: r.ni.cast(t.Int8),
      f32: r.f.cast(t.Float32),
      si: r.s.cast(t.Int32),
      sf: r.s.cast(t.Float64),
      nsf: r.ns.cast(t.Float64),
      sd: r.s.cast(t.Decimal(9, 2)),
      di: r.d.cast(t.Int32),
      dstr: r.d.cast(t.String),
      d32: r.dt.cast(t.Date32),
      b: r.i.cast(t.Bool),
    }));
  for (const keep of both) {
    assert.deepEqual(db.run(ok, { cast_keep_nullable: keep }), [
      { i8: "100", ni8: "127", f32: "1.5", si: "42", sf: "42", nsf: "3.5", sd: "42", di: "12", dstr: "12.75", d32: "2026-01-01", b: "true" },
    ], `cast_keep_nullable=${keep}`);
  }
  // Float64 -> Float32 overflows to +inf; NULL stays NULL under Nullable cast.
  const row2 = tbl.filter((r) => r.k.eq(2)).select((r) => ({ ni8: r.ni.cast(t.Int8), f32: r.f.cast(t.Float32) }));
  assert.deepEqual(db.run(row2), [{ ni8: null, f32: "inf" }]);
  // Past range or unparseable fails loudly on ClickHouse instead of silently wrapping or returning NULL.
  assert.throws(() => db.run(tbl.filter((r) => r.k.eq(2)).select((r) => ({ bad: r.i.cast(t.Int8) }))), /Code: 70\b/);
  assert.throws(() => db.run(tbl.filter((r) => r.k.eq(1)).select((r) => ({ bad: r.f.cast(t.Int32) }))), /Code: 70\b/);
  assert.throws(() => db.run(tbl.filter((r) => r.k.eq(2)).select((r) => ({ bad: r.s.cast(t.Int32) }))), /Code: 6\b/);
  assert.throws(() => db.run(tbl.filter((r) => r.k.eq(2)).select((r) => ({ bad: r.s.cast(t.Float64) }))), /Code: (?:6|72)\b/);
  assert.throws(() => db.run(tbl.filter((r) => r.k.eq(2)).select((r) => ({ bad: r.ns.cast(t.Float64) }))), /Code: (?:6|72)\b/);
  assert.throws(() => db.run(tbl.filter((r) => r.k.eq(2)).select((r) => ({ bad: r.ns.cast(t.Int32) }))), /Code: 6\b/);
  assert.throws(() => db.run(tbl.filter((r) => r.k.eq(2)).select((r) => ({ bad: r.ns.cast(t.Decimal(9, 2)) }))), /Code: 6\b/);
  assert.throws(() => db.run(tbl.filter((r) => r.k.eq(2)).select((r) => ({ bad: r.s.cast(t.Nullable(t.Float64)) }))), /Code: (?:6|72)\b/);
  // Under-NULL garbage (e.g. out-of-range Int32 stored under a NULL bit) must stay NULL on narrowing cast, even on 26.8.
  db.exec("INSERT INTO market.a18_cast SELECT 3, 200, nullIf(toInt32(200), 200), 1.0, '1', nullIf('aa', 'aa'), 1.00, '2026-01-01', '2026-01-01'");
  assert.deepEqual(
    db.run(tbl.filter((r) => r.k.eq(3)).select((r) => ({ ni8: r.ni.cast(t.Int8), nsf: r.ns.cast(t.Float64) }))),
    [{ ni8: null, nsf: null }],
  );
  // Silent-clamping/wrapping casts stay refused by name with their reason.
  assert.throws(() => tbl.select((r) => ({ bad: r.dt32.cast(t.Date) })).sql(), /E-CAPABILITY: Compiling a cast to Date from Date32.*silently wraps/s);
  assert.throws(() => tbl.select((r) => ({ bad: r.s.cast(t.Date) })).sql(), /E-CAPABILITY: Compiling a cast to Date from String.*silently clamps/s);
});

test("S11 [fixture]: nunique({ approx }) and quantile({ approx }) agree within error bounds on 100k rows and populate ResultMeta.approximate (#240)", async () => {
  db.exec("CREATE TABLE market.a18_approx (n UInt32, d Decimal(18, 2), w Int128) ENGINE = Memory");
  db.exec("INSERT INTO market.a18_approx SELECT number, toDecimal64(number, 2), toInt128(number) FROM numbers(100000)");
  const tbl = tableRef("market", "a18_approx", { n: t.UInt32, d: t.Decimal(18, 2), w: t.Int128 });
  const q = tbl.agg((r) => ({
    exact_u: r.n.nunique(),
    approx_u: r.n.nunique({ approx: true }),
    approx_p50: r.n.quantile(0.5, { approx: true }),
    approx_p95: r.n.quantile(0.95, { approx: true }),
    approx_dec: r.d.median({ approx: true }),
    approx_wide: r.w.quantile(0.5, { approx: true }),
  }));
  const row = db.run(q)[0]!;
  assert.equal(row["exact_u"], "100000");
  const u = Number(row["approx_u"]);
  assert.ok(Math.abs(u - 100_000) / 100_000 < 0.03, `approx nunique ${u} should be within 3% of 100000`);
  const p50 = Number(row["approx_p50"]);
  assert.ok(Math.abs(p50 - 50_000) / 50_000 < 0.03, `approx p50 ${p50} should be within 3% of 50000`);
  const p95 = Number(row["approx_p95"]);
  assert.ok(Math.abs(p95 - 95_000) / 95_000 < 0.03, `approx p95 ${p95} should be within 3% of 95000`);
  const dec = Number(row["approx_dec"]);
  assert.ok(Math.abs(dec - 50_000) / 50_000 < 0.03, `approx decimal median ${dec} should be within 3% of 50000`);
  const wideQ = Number(row["approx_wide"]);
  assert.ok(Math.abs(wideQ - 50_000) / 50_000 < 0.03, `approx Int128 quantile ${wideQ} should be within 3% of 50000`);
  // Empty set: nunique = 0, quantile = NULL.
  const emptyRow = db.run(tbl.filter((r) => r.n.gt(200_000)).agg((r) => ({ u: r.n.nunique({ approx: true }), q: r.n.quantile(0.5, { approx: true }) })))[0]!;
  assert.deepEqual(emptyRow, { u: "0", q: null });
  // ResultMeta.approximate via connect().attach().collect().
  const snap = snapshotOf([table("market", "a18_approx", [["n", "UInt32"], ["d", "Decimal(18, 2)"], ["w", "Int128"]])]);
  const conn = await connect({ url: "http://engine.invalid", transport: db.transport(), snapshot: snap });
  try {
    const res = await conn.attach(q).collect();
    assert.deepEqual(res.meta.approximate, ["approx_u", "approx_p50", "approx_p95", "approx_dec", "approx_wide"]);
  } finally {
    await conn.disconnect();
  }
});

const SESSION_ZONES = ["UTC", "America/New_York", "Asia/Kolkata", "Pacific/Auckland"] as const;

test("S15 [fixture]: dt.year..dt.second read dates and times in their zone or an explicit tz, never session_timezone (#239)", () => {
  db.exec(
    "CREATE TABLE market.t5_parts (k UInt8, d Date, d32 Date32, nd Nullable(Date), ts_utc DateTime('UTC'), ts_ny DateTime('America/New_York'), ts_plain DateTime, ts64_utc DateTime64(3, 'UTC'), ts64_ist DateTime64(3, 'Asia/Kolkata'), ts64_plain DateTime64(3), nts64 Nullable(DateTime64(3, 'UTC'))) ENGINE = Memory",
  );
  db.exec(`INSERT INTO market.t5_parts VALUES
    (1, '2024-02-29', '1969-12-31', '2026-01-01', CAST('2026-01-01 02:15:45' AS DateTime('UTC')), toTimeZone(CAST('2026-01-01 02:15:45' AS DateTime('UTC')), 'America/New_York'), toDateTime(1767233745), CAST('1969-12-31 23:45:59.750' AS DateTime64(3, 'UTC')), toTimeZone(CAST('2026-01-01 02:15:45.123' AS DateTime64(3, 'UTC')), 'Asia/Kolkata'), toDateTime64(toDecimal128(1767233745500, 3) / toDecimal128(1000, 0), 3), NULL),
    (2, '2026-07-04', '1900-01-01', NULL, CAST('2026-07-01 04:05:09' AS DateTime('UTC')), toTimeZone(CAST('2026-07-01 04:05:09' AS DateTime('UTC')), 'America/New_York'), toDateTime(1782878709), CAST('2026-03-08 07:30:00.000' AS DateTime64(3, 'UTC')), toTimeZone(CAST('2026-01-01 18:40:05.000' AS DateTime64(3, 'UTC')), 'Asia/Kolkata'), toDateTime64(0, 3), CAST('2026-01-01 02:15:45.000' AS DateTime64(3, 'UTC')))`);
  const tbl = tableRef("market", "t5_parts", {
    k: t.UInt8,
    d: t.Date,
    d32: t.Date32,
    nd: t.Nullable(t.Date),
    ts_utc: t.DateTime("UTC"),
    ts_ny: t.DateTime("America/New_York"),
    ts_plain: t.DateTime(),
    ts64_utc: t.DateTime64(3, "UTC"),
    ts64_ist: t.DateTime64(3, "Asia/Kolkata"),
    ts64_plain: t.DateTime64(3),
    nts64: t.Nullable(t.DateTime64(3, "UTC")),
  });
  const q = tbl
    .select((r) => ({
      k: r.k,
      dy: r.d.dt.year(),
      dm: r.d.dt.month(),
      dd: r.d.dt.day(),
      d32y: r.d32.dt.year(),
      d32m: r.d32.dt.month(),
      d32d: r.d32.dt.day(),
      ndy: r.nd.dt.year(),
      // Column zone vs explicit override zone.
      ny_y: r.ts_ny.dt.year(),
      ny_h: r.ts_ny.dt.hour(),
      ny_as_utc_h: r.ts_ny.dt.hour({ tz: "UTC" }),
      utc_as_ny_y: r.ts_utc.dt.year({ tz: "America/New_York" }),
      utc_as_ny_h: r.ts_utc.dt.hour({ tz: "America/New_York" }),
      // Unzoned time: explicit tz for hour, UTC default for minute/second (never session_timezone).
      plain_h: r.ts_plain.dt.hour({ tz: "UTC" }),
      plain_mi: r.ts_plain.dt.minute(),
      plain_s: r.ts_plain.dt.second(),
      // Pre-1970 DateTime64 and half-hour zone (Asia/Kolkata +05:30 shifts minutes!).
      t64_y: r.ts64_utc.dt.year(),
      t64_h_ny: r.ts64_utc.dt.hour({ tz: "America/New_York" }),
      ist_d: r.ts64_ist.dt.day(),
      ist_h: r.ts64_ist.dt.hour(),
      ist_mi: r.ts64_ist.dt.minute(),
      ist_s: r.ts64_ist.dt.second(),
      p64_mi: r.ts64_plain.dt.minute(),
      nh: r.nts64.dt.hour(),
    }))
    .sortBy("k");
  const compiled = q.sql();
  const described = db.typed(compiled.sql, wireParams(compiled));
  assert.equal(described.types["dy"], "UInt16");
  assert.equal(described.types["dm"], "UInt8");
  assert.equal(described.types["ndy"], "Nullable(UInt16)");
  assert.equal(described.types["nh"], "Nullable(UInt8)");
  const expected = [
    {
      k: "1",
      dy: "2024", dm: "2", dd: "29",
      d32y: "1969", d32m: "12", d32d: "31",
      ndy: "2026",
      ny_y: "2025", ny_h: "21", ny_as_utc_h: "2",
      utc_as_ny_y: "2025", utc_as_ny_h: "21",
      plain_h: "2", plain_mi: "15", plain_s: "45",
      t64_y: "1969", t64_h_ny: "18",
      ist_d: "1", ist_h: "7", ist_mi: "45", ist_s: "45",
      p64_mi: "15",
      nh: null,
    },
    {
      k: "2",
      dy: "2026", dm: "7", dd: "4",
      d32y: "1900", d32m: "1", d32d: "1",
      ndy: null,
      ny_y: "2026", ny_h: "0", ny_as_utc_h: "4",
      utc_as_ny_y: "2026", utc_as_ny_h: "0",
      plain_h: "4", plain_mi: "5", plain_s: "9",
      t64_y: "2026", t64_h_ny: "3",
      ist_d: "2", ist_h: "0", ist_mi: "10", ist_s: "5",
      p64_mi: "0",
      nh: "2",
    },
  ];
  for (const session_timezone of SESSION_ZONES) {
    assert.deepEqual(db.run(q, { session_timezone }), expected, `session_timezone=${session_timezone}`);
  }
});

test("S15 [fixture]: dt.floor follows S16 epoch origin, calendar steps, DST, pre-1970, and keeps receiver type under every session_timezone (#239)", () => {
  db.exec(
    "CREATE TABLE market.t5_floor (k UInt8, ts DateTime('UTC'), ts64 DateTime64(3, 'UTC'), ts9 DateTime64(9, 'UTC'), ts_ny DateTime64(3, 'America/New_York'), ts_plain DateTime64(3), nts Nullable(DateTime64(3, 'UTC'))) ENGINE = Memory",
  );
  db.exec(`INSERT INTO market.t5_floor VALUES
    (1, CAST('2026-01-01 00:15:30' AS DateTime('UTC')), CAST('1969-12-31 23:59:59.250' AS DateTime64(3, 'UTC')), CAST('1969-12-31 23:59:59.999999950' AS DateTime64(9, 'UTC')), toTimeZone(CAST('2026-03-08 08:30:00.123' AS DateTime64(3, 'UTC')), 'America/New_York'), toDateTime64(toDecimal128(1767226500000, 3) / toDecimal128(1000, 0), 3), NULL),
    (2, CAST('2026-01-07 23:59:59' AS DateTime('UTC')), CAST('2026-01-01 00:15:30.750' AS DateTime64(3, 'UTC')), CAST('2026-01-01 02:34:56.123456789' AS DateTime64(9, 'UTC')), toTimeZone(CAST('2026-03-09 08:30:00.123' AS DateTime64(3, 'UTC')), 'America/New_York'), toDateTime64(toDecimal128(1767247200000, 3) / toDecimal128(1000, 0), 3), CAST('1969-12-01 02:30:00.500' AS DateTime64(3, 'UTC'))),
    (3, CAST('2026-11-01 05:30:00' AS DateTime('UTC')), CAST('2026-11-01 06:30:00.500' AS DateTime64(3, 'UTC')), CAST('2018-11-04 06:00:00.000000000' AS DateTime64(9, 'UTC')), toTimeZone(CAST('2026-11-01 05:30:00.000' AS DateTime64(3, 'UTC')), 'America/New_York'), toDateTime64(0, 3), CAST('2026-05-15 00:00:00.000' AS DateTime64(3, 'UTC')))`);
  const tbl = tableRef("market", "t5_floor", {
    k: t.UInt8,
    ts: t.DateTime("UTC"),
    ts64: t.DateTime64(3, "UTC"),
    ts9: t.DateTime64(9, "UTC"),
    ts_ny: t.DateTime64(3, "America/New_York"),
    ts_plain: t.DateTime64(3),
    nts: t.Nullable(t.DateTime64(3, "UTC")),
  });
  const q = tbl
    .select((r) => ({
      k: r.k,
      // Sub-tick dividing step on DateTime is exact identity.
      dt_sub: r.ts.dt.floor("500ms"),
      dt_1w: r.ts.dt.floor("1w"),
      // Sub-second, pre-1970, half-hour zone (Kolkata +05:30), 1w (Thursday epoch), calendar months/quarters/years.
      f_500ms: r.ts64.dt.floor("500ms"),
      f_1h_ist: r.ts64.dt.floor("1h", { tz: "Asia/Kolkata" }),
      f_1w: r.ts64.dt.floor("1w"),
      f_100ns: r.ts9.dt.floor("100ns"),
      // Missing midnight in Sao Paulo (2018-11-04 springs 00:00 -> 01:00 = 03:00 UTC).
      f_sp_1d: r.ts9.dt.floor("1d", { tz: "America/Sao_Paulo" }),
      // DST spring-forward and fall-back in America/New_York.
      ny_1d: r.ts_ny.dt.floor("1d"),
      ny_1h: r.ts_ny.dt.floor("1h"),
      // Unzoned DateTime64(3) floored in America/New_York: verify exact UTC hour after floor.
      plain_ny_day_utc_h: r.ts_plain.dt.floor("1d", { tz: "America/New_York" }).dt.hour({ tz: "UTC" }),
      // Nullable pre-1970 calendar floors.
      n_1mo_ny: r.nts.dt.floor("1mo", { tz: "America/New_York" }),
      n_1q: r.nts.dt.floor("1q"),
      n_1y: r.nts.dt.floor("1y"),
    }))
    .sortBy("k");
  const compiled = q.sql();
  const described = db.typed(compiled.sql, wireParams(compiled));
  assert.equal(described.types["dt_sub"], "DateTime('UTC')");
  assert.equal(described.types["dt_1w"], "DateTime('UTC')");
  assert.equal(described.types["f_500ms"], "DateTime64(3, 'UTC')");
  assert.equal(described.types["f_1h_ist"], "DateTime64(3, 'UTC')");
  assert.equal(described.types["f_100ns"], "DateTime64(9, 'UTC')");
  assert.equal(described.types["ny_1d"], "DateTime64(3, 'America/New_York')");
  assert.equal(described.types["n_1mo_ny"], "Nullable(DateTime64(3, 'UTC'))");
  // Verify unzoned DateTime64(3) stays unzoned DateTime64(3).
  const plainFloor = tbl.select((r) => ({ f: r.ts_plain.dt.floor("1d", { tz: "America/New_York" }) })).sql();
  assert.equal(db.typed(plainFloor.sql, wireParams(plainFloor)).types["f"], "DateTime64(3)");
  const expected = [
    {
      k: "1",
      dt_sub: "2026-01-01 00:15:30",
      dt_1w: "2026-01-01 00:00:00",
      f_500ms: "1969-12-31 23:59:59.000",
      f_1h_ist: "1969-12-31 23:30:00.000",
      f_1w: "1969-12-25 00:00:00.000",
      f_100ns: "1969-12-31 23:59:59.999999900",
      f_sp_1d: "1969-12-31 03:00:00.000000000",
      ny_1d: "2026-03-08 00:00:00.000",
      ny_1h: "2026-03-08 04:00:00.000",
      plain_ny_day_utc_h: "5",
      n_1mo_ny: null,
      n_1q: null,
      n_1y: null,
    },
    {
      k: "2",
      dt_sub: "2026-01-07 23:59:59",
      dt_1w: "2026-01-01 00:00:00",
      f_500ms: "2026-01-01 00:15:30.500",
      f_1h_ist: "2025-12-31 23:30:00.000",
      f_1w: "2026-01-01 00:00:00.000",
      f_100ns: "2026-01-01 02:34:56.123456700",
      f_sp_1d: "2025-12-31 03:00:00.000000000",
      ny_1d: "2026-03-09 00:00:00.000",
      ny_1h: "2026-03-09 04:00:00.000",
      plain_ny_day_utc_h: "5",
      n_1mo_ny: "1969-11-01 05:00:00.000",
      n_1q: "1969-10-01 00:00:00.000",
      n_1y: "1969-01-01 00:00:00.000",
    },
    {
      k: "3",
      dt_sub: "2026-11-01 05:30:00",
      dt_1w: "2026-10-29 00:00:00",
      f_500ms: "2026-11-01 06:30:00.500",
      f_1h_ist: "2026-11-01 06:30:00.000",
      f_1w: "2026-10-29 00:00:00.000",
      f_100ns: "2018-11-04 06:00:00.000000000",
      f_sp_1d: "2018-11-04 03:00:00.000000000",
      ny_1d: "2026-11-01 00:00:00.000",
      ny_1h: "2026-11-01 01:00:00.000",
      plain_ny_day_utc_h: "5",
      n_1mo_ny: "2026-05-01 04:00:00.000",
      n_1q: "2026-04-01 00:00:00.000",
      n_1y: "2026-01-01 00:00:00.000",
    },
  ];
  for (const session_timezone of SESSION_ZONES) {
    assert.deepEqual(db.run(q, { session_timezone }), expected, `session_timezone=${session_timezone}`);
  }
});

test("S15 [fixture]: plus and minus shift dates and times with precision promotion and zone calendar arithmetic under every session_timezone (#239)", () => {
  db.exec(
    "CREATE TABLE market.t5_shift (k UInt8, d Date, d32 Date32, nd Nullable(Date), ts DateTime('UTC'), ts_ny DateTime('America/New_York'), ts_plain DateTime, ts64 DateTime64(3, 'UTC'), ts6 DateTime64(6, 'UTC'), ts64_ny DateTime64(3, 'America/New_York'), nts Nullable(DateTime64(3, 'UTC'))) ENGINE = Memory",
  );
  db.exec(`INSERT INTO market.t5_shift VALUES
    (1, '2024-01-31', '1970-01-01', '2024-02-29', CAST('1970-01-01 00:00:00' AS DateTime('UTC')), toTimeZone(CAST('2026-03-08 06:30:00' AS DateTime('UTC')), 'America/New_York'), toDateTime(7200), CAST('2026-01-01 00:00:00.123' AS DateTime64(3, 'UTC')), CAST('2026-01-01 00:00:00.123456' AS DateTime64(6, 'UTC')), toTimeZone(CAST('2026-02-15 17:00:00.456' AS DateTime64(3, 'UTC')), 'America/New_York'), NULL),
    (2, '2025-01-31', '1969-12-30', NULL, CAST('2026-01-01 00:00:00' AS DateTime('UTC')), toTimeZone(CAST('2026-02-15 17:00:00' AS DateTime('UTC')), 'America/New_York'), toDateTime(3600), CAST('1969-12-31 23:59:59.500' AS DateTime64(3, 'UTC')), CAST('2026-01-01 00:00:00.000000' AS DateTime64(6, 'UTC')), toTimeZone(CAST('1969-11-30 17:00:00.456' AS DateTime64(3, 'UTC')), 'America/New_York'), CAST('2026-01-01 00:00:00.000' AS DateTime64(3, 'UTC')))`);
  const tbl = tableRef("market", "t5_shift", {
    k: t.UInt8,
    d: t.Date,
    d32: t.Date32,
    nd: t.Nullable(t.Date),
    ts: t.DateTime("UTC"),
    ts_ny: t.DateTime("America/New_York"),
    ts_plain: t.DateTime(),
    ts64: t.DateTime64(3, "UTC"),
    ts6: t.DateTime64(6, "UTC"),
    ts64_ny: t.DateTime64(3, "America/New_York"),
    nts: t.Nullable(t.DateTime64(3, "UTC")),
  });
  const q = tbl
    .select((r) => ({
      k: r.k,
      d_1mo: r.d.plus("1mo"),
      d_3d: r.d.minus("3d"),
      d32_q: r.d32.minus("1q"),
      nd_1y: r.nd.plus("1y"),
      ts_1h: r.ts.plus("1h"),
      ts_5ms: r.ts.minus("5ms"),
      ts_1500ms: r.ts.plus("1.5s"),
      ny_1h: r.ts_ny.plus("1h"),
      ny_1mo: r.ts_ny.plus("1mo"),
      t64_1ns: r.ts64.plus("1ns"),
      t6_5ms: r.ts6.plus("5ms"),
      t64_ny_3mo: r.ts64_ny.plus("3mo"),
      nts_1d: r.nts.plus("1d"),
    }))
    .sortBy("k");
  const compiled = q.sql();
  const described = db.typed(compiled.sql, wireParams(compiled));
  assert.equal(described.types["d_1mo"], "Date");
  assert.equal(described.types["d32_q"], "Date32");
  assert.equal(described.types["nd_1y"], "Nullable(Date)");
  assert.equal(described.types["ts_1h"], "DateTime('UTC')");
  assert.equal(described.types["ts_5ms"], "DateTime64(3, 'UTC')");
  assert.equal(described.types["ts_1500ms"], "DateTime64(1, 'UTC')");
  assert.equal(described.types["t64_1ns"], "DateTime64(9, 'UTC')");
  assert.equal(described.types["t6_5ms"], "DateTime64(6, 'UTC')");
  assert.equal(described.types["t64_ny_3mo"], "DateTime64(3, 'America/New_York')");
  assert.equal(described.types["nts_1d"], "Nullable(DateTime64(3, 'UTC'))");
  // Unzoned DateTime promoted by 500ms keeps unzoned DateTime64(1).
  const plainShift = tbl.select((r) => ({ s: r.ts_plain.plus("500ms") })).sql();
  assert.equal(db.typed(plainShift.sql, wireParams(plainShift)).types["s"], "DateTime64(1)");
  const expected = [
    {
      k: "1",
      d_1mo: "2024-02-29",
      d_3d: "2024-01-28",
      d32_q: "1969-10-01",
      nd_1y: "2025-02-28",
      ts_1h: "1970-01-01 01:00:00",
      ts_5ms: "1969-12-31 23:59:59.995",
      ts_1500ms: "1970-01-01 00:00:01.5",
      ny_1h: "2026-03-08 03:30:00",
      ny_1mo: "2026-04-08 01:30:00",
      t64_1ns: "2026-01-01 00:00:00.123000001",
      t6_5ms: "2026-01-01 00:00:00.128456",
      t64_ny_3mo: "2026-05-15 12:00:00.456",
      nts_1d: null,
    },
    {
      k: "2",
      d_1mo: "2025-02-28",
      d_3d: "2025-01-28",
      d32_q: "1969-09-30",
      nd_1y: null,
      ts_1h: "2026-01-01 01:00:00",
      ts_5ms: "2025-12-31 23:59:59.995",
      ts_1500ms: "2026-01-01 00:00:01.5",
      ny_1h: "2026-02-15 13:00:00",
      ny_1mo: "2026-03-15 12:00:00",
      t64_1ns: "1969-12-31 23:59:59.500000001",
      t6_5ms: "2026-01-01 00:00:00.005000",
      t64_ny_3mo: "1970-02-28 12:00:00.456",
      nts_1d: "2026-01-02 00:00:00.000",
    },
  ];
  for (const session_timezone of SESSION_ZONES) {
    assert.deepEqual(db.run(q, { session_timezone }), expected, `session_timezone=${session_timezone}`);
  }
});

test("S15/buckets, S16 [fixture]: dt.floor on Date, Date32, and Nullable(Date) lifts to 00:00 in tz (UTC default), handles Thursday 1w, missing midnight, and pre-1970..2299 under every session_timezone (#230)", () => {
  db.exec("CREATE TABLE market.t2_date_floor (k UInt8, d Date, d32 Date32, nd Nullable(Date)) ENGINE = Memory");
  db.exec(`INSERT INTO market.t2_date_floor VALUES
    (1, '1970-01-01', '1969-12-31', NULL),
    (2, '2018-11-04', '2026-03-08', '2024-02-29'),
    (3, '2149-06-06', '2299-12-31', '2026-11-01')`);
  const tbl = tableRef("market", "t2_date_floor", {
    k: t.UInt8,
    d: t.Date,
    d32: t.Date32,
    nd: t.Nullable(t.Date),
  });
  const q = tbl
    .select((r) => ({
      k: r.k,
      d_1d: r.d.dt.floor("1d"),
      d_1w: r.d.dt.floor("1w"),
      d_sp_1d: r.d.dt.floor("1d", { tz: "America/Sao_Paulo" }),
      d_sp_1h_utc: r.d.dt.floor("1h", { tz: "America/Sao_Paulo" }).dt.hour({ tz: "UTC" }),
      d32_1w: r.d32.dt.floor("1w"),
      d32_1q: r.d32.dt.floor("1q"),
      d32_ny_1mo: r.d32.dt.floor("1mo", { tz: "America/New_York" }),
      nd_1y: r.nd.dt.floor("1y"),
      nd_500ms: r.nd.dt.floor("500ms", { tz: "America/New_York" }),
    }))
    .sortBy("k");
  const compiled = q.sql();
  const described = db.typed(compiled.sql, wireParams(compiled));
  assert.equal(described.types["d_1d"], "DateTime64(0, 'UTC')");
  assert.equal(described.types["d_1w"], "DateTime64(0, 'UTC')");
  assert.equal(described.types["d_sp_1d"], "DateTime64(0, 'America/Sao_Paulo')");
  assert.equal(described.types["d32_1w"], "DateTime64(0, 'UTC')");
  assert.equal(described.types["d32_ny_1mo"], "DateTime64(0, 'America/New_York')");
  assert.equal(described.types["nd_1y"], "Nullable(DateTime64(0, 'UTC'))");
  assert.equal(described.types["nd_500ms"], "Nullable(DateTime64(1, 'America/New_York'))");
  const expected = [
    {
      k: "1",
      d_1d: "1970-01-01 00:00:00",
      d_1w: "1970-01-01 00:00:00",
      d_sp_1d: "1970-01-01 00:00:00",
      d_sp_1h_utc: "3",
      d32_1w: "1969-12-25 00:00:00",
      d32_1q: "1969-10-01 00:00:00",
      d32_ny_1mo: "1969-12-01 00:00:00",
      nd_1y: null,
      nd_500ms: null,
    },
    {
      k: "2",
      d_1d: "2018-11-04 00:00:00",
      d_1w: "2018-11-01 00:00:00",
      // 2018-11-04 in America/Sao_Paulo springs 00:00 -> 01:00 (-02:00 = 03:00 UTC).
      d_sp_1d: "2018-11-04 01:00:00",
      d_sp_1h_utc: "3",
      d32_1w: "2026-03-05 00:00:00",
      d32_1q: "2026-01-01 00:00:00",
      d32_ny_1mo: "2026-03-01 00:00:00",
      nd_1y: "2024-01-01 00:00:00",
      nd_500ms: "2024-02-29 00:00:00.0",
    },
    {
      k: "3",
      d_1d: "2149-06-06 00:00:00",
      d_1w: "2149-06-05 00:00:00",
      d_sp_1d: "2149-06-06 00:00:00",
      d_sp_1h_utc: "3",
      d32_1w: "2299-12-28 00:00:00",
      d32_1q: "2299-10-01 00:00:00",
      d32_ny_1mo: "2299-12-01 00:00:00",
      nd_1y: "2026-01-01 00:00:00",
      nd_500ms: "2026-11-01 00:00:00.0",
    },
  ];
  for (const session_timezone of SESSION_ZONES) {
    assert.deepEqual(db.run(q, { session_timezone }), expected, `session_timezone=${session_timezone}`);
  }
});

test("S15/buckets, S16 [fixture]: resample() lowers left/right labels across DST, Date/Date32/Nullable/unzoned columns, empty & all-NULL inputs under every session_timezone (#230)", () => {
  db.exec(
    "CREATE TABLE market.t2_rs_basic (k UInt8, ts_ny DateTime64(3, 'America/New_York'), d Date, d32 Date32, nts Nullable(DateTime('UTC')), plain DateTime64(3), v Int32) ENGINE = Memory",
  );
  // Rows span NY spring-forward (2026-03-08 01:45 EST = 06:45Z, 03:15 EDT = 07:15Z) and fall-back (2026-11-01 01:15 EDT = 05:15Z, 01:15 EST = 06:15Z).
  db.exec(`INSERT INTO market.t2_rs_basic VALUES
    (1, toTimeZone(CAST('2026-03-08 06:45:00.250' AS DateTime64(3, 'UTC')), 'America/New_York'), '2026-03-05', '1969-12-31', CAST('2026-03-08 06:45:00' AS DateTime('UTC')), toDateTime64(toDecimal128(1772952300000, 3) / toDecimal128(1000, 0), 3), 10),
    (2, toTimeZone(CAST('2026-03-08 07:15:00.750' AS DateTime64(3, 'UTC')), 'America/New_York'), '2026-03-11', '1970-01-01', NULL, toDateTime64(toDecimal128(1772954100000, 3) / toDecimal128(1000, 0), 3), 20),
    (3, toTimeZone(CAST('2026-11-01 05:15:00.000' AS DateTime64(3, 'UTC')), 'America/New_York'), '2026-03-12', '1970-01-02', CAST('2026-11-01 05:15:00' AS DateTime('UTC')), toDateTime64(toDecimal128(1793510100000, 3) / toDecimal128(1000, 0), 3), 30),
    (4, toTimeZone(CAST('2026-11-01 06:15:00.000' AS DateTime64(3, 'UTC')), 'America/New_York'), '2026-03-18', '1970-01-08', CAST('2026-11-01 06:15:00' AS DateTime('UTC')), toDateTime64(toDecimal128(1793513700000, 3) / toDecimal128(1000, 0), 3), 40)`);
  const tbl = tableRef("market", "t2_rs_basic", {
    k: t.UInt8,
    ts_ny: t.DateTime64(3, "America/New_York"),
    d: t.Date,
    d32: t.Date32,
    nts: t.Nullable(t.DateTime("UTC")),
    plain: t.DateTime64(3),
    v: t.Int32,
  });

  // 1) Spring-forward 23h day and fall-back 25h day with left and right labels.
  const nyDayLeft = tbl.resample("1d", { on: "ts_ny" }).agg((r) => ({ n: count(), s: r.v.sum() })).sortBy("ts_ny");
  const nyDayRight = tbl.resample("1d", { on: "ts_ny", label: "right" }).agg((r) => ({ n: count(), s: r.v.sum() })).sortBy("ts_ny");
  assert.equal(db.typed(nyDayLeft.sql().sql, wireParams(nyDayLeft.sql())).types["ts_ny"], "DateTime64(3, 'America/New_York')");

  // 2) Fall-back ambiguous hour: 01:15 EDT (05:15Z) and 01:15 EST (06:15Z) stay two distinct 1h UTC-anchored buckets.
  const nyHourFall = tbl
    .filter((r) => r.k.ge(3))
    .resample("1h", { on: "ts_ny" })
    .agg((r) => ({ s: r.v.sum() }))
    .select((r) => ({ utc_h: r.ts_ny.dt.hour({ tz: "UTC" }), s: r.s }))
    .sortBy("utc_h");

  // 3) Date weekly buckets (Thursday epoch): left vs right label, plus pre-1970 Date32.
  const dateWeekLeft = tbl.resample("1w", { on: "d" }).agg((r) => ({ s: r.v.sum() })).sortBy("d");
  const dateWeekRight = tbl.resample("1w", { on: "d", label: "right" }).agg((r) => ({ s: r.v.sum() })).sortBy("d");
  const d32Week = tbl.resample("1w", { on: "d32" }).agg((r) => ({ s: r.v.sum() })).sortBy("d32");
  assert.equal(db.typed(dateWeekLeft.sql().sql, wireParams(dateWeekLeft.sql())).types["d"], "DateTime64(0, 'UTC')");

  // 4) Nullable `on`: excludes NULL rows, bucket column is non-nullable; all-NULL input yields 0 rows.
  const ntsBuckets = tbl.resample("1d", { on: "nts" }).agg((r) => ({ s: r.v.sum() })).sortBy("nts");
  const ntsAllNull = tbl.filter((r) => r.k.eq(2)).resample("1d", { on: "nts" }).agg(() => ({ n: count() }));
  assert.equal(db.typed(ntsBuckets.sql().sql, wireParams(ntsBuckets.sql())).types["nts"], "DateTime('UTC')");

  // 5) Unzoned DateTime64(3) with explicit tz keeps unzoned DateTime64(3) type and computes exact UTC hour.
  const plainDay = tbl
    .resample("1d", { on: "plain", tz: "America/New_York" })
    .agg((r) => ({ s: r.v.sum() }))
    .select((r) => ({ y: r.plain.dt.year({ tz: "America/New_York" }), m: r.plain.dt.month({ tz: "America/New_York" }), utc_h: r.plain.dt.hour({ tz: "UTC" }), s: r.s }))
    .sortBy("m");
  const plainRaw = tbl.resample("1d", { on: "plain", tz: "America/New_York" }).agg(() => ({ n: count() })).sql();
  assert.equal(db.typed(plainRaw.sql, wireParams(plainRaw)).types["plain"], "DateTime64(3)");

  for (const session_timezone of SESSION_ZONES) {
    assert.deepEqual(
      db.run(nyDayLeft, { session_timezone }),
      [
        { ts_ny: "2026-03-08 00:00:00.000", n: "2", s: "30" },
        { ts_ny: "2026-11-01 00:00:00.000", n: "2", s: "70" },
      ],
      `nyDayLeft ${session_timezone}`,
    );
    assert.deepEqual(
      db.run(nyDayRight, { session_timezone }),
      [
        { ts_ny: "2026-03-09 00:00:00.000", n: "2", s: "30" },
        { ts_ny: "2026-11-02 00:00:00.000", n: "2", s: "70" },
      ],
      `nyDayRight ${session_timezone}`,
    );
    assert.deepEqual(
      db.run(nyHourFall, { session_timezone }),
      [
        { utc_h: "5", s: "30" },
        { utc_h: "6", s: "40" },
      ],
      `nyHourFall ${session_timezone}`,
    );
    assert.deepEqual(
      db.run(dateWeekLeft, { session_timezone }),
      [
        { d: "2026-03-05 00:00:00", s: "30" },
        { d: "2026-03-12 00:00:00", s: "70" },
      ],
      `dateWeekLeft ${session_timezone}`,
    );
    assert.deepEqual(
      db.run(dateWeekRight, { session_timezone }),
      [
        { d: "2026-03-12 00:00:00", s: "30" },
        { d: "2026-03-19 00:00:00", s: "70" },
      ],
      `dateWeekRight ${session_timezone}`,
    );
    assert.deepEqual(
      db.run(d32Week, { session_timezone }),
      [
        { d32: "1969-12-25 00:00:00", s: "10" },
        { d32: "1970-01-01 00:00:00", s: "50" },
        { d32: "1970-01-08 00:00:00", s: "40" },
      ],
      `d32Week ${session_timezone}`,
    );
    assert.deepEqual(
      db.run(ntsBuckets, { session_timezone }),
      [
        { nts: "2026-03-08 00:00:00", s: "10" },
        { nts: "2026-11-01 00:00:00", s: "70" },
      ],
      `ntsBuckets ${session_timezone}`,
    );
    assert.deepEqual(db.run(ntsAllNull, { session_timezone }), [], `ntsAllNull ${session_timezone}`);
    assert.deepEqual(
      db.run(plainDay, { session_timezone }),
      [
        { y: "2026", m: "3", utc_h: "5", s: "30" },
        { y: "2026", m: "11", utc_h: "4", s: "70" },
      ],
      `plainDay ${session_timezone}`,
    );
  }
});

test("S15/buckets, S16 [fixture]: resample() fill policies (zero, locf, linear) and stalenessCap preserve S5 group keys (NULL, NaN, -0), present NULL measures, calendar-month time interpolation, empty input, and downstream verbs under join_use_nulls = 0 and 1 (#230)", () => {
  db.exec(
    "CREATE TABLE market.t2_rs_fill (ts DateTime('UTC'), grp Nullable(Float64), tag Nullable(String), qty Int32, px Nullable(Float64), dec Decimal(9, 2)) ENGINE = Memory",
  );
  // grp=0.0 and grp=-0.0 merge per S5; grp=NaN forms one key; grp=NULL is a single-bucket series.
  // For grp=0: present at 10:00 (qty=15, px=100, dec=2.00, tag='b'), 13:00 (qty=21, px=NULL, dec=4.00, tag=NULL), 15:00 (qty=31, px=160, dec=6.00, tag='c').
  db.exec(`INSERT INTO market.t2_rs_fill VALUES
    (CAST('2026-05-01 10:00:00' AS DateTime('UTC')), 0.0, 'a', 10, 100.0, CAST('1.50' AS Decimal(9, 2))),
    (CAST('2026-05-01 10:15:00' AS DateTime('UTC')), -0.0, 'b', 5, NULL, CAST('0.50' AS Decimal(9, 2))),
    (CAST('2026-05-01 13:00:00' AS DateTime('UTC')), 0.0, NULL, 21, NULL, CAST('4.00' AS Decimal(9, 2))),
    (CAST('2026-05-01 15:00:00' AS DateTime('UTC')), 0.0, 'c', 31, 160.0, CAST('6.00' AS Decimal(9, 2))),
    (CAST('2026-05-01 10:00:00' AS DateTime('UTC')), nan, 'n1', 7, 10.0, CAST('1.00' AS Decimal(9, 2))),
    (CAST('2026-05-01 12:00:00' AS DateTime('UTC')), nan, 'n2', 13, 30.0, CAST('3.00' AS Decimal(9, 2))),
    (CAST('2026-05-01 10:00:00' AS DateTime('UTC')), NULL, 'u', 4, 50.0, CAST('2.50' AS Decimal(9, 2)))`);
  const tbl = tableRef("market", "t2_rs_fill", {
    ts: t.DateTime("UTC"),
    grp: t.Nullable(t.Float64),
    tag: t.Nullable(t.String),
    qty: t.Int32,
    px: t.Nullable(t.Float64),
    dec: t.Decimal(9, 2),
  });

  // 1) fill: "zero" — missing buckets get 0 of exact measure type; present NULL measure stays NULL.
  const qZero = tbl
    .resample("1h", { on: "ts", by: ["grp"], fill: "zero" })
    .agg((r) => ({ rows: count(), qty: r.qty.sum(), px: r.px.mean(), dec: r.dec.sum() }))
    .sortBy("grp", "ts");

  // 2) fill: { policy: "locf", stalenessCap: "1h" } — carries forward up to 1h, preserves present NULL at 13:00 into 14:00, NULL past cap at 12:00.
  const qLocfCap = tbl
    .resample("1h", { on: "ts", by: ["grp"], fill: { policy: "locf", stalenessCap: "1h" } })
    .agg((r) => ({ rows: count(), qty: r.qty.sum(), px: r.px.mean(), tag: r.tag.max() }))
    .sortBy("grp", "ts");

  // 3) fill: "linear" and fill: { policy: "linear", stalenessCap: "1h" }.
  const qLin = tbl
    .resample("1h", { on: "ts", by: ["grp"], fill: "linear" })
    .agg((r) => ({ qty: r.qty.sum(), px: r.px.mean() }))
    .sortBy("grp", "ts");
  const qLinCap = tbl
    .resample("1h", { on: "ts", by: ["grp"], fill: { policy: "linear", stalenessCap: "1h" } })
    .agg((r) => ({ qty: r.qty.sum(), px: r.px.mean() }))
    .sortBy("grp", "ts");

  // 4) Calendar-month equal-bucket linear interpolation (decision 0085: k=0,1,2 => 0,30,60) and physical-time stalenessCap (Jan=31d > 30d cap -> NULL; leap Feb=29d <= 30d cap -> filled).
  db.exec("CREATE TABLE market.t2_rs_cal (d Date, v Int32) ENGINE = Memory");
  db.exec("INSERT INTO market.t2_rs_cal VALUES ('2024-01-15', 0), ('2024-03-10', 60)");
  const cal = tableRef("market", "t2_rs_cal", { d: t.Date, v: t.Int32 });
  const qCalLin = cal
    .resample("1mo", { on: "d", fill: "linear" })
    .agg((r) => ({ v: r.v.sum() }))
    .sortBy("d");
  db.exec("CREATE TABLE market.t2_rs_cal_cap (d Date, v Int32) ENGINE = Memory");
  db.exec("INSERT INTO market.t2_rs_cal_cap VALUES ('2024-01-15', 10), ('2024-04-10', 40)");
  const calCap = tableRef("market", "t2_rs_cal_cap", { d: t.Date, v: t.Int32 });
  const qCalCap = calCap
    .resample("1mo", { on: "d", fill: { policy: "locf", stalenessCap: "30d" } })
    .agg((r) => ({ v: r.v.sum() }))
    .sortBy("d");
  db.exec("CREATE TABLE market.t2_rs_cal_feb (d Date, v Int32) ENGINE = Memory");
  db.exec("INSERT INTO market.t2_rs_cal_feb VALUES ('2024-02-10', 20), ('2024-04-10', 40)");
  const calFeb = tableRef("market", "t2_rs_cal_feb", { d: t.Date, v: t.Int32 });
  const qCalFebCap = calFeb
    .resample("1mo", { on: "d", fill: { policy: "locf", stalenessCap: "30d" } })
    .agg((r) => ({ v: r.v.sum() }))
    .sortBy("d");

  // 5) Empty inputs under every fill policy (with and without by) return 0 rows, never a bogus [0] row.
  const empty = tbl.filter((r) => r.qty.gt(999));
  const emptyQueries = [
    empty.resample("1h", { on: "ts", fill: "zero" }).agg(() => ({ n: count() })),
    empty.resample("1h", { on: "ts", fill: "locf" }).agg(() => ({ n: count() })),
    empty.resample("1h", { on: "ts", fill: "linear" }).agg(() => ({ n: count() })),
    empty.resample("1h", { on: "ts", by: ["grp"], fill: "zero" }).agg(() => ({ n: count() })),
  ];

  // 6) Downstream composition: filter + assign + join on the resampled bucket column.
  const leftRes = tbl.filter((r) => r.grp.eq(0)).resample("1h", { on: "ts", fill: "zero" }).agg((r) => ({ q: r.qty.sum() }));
  const rightRes = tbl.filter((r) => r.grp.eq(0)).resample("1h", { on: "ts", fill: "locf" }).agg((r) => ({ q: r.qty.sum() }));
  const qComposed = leftRes
    .join(rightRes, { on: "ts", how: "inner", suffix: "_locf" })
    .filter((r) => r.q.eq(0))
    .assign((r) => ({ diff: r.q_locf.sub(r.q) }))
    .sortBy("ts");

  // Exact ClickHouse DESCRIBE types under both join_use_nulls = 0 and 1.
  for (const join_use_nulls of [0, 1] as const) {
    const typeSettings = { join_use_nulls: String(join_use_nulls) };
    const zTypes = db.typed(qZero.sql().sql, wireParams(qZero.sql()), typeSettings).types;
    assert.deepEqual(
      [zTypes["ts"], zTypes["grp"], zTypes["rows"], zTypes["qty"], zTypes["px"], zTypes["dec"]],
      ["DateTime('UTC')", "Nullable(Float64)", "UInt64", "Int64", "Nullable(Float64)", "Decimal(38, 2)"],
      `qZero types join_use_nulls=${join_use_nulls}`,
    );
    const lTypes = db.typed(qLocfCap.sql().sql, wireParams(qLocfCap.sql()), typeSettings).types;
    assert.deepEqual(
      [lTypes["rows"], lTypes["qty"], lTypes["px"], lTypes["tag"]],
      ["Nullable(UInt64)", "Nullable(Int64)", "Nullable(Float64)", "Nullable(String)"],
      `qLocfCap types join_use_nulls=${join_use_nulls}`,
    );
    const linTypes = db.typed(qLin.sql().sql, wireParams(qLin.sql()), typeSettings).types;
    assert.deepEqual([linTypes["qty"], linTypes["px"]], ["Float64", "Nullable(Float64)"], `qLin types join_use_nulls=${join_use_nulls}`);
    const linCapTypes = db.typed(qLinCap.sql().sql, wireParams(qLinCap.sql()), typeSettings).types;
    assert.deepEqual([linCapTypes["qty"], linCapTypes["px"]], ["Nullable(Float64)", "Nullable(Float64)"], `qLinCap types join_use_nulls=${join_use_nulls}`);
  }

  const expectedZero = [
    { ts: "2026-05-01 10:00:00", grp: "0", rows: "2", qty: "15", px: "100", dec: "2" },
    { ts: "2026-05-01 11:00:00", grp: "0", rows: "0", qty: "0", px: "0", dec: "0" },
    { ts: "2026-05-01 12:00:00", grp: "0", rows: "0", qty: "0", px: "0", dec: "0" },
    { ts: "2026-05-01 13:00:00", grp: "0", rows: "1", qty: "21", px: null, dec: "4" },
    { ts: "2026-05-01 14:00:00", grp: "0", rows: "0", qty: "0", px: "0", dec: "0" },
    { ts: "2026-05-01 15:00:00", grp: "0", rows: "1", qty: "31", px: "160", dec: "6" },
    { ts: "2026-05-01 10:00:00", grp: "nan", rows: "1", qty: "7", px: "10", dec: "1" },
    { ts: "2026-05-01 11:00:00", grp: "nan", rows: "0", qty: "0", px: "0", dec: "0" },
    { ts: "2026-05-01 12:00:00", grp: "nan", rows: "1", qty: "13", px: "30", dec: "3" },
    { ts: "2026-05-01 10:00:00", grp: null, rows: "1", qty: "4", px: "50", dec: "2.5" },
  ];
  const expectedLocfCap = [
    { ts: "2026-05-01 10:00:00", grp: "0", rows: "2", qty: "15", px: "100", tag: "b" },
    { ts: "2026-05-01 11:00:00", grp: "0", rows: "2", qty: "15", px: "100", tag: "b" },
    { ts: "2026-05-01 12:00:00", grp: "0", rows: null, qty: null, px: null, tag: null },
    { ts: "2026-05-01 13:00:00", grp: "0", rows: "1", qty: "21", px: null, tag: null },
    { ts: "2026-05-01 14:00:00", grp: "0", rows: "1", qty: "21", px: null, tag: null },
    { ts: "2026-05-01 15:00:00", grp: "0", rows: "1", qty: "31", px: "160", tag: "c" },
    { ts: "2026-05-01 10:00:00", grp: "nan", rows: "1", qty: "7", px: "10", tag: "n1" },
    { ts: "2026-05-01 11:00:00", grp: "nan", rows: "1", qty: "7", px: "10", tag: "n1" },
    { ts: "2026-05-01 12:00:00", grp: "nan", rows: "1", qty: "13", px: "30", tag: "n2" },
    { ts: "2026-05-01 10:00:00", grp: null, rows: "1", qty: "4", px: "50", tag: "u" },
  ];
  const expectedLin = [
    { ts: "2026-05-01 10:00:00", grp: "0", qty: "15", px: "100" },
    { ts: "2026-05-01 11:00:00", grp: "0", qty: "17", px: null },
    { ts: "2026-05-01 12:00:00", grp: "0", qty: "19", px: null },
    { ts: "2026-05-01 13:00:00", grp: "0", qty: "21", px: null },
    { ts: "2026-05-01 14:00:00", grp: "0", qty: "26", px: null },
    { ts: "2026-05-01 15:00:00", grp: "0", qty: "31", px: "160" },
    { ts: "2026-05-01 10:00:00", grp: "nan", qty: "7", px: "10" },
    { ts: "2026-05-01 11:00:00", grp: "nan", qty: "10", px: "20" },
    { ts: "2026-05-01 12:00:00", grp: "nan", qty: "13", px: "30" },
    { ts: "2026-05-01 10:00:00", grp: null, qty: "4", px: "50" },
  ];
  const expectedLinCap = [
    { ts: "2026-05-01 10:00:00", grp: "0", qty: "15", px: "100" },
    { ts: "2026-05-01 11:00:00", grp: "0", qty: "17", px: null },
    { ts: "2026-05-01 12:00:00", grp: "0", qty: null, px: null },
    { ts: "2026-05-01 13:00:00", grp: "0", qty: "21", px: null },
    { ts: "2026-05-01 14:00:00", grp: "0", qty: "26", px: null },
    { ts: "2026-05-01 15:00:00", grp: "0", qty: "31", px: "160" },
    { ts: "2026-05-01 10:00:00", grp: "nan", qty: "7", px: "10" },
    { ts: "2026-05-01 11:00:00", grp: "nan", qty: "10", px: "20" },
    { ts: "2026-05-01 12:00:00", grp: "nan", qty: "13", px: "30" },
    { ts: "2026-05-01 10:00:00", grp: null, qty: "4", px: "50" },
  ];
  const expectedCalLin = [
    { d: "2024-01-01 00:00:00", v: "0" },
    { d: "2024-02-01 00:00:00", v: "30" },
    { d: "2024-03-01 00:00:00", v: "60" },
  ];
  const expectedCalCap = [
    { d: "2024-01-01 00:00:00", v: "10" },
    { d: "2024-02-01 00:00:00", v: null }, // 31d > 30d physical stalenessCap
    { d: "2024-03-01 00:00:00", v: null },
    { d: "2024-04-01 00:00:00", v: "40" },
  ];
  const expectedCalFebCap = [
    { d: "2024-02-01 00:00:00", v: "20" },
    { d: "2024-03-01 00:00:00", v: "20" }, // 29d <= 30d physical stalenessCap
    { d: "2024-04-01 00:00:00", v: "40" },
  ];
  const expectedComposed = [
    { ts: "2026-05-01 11:00:00", q: "0", q_locf: "15", diff: "15" },
    { ts: "2026-05-01 12:00:00", q: "0", q_locf: "15", diff: "15" },
    { ts: "2026-05-01 14:00:00", q: "0", q_locf: "21", diff: "21" },
  ];

  for (const session_timezone of SESSION_ZONES) {
    for (const join_use_nulls of [0, 1] as const) {
      const settings = { session_timezone, join_use_nulls };
      assert.deepEqual(db.run(qZero, settings), expectedZero, `qZero ${JSON.stringify(settings)}`);
      assert.deepEqual(db.run(qLocfCap, settings), expectedLocfCap, `qLocfCap ${JSON.stringify(settings)}`);
      assert.deepEqual(db.run(qLin, settings), expectedLin, `qLin ${JSON.stringify(settings)}`);
      assert.deepEqual(db.run(qLinCap, settings), expectedLinCap, `qLinCap ${JSON.stringify(settings)}`);
      assert.deepEqual(db.run(qCalLin, settings), expectedCalLin, `qCalLin ${JSON.stringify(settings)}`);
      assert.deepEqual(db.run(qCalCap, settings), expectedCalCap, `qCalCap ${JSON.stringify(settings)}`);
      assert.deepEqual(db.run(qCalFebCap, settings), expectedCalFebCap, `qCalFebCap ${JSON.stringify(settings)}`);
      assert.deepEqual(db.run(qComposed, settings), expectedComposed, `qComposed ${JSON.stringify(settings)}`);
      for (const [i, eq] of emptyQueries.entries()) {
        assert.deepEqual(db.run(eq, settings), [], `empty[${i}] ${JSON.stringify(settings)}`);
      }
    }
  }
});

test("S1, S10 [fixture]: shift(), diff(), pctChange(), and latestBy() enforce S1 ordering, S2 NULL/NaN placement, S5 key identity, S10 single-row atomicity + fallback tie-break, and S18 staging (#232)", () => {
  // 1) shift(), diff(), pctChange(): lag/lead/0/huge, mixed-direction orderBy, S2 NULL/NaN, S5 partitions, decimals, floats (-0/NaN/0), LowCardinality, Enum, §8.5 defaults, S18 filter-after-shift, sequential shift.
  db.exec(
    "CREATE TABLE market.t4_shift (grp Nullable(Float64), ts Nullable(Float64), seq Int32, px Float64, dec Decimal(9, 2), tag LowCardinality(Nullable(String)), side Enum8('BUY' = 1, 'SELL' = 2)) ENGINE = Memory",
  );
  db.exec(`INSERT INTO market.t4_shift VALUES
    (0.0,  1.0,  1,  10.0, CAST('10.00' AS Decimal(9, 2)), 'a',  'BUY'),
    (-0.0, 2.0,  2,  15.0, CAST('12.50' AS Decimal(9, 2)), NULL, 'SELL'),
    (0.0,  nan,  3,   0.0, CAST('0.00'  AS Decimal(9, 2)), 'b',  'BUY'),
    (0.0,  NULL, 4,  -0.0, CAST('5.00'  AS Decimal(9, 2)), 'c',  'SELL'),
    (nan,  1.0,  5,  20.0, CAST('20.00' AS Decimal(9, 2)), 'n1', 'BUY'),
    (nan,  2.0,  6,  nan,  CAST('25.00' AS Decimal(9, 2)), 'n2', 'SELL'),
    (NULL, 1.0,  7,   4.0, CAST('4.00'  AS Decimal(9, 2)), NULL, 'BUY'),
    (NULL, 2.0,  8,   6.0, CAST('6.00'  AS Decimal(9, 2)), 'u2', 'SELL')`);
  const sTbl = tableRef("market", "t4_shift", {
    grp: t.Nullable(t.Float64),
    ts: t.Nullable(t.Float64),
    seq: t.Int32,
    px: t.Float64,
    dec: t.Decimal(9, 2),
    tag: t.LowCardinality(t.Nullable(t.String)),
    side: t.Enum("BUY", "SELL"),
  }).expect(law.unique("seq"), { assume: true });

  const qShift = sTbl
    .assign((r) => {
      const o = { by: ["grp"], orderBy: [{ by: "ts", dir: "asc" as const, nulls: "last" as const }, "seq"] };
      return {
        lag1: r.px.shift(1, o),
        lead1: r.tag.shift(-1, o),
        same0: r.side.shift(0, o),
        far: r.px.shift(99, o),
        d_dec: r.dec.diff(1, o),
        pc_px: r.px.pctChange(1, o),
      };
    })
    .select("seq", "lag1", "lead1", "same0", "far", "d_dec", "pc_px")
    .sortBy("seq");

  // S5 merges grp=0.0 and -0.0 in order ts ASC NULLS LAST => seq 1 (1.0), 2 (2.0), 3 (nan), 4 (NULL).
  // seq=4 has prev px=0.0 and cur px=-0.0 => (-0 - 0) / 0 = nan.
  assert.deepEqual(db.run(qShift), [
    { seq: "1", lag1: null, lead1: null, same0: "BUY", far: null, d_dec: null, pc_px: null },
    { seq: "2", lag1: "10", lead1: "b", same0: "SELL", far: null, d_dec: "2.5", pc_px: "0.5" },
    { seq: "3", lag1: "15", lead1: "c", same0: "BUY", far: null, d_dec: "-12.5", pc_px: "-1" },
    { seq: "4", lag1: "0", lead1: null, same0: "SELL", far: null, d_dec: "5", pc_px: "nan" },
    { seq: "5", lag1: null, lead1: "n2", same0: "BUY", far: null, d_dec: null, pc_px: null },
    { seq: "6", lag1: "20", lead1: null, same0: "SELL", far: null, d_dec: "5", pc_px: "nan" },
    { seq: "7", lag1: null, lead1: "u2", same0: "BUY", far: null, d_dec: null, pc_px: null },
    { seq: "8", lag1: "4", lead1: null, same0: "SELL", far: null, d_dec: "2", pc_px: "0.5" },
  ]);

  // S18 staging (filter after shift) + sequential shift over shifted column + §8.5 default roles.
  db.exec("CREATE TABLE market.t4_seq (sym String, ts DateTime64(3, 'UTC'), seq UInt64, px Int32) ENGINE = Memory");
  db.exec(`INSERT INTO market.t4_seq VALUES
    ('A', '2026-01-01 00:00:01.000', 1, 10),
    ('A', '2026-01-01 00:00:02.000', 2, 13),
    ('A', '2026-01-01 00:00:03.000', 3, 20),
    ('B', '2026-01-01 00:00:01.000', 4, 100),
    ('B', '2026-01-01 00:00:02.000', 5, 105)`);
  const rTbl = tableRef("market", "t4_seq", { sym: t.String, ts: t.DateTime64(3, "UTC"), seq: t.UInt64, px: t.Int32 })
    .withRoles({ entityKeys: ["sym"], eventTime: "ts", tieBreakSeq: "seq" });
  const qStaged = rTbl
    .assign((r) => ({ d1: r.px.diff() }))
    .assign((r) => ({ prev_d1: r.d1.shift(1) }))
    .filter((r) => r.prev_d1.notNull())
    .select("sym", "seq", "d1", "prev_d1")
    .sortBy("seq");
  assert.deepEqual(db.run(qStaged), [{ sym: "A", seq: "3", d1: "7", prev_d1: "3" }]);

  // Explicit `by: []` overrides entityKey and shifts across the whole table.
  const qGlobal = rTbl
    .expect(law.unique("ts", "seq"), { assume: true })
    .assign((r) => ({ prev_sym: r.sym.shift(1, { by: [] }) }))
    .sortBy("ts", "seq")
    .select("sym", "seq", "prev_sym");
  assert.deepEqual(db.run(qGlobal), [
    { sym: "A", seq: "1", prev_sym: null },
    { sym: "B", seq: "4", prev_sym: "A" },
    { sym: "A", seq: "2", prev_sym: "B" },
    { sym: "B", seq: "5", prev_sym: "A" },
    { sym: "A", seq: "3", prev_sym: "B" },
  ]);

  // 2) latestBy(): S10 atomicity (winning row's NULLs & -0 preserved), S5 key identity (0/-0, NaN, NULL),
  //    mixed-direction orderBy, fallback tie-break across NULL/NaN/Array/Map independent of row order, empty input.
  db.exec(
    "CREATE TABLE market.t4_lb (k Nullable(Float64), ord Nullable(Float64), seq Int32, val Nullable(Float64), note Nullable(String), arr Array(Nullable(Int32)), mp Map(String, Nullable(String))) ENGINE = Memory",
  );
  // k=0 and -0 merge: ord=2.0 has val=NULL, note=NULL (must NOT inherit earlier non-NULL val=99 / note='old').
  // k=NaN: two tied rows at (ord=1.0, seq=1) with (val=NULL, arr=[NULL]) vs (val=5.0, arr=[1]) -> finite beats NULL under both asc & desc!
  // k=NULL: two rows at ord=nan vs ord=NULL -> under ASC NULLS LAST, NULL is last; under ASC NULLS FIRST, nan is last!
  db.exec(`INSERT INTO market.t4_lb VALUES
    (0.0,  1.0,  1, 99.0, 'old',  [1, 2],  map('a', 'x')),
    (-0.0, 2.0,  2, NULL, NULL,   [],      map()),
    (nan,  1.0,  1, NULL, NULL,   [NULL],  map('k', NULL)),
    (nan,  1.0,  1, 5.0,  'win',  [1],     map('k', 'v')),
    (NULL, nan,  1, -0.0, 'nan',  [3],     map('m', '1')),
    (NULL, NULL, 2, 7.0,  'null', [4],     map('m', '2'))`);
  const lbTbl = tableRef("market", "t4_lb", {
    k: t.Nullable(t.Float64),
    ord: t.Nullable(t.Float64),
    seq: t.Int32,
    val: t.Nullable(t.Float64),
    note: t.Nullable(t.String),
    arr: t.Array(t.Nullable(t.Int32)),
    mp: t.Map(t.String, t.Nullable(t.String)),
  });

  const qLbAscLast = lbTbl
    .latestBy({ key: "k", orderBy: [{ by: "ord", dir: "asc", nulls: "last" }, { by: "seq", dir: "desc", nulls: "last" }] })
    .select("k", "seq", "val", "note", "arr", "mp")
    .sortBy("k");
  assert.deepEqual(qLbAscLast.advise().map((a) => a.code), ["A-NONUNIQUE-ORDER"]);
  assert.deepEqual(db.run(qLbAscLast), [
    // S5 merged k=0.0 and k=-0.0 into one group; S10 preserved every column of the winning row (seq=2), including k=-0 and NULLs.
    { k: "-0", seq: "2", val: null, note: null, arr: "[]", mp: "{}" },
    { k: "nan", seq: "1", val: "5", note: "win", arr: "[1]", mp: "{'k':'v'}" },
    { k: null, seq: "2", val: "7", note: "null", arr: "[4]", mp: "{'m':'2'}" },
  ]);

  // DESC NULLS LAST: for k=0/-0, last row in DESC is ord=1.0 (smallest finite); for k=NULL, last in DESC NULLS LAST is NULL (seq=2);
  // for k=nan, tied at (1.0, 1) -> argMin fallback still prefers finite val=5.0 over NULL!
  const qLbDescLast = lbTbl
    .latestBy({ key: "k", orderBy: [{ by: "ord", dir: "desc", nulls: "last" }, { by: "seq", dir: "asc", nulls: "last" }] })
    .select("k", "seq", "val", "note")
    .sortBy("k");
  assert.deepEqual(db.run(qLbDescLast), [
    { k: "0", seq: "1", val: "99", note: "old" },
    { k: "nan", seq: "1", val: "5", note: "win" },
    { k: null, seq: "2", val: "7", note: "null" },
  ]);

  // ASC NULLS FIRST: for k=NULL, order is [NULL, nan], so last is ord=nan (seq=1, val=-0 preserved!).
  const qLbAscFirst = lbTbl
    .filter((r) => r.k.isNull())
    .latestBy({ key: "k", orderBy: [{ by: "ord", dir: "asc", nulls: "first" }] })
    .select("seq", "val", "note");
  assert.deepEqual(db.run(qLbAscFirst), [{ seq: "1", val: "-0", note: "nan" }]);

  // Empty input returns 0 rows.
  assert.deepEqual(db.run(lbTbl.filter((r) => r.seq.gt(999)).latestBy({ key: "k", orderBy: "ord" })), []);

  // Downstream composition: filter + join on latestBy output.
  const qLbDown = rTbl
    .latestBy({ key: "sym", orderBy: ["ts", "seq"] })
    .filter((r) => r.px.gt(15))
    .select("sym", "seq", "px")
    .sortBy("sym");
  assert.deepEqual(db.run(qLbDown), [
    { sym: "A", seq: "3", px: "20" },
    { sym: "B", seq: "5", px: "105" },
  ]);
});

test("S17 [fixture]: roll() over time enforces (t - w, t] vs [t - w, t], same-timestamp peers, Date/Date32/DateTime/DateTime64(9) boundaries, DST physical instants, Nullable time isolation, S5 partitions, minPeriods + joint/perLeaf (S21), and §8.5 default on (#259)", () => {
  // 1) DateTime64(9, 'UTC'): exact nanosecond boundaries, same-timestamp peers, closed: "right" vs "both", S5 float partitions (0/-0, NaN, NULL).
  db.exec(
    "CREATE TABLE market.t3e_ns (id Int32, grp Nullable(Float64), ts DateTime64(9, 'UTC'), qty Int32, px Nullable(Float64)) ENGINE = Memory",
  );
  // grp=0/-0 merged:
  //   id 1: 00:00:00.500000000 qty=10 px=100
  //   id 2: 00:00:01.000000000 qty=3  px=NULL (peer with id 3)
  //   id 3: 00:00:01.000000000 qty=5  px=200  (peer with id 2)
  //   id 4: 00:00:01.999999999 qty=1  px=300  (1ns inside 1500ms of id 1!)
  //   id 5: 00:00:02.000000000 qty=6  px=400  (exact 1500ms after id 1: outside right, inside both!)
  // grp=NaN: id 6 at 00:00:00.500 qty=7, id 7 at 00:00:01.000 qty=8
  // grp=NULL: id 8 at 00:00:00.500 qty=2
  db.exec(`INSERT INTO market.t3e_ns VALUES
    (1,  0.0,  '2026-01-01 00:00:00.500000000', 10, 100.0),
    (2, -0.0,  '2026-01-01 00:00:01.000000000',  3, NULL),
    (3,  0.0,  '2026-01-01 00:00:01.000000000',  5, 200.0),
    (4, -0.0,  '2026-01-01 00:00:01.999999999',  1, 300.0),
    (5,  0.0,  '2026-01-01 00:00:02.000000000',  6, 400.0),
    (6,  nan,  '2026-01-01 00:00:00.500000000',  7, 10.0),
    (7,  nan,  '2026-01-01 00:00:01.000000000',  8, 20.0),
    (8,  NULL, '2026-01-01 00:00:00.500000000',  2, 50.0)`);
  const nsTbl = tableRef("market", "t3e_ns", {
    id: t.Int32,
    grp: t.Nullable(t.Float64),
    ts: t.DateTime64(9, "UTC"),
    qty: t.Int32,
    px: t.Nullable(t.Float64),
  }).withRoles({ eventTime: "ts" });

  // Omitted `on` uses eventTime ("ts") per §8.5.
  const qNs = nsTbl
    .select((r) => ({
      id: r.id,
      r_right: r.qty.sum().roll({ window: "1500ms", by: "grp" }),
      r_both: r.qty.sum().roll({ window: "1500ms", on: "ts", by: "grp", closed: "both" }),
      r_min3: r.px.mean().roll({ window: "1500ms", on: "ts", by: "grp", minPeriods: 3 }),
      // S21: joint vs perLeaf support over multi-leaf composite (id 2 has px=NULL, qty=3).
      c_joint: r.qty.sum().add(r.px.sum()).roll({ window: "1500ms", on: "ts", by: "grp", support: "joint" }),
      c_leaf: r.qty.sum().add(r.px.sum()).roll({ window: "1500ms", on: "ts", by: "grp", support: "perLeaf" }),
    }))
    .sortBy("id");
  assert.deepEqual(db.run(qNs), [
    { id: "1", r_right: "10", r_both: "10", r_min3: null, c_joint: "110", c_leaf: "110" },
    { id: "2", r_right: "18", r_both: "18", r_min3: null, c_joint: "315", c_leaf: "318" },
    { id: "3", r_right: "18", r_both: "18", r_min3: null, c_joint: "315", c_leaf: "318" },
    { id: "4", r_right: "19", r_both: "19", r_min3: "200", c_joint: "616", c_leaf: "619" },
    { id: "5", r_right: "15", r_both: "25", r_min3: "300", c_joint: "912", c_leaf: "915" },
    { id: "6", r_right: "7", r_both: "7", r_min3: null, c_joint: "17", c_leaf: "17" },
    { id: "7", r_right: "15", r_both: "15", r_min3: null, c_joint: "45", c_leaf: "45" },
    { id: "8", r_right: "2", r_both: "2", r_min3: null, c_joint: "52", c_leaf: "52" },
  ]);

  // 2) Nullable time column (must isolate NULL on BOTH 26.8 and 26.11!) + Date32 pre-1970 + NY DST spring-forward physical instants.
  db.exec("CREATE TABLE market.t3e_null (id Int32, ts Nullable(DateTime('UTC')), d Date32, ny DateTime64(3, 'America/New_York'), v Int32) ENGINE = Memory");
  db.exec(`INSERT INTO market.t3e_null VALUES
    (1, '2026-01-01 00:00:00', '1969-12-30', toTimeZone(CAST('2026-03-08 06:59:59.500' AS DateTime64(3, 'UTC')), 'America/New_York'), 10),
    (2, NULL,                  '1970-01-01', toTimeZone(CAST('2026-03-08 07:00:00.500' AS DateTime64(3, 'UTC')), 'America/New_York'), 20),
    (3, '2026-01-01 00:00:01', '1970-01-02', toTimeZone(CAST('2026-03-08 07:00:02.000' AS DateTime64(3, 'UTC')), 'America/New_York'), 40),
    (4, NULL,                  '1970-01-05', toTimeZone(CAST('2026-03-08 07:00:05.000' AS DateTime64(3, 'UTC')), 'America/New_York'), 80)`);
  const nTbl = tableRef("market", "t3e_null", {
    id: t.Int32,
    ts: t.Nullable(t.DateTime("UTC")),
    d: t.Date32,
    ny: t.DateTime64(3, "America/New_York"),
    v: t.Int32,
  });

  const qNull = nTbl
    .select((r) => ({
      id: r.id,
      // NULL ts rows get NULL and never enter non-NULL windows (id 3 sees only id 1 + id 3 = 50, never id 2's 20).
      ts_sum: r.v.sum().roll({ window: "2s", on: "ts", closed: "both" }),
      ts_cnt: count().roll({ window: "2s", on: "ts", minPeriods: 2 }),
      // Date32 across 1970-01-01: window 2d closed right => (d - 2d, d] = {d - 1d, d}.
      d_right: r.v.sum().roll({ window: "2d", on: "d" }),
      d_both: r.v.sum().roll({ window: "2d", on: "d", closed: "both" }),
      // NY DST spring-forward: 06:59:59.500 UTC -> 07:00:00.500 UTC is exactly 1.000s physical time (inside 1500ms!).
      ny_sum: r.v.sum().roll({ window: "1500ms", on: "ny" }),
    }))
    .sortBy("id");
  const expectedNull = [
    { id: "1", ts_sum: "10", ts_cnt: null, d_right: "10", d_both: "10", ny_sum: "10" },
    { id: "2", ts_sum: null, ts_cnt: null, d_right: "20", d_both: "30", ny_sum: "30" },
    { id: "3", ts_sum: "50", ts_cnt: "2", d_right: "60", d_both: "60", ny_sum: "40" },
    { id: "4", ts_sum: null, ts_cnt: null, d_right: "80", d_both: "80", ny_sum: "80" },
  ];
  for (const session_timezone of SESSION_ZONES) {
    assert.deepEqual(db.run(qNull, { session_timezone }), expectedNull, `qNull ${session_timezone}`);
  }

  // 3) S18 staging: filter after roll() over time splits into outer stage.
  const qFiltered = nsTbl
    .assign((r) => ({ rolled: r.qty.sum().roll({ window: "1500ms", by: "grp" }) }))
    .filter((r) => r.rolled.ge(18))
    .select("id", "rolled")
    .sortBy("id");
  assert.deepEqual(db.run(qFiltered), [
    { id: "2", rolled: "18" },
    { id: "3", rolled: "18" },
    { id: "4", rolled: "19" },
  ]);
});

test("§5.2 [fixture]: union() aligns columns to first input, preserves -0 vs 0 on Float64/Float32/Nullable/Array/Map (#181), handles 3-way, nested, empty, ORDER/LIMIT/DISTINCT branches, and info() origins (#234)", () => {
  db.exec(`CREATE TABLE market.u_left (id Int32, sym LowCardinality(String), px Float64, f32 Float32, nf Nullable(Float64), arr Array(Float64), mp Map(String, Float64)) ENGINE = Memory`);
  db.exec(`CREATE TABLE market.u_right (px Float64, sym LowCardinality(String), id Int32, nf Nullable(Float64), f32 Float32, mp Map(String, Float64), arr Array(Float64)) ENGINE = Memory`);
  db.exec(`CREATE TABLE market.u_empty (id Int32, sym LowCardinality(String), px Float64, f32 Float32, nf Nullable(Float64), arr Array(Float64), mp Map(String, Float64)) ENGINE = Memory`);
  db.exec(`INSERT INTO market.u_left VALUES (1, 'SPY', -0.0, -0.0, -0.0, [-0.0], map('a', -0.0)), (2, 'QQQ', nan, 1.5, NULL, [1.0], map('b', 1.0))`);
  db.exec(`INSERT INTO market.u_right VALUES (0.0, 'SPY', 3, 0.0, 0.0, map('a', 0.0), [0.0]), (-0.0, 'IWM', 4, NULL, -0.0, map('c', -0.0), [-0.0])`);

  const uLeft = tableRef("market", "u_left", {
    id: t.Int32, sym: t.LowCardinality(t.String), px: t.Float64, f32: t.Float32, nf: t.Nullable(t.Float64), arr: t.Array(t.Float64), mp: t.Map(t.String, t.Float64),
  });
  const uRight = tableRef("market", "u_right", {
    px: t.Float64, sym: t.LowCardinality(t.String), id: t.Int32, nf: t.Nullable(t.Float64), f32: t.Float32, mp: t.Map(t.String, t.Float64), arr: t.Array(t.Float64),
  });
  const uEmpty = tableRef("market", "u_empty", {
    id: t.Int32, sym: t.LowCardinality(t.String), px: t.Float64, f32: t.Float32, nf: t.Nullable(t.Float64), arr: t.Array(t.Float64), mp: t.Map(t.String, t.Float64),
  });

  // 1) Reordered columns aligned to first input + 3-way union with empty branch + signed zeros preserved.
  const q3 = uLeft.union(uRight, uEmpty).sortBy("id");
  const r3 = db.run(q3);
  assert.deepEqual(Object.keys(r3[0]!), ["id", "sym", "px", "f32", "nf", "arr", "mp"]);
  assert.deepEqual(r3, [
    { id: "1", sym: "SPY", px: "-0", f32: "-0", nf: "-0", arr: "[-0]", mp: "{'a':-0}" },
    { id: "2", sym: "QQQ", px: "nan", f32: "1.5", nf: null, arr: "[1]", mp: "{'b':1}" },
    { id: "3", sym: "SPY", px: "0", f32: "0", nf: "0", arr: "[0]", mp: "{'a':0}" },
    { id: "4", sym: "IWM", px: "-0", f32: "-0", nf: null, arr: "[-0]", mp: "{'c':-0}" },
  ]);

  // 2) #181 exact repro: constant -0.0 and 0.0 across UNION ALL branches (Float64, Float32, Nullable, Array, Map), including under ORDER BY / LIMIT.
  const cNeg = uLeft.sortBy("id").limit(1).select((r) => ({
    tag: lit(1, t.Int32),
    px: lit(-0.0, t.Float64),
    f32: lit(-0.0, t.Float32),
    nf: lit(-0.0, t.Float64).cast(t.Nullable(t.Float64)),
    arr: r.arr,
    mp: r.mp,
  }));
  const cPos = uRight.sortBy("id").limit(1).select((r) => ({
    mp: r.mp,
    arr: r.arr,
    nf: lit(0.0, t.Float64).cast(t.Nullable(t.Float64)),
    f32: lit(0.0, t.Float32),
    px: lit(0.0, t.Float64),
    tag: lit(2, t.Int32),
  }));
  const q181 = cNeg.union(cPos).sortBy("tag");
  assert.deepEqual(db.run(q181), [
    { tag: "1", px: "-0", f32: "-0", nf: "-0", arr: "[-0]", mp: "{'a':-0}" },
    { tag: "2", px: "0", f32: "0", nf: "0", arr: "[0]", mp: "{'a':0}" },
  ]);
  // Rewrites off vs on (L3) agree.
  const pruned = uLeft.union(uRight).select("id", "px").sortBy("id");
  assert.deepEqual(db.run(pruned), db.query(pruned.sql({ rewrites: false }).sql, wireParams(pruned.sql({ rewrites: false }))));

  // 3) Nested union + branch DISTINCT + downstream groupBy.
  const nested = uLeft
    .select("sym", "px")
    .distinct()
    .union(uRight.select("px", "sym"))
    .union(uLeft.filter((r) => r.id.eq(1)).select("sym", "px"))
    .groupBy("sym")
    .agg((r) => ({ n: count(), s: r.px.sum() }))
    .sortBy("sym");
  assert.deepEqual(db.run(nested), [
    { sym: "IWM", n: "1", s: "0" },
    { sym: "QQQ", n: "1", s: "nan" },
    { sym: "SPY", n: "3", s: "0" },
  ]);

  // 4) info() origin rule (§8.1): shared catalog origin stays, differing tables drop origin.
  const model = catalog(pull(db, ["market"], { pulledAt: "2026-12-01T00:00:00Z", stats: false })) as any;
  const sameOrigin = model.db.market.u_left.filter((r: any) => r.id.eq(1)).union(model.db.market.u_left.filter((r: any) => r.id.eq(2))).info();
  assert.deepEqual(sameOrigin.fields.find((f: any) => f.name === "sym")?.origin, { database: "market", table: "u_left", column: "sym" });
  const diffOrigin = model.db.market.u_left.union(model.db.market.u_right).info();
  assert.equal(diffOrigin.fields.find((f: any) => f.name === "sym")?.origin, undefined);
});

test("§6.1 [fixture]: computed Bool expressions carry ClickHouse Bool / Nullable(Bool) / Array(Bool) column types and true/false values across projections, groupBy, distinct, union, window, shift, cast, and latestBy (#78)", () => {
  db.exec("CREATE TABLE market.bool78 (id UInt8, n Nullable(Int32), s String, a Array(Int32), b Bool) ENGINE = Memory");
  db.exec("INSERT INTO market.bool78 VALUES (1, 10, 'abc', [1, 2], true), (2, NULL, 'xyz', [0, 5], false)");
  const tbl = tableRef("market", "bool78", { id: t.UInt8, n: t.Nullable(t.Int32), s: t.String, a: t.Array(t.Int32), b: t.Bool }).expect(law.unique("id"), { assume: true });

  const q = tbl
    .select((r) => ({
      id: r.id,
      cmp: r.id.gt(1),
      ncmp: r.n.gt(5),
      neg: r.b.not(),
      both: r.b.and(r.id.eq(1)),
      isnull: r.n.isNull(),
      sw: r.s.str.startsWith("a"),
      has2: r.a.arr.contains(2),
      mapped: r.a.arr.map((x) => x.gt(1)),
      filled: r.n.gt(5).fillNull(false),
      asStr: r.id.gt(1).cast(t.String),
      asBool: r.id.gt(1).cast(t.Bool),
      lagged: r.id.gt(1).shift(1, { orderBy: "id" }),
      wlast: r.id.gt(1).last({ orderBy: "id" }).over({}),
    }))
    .sortBy("id");
  const compiled = q.sql();
  const described = db.typed(compiled.sql, wireParams(compiled));
  assert.deepEqual(described.types, {
    id: "UInt8",
    cmp: "Bool",
    ncmp: "Nullable(Bool)",
    neg: "Bool",
    both: "Bool",
    isnull: "Bool",
    sw: "Bool",
    has2: "Bool",
    mapped: "Array(Bool)",
    filled: "Bool",
    asStr: "String",
    asBool: "Bool",
    lagged: "Nullable(Bool)",
    wlast: "Nullable(Bool)",
  });
  for (const settings of REDUCTION_SETTINGS) {
    assert.deepEqual(db.run(q, settings), [
      { id: "1", cmp: "false", ncmp: "true", neg: "false", both: "true", isnull: "false", sw: "true", has2: "true", mapped: "[false,true]", filled: "true", asStr: "false", asBool: "false", lagged: null, wlast: "true" },
      { id: "2", cmp: "true", ncmp: null, neg: "true", both: "false", isnull: "true", sw: "false", has2: "false", mapped: "[false,true]", filled: "false", asStr: "true", asBool: "true", lagged: "false", wlast: "true" },
    ], JSON.stringify(settings));
  }

  // Union combining native Bool column with computed Bool expression preserves Bool type without UInt8 widening.
  const u = tbl.select((r) => ({ id: r.id.cast(t.UInt16), flag: r.b })).union(tbl.select((r) => ({ id: r.id.add(10), flag: r.id.gt(1) }))).sortBy("id");
  const uCompiled = u.sql();
  assert.equal(db.typed(uCompiled.sql, wireParams(uCompiled)).types["flag"], "Bool");
  assert.deepEqual(db.run(u), [
    { id: "1", flag: "true" },
    { id: "2", flag: "false" },
    { id: "11", flag: "false" },
    { id: "12", flag: "true" },
  ]);

  // latestBy over a computed Bool column preserves Bool type.
  const lb = tbl.assign((r) => ({ big: r.id.gt(1) })).latestBy({ key: "big", orderBy: "id" }).select("big", "id").sortBy("id");
  const lbCompiled = lb.sql();
  assert.equal(db.typed(lbCompiled.sql, wireParams(lbCompiled)).types["big"], "Bool");
  assert.deepEqual(db.run(lb), [{ big: "false", id: "1" }, { big: "true", id: "2" }]);
});

test("S20, S10, S8, S9 [fixture]: asofJoin() matches backward/forward, exact/strict, post-match inclusive tolerance + scan pushdown, S10 tieBreak, validateMatch, empty on, Nullable/NaN/-0 keys, mixed Date/DateTime/DateTime64 precisions & timezones, empty sides, and info() origins identically across all join_algorithm, join_use_nulls, and aggregate_functions_null_for_empty settings (#233)", () => {
  db.exec(`CREATE TABLE market.af_l (
    id UInt8, sym Nullable(String), fk Float64, ts Nullable(DateTime64(3, 'UTC')), d Date
  ) ENGINE = Memory`);
  db.exec(`INSERT INTO market.af_l VALUES
    (1, 'SPY', -0.0, '2026-01-01 00:00:00.000', '2026-01-01'),
    (2, 'SPY',  0.0, '2026-01-01 00:00:01.000', '2026-01-02'),
    (3, 'SPY',  1.5, '2026-01-01 00:00:05.000', '2026-01-05'),
    (4, 'QQQ',  nan, '2026-01-01 00:00:02.000', '2026-01-03'),
    (5, NULL,   0.0, '2026-01-01 00:00:02.000', '2026-01-02'),
    (6, 'SPY',  0.0, NULL,                     '2026-01-02')`);

  db.exec(`CREATE TABLE market.af_r (
    sym Nullable(String), fk Float64, ts DateTime64(6, 'America/New_York'), d Date32, seq UInt32, px Float64, ok Nullable(Int32)
  ) ENGINE = Memory`);
  // America/New_York in January is UTC-5, so 2025-12-31 19:00:01.000000 NY == 2026-01-01 00:00:01.000000 UTC.
  db.exec(`INSERT INTO market.af_r VALUES
    ('SPY',  0.0, '2025-12-31 19:00:01.000000', '2026-01-01', 1, 100.0, 1),
    ('SPY',  0.0, '2025-12-31 19:00:01.000000', '2026-01-02', 2, 101.0, 0),
    ('SPY',  0.0, '2025-12-31 19:00:01.000000', '2026-01-02', 2, 102.0, 1),
    ('SPY',  1.5, '2025-12-31 19:00:03.000000', '2026-01-03', 1, 103.0, NULL),
    ('QQQ',  nan, '2025-12-31 19:00:02.000000', '2026-01-02', 1, 200.0, 1),
    (NULL,   0.0, '2025-12-31 19:00:02.000000', '2026-01-02', 1, 300.0, 1)`);

  const L = tableRef("market", "af_l", { id: t.UInt8, sym: t.Nullable(t.String), fk: t.Float64, ts: t.Nullable(t.DateTime64(3, "UTC")), d: t.Date });
  const R = tableRef("market", "af_r", { sym: t.Nullable(t.String), fk: t.Float64, ts: t.DateTime64(6, "America/New_York"), d: t.Date32, seq: t.UInt32, px: t.Float64, ok: t.Nullable(t.Int32) });

  // 1. Mixed precision + timezone, S10 dedup (seq=2 tie broken to px=102, ok=1), inclusive tolerance=2s, validateMatch,
  //    Nullable sym and Nullable ts unmatched -> NULL right columns and 'unmatched' status across ALL JOIN_SETTINGS and REDUCTION_SETTINGS.
  const q1 = L
    .asofJoin(R, {
      on: "sym",
      time: ["ts", "ts"],
      tolerance: "2s",
      tieBreak: "seq",
      validateMatch: { valid: (r) => r.ok.gt(0), as: "status" },
    })
    .select("id", "px", "ok", "status")
    .sortBy("id");
  const due1 = [
    { id: "1", px: null, ok: null, status: "unmatched" }, // 00:00:00 before earliest SPY 00:00:01
    { id: "2", px: "102", ok: "1", status: "valid" },     // exact 00:00:01 -> S10 winner (seq=2, px=102, ok=1)
    { id: "3", px: "103", ok: null, status: "invalid" },  // 00:00:05 matches 00:00:03 (diff == 2s inclusive), ok IS NULL -> invalid
    { id: "4", px: "200", ok: "1", status: "valid" },     // exact QQQ 00:00:02
    { id: "5", px: null, ok: null, status: "unmatched" }, // NULL sym never matches
    { id: "6", px: null, ok: null, status: "unmatched" }, // NULL ts never matches
  ];
  for (const settings of [...JOIN_SETTINGS, ...REDUCTION_SETTINGS]) {
    assert.deepEqual(db.run(q1, settings), due1, JSON.stringify(settings));
  }
  const c1 = q1.sql();
  assert.deepEqual(db.typed(c1.sql, wireParams(c1)).types, {
    id: "UInt8",
    px: "Nullable(Float64)",
    ok: "Nullable(Int32)",
    status: "Enum8('valid' = 1, 'invalid' = 2, 'unmatched' = 3)",
  });

  // 2. Forward + allowExact: false + inner + exact DESCRIBE types under aggregate_functions_null_for_empty=1.
  const q2 = L
    .asofJoin(R, {
      on: "sym",
      time: ["ts", "ts"],
      how: "inner",
      direction: "forward",
      allowExact: false,
      tolerance: "2s",
      tieBreak: "seq",
      validateMatch: { valid: (r) => r.ok.gt(0), as: "status" },
    })
    .select("id", "px", "status")
    .sortBy("id");
  const due2 = [
    { id: "1", px: "102", status: "valid" },   // 00:00:00 strictly before 00:00:01 (diff 1s <= 2s)
    { id: "2", px: "103", status: "invalid" }, // 00:00:01 strictly before 00:00:03 (diff 2s <= 2s), ok IS NULL -> invalid
  ];
  for (const settings of REDUCTION_SETTINGS) {
    assert.deepEqual(db.run(q2, settings), due2, JSON.stringify(settings));
  }
  const c2 = q2.sql();
  assert.deepEqual(db.typed(c2.sql, wireParams(c2)).types, {
    id: "UInt8",
    px: "Float64",
    status: "Enum8('valid' = 1, 'invalid' = 2, 'unmatched' = 3)",
  });

  // 3. Float join key: -0.0 equals 0.0 (S27) and NaN never matches NaN; Date vs Date32 timeline; scan bound pushdown matches rewrites: false.
  const q3 = L
    .filter((r) => r.d.ge("2026-01-02"))
    .asofJoin(R, { on: "fk", time: ["d", "d"], tolerance: "2d", tieBreak: "seq" })
    .select("id", "px")
    .sortBy("id");
  assert.deepEqual(db.run(q3), db.run(q3, undefined, { rewrites: false }), "tolerance scan bound pushdown preserves exact results (L3)");
  assert.deepEqual(db.run(q3), [
    { id: "2", px: "102" }, // fk=0.0 matches d='2026-01-02' (seq=2 wins over seq=1, S10 fallback px=102)
    { id: "3", px: "103" }, // fk=1.5 matches d='2026-01-03' (diff 2d inclusive)
    { id: "4", px: null },  // fk=NaN never matches fk=NaN
    { id: "5", px: "102" }, // fk=0.0
    { id: "6", px: "102" }, // fk=0.0
  ]);

  // -0.0 on left matches 0.0 on right.
  const qZero = L.filter((r) => r.id.eq(1)).asofJoin(R, { on: "fk", time: ["d", "d"], tieBreak: "seq" }).select("id", "px");
  assert.deepEqual(db.run(qZero), [{ id: "1", px: "100" }]);

  // 4. Empty on: [] matches across all symbols by time alone; empty left and empty right preserve exact schemas.
  const qNoOn = L.filter((r) => r.id.eq(4)).asofJoin(R, { time: ["ts", "ts"], allowExact: false, tieBreak: "seq" }).select("id", "px");
  assert.deepEqual(db.run(qNoOn), [{ id: "4", px: "102" }]); // QQQ at 00:00:02 strictly before -> SPY at 00:00:01!
  const qEmptyR = L.filter((r) => r.id.eq(1)).asofJoin(R.filter((r) => r.seq.gt(999)), { on: "sym", time: ["ts", "ts"], tieBreak: "unique" }).select("id", "px");
  assert.deepEqual(db.run(qEmptyR), [{ id: "1", px: null }]);
  const qEmptyL = L.filter((r) => r.id.gt(99)).asofJoin(R, { on: "sym", time: ["ts", "ts"], tieBreak: "seq" }).select("id", "px");
  assert.deepEqual(db.run(qEmptyL), []);

  // 5. Single-column left & single-column right (empty rOutCols: time column is also the only column).
  db.exec("CREATE TABLE market.af_1col (ts DateTime('UTC')) ENGINE = Memory");
  db.exec("INSERT INTO market.af_1col VALUES ('2026-01-01 00:00:01'), ('2026-01-01 00:00:05')");
  const one = tableRef("market", "af_1col", { ts: t.DateTime("UTC") });
  const q1col = one.asofJoin(one, { on: "ts", time: ["ts", "ts"], how: "inner", tieBreak: "unique" }).sortBy("ts");
  assert.deepEqual(db.run(q1col), [{ ts: "2026-01-01 00:00:01" }, { ts: "2026-01-01 00:00:05" }]);

  // 6. info() traces column origins through asofJoin.
  const info = q1.info();
  assert.equal(info.fields.find((c) => c.name === "id")?.origin?.table, "af_l");
  assert.equal(info.fields.find((c) => c.name === "px")?.origin?.table, "af_r");
  assert.equal(info.fields.find((c) => c.name === "status")?.origin, undefined);
});

test("T3, S18, L3 [fixture]: default by on ordered windows and Pass 2 widened scan predicate pushdown agree with rewrites: false on the engine (#231, decision 0090)", () => {
  db.exec("DROP TABLE IF EXISTS market.t3_push");
  db.exec("CREATE TABLE market.t3_push (sym String, ts DateTime64(3, 'UTC'), seq UInt64, v Int32) ENGINE = Memory");
  db.exec(`INSERT INTO market.t3_push VALUES
    ('A', '2026-01-10 00:00:00.000', 1, 100),
    ('A', '2026-01-10 00:06:00.000', 2, 10),
    ('A', '2026-01-10 00:10:00.000', 3, 20),
    ('A', '2026-01-10 00:12:00.000', 4, 30),
    ('A', '2026-01-10 00:25:00.000', 5, 999),
    ('B', '2026-01-10 00:08:00.000', 6, 50),
    ('B', '2026-01-10 00:11:00.000', 7, 60)
  `);
  const t3 = tableRef("market", "t3_push", {
    sym: t.String,
    ts: t.DateTime64(3, "UTC"),
    seq: t.UInt64,
    v: t.Int32,
  }).withRoles({ entityKeys: ["sym"], eventTime: "ts", tieBreakSeq: "seq", uniqueOrder: true });

  // 1. roll({ window: "5m" }) with default by ("sym") and default on ("ts"), filtered to [00:10, 00:15]:
  //    row at 00:06 (in [00:05, 00:10)) MUST feed the 00:10 window (10 + 20 = 30), while 00:00 (outside 5m) and 00:25 (after upper bound) are pruned!
  const qRoll = t3
    .assign((r) => ({ r5: r.v.sum().roll({ window: "5m" }) }))
    .filter((r) => r.sym.eq("A").and(r.ts.between("2026-01-10T00:10:00.000Z", "2026-01-10T00:15:00.000Z")))
    .select("seq", "r5")
    .sortBy("seq");
  assert.deepEqual(db.run(qRoll), db.run(qRoll, undefined, { rewrites: false }));
  assert.deepEqual(db.run(qRoll), [
    { seq: "3", r5: "30" }, // 00:06 (10) + 00:10 (20)
    { seq: "4", r5: "50" }, // 00:10 (20) + 00:12 (30) (00:06 is 6m earlier, outside 5m)
  ]);

  // 2. cum() with default by ("sym") and default orderBy (["ts", "seq"]): row at 00:00 (100) MUST still enter the cumulative sum!
  const qCum = t3
    .assign((r) => ({ c: r.v.sum().cum() }))
    .filter((r) => r.sym.eq("A").and(r.ts.between("2026-01-10T00:10:00.000Z", "2026-01-10T00:15:00.000Z")))
    .select("seq", "c")
    .sortBy("seq");
  assert.deepEqual(db.run(qCum), db.run(qCum, undefined, { rewrites: false }));
  assert.deepEqual(db.run(qCum), [
    { seq: "3", c: "130" }, // 100 + 10 + 20
    { seq: "4", c: "160" }, // 100 + 10 + 20 + 30
  ]);

  // 3. over() without by stays unpartitioned (sum of all 7 rows across A and B = 1269).
  const qOver = t3
    .assign((r) => ({ total: r.v.sum().over() }))
    .filter((r) => r.seq.eq(3))
    .select("seq", "total");
  assert.deepEqual(db.run(qOver), db.run(qOver, undefined, { rewrites: false }));
  assert.deepEqual(db.run(qOver), [{ seq: "3", total: "1269" }]);
});

test("V1, S5 [fixture]: limitBy lowers to LIMIT n [OFFSET m] BY with S5 float key canonicalization, NULL grouping, offset, n=0, and order preservation (#243, decision 0093)", () => {
  db.exec("DROP TABLE IF EXISTS market.v1_lb");
  db.exec("CREATE TABLE market.v1_lb (id UInt32, grp Nullable(String), fk Float64, v Int32) ENGINE = Memory");
  db.exec(`INSERT INTO market.v1_lb VALUES
    (1, 'A', 0.0, 10),
    (2, 'A', -0.0, 20),
    (3, 'A', 0.0, 30),
    (4, 'B', nan, 40),
    (5, 'B', -nan, 50),
    (6, NULL, 1.5, 60),
    (7, NULL, 1.5, 70),
    (8, NULL, 1.5, 80)
  `);
  const lb = tableRef("market", "v1_lb", { id: t.UInt32, grp: t.Nullable(t.String), fk: t.Float64, v: t.Int32 });
  // S5: +0.0 and -0.0 are one group, NaN and -NaN are one group, NULLs are one group.
  const qFloat = lb.sortBy({ by: "v", dir: "desc" }, "id").limitBy(1, { by: "fk" }).select("id", "v");
  assert.deepEqual(db.run(qFloat), [
    { id: "8", v: "80" }, // fk=1.5 max v=80
    { id: "5", v: "50" }, // fk=NaN max v=50
    { id: "3", v: "30" }, // fk=+/-0 max v=30
  ]);
  // Offset + multi-row per group + NULL key grouping + downstream limit.
  const qOff = lb.sortBy("id").limitBy(2, { by: "grp", offset: 1 }).select("id", "grp");
  assert.deepEqual(db.run(qOff), [
    { id: "2", grp: "A" },
    { id: "3", grp: "A" },
    { id: "5", grp: "B" },
    { id: "7", grp: null },
    { id: "8", grp: null },
  ]);
  // limitBy followed by limit in one stage.
  const qThenLimit = lb.sortBy("id").limitBy(2, { by: "grp" }).limit(3).select("id", "grp");
  assert.deepEqual(db.run(qThenLimit), [
    { id: "1", grp: "A" },
    { id: "2", grp: "A" },
    { id: "4", grp: "B" },
  ]);
  // n = 0 returns 0 rows.
  assert.deepEqual(db.run(lb.sortBy("id").limitBy(0, { by: "grp" })), []);
});

test("J4, S6, S8, S9 [fixture]: how: 'full' outer join agrees across every join_algorithm and join_use_nulls with mixed key types, duplicates, NULLs, nullsEqual, and one-sided where (#244, decision 0093)", () => {
  db.exec("DROP TABLE IF EXISTS market.j4_l");
  db.exec("DROP TABLE IF EXISTS market.j4_r");
  db.exec("CREATE TABLE market.j4_l (k Nullable(Int32), lv LowCardinality(String), lf Float64) ENGINE = Memory");
  db.exec("CREATE TABLE market.j4_r (k Nullable(Int64), rv String, lf Int16) ENGINE = Memory");
  db.exec(`INSERT INTO market.j4_l VALUES
    (1, 'l1a', 1.5),
    (1, 'l1b', 2.5),
    (2, 'l2', -0.0),
    (NULL, 'lnull', 0.0)
  `);
  db.exec(`INSERT INTO market.j4_r VALUES
    (1, 'r1', 10),
    (3, 'r3a', 30),
    (3, 'r3b', 31),
    (NULL, 'rnull', 99)
  `);
  const jl = tableRef("market", "j4_l", { k: t.Nullable(t.Int32), lv: t.LowCardinality(t.String), lf: t.Float64 });
  const jr = tableRef("market", "j4_r", { k: t.Nullable(t.Int64), rv: t.String, lf: t.Int16 });

  const qStd = jl.join(jr, { on: "k", how: "full" }).sortBy("k", "lv", "rv");
  const expectedStd = [
    { k: "1", lv: "l1a", lf: "1.5", rv: "r1", lf_right: "10" },
    { k: "1", lv: "l1b", lf: "2.5", rv: "r1", lf_right: "10" },
    { k: "2", lv: "l2", lf: "-0", rv: null, lf_right: null },
    { k: "3", lv: null, lf: null, rv: "r3a", lf_right: "30" },
    { k: "3", lv: null, lf: null, rv: "r3b", lf_right: "31" },
    { k: null, lv: "lnull", lf: "0", rv: null, lf_right: null },
    { k: null, lv: null, lf: null, rv: "rnull", lf_right: "99" },
  ];
  // NULL-safe: NULL keys match each other.
  const qNullEq = jl.join(jr, { on: "k", how: "full", nullsEqual: true }).sortBy("k", "lv", "rv");
  const expectedNullEq = [
    { k: "1", lv: "l1a", lf: "1.5", rv: "r1", lf_right: "10" },
    { k: "1", lv: "l1b", lf: "2.5", rv: "r1", lf_right: "10" },
    { k: "2", lv: "l2", lf: "-0", rv: null, lf_right: null },
    { k: "3", lv: null, lf: null, rv: "r3a", lf_right: "30" },
    { k: "3", lv: null, lf: null, rv: "r3b", lf_right: "31" },
    { k: null, lv: "lnull", lf: "0", rv: "rnull", lf_right: "99" },
  ];
  // One-sided where (left-only + right-only): unmatched rows from BOTH sides survive!
  const qWhere = jl.join(jr, {
    on: "k",
    how: "full",
    where: (l, r) => [l.lv.ne("l1b"), r.rv.ne("r3b")],
  }).sortBy("k", "lv", "rv");
  const expectedWhere = [
    { k: "1", lv: "l1a", lf: "1.5", rv: "r1", lf_right: "10" },
    { k: "1", lv: "l1b", lf: "2.5", rv: null, lf_right: null },
    { k: "2", lv: "l2", lf: "-0", rv: null, lf_right: null },
    { k: "3", lv: null, lf: null, rv: "r3a", lf_right: "30" },
    { k: "3", lv: null, lf: null, rv: "r3b", lf_right: "31" },
    { k: null, lv: "lnull", lf: "0", rv: null, lf_right: null },
    { k: null, lv: null, lf: null, rv: "rnull", lf_right: "99" },
  ];

  for (const settings of JOIN_SETTINGS) {
    assert.deepEqual(db.run(qStd, settings), expectedStd, `full std ${JSON.stringify(settings)}`);
    assert.deepEqual(db.run(qNullEq, settings), expectedNullEq, `full nullsEqual ${JSON.stringify(settings)}`);
    assert.deepEqual(db.run(qWhere, settings), expectedWhere, `full where ${JSON.stringify(settings)}`);
  }
});

test("S9, L12 [fixture]: full outer join merges Decimal with 128-bit integers via toDecimal256 without Code 70 (#485)", () => {
  db.exec("CREATE TABLE market.j485_dec (k Decimal(9, 2), lv String) ENGINE = Memory");
  db.exec("CREATE TABLE market.j485_u128 (k UInt128, rv String) ENGINE = Memory");
  db.exec("CREATE TABLE market.j485_ni128 (k Nullable(Int128), rv Nullable(String)) ENGINE = Memory");
  db.exec("INSERT INTO market.j485_dec VALUES (1.00, 'd1'), (2.50, 'd2'), (5.00, 'd5')");
  db.exec("INSERT INTO market.j485_u128 VALUES (1, 'u1'), (340282366920938463463374607431768211455, 'umax')");
  db.exec("INSERT INTO market.j485_ni128 VALUES (-2, 'neg'), (1, 'i1'), (NULL, 'inull')");

  const dec = tableRef("market", "j485_dec", { k: t.Decimal(9, 2), lv: t.String });
  const u128 = tableRef("market", "j485_u128", { k: t.UInt128, rv: t.String });
  const ni128 = tableRef("market", "j485_ni128", { k: t.Nullable(t.Int128), rv: t.Nullable(t.String) });

  const qU = dec.join(u128, { on: "k", how: "full" }).sortBy("k", "lv", "rv");
  const expectedU = [
    { k: "1", lv: "d1", rv: "u1" },
    { k: "2.5", lv: "d2", rv: null },
    { k: "5", lv: "d5", rv: null },
    { k: "340282366920938463463374607431768211455", lv: null, rv: "umax" },
  ];
  const qI = dec.join(ni128, { on: "k", how: "full" }).sortBy("k", "lv", "rv");
  const expectedI = [
    { k: "-2", lv: null, rv: "neg" },
    { k: "1", lv: "d1", rv: "i1" },
    { k: "2.5", lv: "d2", rv: null },
    { k: "5", lv: "d5", rv: null },
    { k: null, lv: null, rv: "inull" },
  ];

  for (const settings of JOIN_SETTINGS) {
    assert.deepEqual(db.run(qU, settings), expectedU, `Decimal+UInt128 full ${JSON.stringify(settings)}`);
    assert.deepEqual(db.run(qI, settings), expectedI, `Decimal+Nullable(Int128) full ${JSON.stringify(settings)}`);
  }
});

test("S13, S14, S24, L9 [fixture]: NumericOps.round() performs exact half-to-even (roundBankers) across Float, Int, Decimal32..256, Nullable, scalar/agg/window, and special floats (#60, decision 0107)", () => {
  db.exec("DROP TABLE IF EXISTS market.m2_round");
  db.exec(`CREATE TABLE market.m2_round (
    id UInt8,
    f32 Float32,
    f64 Float64,
    nf64 Nullable(Float64),
    i32 Int32,
    u64 UInt64,
    d32 Decimal(9, 2),
    d64 Decimal(18, 4),
    d128 Decimal(38, 10),
    d256 Decimal(76, 4)
  ) ENGINE = Memory`);
  db.exec(`INSERT INTO market.m2_round VALUES
    (1, 0.5, 0.5, 0.5, 5, 15, toDecimal32('1.05', 2), toDecimal64('1.0500', 4), toDecimal128('1.0500000000', 10), toDecimal256('1000000000000000000000000000000000000000.0500', 4)),
    (2, 1.5, 1.5, 1.5, 15, 25, toDecimal32('1.15', 2), toDecimal64('1.1500', 4), toDecimal128('1.1500000000', 10), toDecimal256('1000000000000000000000000000000000000000.1500', 4)),
    (3, 2.5, 2.5, NULL, 25, 35, toDecimal32('1.25', 2), toDecimal64('1.2500', 4), toDecimal128('1.2500000000', 10), toDecimal256('1000000000000000000000000000000000000000.2500', 4)),
    (4, -1.5, -1.5, -2.5, -15, 45, toDecimal32('-1.35', 2), toDecimal64('-1.3500', 4), toDecimal128('-1.3500000000', 10), toDecimal256('-1000000000000000000000000000000000000000.3500', 4)),
    (5, nan, inf, -inf, -25, 0, toDecimal32('0.00', 2), toDecimal64('0.0000', 4), toDecimal128('0.0000000000', 10), toDecimal256('0.0000', 4))
  `);
  const tbl = tableRef("market", "m2_round", {
    id: t.UInt8,
    f32: t.Float32,
    f64: t.Float64,
    nf64: t.Nullable(t.Float64),
    i32: t.Int32,
    u64: t.UInt64,
    d32: t.Decimal(9, 2),
    d64: t.Decimal(18, 4),
    d128: t.Decimal(38, 10),
    d256: t.Decimal(76, 4),
  });
  const scalar = tbl.select((r) => ({
    id: r.id,
    f32_0: r.f32.round(),
    f64_0: r.f64.round(0),
    nf64_0: r.nf64.round(),
    i32_n1: r.i32.round(-1),
    u64_n1: r.u64.round(-1),
    d32_1: r.d32.round(1),
    d64_1: r.d64.round(1),
    d128_1: r.d128.round(1),
    d256_1: r.d256.round(1),
  })).sortBy("id");

  const expectedScalar = [
    { id: "1", f32_0: "0", f64_0: "0", nf64_0: "0", i32_n1: "0", u64_n1: "20", d32_1: "1", d64_1: "1", d128_1: "1", d256_1: "1000000000000000000000000000000000000000" },
    { id: "2", f32_0: "2", f64_0: "2", nf64_0: "2", i32_n1: "20", u64_n1: "20", d32_1: "1.2", d64_1: "1.2", d128_1: "1.2", d256_1: "1000000000000000000000000000000000000000.2" },
    { id: "3", f32_0: "2", f64_0: "2", nf64_0: null, i32_n1: "20", u64_n1: "40", d32_1: "1.2", d64_1: "1.2", d128_1: "1.2", d256_1: "1000000000000000000000000000000000000000.2" },
    { id: "4", f32_0: "-2", f64_0: "-2", nf64_0: "-2", i32_n1: "-20", u64_n1: "40", d32_1: "-1.4", d64_1: "-1.4", d128_1: "-1.4", d256_1: "-1000000000000000000000000000000000000000.4" },
    { id: "5", f32_0: "nan", f64_0: "inf", nf64_0: "-inf", i32_n1: "-20", u64_n1: "0", d32_1: "0", d64_1: "0", d128_1: "0", d256_1: "0" },
  ];

  // Aggregate and window contexts: round() preserves aggregate/window result type.
  const aggQ = tbl.filter((r) => r.id.le(4)).agg((r) => ({
    meanF: r.f64.mean().round(2),
    meanD: r.d32.mean().round(1),
  }));
  const winQ = tbl.filter((r) => r.id.le(3)).select((r) => ({
    id: r.id,
    wMean: r.f64.mean().over().round(2),
  })).sortBy("id");

  const runSettings: readonly Record<string, string | number>[] = [{}, { decimal_check_overflow: 0 }, { min_count_to_compile_expression: 0 }, { short_circuit_function_evaluation: "disable" }];
  for (const settings of runSettings) {
    assert.deepEqual(db.run(scalar, settings), expectedScalar, `round scalar ${JSON.stringify(settings)}`);
    assert.deepEqual(db.run(aggQ, settings), [{ meanF: "0.75", meanD: "0.5" }], `round agg ${JSON.stringify(settings)}`);
    assert.deepEqual(db.run(winQ, settings), [
      { id: "1", wMean: "1.5" },
      { id: "2", wMean: "1.5" },
      { id: "3", wMean: "1.5" },
    ], `round win ${JSON.stringify(settings)}`);
  }
});

test("§5.1, §5.4, §5.7, L9, L11 [fixture]: NumericOps scalar math built-ins (ln, exp, sqrt, erf, erfc) match ClickHouse across types, NULL/NaN/Inf, agg/window, formulas, safe mode, and toLocal() (decision 0127)", () => {
  db.exec("DROP TABLE IF EXISTS market.core_math");
  db.exec(`CREATE TABLE market.core_math (
    id UInt8,
    f64 Float64,
    nf64 Nullable(Float64),
    i32 Int32,
    d32 Decimal(9, 2)
  ) ENGINE = Memory`);
  db.exec(`INSERT INTO market.core_math VALUES
    (1, 1.0, 1.0, 4, 1.50),
    (2, 0.0, NULL, 1, 2.25),
    (3, -1.0, -1.0, 9, 0.25),
    (4, nan, inf, 16, 4.00),
    (5, -inf, 0.5, 0, 1.00)
  `);
  const tbl = tableRef("market", "core_math", {
    id: t.UInt8,
    f64: t.Float64,
    nf64: t.Nullable(t.Float64),
    i32: t.Int32,
    d32: t.Decimal(9, 2),
  });
  const scalar = tbl
    .select((r) => ({
      id: r.id,
      ln_f: r.f64.ln(),
      exp_f: r.f64.exp(),
      sqrt_f: r.f64.sqrt(),
      erf_f: r.f64.erf(),
      erfc_f: r.f64.erfc(),
      ln_n: r.nf64.ln(),
      sqrt_i: r.i32.sqrt(),
      ln_d: r.d32.ln(),
      exp_d: r.d32.exp(),
      erf_d: r.d32.erf(),
      erfc_d: r.d32.erfc(),
    }))
    .sortBy("id");

  // Safe mode accepts all 5 built-ins with empty allowFunctions and checkCausal() reports zero opaque nodes.
  const loaded = loadPlan(canonicalize(scalar.toIR()), { mode: "safe" });
  assert.equal(planHash(loaded), planHash(scalar.toIR()));
  const cert = scalar.checkCausal();
  assert.equal(cert.ok, true);
  assert.equal(cert.opaque.length, 0);

  // Formula syntax produces the exact same planHash as fluent builders.
  const viaFormula = tbl
    .select({
      id: expr`id`,
      ln_f: expr`ln(f64)`,
      exp_f: expr`exp(f64)`,
      sqrt_f: expr`sqrt(f64)`,
      erf_f: expr`erf(f64)`,
      erfc_f: expr`erfc(f64)`,
      ln_n: expr`ln(nf64)`,
      sqrt_i: expr`sqrt(i32)`,
      ln_d: expr`ln(d32)`,
      exp_d: expr`exp(d32)`,
      erf_d: expr`erf(d32)`,
      erfc_d: expr`erfc(d32)`,
    })
    .sortBy("id");
  assert.equal(planHash(viaFormula.toIR()), planHash(scalar.toIR()));

  // Aggregate reduction chaining works too (mean().sqrt(), sum().ln()).
  const aggQ = tbl.filter((r) => r.id.le(3)).agg((r) => ({
    s: r.i32.mean().sqrt(),
    e: r.d32.mean().exp(),
  }));

  const close = (got: string | null | undefined, want: number, tol: number, label: string): void => {
    const n = Number(got);
    assert.ok(got !== null && got !== undefined && Number.isFinite(n), `${label}: expected finite, got ${String(got)}`);
    assert.ok(Math.abs(n - want) <= tol, `${label}: got ${n}, want ${want} (diff=${Math.abs(n - want)})`);
  };

  const mathSettings: readonly Record<string, string | number>[] = [{}, { min_count_to_compile_expression: 0 }];
  for (const settings of mathSettings) {
    const rows = db.run(scalar, settings);
    assert.equal(rows.length, 5);
    // Row 1: f64=1, nf64=1, i32=4, d32=1.50
    close(rows[0]!.ln_f, 0, 1e-12, "ln(1)");
    close(rows[0]!.exp_f, Math.E, 1e-10, "exp(1)");
    close(rows[0]!.sqrt_f, 1, 1e-12, "sqrt(1)");
    close(rows[0]!.erf_f, 0.8427007929497149, 1e-12, "erf(1)");
    close(rows[0]!.erfc_f, 0.15729920705028513, 1e-12, "erfc(1)");
    close(rows[0]!.ln_n, 0, 1e-12, "ln(Nullable 1)");
    close(rows[0]!.sqrt_i, 2, 1e-12, "sqrt(Int32 4)");
    close(rows[0]!.ln_d, Math.log(1.5), 1e-8, "ln(Decimal 1.5)");
    close(rows[0]!.exp_d, Math.exp(1.5), 1e-10, "exp(Decimal 1.5)");
    close(rows[0]!.erf_d, 0.9661051464753108, 1e-12, "erf(Decimal 1.5)");
    close(rows[0]!.erfc_d, 0.033894853524689274, 1e-12, "erfc(Decimal 1.5)");
    // Row 2: f64=0, nf64=NULL
    assert.equal(rows[1]!.ln_f, "-inf");
    close(rows[1]!.exp_f, 1, 1e-12, "exp(0)");
    close(rows[1]!.sqrt_f, 0, 1e-12, "sqrt(0)");
    close(rows[1]!.erf_f, 0, 1e-12, "erf(0)");
    close(rows[1]!.erfc_f, 1, 1e-12, "erfc(0)");
    assert.equal(rows[1]!.ln_n, null);
    // Row 3: f64=-1
    assert.equal(rows[2]!.ln_f, "nan");
    close(rows[2]!.exp_f, Math.exp(-1), 1e-10, "exp(-1)");
    assert.equal(rows[2]!.sqrt_f, "nan");
    close(rows[2]!.erf_f, -0.8427007929497149, 1e-12, "erf(-1)");
    close(rows[2]!.erfc_f, 1.842700792949715, 1e-12, "erfc(-1)");
    // Row 4: f64=nan, nf64=inf
    assert.equal(rows[3]!.ln_f, "nan");
    assert.equal(rows[3]!.exp_f, "nan");
    assert.equal(rows[3]!.sqrt_f, "nan");
    assert.equal(rows[3]!.erf_f, "nan");
    assert.equal(rows[3]!.erfc_f, "nan");
    assert.equal(rows[3]!.ln_n, "inf");
    // Row 5: f64=-inf
    assert.equal(rows[4]!.ln_f, "nan");
    close(rows[4]!.exp_f, 0, 1e-12, "exp(-inf)");
    assert.equal(rows[4]!.sqrt_f, "nan");
    close(rows[4]!.erf_f, -1, 1e-12, "erf(-inf)");
    close(rows[4]!.erfc_f, 2, 1e-12, "erfc(-inf)");

    const aggRows = db.run(aggQ, settings);
    close(aggRows[0]!.s, Math.sqrt(14 / 3), 1e-12, "mean().sqrt()");
    // d32 is Decimal(9, 2), so S13 decimal mean rounds 4.00 / 3 to 1.33 before exp().
    close(aggRows[0]!.e, Math.exp(1.33), 1e-10, "mean().exp()");
  }
});

test("S15, S25, L9, L10 [fixture]: now() and dt.diff() agree across DateTime, DateTime64(0..9), mixed zones, pre-1970, year 2299, Date/Date32, Nullable, and untyped params (#50, #250, decision 0107)", () => {
  db.exec("DROP TABLE IF EXISTS market.m2_diff");
  db.exec(`CREATE TABLE market.m2_diff (
    id UInt8,
    dt_utc DateTime('UTC'),
    dt_ny DateTime('America/New_York'),
    ts0 DateTime64(0, 'UTC'),
    ts3 DateTime64(3, 'UTC'),
    ts9 DateTime64(9, 'UTC'),
    nts Nullable(DateTime64(3, 'UTC')),
    d Date,
    d32 Date32,
    nd32 Nullable(Date32)
  ) ENGINE = Memory`);
  db.exec(`INSERT INTO market.m2_diff VALUES
    (1, '2026-11-25 12:00:00', '2026-11-25 07:00:00', '2026-11-25 10:00:00', '2026-11-25 10:30:00.500', '2026-11-25 11:59:59.000000500', '2026-11-25 11:00:00.000', '2026-11-25', '2026-11-25', '2026-11-18'),
    (2, '2026-11-24 12:00:00', '2026-11-24 07:00:00', '1969-12-31 23:00:00', '2299-12-31 00:00:00.000', '1970-01-01 00:00:00.000000000', NULL, '2024-03-01', '1969-12-25', NULL)
  `);
  const tbl = tableRef("market", "m2_diff", {
    id: t.UInt8,
    dt_utc: t.DateTime("UTC"),
    dt_ny: t.DateTime("America/New_York"),
    ts0: t.DateTime64(0, "UTC"),
    ts3: t.DateTime64(3, "UTC"),
    ts9: t.DateTime64(9, "UTC"),
    nts: t.Nullable(t.DateTime64(3, "UTC")),
    d: t.Date,
    d32: t.Date32,
    nd32: t.Nullable(t.Date32),
  });
  const NOW = "2026-11-25T12:00:00Z";
  const q = tbl.select((r) => ({
    id: r.id,
    sameInstantZones: r.dt_utc.dt.diff(r.dt_ny, "s"),
    nowMinusTs0H: now().dt.diff(r.ts0, "h"),
    nowMinusTs3Ms: now().dt.diff(r.ts3, "ms"),
    nowMinusTs9Us: now().dt.diff(r.ts9, "us"),
    nowMinusTs9Ns: now().dt.diff(r.ts9, "ns"),
    ntsMinusTs0M: r.nts.dt.diff(r.ts0, "m"),
    paramDiffH: r.dt_utc.dt.diff(param("ref"), "h"),
    dateDays: r.d.dt.diff("2024-02-28", "d"),
    d32DiffD: r.d32.dt.diff("1970-01-01", "d"),
    nd32DiffW: r.d32.dt.diff(r.nd32, "w"),
    farFutureD: r.ts3.dt.diff("2299-12-30T00:00:00Z", "d"),
  })).bind({ ref: "2026-11-25T06:00:00Z" }).sortBy("id");

  const compiled = q.sql({ now: NOW });
  const runSettings: readonly Record<string, string>[] = [{}, { min_count_to_compile_expression: "0" }, { short_circuit_function_evaluation: "disable" }];
  for (const settings of runSettings) {
    const rows = db.query(compiled.sql, wireParams(compiled), settings);
    assert.equal(rows.length, 2);
    // Row 1: exact sub-second, same instant across UTC/NY, 1h/90m/etc., leap-year date diff.
    assert.equal(rows[0]!["sameInstantZones"], "0", JSON.stringify(settings));
    assert.equal(rows[0]!["nowMinusTs0H"], "2");
    assert.equal(rows[0]!["nowMinusTs3Ms"], "5399500");
    assert.equal(rows[0]!["nowMinusTs9Us"], "999999.5");
    assert.equal(rows[0]!["nowMinusTs9Ns"], "999999500");
    assert.equal(rows[0]!["ntsMinusTs0M"], "60");
    assert.equal(rows[0]!["paramDiffH"], "6");
    assert.equal(rows[0]!["nd32DiffW"], "1");
    // Row 2: pre-1970 negative ticks, year 2299 (no DECIMAL_OVERFLOW!), NULL propagation, 2024 leap day.
    assert.equal(rows[1]!["sameInstantZones"], "0");
    assert.equal(rows[1]!["ntsMinusTs0M"], null);
    assert.equal(rows[1]!["paramDiffH"], "-18");
    assert.equal(rows[1]!["dateDays"], "2", "2024-03-01 minus 2024-02-28 is 2 days (leap year)");
    assert.equal(rows[1]!["d32DiffD"], "-7", "1969-12-25 minus 1970-01-01 is -7 days");
    assert.equal(rows[1]!["nd32DiffW"], null);
    assert.equal(rows[1]!["farFutureD"], "1", "2299-12-31 minus 2299-12-30 works past year 2262");
  }
});

test("L8, L9 [fixture]: StringAccessors.str.concat() handles String, LowCardinality, Nullable, FixedString, UTF-8, and hostile values (#77, decision 0107)", () => {
  db.exec("DROP TABLE IF EXISTS market.m2_concat");
  db.exec(`CREATE TABLE market.m2_concat (
    id UInt8,
    s String,
    lc LowCardinality(String),
    ns Nullable(String),
    fs FixedString(4)
  ) ENGINE = Memory`);
  db.exec(`INSERT INTO market.m2_concat VALUES
    (1, 'alpha', 'LC', 'ok', 'AB'),
    (2, '日本', '', NULL, 'WXYZ')
  `);
  const tbl = tableRef("market", "m2_concat", {
    id: t.UInt8,
    s: t.String,
    lc: t.LowCardinality(t.String),
    ns: t.Nullable(t.String),
    fs: t.FixedString(4),
  });
  const q = tbl.select((r) => ({
    id: r.id,
    ref: lit("#", t.String).str.concat(r.id.cast(t.String), ":", r.s, "-", r.lc),
    withNull: r.s.str.concat("/", r.ns),
    withFixed: r.fs.str.concat("!"),
    hostile: r.s.str.concat("'\\", "🚀"),
  })).sortBy("id");
  const expected = [
    { id: "1", ref: "#1:alpha-LC", withNull: "alpha/ok", withFixed: "AB\0\0!", hostile: "alpha'\\🚀" },
    { id: "2", ref: "#2:日本-", withNull: null, withFixed: "WXYZ!", hostile: "日本'\\🚀" },
  ];
  const runSettings: readonly Record<string, string | number>[] = [{}, { min_count_to_compile_expression: 0 }, { short_circuit_function_evaluation: "disable" }];
  for (const settings of runSettings) {
    assert.deepEqual(db.run(q, settings), expected, `str.concat ${JSON.stringify(settings)}`);
  }
});

test("S2, L14 [fixture]: numbered t.Enum, t.Enum8, and t.Enum16 match ClickHouse negative and 16-bit codes, sort in code order, and enforce closed domains (#211, decision 0108)", () => {
  db.exec("DROP TABLE IF EXISTS market.m2_enums");
  db.exec(`CREATE TABLE market.m2_enums (
    id UInt8,
    e8 Enum8('b' = 1, 'a' = 2, 'c' = -3),
    e16 Enum16('hi' = 32767, 'lo' = -32768, 'mid' = 0)
  ) ENGINE = Memory`);
  db.exec(`INSERT INTO market.m2_enums VALUES
    (1, 'a', 'hi'),
    (2, 'b', 'mid'),
    (3, 'c', 'lo')
  `);
  const tbl = tableRef("market", "m2_enums", {
    id: t.UInt8,
    e8: t.Enum8({ b: 1, a: 2, c: -3 }),
    e16: t.Enum16({ hi: 32767, lo: -32768, mid: 0 }),
  });
  const sorted8 = tbl.select("id", "e8").sortBy("e8");
  const sorted16 = tbl.select("id", "e16").sortBy("e16");
  const filtered = tbl.filter((r) => [r.e8.is.c, r.e16.eq("lo")]).select("id", "e8", "e16");
  const runSettings: readonly Record<string, string | number>[] = [{}, { min_count_to_compile_expression: 0 }];
  for (const settings of runSettings) {
    // S2: Enum sorts by numeric code (-3 < 1 < 2 and -32768 < 0 < 32767), not label text.
    assert.deepEqual(db.run(sorted8, settings), [{ id: "3", e8: "c" }, { id: "2", e8: "b" }, { id: "1", e8: "a" }], `e8 sort ${JSON.stringify(settings)}`);
    assert.deepEqual(db.run(sorted16, settings), [{ id: "3", e16: "lo" }, { id: "2", e16: "mid" }, { id: "1", e16: "hi" }], `e16 sort ${JSON.stringify(settings)}`);
    assert.deepEqual(db.run(filtered, settings), [{ id: "3", e8: "c", e16: "lo" }], `enum filter ${JSON.stringify(settings)}`);
  }
  // Closed domain enforces E-VALUE for unknown labels.
  assert.throws(() => tbl.filter((r) => r.e8.eq("unknown" as never)), /E-VALUE/);
  assert.throws(() => tbl.filter((r) => r.e16.eq("unknown" as never)), /E-VALUE/);
});

test("L8, S25, S26 [fixture]: parameterized str.contains/startsWith/endsWith/like run cleanly across bound, omitted, flagged, and hostile inputs (#155, decision 0110)", () => {
  db.exec("DROP TABLE IF EXISTS market.m3_str_params");
  db.exec("CREATE TABLE market.m3_str_params (id UInt8, s String, ns Nullable(String)) ENGINE = Memory");
  db.exec(`INSERT INTO market.m3_str_params VALUES
    (1, 'alpha_beta', 'alpha_beta'),
    (2, 'alpha_gamma', NULL),
    (3, 'café_日本', 'café_日本'),
    (4, 'x''; DROP TABLE x; --', 'x''; DROP TABLE x; --')
  `);
  const tbl = tableRef("market", "m3_str_params", { id: t.UInt8, s: t.String, ns: t.Nullable(t.String) });
  const runSettings: readonly Record<string, string>[] = [{}, { min_count_to_compile_expression: "0" }];

  const qAll = tbl
    .filter((r) => [
      r.s.str.contains(param("q")),
      r.s.str.startsWith(param("pre")),
      r.s.str.endsWith(param("suf")),
      r.s.str.like(param("pat")),
    ])
    .select("id")
    .sortBy("id");
  const bound = qAll.bind({ q: "pha_", pre: "alpha", suf: "beta", pat: "%_b_ta" });
  const hostile = tbl.filter((r) => r.s.str.contains(param("q"))).select("id").bind({ q: "'; DROP TABLE x;" });
  const utf8 = tbl.filter((r) => [r.s.str.startsWith(param("p")), r.s.str.endsWith(param("e"))]).select("id").bind({ p: "café", e: "日本" });
  const opt = tbl.filter((r) => [r.s.str.contains(param.optional("q")), r.s.str.like(param.optional("pat"))]).select("id").sortBy("id");

  for (const settings of runSettings) {
    assert.deepEqual(db.run(bound, settings), [{ id: "1" }], `bound ${JSON.stringify(settings)}`);
    assert.deepEqual(db.run(hostile, settings), [{ id: "4" }], `hostile L8 ${JSON.stringify(settings)}`);
    assert.deepEqual(db.run(utf8, settings), [{ id: "3" }], `utf8 ${JSON.stringify(settings)}`);
    assert.deepEqual(db.run(opt.bind({ q: "alpha", pat: undefined }), settings), [{ id: "1" }, { id: "2" }], `opt bound ${JSON.stringify(settings)}`);
    assert.deepEqual(db.run(opt.bind({ q: undefined, pat: undefined }), settings), [{ id: "1" }, { id: "2" }, { id: "3" }, { id: "4" }], `opt omitted ${JSON.stringify(settings)}`);
    // Unbound optional parameters run via S26 presence flags.
    const flagged = opt.sql();
    assert.deepEqual(db.query(flagged.sql, { ...wireParams(flagged), ...setParams(opt as never, { pat: "%gamma" }) }, settings), [{ id: "2" }], `flagged set ${JSON.stringify(settings)}`);
    assert.deepEqual(db.query(flagged.sql, wireParams(flagged), settings), [{ id: "1" }, { id: "2" }, { id: "3" }, { id: "4" }], `flagged unset ${JSON.stringify(settings)}`);
  }
});

test("L8, L15 [fixture]: String parameters on Enum comparisons preserve MergeTree primary-key pruning while non-comparison Enum outputs keep Enum8 type (#56, decision 0110)", () => {
  db.exec("DROP TABLE IF EXISTS market.m3_enum_idx");
  db.exec(`CREATE TABLE market.m3_enum_idx (
    id UInt32,
    k Enum8('ready' = 1, 'doing' = 2, 'blocked' = 3, 'done' = 4),
    nk Nullable(Enum8('ready' = 1, 'doing' = 2, 'blocked' = 3, 'done' = 4))
  ) ENGINE = MergeTree ORDER BY k SETTINGS index_granularity = 1`);
  db.exec(`INSERT INTO market.m3_enum_idx
    SELECT number, ['ready','doing','blocked','done'][(number % 4) + 1],
           if(number % 5 = 0, NULL, ['ready','doing','blocked','done'][(number % 4) + 1])
    FROM numbers(64)`);
  const status = t.Enum("ready", "doing", "blocked", "done");
  const tbl = tableRef("market", "m3_enum_idx", { id: t.UInt32, k: status, nk: t.Nullable(status) });

  // 1. Primary-key granule pruning matches Enum8 typed parameter identically.
  const qEq = tbl.filter((r) => r.k.is.done).agg({ n: count() });
  const cEq = qEq.sql();
  assert.doesNotMatch(cEq.sql, /Enum8\(/);
  const explainStr = db.query(`EXPLAIN indexes = 1 ${cEq.sql}`, wireParams(cEq)).map((r) => Object.values(r)[0] ?? "").join("\n");
  assert.match(explainStr, /Condition: \(k in \[4, 4\]\)/, explainStr);
  assert.match(explainStr, /Granules: 17\/64/, explainStr);

  // 2. Repeated Enum comparisons & IN lists share parameters and return exact counts under default and JIT.
  const qCounts = tbl.agg((r) => ({
    done1: count().where(r.k.is.done),
    done2: count().where(r.k.eq("done")),
    active: count().where(r.k.isIn(["ready", "doing"])),
    empty: count().where(r.k.isIn([])),
  }));
  const runSettings: readonly Record<string, string>[] = [{}, { min_count_to_compile_expression: "0" }];
  for (const settings of runSettings) {
    assert.deepEqual(db.run(qCounts, settings), [{ done1: "16", done2: "16", active: "32", empty: "0" }], JSON.stringify(settings));
  }

  // 3. fillNull() on Nullable(Enum8) still keeps Enum8 result type (not widened to String).
  const qFill = tbl.select((r) => ({ filled: r.nk.fillNull("ready") })).limit(1);
  const cFill = qFill.sql();
  assert.equal(db.typed(cFill.sql, wireParams(cFill)).types["filled"], "Enum8('ready' = 1, 'doing' = 2, 'blocked' = 3, 'done' = 4)");
});

test("§6.1, §6.2 [fixture]: SimpleAggregateFunction(f, T) columns unwrap to T operators, keep typeText, and decode with zero schemaDrift over RowBinary and ArrowStream (#131, decision 0110)", async () => {
  db.exec("DROP DATABASE IF EXISTS m3_saf_db");
  db.exec("CREATE DATABASE m3_saf_db");
  db.exec(`CREATE TABLE m3_saf_db.rollup (
    k LowCardinality(String),
    s SimpleAggregateFunction(sum, UInt64),
    m SimpleAggregateFunction(max, DateTime('UTC')),
    opt SimpleAggregateFunction(anyLast, Nullable(String)),
    lc SimpleAggregateFunction(anyLast, LowCardinality(String))
  ) ENGINE = AggregatingMergeTree ORDER BY k`);
  db.exec(`INSERT INTO m3_saf_db.rollup VALUES
    ('a', 10, '2026-01-01 00:00:00', 'hi', 'tag1'),
    ('b', 25, '2026-01-02 12:30:00', NULL, 'tag2')`);

  const snap = pull(db, ["m3_saf_db"], { pulledAt: "2026-12-04T00:00:00Z", stats: false });
  const cols = snap.tables[0]!.columns;
  assert.deepEqual(cols.find((c) => c.name === "s")!.dtype, { kind: "simpleAggregateFunction", fn: "sum", inner: { kind: "int", bits: 64, signed: false } });
  assert.equal(cols.find((c) => c.name === "s")!.typeText, "SimpleAggregateFunction(sum, UInt64)");

  for (const codec of ["row_binary", "arrow_uncompressed"] as const) {
    const conn = buildConnection(snap, defaultCapabilities({ codec }), db.transport());
    const tbl = (conn.db as any).m3_saf_db.rollup;
    // Direct select preserves zero schemaDrift and decodes every SimpleAggregateFunction column cleanly.
    const raw = await tbl.select("k", "s", "m", "opt", "lc").sortBy("k").collect();
    assert.equal(raw.meta.schemaDrift, undefined, `${codec} direct select should have zero schemaDrift`);
    assert.deepEqual(
      [...raw.rows()].map((r: any) => ({ k: r.k, s: r.s, m: r.m.toISOString(), opt: r.opt, lc: r.lc })),
      [
        { k: "a", s: 10n, m: "2026-01-01T00:00:00Z", opt: "hi", lc: "tag1" },
        { k: "b", s: 25n, m: "2026-01-02T12:30:00Z", opt: null, lc: "tag2" },
      ],
      codec,
    );
    // Aggregations, arithmetic, ordering, and string matchers all operate as plain T.
    const agg = await tbl
      .filter((r: any) => r.s.gt(5))
      .agg((r: any) => ({ total: r.s.sum(), bumped: r.s.add(1).sum(), latest: r.m.max() }))
      .collect();
    assert.equal(agg.meta.schemaDrift, undefined, `${codec} agg should have zero schemaDrift`);
    assert.equal(agg.col("total").get(0), 35n, codec);
    assert.equal(agg.col("bumped").get(0), 37n, codec);
    assert.equal((agg.col("latest").get(0) as { toISOString(): string }).toISOString(), "2026-01-02T12:30:00Z", codec);
    await conn.disconnect();
  }
  db.exec("DROP DATABASE IF EXISTS m3_saf_db");
});

test("L8, L9, L11, L15 [fixture]: dictGet() (§4.3) validates offline, lowers with bound dict/attr params, guards nullable & composite keys on 26.8/26.11, stays non-opaque to ledger and checkCausal, and works in safe-mode loadPlan (O-20, decision 0111)", () => {
  const codeOf = (run: () => unknown): string => {
    try {
      run();
      return "ok";
    } catch (err) {
      assert.ok(err instanceof ChdfError, String(err));
      return err.code;
    }
  };
  db.exec("DROP DATABASE IF EXISTS m3_dict_db");
  db.exec("CREATE DATABASE m3_dict_db");
  try {
    db.exec(`CREATE TABLE m3_dict_db.venues_src (id UInt64, name String, tags Array(String)) ENGINE = Memory`);
    db.exec(`INSERT INTO m3_dict_db.venues_src VALUES (1, 'New York', ['lit','us']), (2, 'London', ['eu'])`);
    db.exec(`CREATE DICTIONARY m3_dict_db.venues (
      id UInt64,
      name String DEFAULT 'FALLBACK',
      tags Array(String) DEFAULT '[]'
    ) PRIMARY KEY id
      SOURCE(CLICKHOUSE(DB 'm3_dict_db' TABLE 'venues_src'))
      LAYOUT(FLAT())
      LIFETIME(0)`);

    db.exec(`CREATE TABLE m3_dict_db.rates_src (ccy String, tier UInt32, rate Float64) ENGINE = Memory`);
    db.exec(`INSERT INTO m3_dict_db.rates_src VALUES ('USD', 1, 1.0), ('EUR', 2, 1.08)`);
    db.exec(`CREATE DICTIONARY m3_dict_db.rates (
      ccy String,
      tier UInt32,
      rate Float64 DEFAULT -1.0
    ) PRIMARY KEY ccy, tier
      SOURCE(CLICKHOUSE(DB 'm3_dict_db' TABLE 'rates_src'))
      LAYOUT(COMPLEX_KEY_HASHED())
      LIFETIME(0)`);

    db.exec(`CREATE TABLE m3_dict_db.orders (
      id UInt32,
      ts DateTime64(3, 'UTC'),
      venue_id UInt32,
      opt_venue Nullable(UInt32),
      ccy Enum8('USD' = 1, 'EUR' = 2, 'GBP' = 3),
      lc_ccy LowCardinality(String),
      opt_ccy Nullable(String),
      tier UInt32,
      opt_tier Nullable(UInt32)
    ) ENGINE = Memory`);
    db.exec(`INSERT INTO m3_dict_db.orders VALUES
      (1, '2026-01-01 00:00:00.000', 1, 1, 'USD', 'USD', 'USD', 1, 1),
      (2, '2026-01-01 00:01:00.000', 2, 99, 'EUR', 'EUR', NULL, 2, 2),
      (3, '2026-01-01 00:02:00.000', 99, NULL, 'GBP', 'GBP', 'EUR', 1, NULL)`);

    const snap = pull(db, ["m3_dict_db"], { pulledAt: "2026-12-04T00:00:00Z", stats: false });
    assert.deepEqual(snap.dictionaries.map((d) => `${d.database}.${d.name}`).sort(), ["m3_dict_db.rates", "m3_dict_db.venues"]);
    const cat = catalog(snap);
    const orders = (cat.db as any).m3_dict_db.orders;

    const q = orders
      .select((r: any) => ({
        id: r.id,
        // Unqualified unambiguous dictionary name resolves to "m3_dict_db.venues" for L9 independence.
        v_raw: dictGet("venues", "name", r.venue_id),
        v_null: dictGet("m3_dict_db.venues", "name", r.venue_id, { orNull: true }),
        v_def: dictGet("m3_dict_db.venues", "name", r.venue_id, { default: param("fallback") }),
        // Nullable single key + compound nullable key expression (avoids ClickHouse 26.8 Code 349).
        opt_null: dictGet("m3_dict_db.venues", "name", r.opt_venue, { orNull: true }),
        opt_def: dictGet("m3_dict_db.venues", "name", r.opt_venue, { default: "NONE" }),
        opt_expr: dictGet("m3_dict_db.venues", "name", r.opt_venue.add(0), { orNull: true }),
        // Composite key with Enum -> String, LowCardinality(String), and Nullable key components (avoids 26.8/26.11 Code 349).
        r_enum: dictGet("m3_dict_db.rates", "rate", [r.ccy, r.tier], { orNull: true }),
        r_lc: dictGet("m3_dict_db.rates", "rate", [r.lc_ccy, r.tier], { default: 0.0 }),
        r_opt1: dictGet("m3_dict_db.rates", "rate", [r.opt_ccy, r.tier], { orNull: true }),
        r_opt2: dictGet("m3_dict_db.rates", "rate", [r.ccy, r.opt_tier], { default: -9.5 }),
      }))
      .sortBy("id")
      .bind({ fallback: "MISS" });

    const compiled: CompiledQuery = q.sql();
    // L8: dictionary and attribute names travel as bound String parameters, never interpolated string literals.
    assert.doesNotMatch(compiled.sql, /'m3_dict_db\.venues'|'m3_dict_db\.rates'|'venues'/);
    assert.ok(compiled.params.some((p) => p.type === "String" && p.value === "m3_dict_db.venues"));
    assert.ok(compiled.params.some((p) => p.type === "String" && p.value === "m3_dict_db.rates"));
    assert.ok(compiled.params.some((p) => p.name === "fallback" && p.type === "String" && p.value === "MISS"));
    // Zero opaque ledger entries.
    assert.equal(q.ledger().entries.filter((e: any) => e.verdict === "opaque").length, 0);
    // L11 & L15: safe-mode loadPlan + catalog.frame(plan) compiles to byte-identical SQL.
    const safeLoaded = loadPlan(canonicalize(q.toIR()), { mode: "safe" });
    assert.equal((cat.frame(safeLoaded) as any).bind({ fallback: "MISS" }).sql().sql, compiled.sql);

    // Execute across default and JIT-compiled expression settings.
    const expected = [
      { id: "1", v_raw: "New York", v_null: "New York", v_def: "New York", opt_null: "New York", opt_def: "New York", opt_expr: "New York", r_enum: "1", r_lc: "1", r_opt1: "1", r_opt2: "1" },
      { id: "2", v_raw: "London", v_null: "London", v_def: "London", opt_null: null, opt_def: "NONE", opt_expr: null, r_enum: "1.08", r_lc: "1.08", r_opt1: null, r_opt2: "1.08" },
      { id: "3", v_raw: "FALLBACK", v_null: null, v_def: "MISS", opt_null: null, opt_def: null, opt_expr: null, r_enum: null, r_lc: "0", r_opt1: null, r_opt2: null },
    ];
    for (const settings of [{}, { min_count_to_compile_expression: "0" }] as readonly Record<string, string>[]) {
      assert.deepEqual(db.run(q, settings), expected, JSON.stringify(settings));
    }

    // Transparency to checkCausal(): past/current key passes; look-ahead key is caught.
    const sequenced = orders.withRoles({ eventTime: "ts", tieBreakSeq: "id" });
    const causalOk = sequenced.assign((r: any) => ({ lbl: dictGet("m3_dict_db.venues", "name", r.venue_id, { orNull: true }) })).checkCausal();
    assert.equal(causalOk.ok, true);
    const causalBad = sequenced.assign((r: any) => ({ lbl: dictGet("m3_dict_db.venues", "name", r.venue_id.shift(-1), { orNull: true }) })).checkCausal();
    assert.equal(causalBad.ok, false);

    // Offline validation errors: E-NAME for missing dict/attr/ambiguous dict; E-TYPE for bad arity/types/orNull/default.
    assert.equal(codeOf(() => orders.select((r: any) => ({ x: dictGet("m3_dict_db.nope", "name", r.venue_id) })).sql()), "E-NAME");
    assert.equal(codeOf(() => orders.select((r: any) => ({ x: dictGet("m3_dict_db.venues", "no_attr", r.venue_id) })).sql()), "E-NAME");
    assert.equal(codeOf(() => orders.select((r: any) => ({ x: dictGet("m3_dict_db.rates", "rate", r.ccy) })).sql()), "E-TYPE");
    assert.equal(codeOf(() => orders.select((r: any) => ({ x: dictGet("m3_dict_db.venues", "name", r.lc_ccy) })).sql()), "E-TYPE");
    assert.equal(codeOf(() => orders.select((r: any) => ({ x: dictGet("m3_dict_db.venues", "tags", r.venue_id, { orNull: true }) })).sql()), "E-TYPE");
    assert.equal(codeOf(() => orders.select((r: any) => ({ x: dictGet("m3_dict_db.venues", "name", r.venue_id, { default: r.opt_ccy }) })).sql()), "E-TYPE");
    assert.equal(codeOf(() => orders.select((r: any) => ({ x: dictGet("m3_dict_db.venues", "name", r.venue_id, { orNull: true, default: "x" } as never) })).sql()), "E-TYPE");
    // Ambiguous unqualified dictionary across two databases fails with E-NAME.
    const dupSnap = {
      ...snap,
      dictionaries: [
        ...snap.dictionaries,
        { database: "other_db", name: "venues", keys: [["id", "UInt64"]] as const, attributes: [["name", "String"]] as const },
      ],
    };
    const dupOrders = (catalog(dupSnap as any).db as any).m3_dict_db.orders;
    assert.equal(codeOf(() => dupOrders.select((r: any) => ({ x: dictGet("venues", "name", r.venue_id) })).sql()), "E-NAME");
  } finally {
    db.exec("DROP DATABASE IF EXISTS m3_dict_db");
  }
});

test("L8 [fixture]: values() (§4.3, §4.5) hydrates ValueItem.label via dictGet from dimension labels, and live connect() introspects dictionaries separately from tables (O-20, decision 0111)", async () => {
  db.exec("DROP DATABASE IF EXISTS m3_lbl_db");
  db.exec("CREATE DATABASE m3_lbl_db");
  try {
    db.exec("CREATE TABLE m3_lbl_db.venues_src (id UInt64, name String) ENGINE = Memory");
    db.exec("INSERT INTO m3_lbl_db.venues_src VALUES (1, 'NYSE'), (2, 'NASDAQ')");
    db.exec(`CREATE DICTIONARY m3_lbl_db.venues (
      id UInt64,
      name String DEFAULT ''
    ) PRIMARY KEY id
      SOURCE(CLICKHOUSE(DB 'm3_lbl_db' TABLE 'venues_src'))
      LAYOUT(FLAT())
      LIFETIME(0)`);
    db.exec("CREATE TABLE m3_lbl_db.trades (venue_id Nullable(UInt32), px Float64) ENGINE = Memory");
    db.exec("INSERT INTO m3_lbl_db.trades VALUES (1, 10.0), (1, 11.0), (2, 20.0), (99, 30.0), (NULL, 40.0)");

    // Live connect() introspects Dictionary-engine rows into snapshot.dictionaries and keeps them out of info().tables.
    const conn = await connect({ url: "http://127.0.0.1:8123", transport: db.transport(), databases: ["m3_lbl_db"] });
    try {
      const tableNames = conn.info().tables.map((tb) => tb.table).sort();
      assert.deepEqual(tableNames, ["trades", "venues_src"]);

      // Direct dictGet works on a live-connected table without manual snapshot pulling.
      const direct = await (conn.db as any).m3_lbl_db.trades
        .assign((r: any) => ({ venue_name: dictGet("m3_lbl_db.venues", "name", r.venue_id, { orNull: true }) }))
        .sortBy("px")
        .collect();
      assert.deepEqual(
        [...direct.rows()].map((r: any) => r.venue_name),
        ["NYSE", "NYSE", "NASDAQ", null, null],
      );

      // Annotate dimension labels via conn.annotate() and check info() + values() with counts: true and counts: false.
      const labeledConn = conn.annotate([
        {
          database: "m3_lbl_db",
          table: "trades",
          roles: { dimensions: [["venue_id", { labels: { dictionary: "m3_lbl_db.venues", attribute: "name" } }]] },
        },
      ]);
      const tradesTbl = (labeledConn.db as any).m3_lbl_db.trades;
      const fieldInfo = tradesTbl.info().fields.find((f: any) => f.name === "venue_id");
      assert.deepEqual(fieldInfo.domain.labels, { dictionary: "m3_lbl_db.venues", attribute: "name" });

      const counted = await tradesTbl.values("venue_id", { counts: true, order: "value" });
      assert.deepEqual(counted.values, [
        { value: 1, count: 2n, label: "NYSE" },
        { value: 2, count: 1n, label: "NASDAQ" },
        { value: 99, count: 1n },
        { value: null, count: 1n },
      ]);

      const uncounted = await tradesTbl.values("venue_id", { counts: false });
      assert.deepEqual(uncounted.values, [
        { value: 1, label: "NYSE" },
        { value: 2, label: "NASDAQ" },
        { value: 99 },
        { value: null },
      ]);

      // Attached offline tableRef with withRoles() also resolves dictionaries from the connection.
      const attached = conn.attach(
        tableRef("m3_lbl_db", "trades", { venue_id: t.Nullable(t.UInt32), px: t.Float64 }).withRoles({
          dimensions: [["venue_id", { labels: { dictionary: "m3_lbl_db.venues", attribute: "name" } }]],
        }),
      );
      const fromAttached = await attached.values("venue_id", { counts: false, dropNull: true });
      assert.deepEqual(fromAttached.values, [
        { value: 1, label: "NYSE" },
        { value: 2, label: "NASDAQ" },
        { value: 99 },
      ]);
    } finally {
      await conn.disconnect();
    }
  } finally {
    db.exec("DROP DATABASE IF EXISTS m3_lbl_db");
  }
});

test("L6 [fixture]: values({ window }) and describe({ window }) (§4.5) narrow via eventTime before the discovery row bound, report complete=false with meta.asOf, and reject missing eventTime or calendar durations (O-22, decision 0111)", async () => {
  db.exec("DROP DATABASE IF EXISTS m3_win_db");
  db.exec("CREATE DATABASE m3_win_db");
  try {
    db.exec("CREATE TABLE m3_win_db.events (ts DateTime64(3, 'UTC'), tag String, val Int32) ENGINE = MergeTree ORDER BY ts");
    db.exec(`INSERT INTO m3_win_db.events VALUES
      ('2026-11-20 00:00:00.000', 'old_1', 100),
      ('2026-11-21 00:00:00.000', 'old_2', 200),
      ('2026-11-22 00:00:00.000', 'old_3', 300),
      ('2026-12-04 10:00:00.000', 'new_a', 10),
      ('2026-12-04 11:00:00.000', 'new_a', 20),
      ('2026-12-04 11:30:00.000', 'new_b', 30)`);

    const snap = pull(db, ["m3_win_db"], { pulledAt: "2026-12-04T12:00:00Z", stats: false });
    const fixedNow = "2026-12-04T12:00:00Z";
    const conn = buildConnection(snap, defaultCapabilities({ codec: "row_binary" }), db.transport(), { now: () => fixedNow });
    try {
      const events = (conn.db as any).m3_win_db.events.withRoles({ eventTime: "ts" });

      // values({ window: "1d" }) excludes old rows, reports complete=false, and stamps meta.asOf.
      const vals = await events.values("tag", { window: "1d", order: "value" });
      assert.deepEqual(vals.values, [
        { value: "new_a", count: 2n },
        { value: "new_b", count: 1n },
      ]);
      assert.equal(vals.complete, false);
      assert.equal(vals.meta.asOf, fixedNow);

      // Even with scan: "full", window samples a time slice rather than the whole frame -> complete remains false (L6).
      const valsFull = await events.values("tag", { window: "1d", scan: "full", order: "value" });
      assert.equal(valsFull.complete, false);
      assert.equal(valsFull.meta.asOf, fixedNow);

      // Window narrows BEFORE the discoveryRows cap: even with discoveryRows: 2 (smaller than the 3 old rows), only recent values are read.
      const valsTight = await events.values("tag", { window: "1d", budget: { discoveryRows: 2 } });
      assert.ok(valsTight.values.length > 0 && valsTight.values.every((v: any) => String(v.value).startsWith("new_")));
      assert.equal(valsTight.complete, false);

      // describe({ window: "1d" }) profiles only the 3 recent rows and reports complete=false + meta.asOf.
      const desc = await events.describe({ window: "1d", columns: ["tag", "val"] });
      assert.equal(desc.rows, 3n);
      assert.equal(desc.complete, false);
      assert.equal(desc.meta.asOf, fixedNow);
      const valSummary = desc.columns.find((c: any) => c.column === "val");
      assert.equal(valSummary.min, "10");
      assert.equal(valSummary.max, "30");

      // Without eventTime role, window fails with E-ROLE (decision 0215).
      const noTime = conn.attach(tableRef("m3_win_db", "events", { ts: t.DateTime64(3, "UTC"), tag: t.String, val: t.Int32 }));
      await assert.rejects(() => noTime.values("tag", { window: "1d" }), (e: unknown) => e instanceof ChdfError && e.code === "E-ROLE");
      await assert.rejects(() => noTime.describe({ window: "1d" }), (e: unknown) => e instanceof ChdfError && e.code === "E-ROLE");

      // Calendar durations are rejected with E-TYPE.
      await assert.rejects(() => events.values("tag", { window: "1mo" }), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
      await assert.rejects(() => events.describe({ window: "1mo" }), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
    } finally {
      await conn.disconnect();
    }
  } finally {
    db.exec("DROP DATABASE IF EXISTS m3_win_db");
  }
});

test("§10 staging [fixture]: multi-part MergeTree preserves §5.2 sort order across outer stages under max_threads 1 and 8 (#161, decision 0091)", () => {
  db.exec("DROP DATABASE IF EXISTS m5_order_db");
  db.exec("CREATE DATABASE m5_order_db");
  try {
    db.exec(`CREATE TABLE m5_order_db.items (
      part UInt8,
      id UInt32,
      sort_key UInt64,
      keep UInt8
    ) ENGINE = MergeTree ORDER BY (part, id)`);
    // Insert 4 separate parts (4,000 rows total) whose sort_key is a hash distinct from storage order.
    for (let p = 0; p < 4; p++) {
      db.exec(
        `INSERT INTO m5_order_db.items
         SELECT ${p}, number + ${p * 1000}, cityHash64(number + ${p * 1000}), toUInt8((number + ${p}) % 3 = 0)
         FROM numbers(1000)`,
      );
    }

    const items = tableRef("m5_order_db", "items", {
      part: t.UInt8,
      id: t.UInt32,
      sort_key: t.UInt64,
      keep: t.UInt8,
    });

    // Outer filter after inner sort + limit forces a second stage with propagated ORDER BY.
    const stagedFilter = items
      .sortBy("sort_key", "id")
      .limit(1500)
      .filter((r) => r.keep.eq(1))
      .select("id", "sort_key");

    // Outer assign + projection after inner sort + limit also opens a stage and preserves order.
    const stagedProj = items
      .sortBy("sort_key", "id")
      .limit(600)
      .assign((r) => ({ bucket: r.id.add(1) }))
      .select("id", "bucket");

    assert.match(stagedFilter.sql().sql, /ORDER BY .*ORDER BY /s, "outer stage must repeat ORDER BY (decision 0091)");

    const expectedFilter = db.query(
      `SELECT id, sort_key FROM (SELECT id, sort_key, keep FROM m5_order_db.items ORDER BY sort_key ASC, id ASC LIMIT 1500) WHERE keep = 1 ORDER BY sort_key ASC, id ASC`,
      {},
      { max_threads: "1" },
    );
    const expectedProj = db.query(
      `SELECT id, toUInt64(id) + 1 AS bucket FROM (SELECT id, sort_key FROM m5_order_db.items ORDER BY sort_key ASC, id ASC LIMIT 600) ORDER BY sort_key ASC, id ASC`,
      {},
      { max_threads: "1" },
    );

    assert.ok(expectedFilter.length > 400, "fixture should return >400 rows across parts");
    for (const max_threads of [1, 8] as const) {
      assert.deepEqual(db.run(stagedFilter, { max_threads }), expectedFilter, `stagedFilter order under max_threads=${max_threads}`);
      assert.deepEqual(db.run(stagedProj, { max_threads }), expectedProj, `stagedProj order under max_threads=${max_threads}`);
    }
  } finally {
    db.exec("DROP DATABASE IF EXISTS m5_order_db");
  }
});

test("§13 errors [fixture]: non-value E-TYPE and arr.map E-COMBO carry tailored suggestions instead of generic value-cast copy (#151)", () => {
  const sample = tableRef("market", "s151", {
    side: t.Enum("BUY", "SELL"),
    d: t.Date32,
    s: t.String,
    nums: t.Array(t.Int64),
    n: t.Int64,
  });

  // 1. Enum ordering
  assert.throws(
    () => sample.filter((r) => (r.side as unknown as { gt(v: string): unknown }).gt("BUY") as never),
    (e: unknown) =>
      e instanceof ChdfError &&
      e.code === "E-TYPE" &&
      !e.suggestion.includes("Pass a value the type can hold") &&
      e.suggestion.includes("eq()"),
  );
  // 2. Date time-of-day
  assert.throws(
    () => sample.assign((r) => ({ h: (r.d.dt as unknown as { hour(): unknown }).hour() as never })),
    (e: unknown) =>
      e instanceof ChdfError &&
      e.code === "E-TYPE" &&
      !e.suggestion.includes("Pass a value the type can hold") &&
      e.suggestion.includes("dt.year()"),
  );
  // 3. Arity error via takes()
  assert.throws(
    () => sample.assign((r) => ({ y: (r.d.dt.year as unknown as (a: number, b: number) => unknown)(1, 2) as never })),
    (e: unknown) =>
      e instanceof ChdfError &&
      e.code === "E-TYPE" &&
      !e.suggestion.includes("Pass a value the type can hold") &&
      e.suggestion.includes("Call dt.year with no arguments"),
  );
  // 4. 1-based slice index
  assert.throws(
    () => sample.assign((r) => ({ sub: r.s.str.slice(0, 2) })),
    (e: unknown) =>
      e instanceof ChdfError &&
      e.code === "E-TYPE" &&
      !e.suggestion.includes("Pass a value the type can hold") &&
      e.suggestion.includes("1-based"),
  );
  // 5. Window inside arr.map tells user to assign first
  assert.throws(
    () => sample.assign((r) => ({ mapped: r.nums.arr.map((x) => x.add(r.n.sum().over())) })),
    (e: unknown) =>
      e instanceof ChdfError &&
      e.code === "E-COMBO" &&
      e.suggestion.includes(".assign()"),
  );
});

test("L6/overflow [fixture]: PROBE_SQL reads outer-context max_result_rows and max_result_bytes from system.settings without scalar-subquery reset (#264)", async () => {
  const { PROBE_SQL, buildCapabilities } = await import("../src/probe.ts");
  // 1. Live unmodified probe() succeeds on both embedded chdb and HTTP ClickHouse servers.
  const live = await db.transport().probe();
  assert.ok(live.capabilities.serverVersion.length > 0);
  assert.ok(live.capabilities.overflow.some((o) => o.mode === "result"));

  // 2. E4-cloud (#264): ClickHouse resets max_result_rows/max_result_bytes to 0 inside scalar subqueries.
  // Passing SETTINGS on the exact PROBE_SQL query (before FORMAT) verifies top-level FROM system.settings
  // reports the real outer limits on both embedded and stateless HTTP ClickHouse servers.
  const canSet = db.query("SELECT toUInt8(readonly) AS ro FROM system.settings WHERE name = 'max_result_rows'")[0]?.["ro"] === "0";
  if (canSet) {
    const { concatBytes } = await import("../src/transport.ts");
    const baseSql = PROBE_SQL.replace(/ FORMAT RowBinaryWithNamesAndTypes$/, "");
    const res = await db.transport().execute({
      queryId: `probe-limits-${Date.now()}`,
      query: {
        planHash: "probe-limits",
        irVersion: "0.5.0",
        compilerVersion: "0.0.0",
        sql: baseSql,
        wireSql: PROBE_SQL,
        format: () => baseSql,
        toString: () => baseSql,
        codec: "row_binary",
        params: [],
        unbound: [],
        settings: [
          ["max_result_rows", "123456"],
          ["max_result_bytes", "987654321"],
          ["result_overflow_mode", "break"],
        ],
        opaque: [],
        map: [],
        relative: [],
        checks: [],
        ledger: { laws: [], entries: [] },
      },
      small: true,
    });
    const chunks: Uint8Array[] = [];
    for await (const c of res.batches) chunks.push(c);
    const caps = buildCapabilities(concatBytes(chunks), { headersReadable: true, exceptionTag: true, summaryReadable: true });
    const resOv = caps.overflow.find((o) => o.mode === "result");
    assert.ok(resOv, "result overflow state should be present");
    assert.equal(resOv.limit, "123456", "PROBE_SQL must report real outer max_result_rows, not scalar-subquery 0");
    assert.equal(resOv.value, "break");
    assert.equal(caps.settings.find((s) => s.name === "max_result_bytes")?.value, "987654321");
  }
});

test("S1, S3, S4 [fixture]: anyOrNull() lowering for orderless first()/last() over unique partitions handles values, NULLs, NaN, where(), windows, and empty inputs (#380)", () => {
  db.exec("CREATE TABLE market.uniq_part (k String, m1 Float64, m2 Nullable(Float64)) ENGINE = Memory");
  db.exec("INSERT INTO market.uniq_part VALUES ('a', 10.0, 1.5), ('b', 20.0, NULL), ('c', 30.0, nan)");

  const tbl = tableRef("market", "uniq_part", {
    k: t.String,
    m1: t.Float64,
    m2: t.Nullable(t.Float64),
  }).expect(law.unique("k"), { assume: true });

  const grouped = tbl
    .groupBy("k")
    .agg((r) => ({
      m1: r.m1.sum(),
      m2Last: r.m2.last(),
      m2First: r.m2.first(),
      m2Cond: r.m2.last().where(r.m1.gt(15)),
    }))
    .sortBy("k");

  assert.match(grouped.sql().sql, /\banyOrNull\(/);
  assert.deepEqual(db.run(grouped), [
    { k: "a", m1: "10", m2Last: "1.5", m2First: "1.5", m2Cond: null },
    { k: "b", m1: "20", m2Last: null, m2First: null, m2Cond: null },
    { k: "c", m1: "30", m2Last: "nan", m2First: "nan", m2Cond: "nan" },
  ]);

  const empty = tbl.filter((r) => r.k.eq("missing")).groupBy("k").agg((r) => ({ m2: r.m2.last() }));
  assert.deepEqual(db.run(empty), []);

  const windowed = tbl
    .select((r) => ({ k: r.k, m2: r.m2.last().over({ by: "k" }) }))
    .sortBy("k");
  assert.match(windowed.sql().sql, /\banyOrNull\(_chdf_0\.`m2`\) OVER \(PARTITION BY _chdf_0\.`k`\)/);
  assert.deepEqual(db.run(windowed), [
    { k: "a", m2: "1.5" },
    { k: "b", m2: null },
    { k: "c", m2: "nan" },
  ]);
});

test("S20, S8, L3 [fixture]: native ASOF LEFT/INNER JOIN fast path and no-tolerance bound pushdown agree across join_use_nulls=0/1, min_count_to_compile_expression=0, backward/forward, exact/strict, tolerance, empty on, and Enum8/LowCardinality/Nullable right columns (#395)", () => {
  db.exec(`CREATE TABLE market.af_fast_l (
    id UInt8, sym String, ts DateTime64(3, 'UTC'), d Date
  ) ENGINE = Memory`);
  db.exec(`INSERT INTO market.af_fast_l VALUES
    (1, 'SPY', '2026-01-01 00:00:00.000', '2026-01-01'),
    (2, 'SPY', '2026-01-01 00:00:01.000', '2026-01-02'),
    (3, 'SPY', '2026-01-01 00:00:05.000', '2026-01-05'),
    (4, 'QQQ', '2026-01-01 00:00:02.000', '2026-01-03')`);

  db.exec(`CREATE TABLE market.af_fast_r (
    sym String, ts DateTime64(6, 'America/New_York'), d Date32, px Float64,
    venue LowCardinality(String), tag Enum8('a' = 1, 'b' = 2), opt Nullable(Int32), flag Bool
  ) ENGINE = Memory`);
  db.exec(`INSERT INTO market.af_fast_r VALUES
    ('SPY', '2025-12-31 19:00:01.000000', '2026-01-02', 100.0, 'NYSE', 'a', 10, true),
    ('SPY', '2025-12-31 19:00:03.000000', '2026-01-03', 103.0, 'ARCA', 'b', NULL, false),
    ('QQQ', '2025-12-31 19:00:02.000000', '2026-01-02', 200.0, 'BATS', 'a', 20, true)`);

  const L = tableRef("market", "af_fast_l", { id: t.UInt8, sym: t.String, ts: t.DateTime64(3, "UTC"), d: t.Date });
  const R = tableRef("market", "af_fast_r", {
    sym: t.String,
    ts: t.DateTime64(6, "America/New_York"),
    d: t.Date32,
    px: t.Float64,
    venue: t.LowCardinality(t.String),
    tag: t.Enum("a", "b"),
    opt: t.Nullable(t.Int32),
    flag: t.Bool,
  });

  const profiles: readonly Record<string, number>[] = [
    { join_use_nulls: 0 },
    { join_use_nulls: 1 },
    { join_use_nulls: 0, min_count_to_compile_expression: 0 },
    { join_use_nulls: 1, min_count_to_compile_expression: 0 },
  ];

  // 1. Backward exact LEFT with tolerance=2s + mixed precision/TZ + LC/Enum8/Nullable/Bool right columns.
  const qLeft = L
    .asofJoin(R, { on: "sym", time: ["ts", "ts"], tolerance: "2s", tieBreak: "unique" })
    .select("id", "px", "venue", "tag", "opt", "flag")
    .sortBy("id");
  assert.match(qLeft.sql().sql, /\bASOF LEFT JOIN\b/);
  const dueLeft = [
    { id: "1", px: null, venue: null, tag: null, opt: null, flag: null },
    { id: "2", px: "100", venue: "NYSE", tag: "a", opt: "10", flag: "true" },
    { id: "3", px: "103", venue: "ARCA", tag: "b", opt: null, flag: "false" },
    { id: "4", px: "200", venue: "BATS", tag: "a", opt: "20", flag: "true" },
  ];
  for (const s of profiles) assert.deepEqual(db.run(qLeft, s), dueLeft, JSON.stringify(s));
  const cLeft = qLeft.sql();
  assert.deepEqual(db.typed(cLeft.sql, wireParams(cLeft)).types, {
    id: "UInt8",
    px: "Nullable(Float64)",
    venue: "Nullable(String)",
    tag: "Nullable(Enum8('a' = 1, 'b' = 2))",
    opt: "Nullable(Int32)",
    flag: "Nullable(Bool)",
  });

  // 2. Forward strict INNER with tolerance=2s.
  const qInner = L
    .asofJoin(R, { on: "sym", time: ["ts", "ts"], how: "inner", direction: "forward", allowExact: false, tolerance: "2s", tieBreak: "unique" })
    .select("id", "px", "tag", "flag")
    .sortBy("id");
  assert.match(qInner.sql().sql, /\bASOF INNER JOIN\b/);
  const dueInner = [
    { id: "1", px: "100", tag: "a", flag: "true" },
    { id: "2", px: "103", tag: "b", flag: "false" },
  ];
  for (const s of profiles) assert.deepEqual(db.run(qInner, s), dueInner, JSON.stringify(s));

  // 3. Empty on: [] (dummy equi-key) + backward strict.
  const qNoOn = L
    .filter((r) => r.id.eq(4))
    .asofJoin(R, { time: ["ts", "ts"], allowExact: false, tieBreak: "unique" })
    .select("id", "px");
  assert.match(qNoOn.sql().sql, /\bASOF LEFT JOIN\b/);
  for (const s of profiles) assert.deepEqual(db.run(qNoOn, s), [{ id: "4", px: "100" }], JSON.stringify(s));

  // 4. Empty right side preserves NULLs under both join_use_nulls=0 and 1.
  const qEmptyR = L
    .filter((r) => r.id.eq(2))
    .asofJoin(R.filter((r) => r.px.gt(999)), { on: "sym", time: ["ts", "ts"], tieBreak: "unique" })
    .select("id", "px", "tag");
  for (const s of profiles) assert.deepEqual(db.run(qEmptyR, s), [{ id: "2", px: null, tag: null }], JSON.stringify(s));

  // 5. No-tolerance upper/lower bound pushdown matches rewrites: false identically.
  const qBackBound = L
    .filter((r) => r.d.le("2026-01-03"))
    .asofJoin(R, { on: "sym", time: ["d", "d"], direction: "backward", tieBreak: "unique" })
    .select("id", "px")
    .sortBy("id");
  assert.deepEqual(db.run(qBackBound), db.run(qBackBound, undefined, { rewrites: false }));
  const qFwdBound = L
    .filter((r) => r.d.ge("2026-01-02"))
    .asofJoin(R, { on: "sym", time: ["d", "d"], direction: "forward", tieBreak: "unique" })
    .select("id", "px")
    .sortBy("id");
  assert.deepEqual(db.run(qFwdBound), db.run(qFwdBound, undefined, { rewrites: false }));
});

test("§5.4, S1, S8, L8, L9 [fixture]: lit(null, type) and formula null/isNull/notNull/fillNull execute cleanly across scalar types under default and JIT settings (decision 0136)", () => {
  const q = trades
    .filter((r) => r.symbol.eq("SPY"))
    .sortBy("ts", "qty")
    .limit(2)
    .select((r) => ({
      qty: r.qty,
      nInt: lit(null, t.Int64),
      nNullableInt: lit(null, t.Nullable(t.Int64)),
      nFloat: lit(null, t.Float64),
      nDec: lit(null, t.Decimal(18, 4)),
      nStr: lit(null, t.String),
      nTs: lit(null, t.DateTime64(3, "UTC")),
      nEnum: lit(null, t.Enum("BUY", "SELL")),
      nBool: lit(null, t.Bool),
      nUuid: lit(null, t.UUID),
      filled: lit(null, t.Int64).fillNull(42n),
      isN: lit(null, t.String).isNull(),
      arith: expr`price + null`,
      cond: when([[r.qty.gt(15), r.price]], lit(null, t.Float64)),
    }));
  const compiled = q.sql();
  assert.equal(compiled.params.length, 3, "only SPY, 42n, and 15 occupy parameter slots; typed NULLs emit zero params");
  assert.ok(!compiled.params.some((p) => p.value === "null"), "typed NULL must not occupy a parameter slot");

  const expectedTypes = {
    qty: "UInt32",
    nInt: "Nullable(Int64)",
    nNullableInt: "Nullable(Int64)",
    nFloat: "Nullable(Float64)",
    nDec: "Nullable(Decimal(18, 4))",
    nStr: "Nullable(String)",
    nTs: "Nullable(DateTime64(3, 'UTC'))",
    nEnum: "Nullable(Enum8('BUY' = 1, 'SELL' = 2))",
    nBool: "Nullable(Bool)",
    nUuid: "Nullable(UUID)",
    filled: "Int64",
    isN: "Bool",
    arith: "Nullable(Float64)",
    cond: "Nullable(Float64)",
  };
  const typedSessions: readonly Record<string, string>[] = [{}, { min_count_to_compile_expression: "0" }];
  for (const session of typedSessions) {
    const typed = db.typed(compiled.sql, wireParams(compiled), session);
    assert.deepEqual(typed.types, expectedTypes, JSON.stringify(session));
    assert.equal(typed.rows.length, 2);
    for (const row of typed.rows) {
      assert.equal(row["nInt"], null);
      assert.equal(row["nNullableInt"], null);
      assert.equal(row["nFloat"], null);
      assert.equal(row["nDec"], null);
      assert.equal(row["nStr"], null);
      assert.equal(row["nTs"], null);
      assert.equal(row["nEnum"], null);
      assert.equal(row["nBool"], null);
      assert.equal(row["nUuid"], null);
      assert.equal(row["filled"], "42");
      assert.equal(row["isN"], "true");
      assert.equal(row["arith"], null);
    }
  }
});

test("§5.5, L8, L9 [fixture]: parametric aggFn.*.with() (topK, topKWeighted, quantiles, groupArraySorted, windowFunnel, sequenceMatch, bound param, hostile string) executes in ClickHouse under default and JIT settings (decision 0136)", () => {
  db.exec(`CREATE TABLE market.b3_funnel (
    uid UInt32, ts UInt32, step String, weight UInt32, px Float64
  ) ENGINE = Memory`);
  db.exec(`INSERT INTO market.b3_funnel VALUES
    (1, 100, 'view', 1, 10.0),
    (1, 120, 'cart', 5, 20.0),
    (1, 150, 'buy',  9, 30.0),
    (2, 200, 'view', 2, 40.0),
    (2, 260, 'buy',  3, 50.0)`);
  const cat = catalog({
    ...snapshotOf([
      table("market", "b3_funnel", [
        ["uid", "UInt32"],
        ["ts", "UInt32"],
        ["step", "String"],
        ["weight", "UInt32"],
        ["px", "Float64"],
      ]),
    ]),
    functions: {
      scalar: [],
      aggregate: ["groupArraySorted", "quantiles", "sequenceMatch", "topK", "topKWeighted", "windowFunnel"] as never,
      combinators: ["If", "OrNull"],
    },
  });
  const F = cat.db.market!.b3_funnel!;

  const q = F.groupBy("uid")
    .agg((r) => ({
      topSteps: aggFn.topK.with(2)(r.step!),
      topW: aggFn.topKWeighted.with(1)(r.step!, r.weight!),
      sorted: aggFn.groupArraySorted.with(2)(r.step!),
      qs: aggFn.quantiles.with(0.5, 1.0)(r.px!),
      funnel: aggFn.windowFunnel.with(100)(r.ts!, r.step!.eq("view"), r.step!.eq("cart"), r.step!.eq("buy")),
      seqOk: aggFn.sequenceMatch.with("(?1)(?2)")(r.ts!, r.step!.eq("view"), r.step!.eq("cart")),
    }))
    .sortBy("uid");

  const runSessions: readonly Record<string, string | number>[] = [{}, { min_count_to_compile_expression: 0 }];
  for (const session of runSessions) {
    const rows = db.run(q, session);
    assert.equal(rows.length, 2);
    assert.equal(rows[0]!["uid"], "1");
    assert.equal(rows[0]!["topW"], "['buy']");
    assert.equal(rows[0]!["sorted"], "['buy','cart']");
    assert.equal(rows[0]!["funnel"], "3");
    assert.equal(rows[0]!["seqOk"], "1");
    assert.equal(rows[1]!["uid"], "2");
    assert.equal(rows[1]!["funnel"], "1");
    assert.equal(rows[1]!["seqOk"], "0");
  }

  // Bound parameter inside .with(param(...)) — total weights: buy=12, cart=5, view=3 (unambiguous).
  const qParam = F.agg((r) => ({ top: aggFn.topKWeighted.with(param("k", t.UInt64))(r.step!, r.weight!) })).bind({ k: 1n });
  assert.equal(db.run(qParam)[0]!["top"], "['buy']");

  // L8: hostile string parameter in sequenceMatch is safely parameterized (never interpolated into SQL)
  const hostile = "')(1); DROP TABLE market.b3_funnel; --";
  const qHostile = F.agg((r) => ({ m: aggFn.sequenceMatch.with(hostile)(r.ts!, r.step!.eq("view")) }));
  const compiledHostile = qHostile.sql();
  assert.ok(!compiledHostile.sql.includes("DROP TABLE"), "hostile string must never appear raw in SQL");
  assert.ok(compiledHostile.params.some((p) => p.value === hostile));
});

test("§5.2, §8.1, L9 [fixture]: scan.final() deduplicates ReplacingMergeTree rows standalone and inside joins (decision 0136)", () => {
  db.exec(`CREATE TABLE market.b3_rmt (
    k String, ver UInt64, v Int64
  ) ENGINE = ReplacingMergeTree(ver) ORDER BY k`);
  // Two separate inserts create two unmerged parts with duplicate key 'a'.
  db.exec(`INSERT INTO market.b3_rmt VALUES ('a', 1, 10), ('b', 1, 20)`);
  db.exec(`INSERT INTO market.b3_rmt VALUES ('a', 2, 99)`);

  db.exec(`CREATE TABLE market.b3_dim (k String, label String) ENGINE = Memory`);
  db.exec(`INSERT INTO market.b3_dim VALUES ('a', 'alpha'), ('b', 'beta')`);

  const Rmt = tableRef("market", "b3_rmt", { k: t.String, ver: t.UInt64, v: t.Int64 });
  const Dim = tableRef("market", "b3_dim", { k: t.String, label: t.String });

  const rawRows = db.run(Rmt.sortBy("k", "ver"));
  assert.equal(rawRows.length, 3, "without FINAL, both unmerged parts are visible");

  const finalQ = Rmt.final().sortBy("k");
  assert.match(finalQ.sql().sql, /FROM `market`\.`b3_rmt` AS _chdf_0 FINAL\b/);
  assert.deepEqual(db.run(finalQ), [
    { k: "a", ver: "2", v: "99" },
    { k: "b", ver: "1", v: "20" },
  ]);

  const joinedQ = Rmt.final().join(Dim, { on: "k", how: "inner" }).select("k", "v", "label").sortBy("k");
  assert.deepEqual(db.run(joinedQ), [
    { k: "a", v: "99", label: "alpha" },
    { k: "b", v: "20", label: "beta" },
  ]);
});

test("S20, S10, L3 [fixture]: asofJoin() takes native ASOF JOIN fast path automatically when right uniqueness on (on, time) is statically proved without tieBreak: 'unique' (decision 0136)", () => {
  db.exec(`CREATE TABLE market.b3_asof_l (id UInt8, sym String, ts DateTime64(3, 'UTC')) ENGINE = Memory`);
  db.exec(`INSERT INTO market.b3_asof_l VALUES
    (1, 'SPY', '2026-01-01 00:00:01.000'),
    (2, 'SPY', '2026-01-01 00:00:05.000'),
    (3, 'QQQ', '2026-01-01 00:00:02.000')`);

  db.exec(`CREATE TABLE market.b3_asof_r (sym String, ts DateTime64(3, 'UTC'), px Float64) ENGINE = Memory`);
  db.exec(`INSERT INTO market.b3_asof_r VALUES
    ('SPY', '2026-01-01 00:00:01.000', 100.0),
    ('SPY', '2026-01-01 00:00:01.000', 102.0),
    ('SPY', '2026-01-01 00:00:03.000', 105.0),
    ('QQQ', '2026-01-01 00:00:02.000', 200.0)`);

  const L = tableRef("market", "b3_asof_l", { id: t.UInt8, sym: t.String, ts: t.DateTime64(3, "UTC") });
  const R = tableRef("market", "b3_asof_r", { sym: t.String, ts: t.DateTime64(3, "UTC"), px: t.Float64 });

  // Right side aggregated by (sym, ts) proves uniqueness on (sym, ts) statically.
  const rightAgg = R.groupBy(["sym", "ts"]).agg((r) => ({ avgPx: r.px.mean() }));
  const qProved = L
    .asofJoin(rightAgg, { on: "sym", time: ["ts", "ts"], tolerance: "2s", tieBreak: "avgPx" })
    .select("id", "avgPx")
    .sortBy("id");
  assert.match(qProved.sql().sql, /\bASOF LEFT JOIN\b/);
  assert.doesNotMatch(qProved.sql().sql, /\bUNION ALL\b/);
  assert.deepEqual(db.run(qProved), [
    { id: "1", avgPx: "101" },
    { id: "2", avgPx: "105" },
    { id: "3", avgPx: "200" },
  ]);
});

test("§5.1, §5.2, L9, S8 [fixture]: arr.exists/all/distinct/sort/flatten and explode() (inner, as, outer under join_use_nulls=0 and 1, nested arrays) on ClickHouse (decision 0139)", () => {
  db.exec(`CREATE TABLE market.c3_arrays (
    id UInt8,
    nums Array(Nullable(Int32)),
    tags Array(String),
    nested Array(Array(Int32))
  ) ENGINE = Memory`);
  db.exec(`INSERT INTO market.c3_arrays VALUES
    (1, [NULL, 3, 1, NULL, 3, 2], ['b', 'a', 'b'], [[1, 2], [3]]),
    (2, [], [], []),
    (3, [NULL, 5], ['z'], [[], [4, 5]])`);

  const Arr = tableRef("market", "c3_arrays", {
    id: t.UInt8,
    nums: t.Array(t.Nullable(t.Int32)),
    tags: t.Array(t.String),
    nested: t.Array(t.Array(t.Int32)),
  });

  // 1. Higher-order array built-ins
  const qBuiltins = Arr.select((r) => ({
    id: r.id,
    hasGt2: r.nums.arr.exists((n) => n.gt(2)),
    allGt0: r.nums.arr.all((n) => n.gt(0)),
    allTagsLen: r.tags.arr.all((s) => s.str.len().ge(1)),
    uniqNums: r.nums.arr.distinct(),
    sortedNums: r.nums.arr.sort(),
    flat: r.nested.arr.flatten(),
  })).sortBy("id");
  assert.deepEqual(db.run(qBuiltins), [
    { id: "1", hasGt2: "true", allGt0: "false", allTagsLen: "true", uniqNums: "[3,1,2]", sortedNums: "[1,2,3,3,NULL,NULL]", flat: "[1,2,3]" },
    { id: "2", hasGt2: "false", allGt0: "true", allTagsLen: "true", uniqNums: "[]", sortedNums: "[]", flat: "[]" },
    { id: "3", hasGt2: "true", allGt0: "false", allTagsLen: "true", uniqNums: "[5]", sortedNums: "[5,NULL]", flat: "[4,5]" },
  ]);

  // 2. explode() inner (drops empty row 2), with { as }, and outer: true (preserves row 2 with NULL) under BOTH join_use_nulls = 0 and 1 (L9).
  const qInner = Arr.explode("tags", { as: "tag" }).select("id", "tag").sortBy("id", "tag");
  const qOuter = Arr.explode("tags", { as: "tag", outer: true }).select("id", "tag").sortBy("id", "tag");
  const qOuterNested = Arr.explode("nested", { as: "row", outer: true }).select("id", "row").sortBy("id");
  for (const join_use_nulls of both) {
    assert.deepEqual(db.run(qInner, { join_use_nulls }), [
      { id: "1", tag: "a" },
      { id: "1", tag: "b" },
      { id: "1", tag: "b" },
      { id: "3", tag: "z" },
    ]);
    assert.deepEqual(db.run(qOuter, { join_use_nulls }), [
      { id: "1", tag: "a" },
      { id: "1", tag: "b" },
      { id: "1", tag: "b" },
      { id: "2", tag: null },
      { id: "3", tag: "z" },
    ]);
    assert.deepEqual(db.run(qOuterNested, { join_use_nulls }), [
      { id: "1", row: "[1,2]" },
      { id: "1", row: "[3]" },
      { id: "2", row: "[]" },
      { id: "3", row: "[]" },
      { id: "3", row: "[4,5]" },
    ]);
  }
});

test("§5.1, §6.1, L8 [fixture]: t.JSON jsonPath() (native JSON and String columns) and t.Tuple tupleAt() on ClickHouse (decision 0139)", () => {
  db.exec(`CREATE TABLE market.c3_semi (
    id UInt8,
    doc JSON,
    raw String,
    pair Tuple(String, Nullable(Int64))
  ) ENGINE = Memory`);
  db.exec(`INSERT INTO market.c3_semi VALUES
    (1, '{"user":{"name":"Ada","age":36},"tags":["a","b"]}', '{"user":{"name":"Ada","age":36}}', ('alpha', 10)),
    (2, '{"user":{"name":"Bob","age":"not_an_int"}}', '{"user":{"name":"Bob"}}', ('beta', NULL)),
    (3, '{}', '{}', ('gamma', 30))`);

  const Semi = tableRef("market", "c3_semi", {
    id: t.UInt8,
    doc: t.JSON,
    raw: t.String,
    pair: t.Tuple(t.String, t.Nullable(t.Int64)),
  });

  const q = Semi.select((r) => ({
    id: r.id,
    docName: r.doc.jsonPath("user.name", t.String),
    docAge: r.doc.jsonPath("user.age", t.Int64),
    docMissing: r.doc.jsonPath("user.missing", t.Int64),
    rawName: r.raw.jsonPath("user.name", t.String),
    rawAge: r.raw.jsonPath("user.age", t.Int64),
    k: r.pair.tupleAt(1),
    v: r.pair.tupleAt(2),
  })).sortBy("id");

  assert.deepEqual(db.run(q), [
    { id: "1", docName: "Ada", docAge: "36", docMissing: null, rawName: "Ada", rawAge: "36", k: "alpha", v: "10" },
    { id: "2", docName: "Bob", docAge: null, docMissing: null, rawName: "Bob", rawAge: null, k: "beta", v: null },
    { id: "3", docName: null, docAge: null, docMissing: null, rawName: null, rawAge: null, k: "gamma", v: "30" },
  ]);
});

test("§5.2, S1 [fixture]: auto-staged windows in filter() and sortBy() (QUALIFY ergonomics) project only user columns on ClickHouse (decision 0139)", () => {
  db.exec(`CREATE TABLE market.c3_win (
    id UInt8,
    sym String,
    price Float64
  ) ENGINE = Memory`);
  db.exec(`INSERT INTO market.c3_win VALUES
    (1, 'A', 10),
    (2, 'A', 30),
    (3, 'A', 20),
    (4, 'B', 100),
    (5, 'B', 50),
    (6, 'C', 5)`);

  const W = tableRef("market", "c3_win", { id: t.UInt8, sym: t.String, price: t.Float64 }).withRoles({ entityKeys: ["id"], uniqueKeys: true });

  // Top-2 prices per symbol using rowNumber() directly inside filter(), sorted by partition sum directly inside sortBy().
  const qTop2 = W
    .filter((r) => rowNumber({ orderBy: [desc("price"), "id"] }).over({ by: r.sym }).le(2))
    .sortBy((r) => [desc(r.price.sum().over({ by: r.sym })), "sym", desc("price")]);

  const rows = db.run(qTop2);
  // Output columns must contain ONLY id, sym, price (no leaked _chdf_w0 aliases).
  assert.deepEqual(Object.keys(rows[0]!), ["id", "sym", "price"]);
  assert.deepEqual(rows, [
    { id: "4", sym: "B", price: "100" },
    { id: "5", sym: "B", price: "50" },
    { id: "2", sym: "A", price: "30" },
    { id: "3", sym: "A", price: "20" },
    { id: "6", sym: "C", price: "5" },
  ]);
});

test("S11, S19 [fixture]: O-5 exact Decimal quantile()/median() (incl. distinct, where, NULLs, empty) and S19 sort collate on ClickHouse (decision 0139)", () => {
  db.exec(`CREATE TABLE market.c3_dec_col (
    id UInt8,
    grp String,
    word String,
    px Nullable(Decimal(18, 2))
  ) ENGINE = Memory`);
  db.exec(`INSERT INTO market.c3_dec_col VALUES
    (1, 'A', 'b', 10.00),
    (2, 'A', 'A', 10.00),
    (3, 'A', 'c', 20.00),
    (4, 'A', 'a', 40.00),
    (5, 'A', 'B', NULL),
    (6, 'B', 'z', NULL)`);

  const T = tableRef("market", "c3_dec_col", {
    id: t.UInt8,
    grp: t.String,
    word: t.String,
    px: t.Nullable(t.Decimal(18, 2)),
  }).withRoles({ entityKeys: ["word"], uniqueKeys: true });

  // O-5: Exact Decimal quantile/median (R-7 linear interpolation):
  // Group A non-null values: [10, 10, 20, 40] -> median = 15, distinct = [10, 20, 40] -> distinct median = 20,
  // filtered (px > 10) = [20, 40] -> q25 = 25. Group B all NULL -> NULL.
  const qDec = T.groupBy("grp").agg((r) => ({
    med: r.px.median(),
    medDistinct: r.px.median().distinct(),
    q25Gt10: r.px.quantile(0.25).where(r.px.gt(10)),
  })).sortBy("grp");
  assert.deepEqual(db.run(qDec), [
    { grp: "A", med: "15", medDistinct: "20", q25Gt10: "25" },
    { grp: "B", med: null, medDistinct: null, q25Gt10: null },
  ]);

  // S19: Sort collate ('en' ICU locale ordering: a, A, b, B, c, z — distinct from ASCII A, B, a, b, c, z).
  const qCollate = T.select("word").sortBy({ by: "word", dir: "asc", nulls: "last", collate: "en" }, asc("word"));
  assert.match(qCollate.sql().sql, /ORDER BY _chdf_0\.`word` ASC NULLS LAST COLLATE 'en', _chdf_0\.`word` ASC NULLS LAST/);
  const words = db.run(qCollate).map((r) => r["word"]);
  assert.deepEqual(words, ["a", "A", "b", "B", "c", "z"]);

  // Window ORDER BY collate also compiles and executes cleanly.
  const qWinCollate = T
    .filter((r) => r.grp.eq("A"))
    .assign((r) => ({ rn: rowNumber({ orderBy: [{ by: "word", collate: "en" }, asc("word")] }).over({ by: r.grp }) }))
    .select("word", "rn")
    .sortBy("rn");
  assert.deepEqual(db.run(qWinCollate), [
    { word: "a", rn: "1" },
    { word: "A", rn: "2" },
    { word: "b", rn: "3" },
    { word: "B", rn: "4" },
    { word: "c", rn: "5" },
  ]);
});

test("S8 [fixture]: H2 P1 latestBy() and inner asofJoin() carrying Tuple/JSON execute cleanly on ClickHouse (#437)", () => {
  db.exec(`CREATE TABLE market.h2_comp (
    id UInt8,
    grp String,
    ts DateTime64(3, 'UTC'),
    pair Tuple(String, Int64),
    doc JSON
  ) ENGINE = Memory`);
  db.exec(`INSERT INTO market.h2_comp VALUES
    (1, 'A', '2026-01-01 00:00:00.000', ('old', 1), '{"k": 1}'),
    (2, 'A', '2026-01-02 00:00:00.000', ('new', 2), '{"k": 2}'),
    (3, 'B', '2026-01-01 00:00:00.000', ('only', 3), '{"k": 3}')`);

  const C = tableRef("market", "h2_comp", {
    id: t.UInt8,
    grp: t.String,
    ts: t.DateTime64(3, "UTC"),
    pair: t.Tuple(t.String, t.Int64),
    doc: t.JSON,
  }).withRoles({ entityKeys: ["id"], uniqueKeys: true });

  const lbRows = db.run(
    C.latestBy({ key: "grp", orderBy: ["ts", "id"] })
      .select((r) => ({ grp: r.grp, p1: r.pair.tupleAt(1), k: r.doc.jsonPath("k", t.Int64) }))
      .sortBy("grp"),
  );
  assert.deepEqual(lbRows, [
    { grp: "A", p1: "new", k: "2" },
    { grp: "B", p1: "only", k: "3" },
  ]);

  db.exec(`CREATE TABLE market.h2_left (
    grp String,
    ts DateTime64(3, 'UTC')
  ) ENGINE = Memory`);
  db.exec(`INSERT INTO market.h2_left VALUES
    ('A', '2026-01-02 12:00:00.000'),
    ('B', '2026-01-01 12:00:00.000')`);
  const L = tableRef("market", "h2_left", { grp: t.String, ts: t.DateTime64(3, "UTC") });
  const asofRows = db.run(
    L.asofJoin(C, { on: "grp", time: ["ts", "ts"], how: "inner", tieBreak: "id" })
      .select((r) => ({ grp: r.grp, p1: r.pair.tupleAt(1), k: r.doc.jsonPath("k", t.Int64) }))
      .sortBy("grp"),
  );
  assert.deepEqual(asofRows, [
    { grp: "A", p1: "new", k: "2" },
    { grp: "B", p1: "only", k: "3" },
  ]);
});

test("S19, S25, L8 [fixture]: Wave H string built-ins (replace, trim*, split, match, extract, pad*, position) execute accurately on ClickHouse (#459)", () => {
  db.exec(`CREATE TABLE market.h5_str (
    id UInt8,
    s String,
    ns Nullable(String),
    pat Nullable(String)
  ) ENGINE = Memory`);
  db.exec(`INSERT INTO market.h5_str VALUES
    (1, '  a-bb-é  ', 'k=42,v=7', 'bb'),
    (2, 'alpha', NULL, NULL),
    (3, 'éé', 'one', 'missing')`);

  const S = tableRef("market", "h5_str", {
    id: t.UInt8,
    s: t.String,
    ns: t.Nullable(t.String),
    pat: t.Nullable(t.String),
  });

  const rows = db.run(
    S.select((r) => ({
      id: r.id,
      rep: r.s.str.trim().str.replace("-", "_"),
      repEmpty: r.s.str.trim().str.replace("", "X"),
      repNull: r.s.str.trim().str.replace("a", r.pat),
      tl: r.s.str.trimLeft(),
      tr: r.s.str.trimRight(),
      sp: r.ns.str.split(","),
      spParam: r.ns.str.split(param("sep")),
      mt: r.s.str.match(param("rx")),
      exGrp: r.ns.str.extract("k=([0-9]+)"),
      exFull: r.s.str.extract("a-[a-z]+"),
      pl: r.s.str.trim().str.padLeft(4, "0"),
      pr: r.s.str.trim().str.padRight(3, "_"),
      pos: r.s.str.trim().str.position("é"),
      posNull: r.s.str.trim().str.position(r.pat),
    }))
      .bind({ sep: "=", rx: "^\\s*a" })
      .sortBy("id"),
  );

  assert.deepEqual(rows, [
    {
      id: "1",
      rep: "a_bb_é",
      repEmpty: "a-bb-é",
      repNull: "bb-bb-é",
      tl: "a-bb-é  ",
      tr: "  a-bb-é",
      sp: "['k=42','v=7']",
      spParam: "['k','42,v','7']",
      mt: "true",
      exGrp: "42",
      exFull: "a-bb",
      pl: "a-bb",
      pr: "a-b",
      pos: "6",
      posNull: "3",
    },
    {
      id: "2",
      rep: "alpha",
      repEmpty: "alpha",
      repNull: null,
      tl: "alpha",
      tr: "alpha",
      sp: "[]",
      spParam: "[]",
      mt: "true",
      exGrp: null,
      exFull: "",
      pl: "alph",
      pr: "alp",
      pos: "0",
      posNull: null,
    },
    {
      id: "3",
      rep: "éé",
      repEmpty: "éé",
      repNull: "éé",
      tl: "éé",
      tr: "éé",
      sp: "['one']",
      spParam: "['one']",
      mt: "false",
      exGrp: "",
      exFull: "",
      pl: "00éé",
      pr: "éé_",
      pos: "1",
      posNull: "0",
    },
  ]);
});

test("S15, S16, S27 [fixture]: Wave H temporal built-ins (dayOfWeek, week, quarter, floorDate, format, parse) execute accurately on ClickHouse (#459)", () => {
  db.exec(`CREATE TABLE market.h5_dt (
    id UInt8,
    d Date,
    d32 Date32,
    ts DateTime64(3, 'UTC'),
    raw_dt String
  ) ENGINE = Memory`);
  db.exec(`INSERT INTO market.h5_dt VALUES
    (1, '2025-12-29', '1965-05-18', '2026-12-31 23:30:00.000', '2026-07-04 08:09:10'),
    (2, '2026-07-05', '1970-01-01', '2026-01-01 02:00:00.000', 'not-a-date')`);

  const D = tableRef("market", "h5_dt", {
    id: t.UInt8,
    d: t.Date,
    d32: t.Date32,
    ts: t.DateTime64(3, "UTC"),
    raw_dt: t.String,
  });

  const rows = db.run(
    D.select((r) => ({
      id: r.id,
      dowD: r.d.dt.dayOfWeek(),
      wkD: r.d.dt.week(),
      qD: r.d.dt.quarter(),
      dowNy: r.ts.dt.dayOfWeek({ tz: "America/New_York" }),
      wkNy: r.ts.dt.week({ tz: "America/New_York" }),
      qParis: r.ts.dt.quarter({ tz: "Europe/Paris" }),
      fdW: r.d.dt.floorDate("1w"),
      fdMo: r.d.dt.floorDate("1mo"),
      fdPre: r.d32.dt.floorDate("1q"),
      fdYr: r.d32.dt.floorDate("1y"),
      fmtD: r.d.dt.format("%Y/%m/%e"),
      fmtTs: r.ts.dt.format("%Y-%m-%d %H:%i", { tz: "America/New_York" }),
      pBest: r.raw_dt.dt.parse({ tz: "UTC" }),
      pFmt: r.raw_dt.dt.parse({ format: "%Y-%m-%d %H:%i:%S", type: t.Date }),
    })).sortBy("id"),
  );

  assert.deepEqual(rows, [
    {
      id: "1",
      dowD: "1",
      wkD: "1",
      qD: "4",
      dowNy: "4",
      wkNy: "53",
      qParis: "1",
      fdW: "2025-12-25",
      fdMo: "2025-12-01",
      fdPre: "1965-04-01",
      fdYr: "1965-01-01",
      fmtD: "2025/12/29",
      fmtTs: "2026-12-31 18:30",
      pBest: "2026-07-04 08:09:10.000",
      pFmt: "2026-07-04",
    },
    {
      id: "2",
      dowD: "7",
      wkD: "27",
      qD: "3",
      dowNy: "3",
      wkNy: "1",
      qParis: "1",
      fdW: "2026-07-02",
      fdMo: "2026-07-01",
      fdPre: "1970-01-01",
      fdYr: "1970-01-01",
      fmtD: "2026/07/5",
      fmtTs: "2025-12-31 21:00",
      pBest: null,
      pFmt: null,
    },
  ]);

  assert.throws(() => (D.c.ts as any).dt.floorDate("1d"), ChdfError);
  assert.throws(() => (D.c.d as any).dt.floorDate("1h"), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
  assert.throws(() => D.c.raw_dt.dt.parse({ tz: "UTC", type: t.Date }), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
});

test("S3, S11, S13, S14 [fixture]: Wave H numeric and general built-ins (floor, ceil, sign, log2, log10, coalesce, greatest, least) handle NULL/NaN/Decimals on ClickHouse (#459)", () => {
  db.exec(`CREATE TABLE market.h5_num (
    id UInt8,
    f Float64,
    nf Nullable(Float64),
    i Int32,
    dec Decimal(18, 2)
  ) ENGINE = Memory`);
  db.exec(`INSERT INTO market.h5_num VALUES
    (1, -2.25, NULL, -3, 12.34),
    (2, 8.75, 4.0, 10, -5.67),
    (3, nan, NULL, 0, 0.00)`);

  const N = tableRef("market", "h5_num", {
    id: t.UInt8,
    f: t.Float64,
    nf: t.Nullable(t.Float64),
    i: t.Int32,
    dec: t.Decimal(18, 2),
  });

  const q = N.select((r) => ({
    id: r.id,
    fl: r.f.floor(),
    cl: r.f.ceil(),
    flDec: r.dec.floor(),
    clDec: r.dec.ceil(),
    sgF: r.f.sign(),
    sgI: r.i.sign(),
    sgDec: r.dec.sign(),
    l2: r.nf.log2(),
    l10: r.i.cast(t.Float64).greatest(1).log10(),
    co: coalesce(null, r.nf, r.i.cast(t.Float64)),
    coAllNull: coalesce(r.nf, r.nf),
    gr: greatest(r.f, r.i, 0),
    le: least(r.f, r.nf, 5),
    grDec: r.dec.greatest(r.i),
  })).sortBy("id");
  const typed = db.typed(q.sql().sql, wireParams(q.sql()));
  assert.equal(typed.types["flDec"], "Decimal(18, 2)");
  assert.equal(typed.types["clDec"], "Decimal(18, 2)");

  assert.deepEqual(typed.rows, [
    {
      id: "1",
      fl: "-3",
      cl: "-2",
      flDec: "12",
      clDec: "13",
      sgF: "-1",
      sgI: "-1",
      sgDec: "1",
      l2: null,
      l10: "0",
      co: "-3",
      coAllNull: null,
      gr: "0",
      le: null,
      grDec: "12.34",
    },
    {
      id: "2",
      fl: "8",
      cl: "9",
      flDec: "-6",
      clDec: "-5",
      sgF: "1",
      sgI: "1",
      sgDec: "-1",
      l2: "2",
      l10: "1",
      co: "4",
      coAllNull: "4",
      gr: "10",
      le: "4",
      grDec: "10",
    },
    {
      id: "3",
      fl: "nan",
      cl: "nan",
      flDec: "0",
      clDec: "0",
      sgF: "1",
      sgI: "0",
      sgDec: "0",
      l2: null,
      l10: "0",
      co: "0",
      coAllNull: null,
      gr: "nan",
      le: null,
      grDec: "0",
    },
  ]);
});

test("S1, S2, S4, S21 [fixture]: Wave H window kernels (ntile, percentRank, cumeDist, nthValue) handle ties, 1-row, NULL, and empty partitions on ClickHouse (#459)", () => {
  db.exec(`CREATE TABLE market.h5_win (
    id UInt8,
    grp String,
    score UInt8,
    label Nullable(String)
  ) ENGINE = Memory`);
  db.exec(`INSERT INTO market.h5_win VALUES
    (1, 'A', 10, 'first'),
    (2, 'A', 10, NULL),
    (3, 'A', 20, 'third'),
    (4, 'A', 30, 'fourth'),
    (5, 'B', 50, 'solo')`);

  const W = tableRef("market", "h5_win", {
    id: t.UInt8,
    grp: t.String,
    score: t.UInt8,
    label: t.Nullable(t.String),
  }).expect(law.unique("id"), { assume: true });

  const rows = db.run(
    W.select((r) => ({
      id: r.id,
      grp: r.grp,
      q3: ntile(3, { orderBy: ["score", "id"] }).over({ by: r.grp }),
      pr: percentRank({ orderBy: ["score"] }).over({ by: r.grp }).round(4),
      cd: cumeDist({ orderBy: ["score"] }).over({ by: r.grp }).round(4),
      secondLbl: nthValue(r.label, 2, { orderBy: ["score", "id"] }).over({ by: r.grp }),
      thirdLbl: nthValue(r.label, 3, { orderBy: ["score", "id"] }).over({ by: r.grp }),
      oobLbl: nthValue(r.label, 5, { orderBy: ["score", "id"] }).over({ by: r.grp }),
    })).sortBy("id"),
  );

  assert.deepEqual(rows, [
    { id: "1", grp: "A", q3: "1", pr: "0", cd: "0.5", secondLbl: null, thirdLbl: "third", oobLbl: null },
    { id: "2", grp: "A", q3: "1", pr: "0", cd: "0.5", secondLbl: null, thirdLbl: "third", oobLbl: null },
    { id: "3", grp: "A", q3: "2", pr: "0.6667", cd: "0.75", secondLbl: null, thirdLbl: "third", oobLbl: null },
    { id: "4", grp: "A", q3: "3", pr: "1", cd: "1", secondLbl: null, thirdLbl: "third", oobLbl: null },
    { id: "5", grp: "B", q3: "1", pr: "0", cd: "1", secondLbl: null, thirdLbl: null, oobLbl: null },
  ]);

  const empty = db.run(
    W.filter((r) => r.grp.eq("NONE")).select((r) => ({
      q3: ntile(2, { orderBy: ["id"] }).over(),
      pr: percentRank({ orderBy: ["score"] }).over(),
      cd: cumeDist({ orderBy: ["score"] }).over(),
      nv: nthValue(r.label, 1, { orderBy: ["id"] }).over(),
    })),
  );
  assert.deepEqual(empty, []);
});

test("L8, L10 [fixture]: frame.insertInto() compiles L8-quoted, schema-validated INSERT INTO ... SELECT queries and executes cleanly on ClickHouse (#464)", () => {
  db.exec(`CREATE TABLE market.h5_src (id UInt32, label String, note Nullable(String)) ENGINE = Memory`);
  db.exec(`INSERT INTO market.h5_src VALUES (1, 'alpha', 'ok'), (2, 'beta', NULL)`);
  db.exec(`CREATE TABLE market.h5_dst (id UInt32, label String, note Nullable(String)) ENGINE = Memory`);

  const src = tableRef("market", "h5_src", { id: t.UInt32, label: t.String, note: t.Nullable(t.String) });
  const dst = tableRef("market", "h5_dst", { id: t.UInt32, label: t.String, note: t.Nullable(t.String) });
  const dstNonNullNote = tableRef("market", "h5_dst_nn", { id: t.UInt32, label: t.String, note: t.String });

  // Pure compile-only: parameterized values, L8 identifier escaping, settings, and target validation.
  const hostile = src.select("id", "label").insertInto({ database: "bad`db", table: "evil`; DROP TABLE x" }, { settings: { max_execution_time: 10 } });
  assert.match(hostile.sql, /^INSERT INTO `bad\\`db`\.`evil\\`; DROP TABLE x` \(`id`, `label`\) SELECT .* FROM `market`\.`h5_src`/);
  assert.deepEqual(hostile.settings, [["max_execution_time", "10"]]);

  const tableOnly = src.select("id", "label").insertInto({ table: "bare_target" });
  assert.match(tableOnly.sql, /^INSERT INTO `bare_target` \(`id`, `label`\) SELECT /);

  assert.throws(() => src.select("id").insertInto(dst, { columns: ["missing_col"] }), (e: unknown) => e instanceof ChdfError && e.code === "E-NAME");
  assert.throws(() => src.select("id", "label", "note").insertInto(dstNonNullNote), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
  assert.throws(() => src.select("id", "label").insertInto(dst, { columns: ["id"] }), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");

  const compiled = src
    .filter((r) => r.id.ge(param("minId")))
    .bind({ minId: 1 })
    .select("label", "id", "note")
    .insertInto(dst, { columns: ["label", "id", "note"] });
  assert.match(compiled.sql, /^INSERT INTO `market`\.`h5_dst` \(`label`, `id`, `note`\) SELECT /);
  assert.equal(compiled.params.length, 1);

  // Execute the compiled INSERT INTO ... SELECT on live ClickHouse and verify written rows.
  db.query(compiled.sql, wireParams(compiled));
  assert.deepEqual(db.run(dst.sortBy("id")), [
    { id: "1", label: "alpha", note: "ok" },
    { id: "2", label: "beta", note: null },
  ]);
});

test("S19, S25, L8 [fixture]: str.replaceRegex executes ClickHouse replaceRegexpAll semantics (#459)", () => {
  db.exec(`CREATE TABLE market.h5_regex_rep (
    id UInt8,
    display_name String,
    ns Nullable(String),
    fs FixedString(4)
  ) ENGINE = Memory`);
  db.exec(`INSERT INTO market.h5_regex_rep VALUES
    (1, 'Acme Corp #1!', 'k=42, v=7', 'ab'),
    (2, 'a\nb  éé 😀a😀', NULL, 'xy'),
    (3, 'foo bar baz', 'x=1', 'ab')`);

  const R = tableRef("market", "h5_regex_rep", {
    id: t.UInt8,
    display_name: t.String,
    ns: t.Nullable(t.String),
    fs: t.FixedString(4),
  });

  const q = R.select((r) => ({
    id: r.id,
    // Exact #459 motivating query + parameterized pattern/replacement + backreferences + literal $ + empty/UTF-8/NULL/FixedString
    norm: r.display_name.str.upper().str.replaceRegex("[^A-Z0-9]", ""),
    normParam: r.display_name.str.upper().str.replaceRegex(param("pat"), param("rep")),
    hostileParam: r.display_name.str.replaceRegex("foo", param("hostile")),
    groups: r.ns.str.replaceRegex("([a-z])=([0-9]+)", "[\\2:\\1:\\0:\\10]"),
    optGroup: r.display_name.str.replaceRegex("(foo)|(bar)", "<\\1:\\2>"),
    escapes: r.display_name.str.replaceRegex("(foo)", "\\\\1-\\x-\\"),
    dollarLit: r.display_name.str.replaceRegex("foo", "$& $1 $$"),
    emptyPat: r.display_name.str.replaceRegex("", "\\2"),
    dotNl: r.display_name.str.replaceRegex("a.b", "X"),
    emojiDot: r.display_name.str.replaceRegex(".", "x"),
    fsNul: r.fs.str.replaceRegex("\\x00", "_"),
  }))
    .bind({ pat: "[^A-Z0-9]", rep: "", hostile: "'; DROP TABLE market.h5_regex_rep; --" })
    .sortBy("id");

  const typed = db.typed(q.sql().sql, wireParams(q.sql()));
  assert.equal(typed.types["norm"], "String");
  assert.equal(typed.types["groups"], "Nullable(String)");
  assert.equal(typed.types["fsNul"], "String");
  assert.deepEqual(typed.rows, [
    {
      id: "1",
      norm: "ACMECORP1",
      normParam: "ACMECORP1",
      hostileParam: "Acme Corp #1!",
      groups: "[42:k:k=42:k0], [7:v:v=7:v0]",
      optGroup: "Acme Corp #1!",
      escapes: "Acme Corp #1!",
      dollarLit: "Acme Corp #1!",
      emptyPat: "Acme Corp #1!",
      dotNl: "Acme Corp #1!",
      emojiDot: "xxxxxxxxxxxxx",
      fsNul: "ab__",
    },
    {
      id: "2",
      norm: "ABA",
      normParam: "ABA",
      hostileParam: "a\nb  éé 😀a😀",
      groups: null,
      optGroup: "a\nb  éé 😀a😀",
      escapes: "a\nb  éé 😀a😀",
      dollarLit: "a\nb  éé 😀a😀",
      emptyPat: "a\nb  éé 😀a😀",
      dotNl: "X  éé 😀a😀",
      emojiDot: "xxxxxxxxxxx",
      fsNul: "xy__",
    },
    {
      id: "3",
      norm: "FOOBARBAZ",
      normParam: "FOOBARBAZ",
      hostileParam: "'; DROP TABLE market.h5_regex_rep; -- bar baz",
      groups: "[1:x:x=1:x0]",
      optGroup: "<foo:> <:bar> baz",
      escapes: "\\1-x-\\ bar baz",
      dollarLit: "$& $1 $$ bar baz",
      emptyPat: "foo bar baz",
      dotNl: "foo bar baz",
      emojiDot: "xxxxxxxxxxx",
      fsNul: "ab__",
    },
  ]);

  // Verify parameter safety (L8) when hostile string is matched in replacement.
  const hostileMatched = db.run(
    R.filter((r) => r.id.eq(3))
      .select((r) => ({ out: r.display_name.str.replaceRegex("foo", param("rep")) }))
      .bind({ rep: "'; DROP TABLE market.h5_regex_rep; --" }),
  );
  assert.deepEqual(hostileMatched, [{ out: "'; DROP TABLE market.h5_regex_rep; -- bar baz" }]);
});

test("L7, L8, L9, S25 [fixture]: scalar subquery() executes #495 queries, preserves MergeTree key pruning, prevents LowCardinality empty Code 125, and checks semiJoin multi-column parity (§5.1, §8.4, #495)", async () => {
  db.exec(`CREATE TABLE market.h5_sub_acct (
    account_no String,
    period UInt32,
    balance Int64,
    lc_tag LowCardinality(String),
    arr Array(UInt8),
    mp Map(String, UInt8),
    tup Tuple(UInt32, UInt32),
    js JSON
  ) ENGINE = MergeTree ORDER BY (period, account_no) SETTINGS index_granularity = 2`);
  db.exec(`INSERT INTO market.h5_sub_acct VALUES
    ('A1', 202501, 100, 'alpha', [1], {'k': 1}, (2025, 1), '{"a":1}'),
    ('A2', 202501, 200, 'beta', [2], {'k': 2}, (2025, 1), '{"a":2}'),
    ('A1', 202502, 250, 'gamma', [3], {'k': 3}, (2025, 2), '{"a":3}'),
    ('A2', 202502, 400, 'delta', [4], {'k': 4}, (2025, 2), '{"a":4}'),
    ('A1', 202503, 550, 'eps', [5], {'k': 5}, (2025, 3), '{"a":5}'),
    ('A3', 202503, 700, 'zeta', [6], {'k': 6}, (2025, 3), '{"a":6}')`);
  db.exec("CREATE TABLE market.h5_sub_empty (lc LowCardinality(String), period UInt32, n Nullable(UInt32), d Date) ENGINE = Memory");
  db.exec(`CREATE TABLE market.h5_sub_multi (
    account_no String,
    year UInt16,
    quarter UInt8,
    amount Int64
  ) ENGINE = Memory`);
  db.exec(`INSERT INTO market.h5_sub_multi VALUES
    ('A1', 2025, 3, 100),
    ('A1', 2025, 4, 250),
    ('A2', 2025, 4, 400),
    ('A2', 2025, 3, 50)`);

  const acct = tableRef("market", "h5_sub_acct", {
    account_no: t.String,
    period: t.UInt32,
    balance: t.Int64,
    lc_tag: t.LowCardinality(t.String),
    arr: t.Array(t.UInt8),
    mp: t.Map(t.String, t.UInt8),
    tup: t.Tuple(t.UInt32, t.UInt32),
    js: t.JSON,
  });
  const empty = tableRef("market", "h5_sub_empty", {
    lc: t.LowCardinality(t.String),
    period: t.UInt32,
    n: t.Nullable(t.UInt32),
    d: t.Date,
  });
  const multi = tableRef("market", "h5_sub_multi", {
    account_no: t.String,
    year: t.UInt16,
    quarter: t.UInt8,
    amount: t.Int64,
  });

  // 1. Exact #495 query + MergeTree PrimaryKey granule pruning via Frame.explain({ indexes: true }).
  const q495 = acct
    .filter((r) => [
      r.period.eq(subquery(acct.agg((x) => ({ m: x.period.max() })))),
      r.account_no.eq(param("n")),
    ])
    .select("account_no", "period", "balance")
    .bind({ n: "A1" });
  assert.deepEqual(db.run(q495), [{ account_no: "A1", period: "202503", balance: "550" }]);

  const snap = snapshotOf([
    {
      ...table("market", "h5_sub_acct", [
        ["account_no", "String"],
        ["period", "UInt32"],
        ["balance", "Int64"],
        ["lc_tag", "LowCardinality(String)"],
        ["arr", "Array(UInt8)"],
        ["mp", "Map(String, UInt8)"],
        ["tup", "Tuple(UInt32, UInt32)"],
        ["js", "JSON"],
      ]),
      engine: "MergeTree",
      sortingKey: ["period", "account_no"],
      primaryKey: ["period", "account_no"],
    },
  ]);
  const conn = await connect({ url: "http://engine.invalid", transport: db.transport(), snapshot: snap });
  try {
    const idxPlan = await conn.attach(q495).explain({ indexes: true });
    const gMatch = /Granules:\s*(\d+)\/(\d+)/.exec(idxPlan);
    assert.ok(gMatch && Number(gMatch[1]) < Number(gMatch[2]), `expected MergeTree PrimaryKey granule pruning in EXPLAIN:\n${idxPlan}`);
  } finally {
    await conn.disconnect();
  }

  // 2. Empty table 0-row subqueries (including LowCardinality(String) limit(1), agg, Nullable, Date) yield NULL cleanly without Code 125.
  const qEmpty = acct
    .filter((r) => r.account_no.eq("A1").and(r.period.eq(202503)))
    .select((r) => ({
      account_no: r.account_no,
      empty_lc: subquery(empty.select("lc").limit(1)),
      empty_u32: subquery(empty.agg((x) => ({ m: x.period.max() }))),
      empty_nu32: subquery(empty.select("n").limit(1)),
      empty_date: subquery(empty.select("d").limit(1)),
    }));
  assert.deepEqual(db.run(qEmpty), [
    { account_no: "A1", empty_lc: null, empty_u32: null, empty_nu32: null, empty_date: null },
  ]);

  // 3. Populated LowCardinality limit(1) with total order, parameter/param.optional inside subquery, unique-key filter, and assign/window/sortBy/join.where.
  const provedKeySub = acct
    .groupBy(["period", "account_no"])
    .agg((x) => ({ bal: x.balance.sum() }))
    .filter((x) => [x.period.eq(202501), x.account_no.eq("A2")])
    .select("bal");
  const qRich = acct
    .filter((r) => r.period.eq(202503))
    .select((r) => ({
      account_no: r.account_no,
      top_lc: subquery(acct.sortBy("period", "account_no").select("lc_tag").limit(1)),
      bound_inner: subquery(acct.filter((x) => x.account_no.eq(param("inner_n"))).agg((x) => ({ m: x.balance.max() }))),
      opt_inner_on: subquery(acct.filter((x) => x.account_no.eq(param.optional("opt_n"))).agg((x) => ({ m: x.balance.min() }))),
      unique_pinned: subquery(provedKeySub),
      win_gap: r.balance.sub(subquery(acct.agg((x) => ({ m: x.balance.min() })))).sum().over({ by: r.period }),
    }))
    .bind({ inner_n: "A3", opt_n: "A1" })
    .sortBy((r) => [r.account_no.asc(), r.bound_inner.desc()]);
  assert.deepEqual(db.run(qRich), [
    { account_no: "A1", top_lc: "alpha", bound_inner: "700", opt_inner_on: "100", unique_pinned: "200", win_gap: "1050" },
    { account_no: "A3", top_lc: "alpha", bound_inner: "700", opt_inner_on: "100", unique_pinned: "200", win_gap: "1050" },
  ]);

  // Omitted param.optional inside subquery compiles and runs without error.
  const qOptOff = acct
    .filter((r) => r.period.eq(202501).and(r.account_no.eq("A1")))
    .select(() => ({
      m: subquery(acct.filter((x) => x.account_no.eq(param.optional("opt_n"))).agg((x) => ({ m: x.balance.min() }))),
    }));
  assert.deepEqual(db.run(qOptOff), [{ m: "100" }]);

  // 4. Multi-column equality workaround: semiJoin on (year, quarter).
  const latestYrQtr = multi.sortBy(desc("year"), desc("quarter")).select("year", "quarter").limit(1);
  const latestMultiRows = db.run(
    multi.semiJoin(latestYrQtr, { on: ["year", "quarter"] }).select("account_no", "year", "quarter", "amount").sortBy("account_no"),
  );
  assert.deepEqual(latestMultiRows, [
    { account_no: "A1", year: "2025", quarter: "4", amount: "250" },
    { account_no: "A2", year: "2025", quarter: "4", amount: "400" },
  ]);

  // 5. Refusals: E-LAW (>1 row / limit(2) / assumed-only unique), E-TYPE (2-col), E-CAPABILITY (Array, Map, Tuple, JSON, opaque).
  const refusal = (run: () => unknown): ChdfError => {
    try {
      run();
      assert.fail("expected ChdfError");
    } catch (e) {
      assert.ok(e instanceof ChdfError, String(e));
      return e;
    }
  };
  assert.equal(refusal(() => acct.filter((r) => r.period.eq(subquery(acct.select("period")))).sql()).code, "E-LAW");
  assert.equal(refusal(() => acct.filter((r) => r.period.eq(subquery(acct.sortBy("period", "account_no").select("period").limit(2)))).sql()).code, "E-LAW");
  assert.equal(
    refusal(() =>
      acct
        .filter((r) =>
          r.balance.eq(subquery(acct.expect(law.unique("period", "account_no"), { assume: true }).filter((x) => [x.period.eq(202501), x.account_no.eq("A2")]).select("balance"))),
        )
        .sql(),
    ).code,
    "E-LAW",
  );
  assert.equal(refusal(() => subquery(acct.select("account_no", "period") as never)).code, "E-TYPE");
  for (const colName of ["arr", "mp", "tup", "js"] as const) {
    assert.equal(refusal(() => acct.assign(() => ({ x: subquery(acct.select(colName).limit(1) as never) })).sql()).code, "E-CAPABILITY", colName);
  }
  const opq = tableRef("market", "h5_sub_opq", { pt: t.opaque("Point") });
  assert.equal(refusal(() => acct.assign(() => ({ x: subquery(opq.select("pt").limit(1)) })).sql()).code, "E-CAPABILITY");
});

test("S3, S4, S5, S10, S27, L8, L9 [fixture]: groupArray, groupUniqArray, stringAgg, any, anyLast, agg-grain subquery(), isIn(frame), and scalar subquery CAST AS Nullable (§5.1, §5.3, #531)", async () => {
  db.exec(`DROP TABLE IF EXISTS market.c531_items`);
  db.exec(`DROP TABLE IF EXISTS market.c531_empty`);
  db.exec(`DROP TABLE IF EXISTS market.c531_filter`);
  db.exec(`
    CREATE TABLE market.c531_items (
      id UInt32,
      grp String,
      ts DateTime64(3, 'UTC'),
      tag Nullable(String),
      val Nullable(Float64),
      amt Nullable(Int64),
      flag Bool,
      dec Decimal(10, 2),
      uid UUID,
      ip4 IPv4,
      ip6 IPv6,
      st Enum8('a' = 1, 'b' = 2)
    ) ENGINE = MergeTree() ORDER BY (grp, id)
  `);
  db.exec(`CREATE TABLE market.c531_empty AS market.c531_items`);
  db.exec(`
    CREATE TABLE market.c531_filter (
      grp Nullable(String),
      val Nullable(Float64),
      st Nullable(String)
    ) ENGINE = Memory
  `);
  db.exec(`
    INSERT INTO market.c531_items VALUES
      (1, 'A', '2026-01-01 00:00:00.000', 'x',   1.0,  10,  true,  1.25, '00000000-0000-0000-0000-000000000001', '1.2.3.4', '::1', 'a'),
      (2, 'A', '2026-01-01 01:00:00.000', NULL,  -0.0, 20,  false, 2.50, '00000000-0000-0000-0000-000000000002', '1.2.3.5', '::2', 'b'),
      (3, 'A', '2026-01-01 02:00:00.000', 'x',   0.0,  10,  true,  1.25, '00000000-0000-0000-0000-000000000001', '1.2.3.4', '::1', 'a'),
      (4, 'A', '2026-01-01 03:00:00.000', 'y',   nan,  NULL, true, 3.00, '00000000-0000-0000-0000-000000000003', '1.2.3.6', '::3', 'a'),
      (5, 'B', '2026-01-01 00:00:00.000', NULL,  NULL, NULL, false, 0.00, '00000000-0000-0000-0000-000000000004', '1.2.3.7', '::4', 'b'),
      (6, 'C', '2026-01-01 00:00:00.000', '',    nan,  5,    true,  5.00, '00000000-0000-0000-0000-000000000005', '1.2.3.8', '::5', 'a')
  `);
  db.exec(`INSERT INTO market.c531_filter VALUES ('A', 0.0, 'a'), (NULL, NULL, NULL), ('Z', nan, 'z')`);

  const items = tableRef("market", "c531_items", {
    id: t.UInt32,
    grp: t.String,
    ts: t.DateTime64(3, "UTC"),
    tag: t.Nullable(t.String),
    val: t.Nullable(t.Float64),
    amt: t.Nullable(t.Int64),
    flag: t.Bool,
    dec: t.Decimal(10, 2),
    uid: t.UUID,
    ip4: t.IPv4,
    ip6: t.IPv6,
    st: t.Enum8({ a: 1, b: 2 }),
  }).expect(law.unique("id"), { assume: true });
  const empty = tableRef("market", "c531_empty", {
    id: t.UInt32,
    grp: t.String,
    ts: t.DateTime64(3, "UTC"),
    tag: t.Nullable(t.String),
    val: t.Nullable(t.Float64),
    amt: t.Nullable(t.Int64),
    flag: t.Bool,
    dec: t.Decimal(10, 2),
    uid: t.UUID,
    ip4: t.IPv4,
    ip6: t.IPv6,
    st: t.Enum8({ a: 1, b: 2 }),
  });
  const flt = tableRef("market", "c531_filter", {
    grp: t.Nullable(t.String),
    val: t.Nullable(t.Float64),
    st: t.Nullable(t.String),
  });

  const conn = await connect({ url: "http://engine.invalid", transport: db.transport() });
  const collectRows = async (frame: any): Promise<Record<string, any>[]> =>
    [...(await conn.attach(frame).collect()).rows()].map((row) => ({ ...row }));
  try {
    // 1. Collection & pick reductions (groupBy, where, distinct, float S5 dedup, empty/all-NULL -> NULL for stringAgg vs "" for [""]).
    const globalMeanAmt = items.agg((x) => ({ m: x.amt.mean() }));
    const grouped = await collectRows(
      items
        .groupBy("grp")
        .agg((r) => ({
          tags_w: r.tag.groupArray().where(r.flag.eq(true)),
          tags_uniq: r.tag.groupUniqArray(),
          tags_dist: r.tag.groupArray().distinct(),
          vals_uniq: r.val.groupUniqArray(),
          tags_csv: r.tag.stringAgg(","),
          tags_csv_uniq: r.tag.stringAgg("|").distinct(),
          st_csv: r.st.stringAgg("-").distinct(),
          any_tag: r.tag.any(),
          any_last_tag: r.tag.anyLast(),
          delta_amt: r.amt.mean().sub(subquery(globalMeanAmt)),
          rev_delta_amt: subquery(globalMeanAmt).sub(r.amt.mean()),
          coalesced_delta: r.amt.mean().sub(subquery(globalMeanAmt).coalesce(0)),
        }))
        .sortBy("grp"),
    );
    assert.equal(grouped.length, 3);
    const byGrp = new Map(grouped.map((row) => [row["grp"], row]));
    const rowA = byGrp.get("A")!;
    assert.deepEqual([...(rowA["tags_w"] as string[])].sort(), ["x", "x", "y"]);
    assert.deepEqual([...(rowA["tags_uniq"] as string[])].sort(), ["x", "y"]);
    assert.deepEqual([...(rowA["tags_dist"] as string[])].sort(), ["x", "y"]);
    // Float S5 dedup: -0.0 and +0.0 collapse into one 0; nan preserved once.
    const valsA = rowA["vals_uniq"] as (number | null)[];
    assert.equal(valsA.length, 3, `expected [0, 1, NaN], got ${JSON.stringify(valsA)}`);
    assert.equal(valsA.filter((v) => v === 0).length, 1);
    assert.equal(valsA.filter((v) => v === 1).length, 1);
    assert.equal(valsA.filter((v) => typeof v === "number" && Number.isNaN(v)).length, 1);
    assert.deepEqual((rowA["tags_csv"] as string).split(",").sort(), ["x", "x", "y"]);
    assert.deepEqual((rowA["tags_csv_uniq"] as string).split("|").sort(), ["x", "y"]);
    assert.deepEqual((rowA["st_csv"] as string).split("-").sort(), ["a", "b"]);
    assert.ok(["x", "y"].includes(rowA["any_tag"] as string));
    assert.ok(["x", "y"].includes(rowA["any_last_tag"] as string));
    // mean(amt for A) = (10+20+10)/3 = 13.3333..., globalMean = (10+20+10+5)/4 = 11.25
    assert.ok(Math.abs((rowA["delta_amt"] as number) - (40 / 3 - 11.25)) < 1e-9);
    assert.ok(Math.abs((rowA["rev_delta_amt"] as number) - (11.25 - 40 / 3)) < 1e-9);
    assert.ok(Math.abs((rowA["coalesced_delta"] as number) - (40 / 3 - 11.25)) < 1e-9);

    const rowB = byGrp.get("B")!;
    assert.deepEqual(rowB["tags_w"], []);
    assert.deepEqual(rowB["tags_uniq"], []);
    assert.equal(rowB["tags_csv"], null);
    assert.equal(rowB["tags_csv_uniq"], null);
    assert.equal(rowB["any_tag"], null);
    assert.equal(rowB["any_last_tag"], null);
    assert.equal(rowB["delta_amt"], null);

    const rowC = byGrp.get("C")!;
    assert.equal(rowC["tags_csv"], "");
    assert.equal(rowC["any_tag"], "");
    assert.equal(rowC["any_last_tag"], "");

    // 2. Empty table: stringAgg/any/anyLast -> NULL, groupArray/groupUniqArray -> [] (S4).
    const emptyAgg = await collectRows(
      empty.agg((r) => ({
        ga: r.tag.groupArray(),
        gua: r.tag.groupUniqArray(),
        sa: r.tag.stringAgg(","),
        a1: r.tag.any(),
        a2: r.tag.anyLast(),
      })),
    );
    assert.deepEqual(emptyAgg, [{ ga: [], gua: [], sa: null, a1: null, a2: null }]);

    // 3. Windows: over(), cum(), and stringAgg roll({ rows, minPeriods }).
    const winRows = await collectRows(
      items
        .filter((r) => r.grp.eq("A"))
        .select((r) => ({
          id: r.id,
          ga_cum: r.tag.groupArray().cum({ by: r.grp, orderBy: r.id }),
          gua_cum: r.tag.groupUniqArray().cum({ by: r.grp, orderBy: r.id }),
          sa_roll: r.tag.stringAgg(",").roll({ rows: 2, by: r.grp, orderBy: r.id, minPeriods: 2 }),
          sa_over: r.tag.stringAgg(",").over({ by: r.grp }),
        }))
        .sortBy("id"),
    );
    assert.deepEqual(winRows.map((r) => r["ga_cum"]), [["x"], ["x"], ["x", "x"], ["x", "x", "y"]]);
    assert.deepEqual(winRows.map((r) => r["gua_cum"]), [["x"], ["x"], ["x"], ["x", "y"]]);
    assert.deepEqual(winRows.map((r) => r["sa_roll"]), [null, null, null, "x,y"]);
    assert.deepEqual((winRows[0]!["sa_over"] as string).split(",").sort(), ["x", "x", "y"]);

    // 4. Empty scalar subquery CAST(... AS Nullable(...)) across Bool, Decimal, UUID, IPv4, IPv6, Enum8 (no Code 125 / quoting syntax error).
    const subTypes = await collectRows(
      items
        .filter((r) => r.id.eq(1))
        .select(() => ({
          e_bool: subquery(empty.select("flag").limit(1)),
          e_dec: subquery(empty.select("dec").limit(1)),
          e_uuid: subquery(empty.select("uid").limit(1)),
          e_ip4: subquery(empty.select("ip4").limit(1)),
          e_ip6: subquery(empty.select("ip6").limit(1)),
          e_enum: subquery(empty.select("st").limit(1)),
        })),
    );
    assert.deepEqual(subTypes, [{ e_bool: null, e_dec: null, e_uuid: null, e_ip4: null, e_ip6: null, e_enum: null }]);

    // 5. col.isIn(singleColFrame) inside OR, NOT, when(), nullable subqueries (L9), float -0/+0/NaN (S5/S27), and Enum vs String.
    const subRows = await collectRows(
      items
        .select((r) => ({
          id: r.id,
          grp_in: r.grp.isIn(flt.select("grp")),
          grp_or: r.grp.isIn(flt.select("grp")).or(r.grp.eq("C")),
          grp_not: r.grp.isIn(flt.select("grp")).not(),
          val_in: r.val.isIn(flt.select("val")),
          st_in: r.st.isIn(flt.select("st")),
          empty_in: r.grp.isIn(empty.select("grp")),
          label: when([[r.grp.isIn(flt.select("grp")), "hit"]], "miss"),
        }))
        .sortBy("id"),
    );
    assert.deepEqual(subRows, [
      { id: 1, grp_in: true,  grp_or: true,  grp_not: false, val_in: false, st_in: true,  empty_in: false, label: "hit" },
      // id=2 has val=-0.0 -> matches 0.0 in flt (S5)!
      { id: 2, grp_in: true,  grp_or: true,  grp_not: false, val_in: true,  st_in: false, empty_in: false, label: "hit" },
      { id: 3, grp_in: true,  grp_or: true,  grp_not: false, val_in: true,  st_in: true,  empty_in: false, label: "hit" },
      // id=4 has val=NaN -> does NOT match NaN in flt (S27)!
      { id: 4, grp_in: true,  grp_or: true,  grp_not: false, val_in: false, st_in: true,  empty_in: false, label: "hit" },
      // id=5 has val=NULL -> NULL IN (sub) is NULL even though flt contains NULL!
      { id: 5, grp_in: false, grp_or: false, grp_not: true,  val_in: null,  st_in: false, empty_in: false, label: "miss" },
      { id: 6, grp_in: false, grp_or: true,  grp_not: true,  val_in: false, st_in: true,  empty_in: false, label: "miss" },
    ]);
  } finally {
    await conn.disconnect();
  }

  // Refusals: distinct() on groupUniqArray/any/anyLast (E-COMBO), roll() on groupArray/groupUniqArray (E-CAPABILITY),
  // non-string stringAgg sep (E-TYPE), and multi-column/incompatible isIn(frame) (E-TYPE).
  const refusal = (run: () => unknown): ChdfError => {
    try {
      run();
      assert.fail("expected ChdfError");
    } catch (e) {
      assert.ok(e instanceof ChdfError, String(e));
      return e;
    }
  };
  assert.equal(refusal(() => items.agg((r) => ({ x: r.tag.groupUniqArray().distinct() })).sql()).code, "E-COMBO");
  assert.equal(refusal(() => items.agg((r) => ({ x: r.tag.any().distinct() })).sql()).code, "E-COMBO");
  assert.equal(refusal(() => items.agg((r) => ({ x: r.tag.anyLast().distinct() })).sql()).code, "E-COMBO");
  assert.equal(refusal(() => items.select((r) => ({ x: r.tag.groupArray().roll({ rows: 2, orderBy: r.id }) })).sql()).code, "E-CAPABILITY");
  assert.equal(refusal(() => items.select((r) => ({ x: r.tag.groupUniqArray().roll({ rows: 2, orderBy: r.id }) })).sql()).code, "E-CAPABILITY");
  assert.equal(refusal(() => items.agg((r) => ({ x: r.tag.stringAgg(123 as never) })).sql()).code, "E-TYPE");
  assert.equal(refusal(() => items.filter((r) => r.grp.isIn(flt.select("grp", "st") as never)).sql()).code, "E-TYPE");
  assert.equal(refusal(() => items.filter((r) => r.amt.isIn(flt.select("grp") as never)).sql()).code, "E-TYPE");
  assert.equal(refusal(() => items.agg((r) => ({ x: r.amt.mean().sub(r.amt as never) })).sql()).code, "E-COMBO");
  // S10 advisory on any()/anyLast() without uniqueness proof.
  const adv = items.groupBy("grp").agg((r) => ({ a: r.tag.any(), b: r.tag.anyLast() })).advise();
  assert.ok(adv.filter((x) => x.code === "A-NONUNIQUE-ORDER").length >= 2);
});

test("O-5 [fixture]: exact quantile/median on Decimal(18, 2), Decimal(18, 8), and Decimal(38, 8) across agg, groupBy, where, distinct, over, cum, roll, and empty/all-NULL groups (#514)", () => {
  db.exec(`DROP TABLE IF EXISTS market.dec_quantile_514`);
  db.exec(`DROP TABLE IF EXISTS market.dec_quantile_empty_514`);
  db.exec(`CREATE TABLE market.dec_quantile_514 (id UInt32, grp String, ts DateTime('UTC'), nav Nullable(Decimal(18, 2)), fair_value_usd Decimal(18, 2), accuracy_distance Nullable(Decimal(18, 8)), wide_dec Decimal(38, 8)) ENGINE = Memory`);
  db.exec(`CREATE TABLE market.dec_quantile_empty_514 (id UInt32, grp String, ts DateTime('UTC'), nav Nullable(Decimal(18, 2)), fair_value_usd Decimal(18, 2), accuracy_distance Nullable(Decimal(18, 8)), wide_dec Decimal(38, 8)) ENGINE = Memory`);
  db.exec(`INSERT INTO market.dec_quantile_514 VALUES
    (1, 'A', '2026-01-01 00:00:00', 10.25,  100.00, 0.00000001, 0.00000000),
    (2, 'A', '2026-01-02 00:00:00', 10.25,  100.00, 0.00000001, 9007199254740992.00000001),
    (3, 'A', '2026-01-03 00:00:00', 20.50,  200.50, 0.00000003, 9007199254740992.00000002),
    (4, 'A', '2026-01-04 00:00:00', 40.75,  400.75, 0.00000007, 100.00000005),
    (5, 'A', '2026-01-05 00:00:00', NULL,   500.00, NULL,       100.00000005),
    (6, 'B', '2026-01-01 00:00:00', NULL,  -12.50,  NULL,       -5.00000000),
    (7, 'B', '2026-01-02 00:00:00', NULL,   37.50,  NULL,        5.00000000)`);

  const schema = {
    id: t.UInt32,
    grp: t.String,
    ts: t.DateTime("UTC"),
    nav: t.Nullable(t.Decimal(18, 2)),
    fair_value_usd: t.Decimal(18, 2),
    accuracy_distance: t.Nullable(t.Decimal(18, 8)),
    wide_dec: t.Decimal(38, 8),
  };
  const Q = tableRef("market", "dec_quantile_514", schema).withRoles({ entityKeys: ["id"], uniqueKeys: true });
  const QE = tableRef("market", "dec_quantile_empty_514", schema);

  const approxEq = (actual: string | null | undefined, expected: number, label: string): void => {
    assert.ok(actual !== null && actual !== undefined, `${label}: expected numeric result, got ${String(actual)}`);
    const num = Number(actual);
    assert.ok(Number.isFinite(num) && Math.abs(num - expected) <= 1e-12, `${label}: ${actual} !≈ ${expected}`);
  };

  // Keyless aggregate across Decimal(18, 2), Decimal(18, 8), and Decimal(38, 8).
  const [ungrp] = db.run(
    Q.agg((r) => ({
      nav_med: r.nav.median(),
      nav_q25: r.nav.quantile(0.25),
      fv_q95: r.fair_value_usd.quantile(0.95),
      acc_med: r.accuracy_distance.median(),
      acc_q25: r.accuracy_distance.quantile(0.25),
      acc_q95: r.accuracy_distance.quantile(0.95),
      acc_dist_med: r.accuracy_distance.median().distinct(),
      wide_med: r.wide_dec.median(),
      nav_approx: r.nav.quantile(0.5, { approx: true }),
      acc_approx: r.accuracy_distance.quantile(0.5, { approx: true }),
    })),
  );
  assert.equal(ungrp!["nav_med"], "15.375");
  assert.equal(ungrp!["nav_q25"], "10.25");
  approxEq(ungrp!["fv_q95"], 470.225, "fv_q95");
  approxEq(ungrp!["acc_med"], 2e-8, "acc_med");
  approxEq(ungrp!["acc_q25"], 1e-8, "acc_q25");
  approxEq(ungrp!["acc_q95"], 6.4e-8, "acc_q95");
  approxEq(ungrp!["acc_dist_med"], 3e-8, "acc_dist_med");
  assert.equal(ungrp!["wide_med"], "100.00000005");
  assert.ok(Number.isFinite(Number(ungrp!["nav_approx"])));
  assert.ok(Number.isFinite(Number(ungrp!["acc_approx"])));

  // Empty table yields NULL for exact Decimal quantile/median.
  assert.deepEqual(
    db.run(QE.agg((r) => ({ nav_med: r.nav.median(), fv_q25: r.fair_value_usd.quantile(0.25), acc_q95: r.accuracy_distance.quantile(0.95), wide_med: r.wide_dec.median() }))),
    [{ nav_med: null, fv_q25: null, acc_q95: null, wide_med: null }],
  );

  // Grouped aggregate with .where(), .distinct(), false filter, >2^53 Decimal(38, 8) distinct preservation, and all-NULL group 'B'.
  const grouped = db.run(
    Q.groupBy("grp")
      .agg((r) => ({
        nav_med: r.nav.median(),
        nav_dist: r.nav.median().distinct(),
        nav_gt15: r.nav.quantile(0.25).where(r.nav.gt(15)),
        nav_none: r.nav.median().where(lit(false, t.Bool)),
        fv_med: r.fair_value_usd.median(),
        acc_dist_q25: r.accuracy_distance.quantile(0.25).distinct(),
        wide_dist_med: r.wide_dec.median().where(r.id.le(3)).distinct(),
      }))
      .sortBy("grp"),
  );
  assert.equal(grouped[0]!["grp"], "A");
  assert.equal(grouped[0]!["nav_med"], "15.375");
  assert.equal(grouped[0]!["nav_dist"], "20.5");
  assert.equal(grouped[0]!["nav_gt15"], "25.5625");
  assert.equal(grouped[0]!["nav_none"], null);
  assert.equal(grouped[0]!["fv_med"], "200.5");
  approxEq(grouped[0]!["acc_dist_q25"], 2e-8, "A.acc_dist_q25");
  // [0, 2^53 + 1e-8, 2^53 + 2e-8] stay 3 distinct Decimal(38, 8) values before Float64 conversion, so median is 2^53.
  assert.equal(grouped[0]!["wide_dist_med"], "9007199254740992");
  assert.deepEqual(grouped[1], {
    grp: "B",
    nav_med: null,
    nav_dist: null,
    nav_gt15: null,
    nav_none: null,
    fv_med: "12.5",
    acc_dist_q25: null,
    wide_dist_med: null,
  });

  // Windowed quantile / median across .over({ by }), .cum(), .roll({ rows }), and .roll({ window }).
  const winRows = db.run(
    Q.assign((r) => ({
      win_nav_med: r.nav.median().over({ by: r.grp }),
      win_acc_q25: r.accuracy_distance.quantile(0.25).distinct().over({ by: r.grp }),
      win_fv_q95: r.fair_value_usd.quantile(0.95).where(r.fair_value_usd.gt(0)).over({ by: r.grp }),
      cum_nav_med: r.nav.median().distinct().cum({ by: r.grp, orderBy: r.id }),
      roll_fv_med: r.fair_value_usd.median().roll({ rows: 2, by: r.grp, orderBy: r.id }),
      roll_time_acc: r.accuracy_distance.median().roll({ window: "2d", on: r.ts, by: r.grp }),
    }))
      .select("id", "grp", "win_nav_med", "win_acc_q25", "win_fv_q95", "cum_nav_med", "roll_fv_med", "roll_time_acc")
      .sortBy("id"),
  );
  assert.equal(winRows[0]!["win_nav_med"], "15.375");
  approxEq(winRows[0]!["win_acc_q25"], 2e-8, "win_acc_q25 A");
  approxEq(winRows[0]!["win_fv_q95"], 480.15, "win_fv_q95 A");
  assert.equal(winRows[0]!["cum_nav_med"], "10.25");
  assert.equal(winRows[2]!["cum_nav_med"], "15.375");
  assert.equal(winRows[3]!["cum_nav_med"], "20.5");
  assert.equal(winRows[2]!["roll_fv_med"], "150.25");
  approxEq(winRows[2]!["roll_time_acc"], 2e-8, "roll_time_acc id=3");
  assert.equal(winRows[5]!["win_nav_med"], null);
  assert.equal(winRows[5]!["win_acc_q25"], null);
  assert.equal(winRows[5]!["win_fv_q95"], "37.5");
  assert.equal(winRows[5]!["cum_nav_med"], null);
  assert.equal(winRows[6]!["roll_fv_med"], "12.5");
  assert.equal(winRows[6]!["roll_time_acc"], null);
});

test("§4.1, §4.4, L10 [fixture]: live connect(), lazy open(), and pull discover View, incremental MaterializedView, and RMV metadata across info() (#514)", async () => {
  const dbName = "rmv_live_514";
  db.exec(`DROP DATABASE IF EXISTS ${dbName}`);
  db.exec(`CREATE DATABASE ${dbName}`);
  db.exec(`CREATE TABLE ${dbName}.raw_ticks (id UInt64, grp String, px Decimal(18, 2)) ENGINE = MergeTree ORDER BY id`);
  db.exec(`INSERT INTO ${dbName}.raw_ticks VALUES (1, 'A', 10.50), (2, 'A', 20.50)`);
  db.exec(`CREATE VIEW ${dbName}.v_ticks AS SELECT id, grp, px FROM ${dbName}.raw_ticks`);
  db.exec(`CREATE TABLE ${dbName}.inc_dst (grp String, px Decimal(18, 2)) ENGINE = MergeTree ORDER BY grp`);
  db.exec(`CREATE MATERIALIZED VIEW ${dbName}.mv_inc TO ${dbName}.inc_dst AS SELECT grp, px FROM ${dbName}.raw_ticks`);
  db.exec(`CREATE TABLE ${dbName}.rmv_dst (grp String, cnt UInt64) ENGINE = MergeTree ORDER BY grp`);
  db.exec(`CREATE MATERIALIZED VIEW ${dbName}.rmv_hourly REFRESH EVERY 1 HOUR APPEND TO ${dbName}.rmv_dst AS SELECT grp, count() AS cnt FROM ${dbName}.v_ticks GROUP BY grp`);

  // 1. Live connect() introspection populates TableSummary + FrameInfo.sources + info().text.
  const conn = await connect({ url: "http://127.0.0.1:8123", transport: db.transport(), databases: [dbName] });
  const lazyConn = await connect({ url: "http://127.0.0.1:8123", transport: db.transport(), databases: ["market"] });
  try {
    const cInfo = conn.info();
    const bySummary = new Map(cInfo.tables.map((tb) => [tb.table, tb]));
    assert.equal(bySummary.get("raw_ticks")!.isView, undefined);
    assert.equal(bySummary.get("v_ticks")!.isView, true);
    assert.equal(bySummary.get("v_ticks")!.viewKind, "view");
    assert.equal(bySummary.get("mv_inc")!.viewKind, "materialized");
    assert.equal(bySummary.get("inc_dst")!.rmvSourceView, undefined);
    assert.equal(bySummary.get("rmv_hourly")!.viewKind, "refreshable");
    assert.deepEqual(bySummary.get("rmv_dst")!.rmvSourceView, {
      database: dbName,
      view: "rmv_hourly",
      cadence: "EVERY 1 HOUR",
      append: true,
      sources: [{ database: dbName, table: "v_ticks" }],
    });
    assert.match(cInfo.text, /views & rmvs:/);
    assert.match(cInfo.text, /rmv_dst: populated by RMV rmv_live_514\.rmv_hourly \(EVERY 1 HOUR, APPEND\)/);

    const connDb = conn.db as unknown as Record<string, Record<string, any>>;
    const viewFrameInfo = connDb[dbName]!["v_ticks"]!.info();
    assert.deepEqual(viewFrameInfo.sources, [{ database: dbName, table: "v_ticks", engine: "View", isView: true, viewKind: "view" }]);
    assert.match(viewFrameInfo.text, /\nsources:\n  rmv_live_514\.v_ticks \(view\)$/);

    const rmvTargetInfo = connDb[dbName]!["rmv_dst"]!.agg(() => ({ n: count() })).info();
    assert.deepEqual(rmvTargetInfo.sources, [
      {
        database: dbName,
        table: "rmv_dst",
        engine: "MergeTree",
        rmvSourceView: bySummary.get("rmv_dst")!.rmvSourceView,
      },
    ]);

    // 2. Lazy open() outside eager scope preserves RMV and view lineage on frame.info().
    const openedDst = await lazyConn.table(dbName, "rmv_dst").open();
    assert.deepEqual(openedDst.info().sources, [
      {
        database: dbName,
        table: "rmv_dst",
        engine: "MergeTree",
        rmvSourceView: bySummary.get("rmv_dst")!.rmvSourceView,
      },
    ]);
    const openedView = await lazyConn.table(dbName, "v_ticks").open();
    assert.deepEqual(openedView.info().sources, [{ database: dbName, table: "v_ticks", engine: "View", isView: true, viewKind: "view" }]);

    // 3. STATEMENTS -> snapshotOf() -> typesOf({ docs: true }) -> catalog() -> frame.info() & chdf.info().
    const tables = db.query(STATEMENTS.tables, { databases: [dbName] });
    const columns = db.query(STATEMENTS.columns, { databases: [dbName] });
    const snap = pullSnapshotOf({ serverVersion: db.version(), pulledAt: "2026-12-16T00:00:00Z", tables, columns, stats: true });
    const dts = pullTypesOf(snap, "L514", "../src/index.ts", { docs: true });
    assert.match(dts, /Refreshable Materialized View \(EVERY 1 HOUR, APPEND -> rmv_live_514\.rmv_dst\)/);
    assert.match(dts, /Populated by RMV rmv_live_514\.rmv_hourly \(EVERY 1 HOUR, APPEND\)/);

    const cat = catalog(snap) as unknown as { db: Record<string, Record<string, any>>; info(): { text: string } };
    assert.match(cat.info().text, /views & rmvs:/);
    assert.deepEqual(cat.db[dbName]!["rmv_dst"]!.info().sources, rmvTargetInfo.sources);
  } finally {
    await lazyConn.disconnect();
    await conn.disconnect();
    db.exec(`DROP DATABASE IF EXISTS ${dbName}`);
  }
});

test("S15, S16, S25, L8 [fixture]: calendar and period-end primitives handle pre-1970 Date32, leap years, DST tz, Nullable, params, zero schemaDrift, and MergeTree EXPLAIN ESTIMATE pruning (#510)", async () => {
  db.exec("DROP TABLE IF EXISTS market.h5_cal_vals");
  db.exec(`CREATE TABLE market.h5_cal_vals (
    id UInt8,
    d Date,
    d32 Date32,
    nd Nullable(Date),
    nd32 Nullable(Date32),
    ts DateTime('UTC'),
    ts_ny DateTime64(3, 'America/New_York'),
    nts Nullable(DateTime64(3, 'UTC')),
    n Int32,
    nn Nullable(Int32),
    u8 UInt8
  ) ENGINE = Memory`);
  db.exec(`INSERT INTO market.h5_cal_vals VALUES
    (1, '2024-02-29', '1950-02-28', '2024-02-28', '1950-02-15', '2026-02-28 23:30:00', '2026-03-07 02:30:00.123', '2026-03-01 04:59:59.999', -1, -35, 1),
    (2, '2026-02-28', '2000-02-29', NULL,         NULL,         '2026-03-01 05:00:00', '2026-10-31 01:30:00.456', '2026-03-01 05:00:00.000',  0,  NULL, 0),
    (3, '2149-06-06', '2026-03-31', '2149-05-31', '2299-12-31', '2026-06-30 12:00:00', '2026-02-08 02:30:00.789', NULL,                       3,   1,  35)`);

  const snap = pull(db, ["market"], { pulledAt: "2026-12-16T00:00:00Z", stats: false });
  const V = tableRef("market", "h5_cal_vals", {
    id: t.UInt8,
    d: t.Date,
    d32: t.Date32,
    nd: t.Nullable(t.Date),
    nd32: t.Nullable(t.Date32),
    ts: t.DateTime("UTC"),
    ts_ny: t.DateTime64(3, "America/New_York"),
    nts: t.Nullable(t.DateTime64(3, "UTC")),
    n: t.Int32,
    nn: t.Nullable(t.Int32),
    u8: t.UInt8,
  });

  const rows = db.run(
    V.select((r) => ({
      id: r.id,
      eom_d: r.d.isEndOfMonth(),
      eom_d32: r.d32.isEndOfMonth(),
      eom_nd: r.nd.isEndOfMonth(),
      eom_nd32: r.nd32.isEndOfMonth(),
      eom_ts_ny: r.ts.isEndOfMonth({ tz: "America/New_York" }),
      eom_nts_ny: r.nts.isEndOfMonth({ tz: "America/New_York" }),
      ldm_d32: r.d32.lastDayOfMonth(),
      soq_d32: r.d32.startOfQuarter(),
      ldm_nd32: r.nd32.lastDayOfMonth(),
      soq_nd32: r.nd32.startOfQuarter(),
      ldm_nts_ny: r.nts.lastDayOfMonth({ tz: "America/New_York" }),
      soq_nts_ny: r.nts.startOfQuarter({ tz: "America/New_York" }),
      am_d32: r.d32.addMonths(r.n),
      ad_d32_nn: r.d32.addDays(r.nn),
      ad_d32_u8: r.d32.addDays(r.u8),
      am_param: r.d32.addMonths(param("m")),
      ad_param: r.d32.addDays(param("d", t.Int64)),
      ad_ny: r.ts_ny.addDays(1),
      am_ny: r.ts_ny.addMonths(1),
    }))
      .bind({ m: -1, d: -35 })
      .sortBy("id"),
  );

  assert.deepEqual(rows, [
    {
      id: "1",
      eom_d: "true",
      eom_d32: "true",
      eom_nd: "false",
      eom_nd32: "false",
      eom_ts_ny: "true",
      eom_nts_ny: "true",
      ldm_d32: "1950-02-28",
      soq_d32: "1950-01-01",
      ldm_nd32: "1950-02-28",
      soq_nd32: "1950-01-01",
      ldm_nts_ny: "2026-02-28",
      soq_nts_ny: "2026-01-01",
      am_d32: "1950-01-28",
      ad_d32_nn: "1950-01-24",
      ad_d32_u8: "1950-03-01",
      am_param: "1950-01-28",
      ad_param: "1950-01-24",
      ad_ny: "2026-03-08 01:30:00.123",
      am_ny: "2026-04-07 02:30:00.123",
    },
    {
      id: "2",
      eom_d: "true",
      eom_d32: "true",
      eom_nd: null,
      eom_nd32: null,
      eom_ts_ny: "false",
      eom_nts_ny: "false",
      ldm_d32: "2000-02-29",
      soq_d32: "2000-01-01",
      ldm_nd32: null,
      soq_nd32: null,
      ldm_nts_ny: "2026-03-31",
      soq_nts_ny: "2026-01-01",
      am_d32: "2000-02-29",
      ad_d32_nn: null,
      ad_d32_u8: "2000-02-29",
      am_param: "2000-01-29",
      ad_param: "2000-01-25",
      ad_ny: "2026-11-01 01:30:00.456",
      am_ny: "2026-11-30 01:30:00.456",
    },
    {
      id: "3",
      eom_d: "false",
      eom_d32: "true",
      eom_nd: "true",
      eom_nd32: "true",
      eom_ts_ny: "true",
      eom_nts_ny: null,
      ldm_d32: "2026-03-31",
      soq_d32: "2026-01-01",
      ldm_nd32: "2299-12-31",
      soq_nd32: "2299-10-01",
      ldm_nts_ny: null,
      soq_nts_ny: null,
      am_d32: "2026-06-30",
      ad_d32_nn: "2026-04-01",
      ad_d32_u8: "2026-05-05",
      am_param: "2026-02-28",
      ad_param: "2026-02-24",
      ad_ny: "2026-02-09 02:30:00.789",
      am_ny: "2026-03-08 01:30:00.789",
    },
  ]);

  // Verify zero schemaDrift over both RowBinary and ArrowStream across Date, Date32, Nullable, DateTime64.
  for (const codec of ["row_binary", "arrow_uncompressed"] as const) {
    const conn = buildConnection(snap, defaultCapabilities({ codec }), db.transport());
    const tbl = conn.attach(
      V.filter((r) => r.id.le(2)).select((r) => ({
        id: r.id,
        ldm_d: r.d.lastDayOfMonth(),
        soq_d: r.d.startOfQuarter(),
        eom_d: r.d.isEndOfMonth(),
        ldm_d32: r.d32.lastDayOfMonth(),
        soq_d32: r.d32.startOfQuarter(),
        ldm_nd: r.nd.lastDayOfMonth(),
        soq_nd: r.nd.startOfQuarter(),
        eom_nd: r.nd.isEndOfMonth(),
        ldm_nts: r.nts.lastDayOfMonth({ tz: "America/New_York" }),
        am_d: r.d.addMonths(-1),
        ad_d: r.d.addDays(-10),
        am_d32: r.d32.addMonths(r.n),
        ad_ny: r.ts_ny.addDays(1),
        ad_nn: r.d32.addDays(r.nn),
      })),
    );
    const collected = await tbl.sortBy("id").collect();
    assert.equal(collected.meta.schemaDrift, undefined, `${codec} calendar primitives must have zero schemaDrift`);
    assert.equal(collected.numRows, 2);
  }

  // MergeTree partition + sorting-key pruning with EXPLAIN ESTIMATE and EXPLAIN indexes = 1.
  db.exec("DROP TABLE IF EXISTS market.h5_cal_mt");
  db.exec(`CREATE TABLE market.h5_cal_mt (
    id UInt32,
    as_of_date Date32,
    d Date
  ) ENGINE = MergeTree()
  PARTITION BY toYYYYMM(as_of_date)
  ORDER BY (as_of_date, id)
  SETTINGS index_granularity = 4`);
  db.exec(`INSERT INTO market.h5_cal_mt
    SELECT number,
           addDays(toDate32('2026-01-01'), number),
           addDays(toDate('2026-01-01'), number)
    FROM numbers(120)`);

  const Mt = tableRef("market", "h5_cal_mt", { id: t.UInt32, as_of_date: t.Date32, d: t.Date });
  const snapMt = pull(db, ["market"], { pulledAt: "2026-12-16T00:00:00Z", stats: false });
  const connMt = buildConnection(snapMt, defaultCapabilities(), db.transport());

  const estAll = await connMt.attach(Mt).estimate();
  const qAddMonths = Mt.filter((r) => r.as_of_date.ge(lit("2026-03-31", t.Date32).addMonths(-1)));
  const qAddDays = Mt.filter((r) => r.as_of_date.ge(lit("2026-04-01", t.Date32).addDays(-35)));
  const qStartQ = Mt.filter((r) => r.as_of_date.le(lit("2026-01-15", t.Date32).startOfQuarter()));
  const qLastDay = Mt.filter((r) => r.as_of_date.ge(lit("2026-02-15", t.Date32).lastDayOfMonth()));
  const estMonths = await connMt.attach(qAddMonths).estimate();
  const estDays = await connMt.attach(qAddDays).estimate();
  const estStartQ = await connMt.attach(qStartQ).estimate();
  const estLastDay = await connMt.attach(qLastDay).estimate();

  assert.equal(estAll.rows, 120n);
  assert.ok(estMonths.rows < 120n && estMonths.parts < estAll.parts, `addMonths RHS filter should prune parts/rows: rows=${estMonths.rows}, parts=${estMonths.parts}/${estAll.parts}`);
  assert.ok(estDays.rows < 120n && estDays.parts < estAll.parts, `addDays RHS filter should prune parts/rows: rows=${estDays.rows}, parts=${estDays.parts}/${estAll.parts}`);
  assert.ok(estStartQ.rows < 120n && estStartQ.parts < estAll.parts, `startOfQuarter RHS filter should prune parts/rows: rows=${estStartQ.rows}, parts=${estStartQ.parts}/${estAll.parts}`);
  assert.ok(estLastDay.rows < 120n && estLastDay.parts < estAll.parts, `lastDayOfMonth RHS filter should prune parts/rows: rows=${estLastDay.rows}, parts=${estLastDay.parts}/${estAll.parts}`);
  for (const [label, q] of [["addMonths", qAddMonths], ["addDays", qAddDays], ["startOfQuarter", qStartQ], ["lastDayOfMonth", qLastDay]] as const) {
    const g = granules(q, {}, "", "none");
    assert.notEqual(g, "none", `${label} must report primary-key granules`);
    assert.ok(Number(g.split("/")[0]) < Number(g.split("/")[1]), `expected ${label} granule pruning, got ${g}`);
  }
});

test("S20, S8, L9, L12 [fixture]: (decision 0159) join({ recordedAt: 'later' }) and dual-clock asofJoin({ recordedAt }) SCD-2 cutoff & pair guards match ClickHouse and reference interpreter across join_use_nulls, aggregate_functions_null_for_empty, and join_algorithm", async () => {
  type RefTable = import("./reference.ts").Table;
  const { interpret } = await import("./reference.ts");
  const { compare } = await import("./differential.ts");

  // Part A: join({ recordedAt: "later" }) & same-column { knownAt: "later", recordedAt: "later" } chaining
  db.exec("CREATE TABLE market.dcl_j (id UInt8, k Int32, at Nullable(DateTime('UTC')), rec Nullable(DateTime('UTC'))) ENGINE = Memory");
  db.exec("INSERT INTO market.dcl_j VALUES (1, 1, '2026-01-01 10:00:00', '2026-01-01 10:05:00'), (2, 2, '2026-01-01 10:00:00', '2026-01-01 10:20:00'), (3, 3, '2026-01-01 12:00:00', '2026-01-01 12:05:00'), (4, 4, '2026-01-01 09:00:00', NULL)");
  db.exec("CREATE TABLE market.dcr_j (k Int32, at Nullable(DateTime('UTC')), rec Nullable(DateTime('UTC')), v String) ENGINE = Memory");
  db.exec("INSERT INTO market.dcr_j VALUES (1, '2026-01-01 11:00:00', '2026-01-01 11:05:00', 'a'), (2, '2026-01-01 09:00:00', '2026-01-01 10:15:00', 'b'), (4, '2026-01-01 08:00:00', '2026-01-01 09:30:00', 'd')");

  const jl = tableRef("market", "dcl_j", {
    id: t.UInt8,
    k: t.Int32,
    at: t.Nullable(t.DateTime("UTC")),
    rec: t.Nullable(t.DateTime("UTC")),
  }).withRoles({ knownAt: { column: "at" }, recordedAt: { column: "rec" } });
  const jr = tableRef("market", "dcr_j", {
    k: t.Int32,
    at: t.Nullable(t.DateTime("UTC")),
    rec: t.Nullable(t.DateTime("UTC")),
    v: t.String,
  }).withRoles({ knownAt: { column: "at" }, recordedAt: { column: "rec" } });

  const sec = (iso: string): string => String(Math.floor(Date.parse(iso) / 1000));
  const jlRef: RefTable = {
    columns: [
      { name: "id", type: "UInt8" },
      { name: "k", type: "Int32" },
      { name: "at", type: "Nullable(DateTime('UTC'))" },
      { name: "rec", type: "Nullable(DateTime('UTC'))" },
    ],
    rows: [
      ["1", "1", sec("2026-01-01T10:00:00Z"), sec("2026-01-01T10:05:00Z")],
      ["2", "2", sec("2026-01-01T10:00:00Z"), sec("2026-01-01T10:20:00Z")],
      ["3", "3", sec("2026-01-01T12:00:00Z"), sec("2026-01-01T12:05:00Z")],
      ["4", "4", sec("2026-01-01T09:00:00Z"), null],
    ],
  };
  const jrRef: RefTable = {
    columns: [
      { name: "k", type: "Int32" },
      { name: "at", type: "Nullable(DateTime('UTC'))" },
      { name: "rec", type: "Nullable(DateTime('UTC'))" },
      { name: "v", type: "String" },
    ],
    rows: [
      ["1", sec("2026-01-01T11:00:00Z"), sec("2026-01-01T11:05:00Z"), "a"],
      ["2", sec("2026-01-01T09:00:00Z"), sec("2026-01-01T10:15:00Z"), "b"],
      ["4", sec("2026-01-01T08:00:00Z"), sec("2026-01-01T09:30:00Z"), "d"],
    ],
  };

  for (const how of ["inner", "left"] as const) {
    const joined = jl.join(jr, { on: "k", how, knownAt: "later", recordedAt: "later", suffix: "_r" }).select("id", "at", "rec").sortBy("id");
    assert.deepEqual(joined.roles().roles.recordedAt, { column: "rec" });
    for (const join_use_nulls of both) {
      const rows = db.run(joined, { join_use_nulls });
      assert.deepEqual(
        rows.map((r) => `${r["id"]} ${r["at"]} ${r["rec"]}`),
        [
          "1 2026-01-01 11:00:00 2026-01-01 11:05:00",
          "2 2026-01-01 10:00:00 2026-01-01 10:20:00",
          ...(how === "left" ? ["3 2026-01-01 12:00:00 2026-01-01 12:05:00"] : []),
          "4 2026-01-01 09:00:00 null",
        ],
        `${how} join_use_nulls=${join_use_nulls}`,
      );
      const ans = interpret(JSON.parse(canonicalize(joined.toIR())), new Map([["market.dcl_j", jlRef], ["market.dcr_j", jrRef]]));
      assert.equal(compare(rows, ans), undefined, `${how} join reference mismatch`);
    }
  }

  // Same left column carrying both knownAt and recordedAt with { knownAt: "later", recordedAt: "later" } chains both maxes (incl. reference.ts fix!).
  const sameL = jl.withRoles({ knownAt: { column: "at" }, recordedAt: { column: "at" } });
  const sameJoined = sameL.leftJoin(jr, { on: "k", knownAt: "later", recordedAt: "later", suffix: "_r" }).select("id", "at").sortBy("id");
  for (const rewrites of [true, false]) {
    const compiled = sameJoined.sql({ rewrites });
    const rows = db.query(compiled.sql, wireParams(compiled));
    assert.deepEqual(
      rows,
      [
        { id: "1", at: "2026-01-01 11:05:00" }, // max(max(10:00, 11:00), 11:05) = 11:05
        { id: "2", at: "2026-01-01 10:15:00" }, // max(max(10:00, 09:00), 10:15) = 10:15
        { id: "3", at: "2026-01-01 12:00:00" }, // unmatched -> left at
        { id: "4", at: "2026-01-01 09:30:00" }, // max(max(09:00, 08:00), 09:30) = 09:30
      ],
      `same-col rewrites=${rewrites}`,
    );
    const ans = interpret(JSON.parse(canonicalize(sameJoined.toIR())), new Map([["market.dcl_j", jlRef], ["market.dcr_j", jrRef]]));
    assert.equal(compare(rows, ans), undefined, `same-col reference mismatch rewrites=${rewrites}`);
  }

  // Part B: asofJoin({ recordedAt }) SCD-2 revisions sharing identical (sym, ts) at distinct r_rec vintages + NULLs + tieBreak + tolerance + validateMatch + cutoff
  db.exec("CREATE TABLE market.dc_asof_l (id UInt8, sym Nullable(String), ts Nullable(DateTime64(3, 'UTC')), l_rec Nullable(DateTime64(3, 'UTC'))) ENGINE = Memory");
  db.exec(`INSERT INTO market.dc_asof_l VALUES
    (1, 'SPY', '2026-01-01 10:00:00.000', '2026-01-01 10:05:00.000'),
    (2, 'SPY', '2026-01-01 10:00:00.000', '2026-01-01 10:15:00.000'),
    (3, 'SPY', '2026-01-01 10:02:00.000', '2026-01-01 10:25:00.000'),
    (4, 'SPY', '2026-01-01 10:02:00.000', '2026-01-01 10:00:00.000'),
    (5, 'SPY', '2026-01-01 10:02:00.000', NULL),
    (6, NULL,  '2026-01-01 10:00:00.000', '2026-01-01 10:25:00.000')`);

  db.exec("CREATE TABLE market.dc_asof_r (sym Nullable(String), ts DateTime64(3, 'UTC'), r_rec Nullable(DateTime64(3, 'UTC')), seq UInt32, ver UInt8, px Float64, ok Nullable(UInt8)) ENGINE = Memory");
  db.exec(`INSERT INTO market.dc_asof_r VALUES
    ('SPY', '2026-01-01 10:00:00.000', '2026-01-01 10:05:00.000', 1, 1, 100.0, 1),
    ('SPY', '2026-01-01 10:00:00.000', '2026-01-01 10:15:00.000', 1, 2, 101.0, 0),
    ('SPY', '2026-01-01 10:00:00.000', '2026-01-01 10:15:00.000', 2, 3, 102.0, 1),
    ('SPY', '2026-01-01 10:00:00.000', '2026-01-01 10:25:00.000', 1, 4, 103.0, 1),
    ('SPY', '2026-01-01 10:01:00.000', '2026-01-01 10:20:00.000', 1, 5, 104.0, NULL),
    ('SPY', '2026-01-01 10:01:00.000', NULL,                      2, 6, 105.0, 1)`);

  const AL = tableRef("market", "dc_asof_l", {
    id: t.UInt8,
    sym: t.Nullable(t.String),
    ts: t.Nullable(t.DateTime64(3, "UTC")),
    l_rec: t.Nullable(t.DateTime64(3, "UTC")),
  });
  const AR = tableRef("market", "dc_asof_r", {
    sym: t.Nullable(t.String),
    ts: t.DateTime64(3, "UTC"),
    r_rec: t.Nullable(t.DateTime64(3, "UTC")),
    seq: t.UInt32,
    ver: t.UInt8,
    px: t.Float64,
    ok: t.Nullable(t.UInt8),
  });

  const ms = (iso: string): string => String(Date.parse(iso));
  const alRef: RefTable = {
    columns: [
      { name: "id", type: "UInt8" },
      { name: "sym", type: "Nullable(String)" },
      { name: "ts", type: "Nullable(DateTime64(3, 'UTC'))" },
      { name: "l_rec", type: "Nullable(DateTime64(3, 'UTC'))" },
    ],
    rows: [
      ["1", "SPY", ms("2026-01-01T10:00:00.000Z"), ms("2026-01-01T10:05:00.000Z")],
      ["2", "SPY", ms("2026-01-01T10:00:00.000Z"), ms("2026-01-01T10:15:00.000Z")],
      ["3", "SPY", ms("2026-01-01T10:02:00.000Z"), ms("2026-01-01T10:25:00.000Z")],
      ["4", "SPY", ms("2026-01-01T10:02:00.000Z"), ms("2026-01-01T10:00:00.000Z")],
      ["5", "SPY", ms("2026-01-01T10:02:00.000Z"), null],
      ["6", null, ms("2026-01-01T10:00:00.000Z"), ms("2026-01-01T10:25:00.000Z")],
    ],
  };
  const arRef: RefTable = {
    columns: [
      { name: "sym", type: "Nullable(String)" },
      { name: "ts", type: "DateTime64(3, 'UTC')" },
      { name: "r_rec", type: "Nullable(DateTime64(3, 'UTC'))" },
      { name: "seq", type: "UInt32" },
      { name: "ver", type: "UInt8" },
      { name: "px", type: "Float64" },
      { name: "ok", type: "Nullable(UInt8)" },
    ],
    rows: [
      ["SPY", ms("2026-01-01T10:00:00.000Z"), ms("2026-01-01T10:05:00.000Z"), "1", "1", "100", "1"],
      ["SPY", ms("2026-01-01T10:00:00.000Z"), ms("2026-01-01T10:15:00.000Z"), "1", "2", "101", "0"],
      ["SPY", ms("2026-01-01T10:00:00.000Z"), ms("2026-01-01T10:15:00.000Z"), "2", "3", "102", "1"],
      ["SPY", ms("2026-01-01T10:00:00.000Z"), ms("2026-01-01T10:25:00.000Z"), "1", "4", "103", "1"],
      ["SPY", ms("2026-01-01T10:01:00.000Z"), ms("2026-01-01T10:20:00.000Z"), "1", "5", "104", null],
      ["SPY", ms("2026-01-01T10:01:00.000Z"), null, "2", "6", "105", "1"],
    ],
  };
  const asofTables = new Map<string, RefTable>([["market.dc_asof_l", alRef], ["market.dc_asof_r", arRef]]);
  const allSettings: readonly Record<string, string | number>[] = [...JOIN_SETTINGS, ...REDUCTION_SETTINGS];
  const redSettings: readonly Record<string, string | number>[] = [...REDUCTION_SETTINGS];

  const verifyDualAsof = (label: string, frame: any, due: Record<string, string | null>[], bind?: Record<string, BindValue>, settingsList: readonly Record<string, string | number>[] = allSettings) => {
    for (const settings of settingsList) {
      assert.deepEqual(db.run(frame, settings), due, `${label} (${JSON.stringify(settings)})`);
    }
    const ans = interpret(JSON.parse(canonicalize(frame.toIR())), asofTables, new Map(Object.entries(bind ?? {})));
    assert.equal(compare(due, ans), undefined, `${label}: reference interpreter mismatch`);
  };

  // 1. Pair mode allowExact=true with tieBreak=["seq", "ver"] + tolerance + validateMatch (picks ver=1 for 10:05, ver=3 for 10:15 since seq=2>seq=1, ver=5 for 10:02@10:25)
  verifyDualAsof(
    "pair allowExact=true left + validateMatch",
    AL.asofJoin(AR, {
      on: "sym",
      time: ["ts", "ts"],
      tolerance: "2m",
      tieBreak: ["seq", "ver"],
      recordedAt: ["l_rec", "r_rec"],
      validateMatch: { valid: (x) => x.ok.gt(0), as: "status" },
      suffix: "_r",
    }).select("id", "ver", "px", "status").sortBy("id"),
    [
      { id: "1", ver: "1", px: "100", status: "valid" },
      { id: "2", ver: "3", px: "102", status: "valid" },
      { id: "3", ver: "5", px: "104", status: "invalid" },
      { id: "4", ver: null, px: null, status: "unmatched" },
      { id: "5", ver: null, px: null, status: "unmatched" },
      { id: "6", ver: null, px: null, status: "unmatched" },
    ],
  );

  // 2. Pair mode allowExact=false + inner + tieBreak="seq": row 1 @10:05 strictly > 10:05 unmatched; row 2 @10:15 only sees r_rec<10:15 -> ver=1 (10:05); row 3 @10:25 sees 10:01@10:20 -> ver=5
  verifyDualAsof(
    "pair allowExact=false inner tieBreak=seq",
    AL.asofJoin(AR, {
      on: "sym",
      time: ["ts", "ts"],
      how: "inner",
      tieBreak: "seq",
      recordedAt: { left: "l_rec", right: "r_rec", allowExact: false },
      suffix: "_r",
    }).select("id", "ver", "px").sortBy("id"),
    [
      { id: "2", ver: "1", px: "100" },
      { id: "3", ver: "5", px: "104" },
    ],
  );

  // 3. Pair mode allowExact=true with tieBreak=["ver"] on row 2 @10:15 selects ver=3 (highest ver among r_rec <= 10:15)
  verifyDualAsof(
    "pair allowExact=true tieBreak=[ver]",
    AL.filter((r) => r.id.eq(2)).asofJoin(AR, {
      on: "sym",
      time: ["ts", "ts"],
      tieBreak: ["ver"],
      recordedAt: { left: "l_rec", right: "r_rec", allowExact: true },
      suffix: "_r",
    }).select("id", "ver", "px").sortBy("id"),
    [{ id: "2", ver: "3", px: "102" }],
    undefined,
    redSettings,
  );

  // 4. Static lit cutoff & parameterized param("rec_cut") cutoff (allowExact true & false) including native ASOF JOIN fast path ("unique" / filtered)
  const cutBind = { rec_cut: "2026-01-01T10:15:00.000Z" };
  verifyDualAsof(
    "param cutoff allowExact=true",
    AL.asofJoin(AR, {
      on: "sym",
      time: ["ts", "ts"],
      tieBreak: "seq",
      recordedAt: { right: "r_rec", cutoff: param("rec_cut"), allowExact: true },
      suffix: "_r",
    }).bind(cutBind).select("id", "ver").sortBy("id"),
    [
      { id: "1", ver: "3" },
      { id: "2", ver: "3" },
      { id: "3", ver: "3" },
      { id: "4", ver: "3" },
      { id: "5", ver: "3" },
      { id: "6", ver: null },
    ],
    cutBind,
    redSettings,
  );

  // Cutoff allowExact=false with unique filtered right (exercises native ASOF LEFT JOIN fast path)
  const arUnique = AR.filter((r) => r.ver.isIn([1, 4, 5]));
  verifyDualAsof(
    "lit cutoff allowExact=false native ASOF fast path",
    AL.filter((r) => r.id.isIn([1, 3]).and(r.ts.notNull())).asofJoin(arUnique, {
      on: "sym",
      time: ["ts", "ts"],
      tieBreak: "unique",
      recordedAt: { right: "r_rec", cutoff: lit("2026-01-01T10:20:00.000Z", t.DateTime64(3, "UTC")), allowExact: false },
      suffix: "_r",
    }).select("id", "ver").sortBy("id"),
    [
      { id: "1", ver: "1" },
      { id: "3", ver: "1" }, // 10:01 recorded at 10:20 is excluded when allowExact=false, so falls back to 10:00 ver=1!
    ],
    undefined,
    redSettings,
  );
});

test("§4.2, §4.6, §8.1, §8.3, §8.5, S25, L8, L9 [fixture]: live pull, nominal entity-ID branding, concordance suppression, col.matches(), and runtime expect(law.between/matches) (#513)", async () => {
  const dbName = "domain_live_513";
  db.exec(`DROP DATABASE IF EXISTS ${dbName}`);
  db.exec(`CREATE DATABASE ${dbName}`);
  db.exec(`
    CREATE TABLE ${dbName}.facilities (
      fund_pretium_id String,
      entity_pretium_id String,
      raw_code String,
      all_in_rate_decimal Decimal(18, 4),
      spread_float Nullable(Float64)
    ) ENGINE = MergeTree ORDER BY fund_pretium_id
  `);
  // Pre-existing violating rows exist prior to ALTER TABLE ADD CONSTRAINT (ClickHouse CHECK applies on insert only, §4.2):
  db.exec(`
    INSERT INTO ${dbName}.facilities VALUES
      ('fund:alpha_1', 'entity:e1', 'raw_a', 0.0850, 0.05),
      ('fund:beta-2', 'entity:e2', 'raw_b', 103801.6800, NULL),
      ('bad_id', 'bad_ent', 'raw_c', 0.1200, nan)
  `);
  db.exec(`ALTER TABLE ${dbName}.facilities ADD CONSTRAINT fund_pat CHECK match(fund_pretium_id, '^fund:[a-z0-9_.-]+$')`);
  db.exec(`ALTER TABLE ${dbName}.facilities ADD CONSTRAINT ent_pat CHECK match(entity_pretium_id, '^entity:[a-z0-9_.-]+$')`);
  db.exec(`ALTER TABLE ${dbName}.facilities ADD CONSTRAINT rate_rng CHECK all_in_rate_decimal > 0 AND all_in_rate_decimal <= 0.25`);
  db.exec(`ALTER TABLE ${dbName}.facilities ADD CONSTRAINT spread_rng CHECK spread_float > 0 AND spread_float <= 0.25`);

  const tables = db.query(STATEMENTS.tables, { databases: [dbName] });
  const columns = db.query(STATEMENTS.columns, { databases: [dbName] });
  const snap = pullSnapshotOf({ serverVersion: db.version(), pulledAt: "2026-12-16T00:00:00Z", tables, columns });
  const conn = await connect({ url: "http://127.0.0.1:8123", transport: db.transport(), snapshot: snap });
  try {
    const facTbl = snap.tables.find((tb) => tb.table === "facilities")!;
    assert.deepEqual(facTbl.roles.inferred.identifiers, [
      ["fund_pretium_id", { scheme: "fund" }],
      ["entity_pretium_id", { scheme: "entity" }],
    ]);
    assert.deepEqual(facTbl.columns.find((c) => c.name === "all_in_rate_decimal")!.domain.range, {
      standing: "declared",
      min: "0.0000",
      max: "0.2500",
      minExclusive: true,
    });
    assert.deepEqual(facTbl.columns.find((c) => c.name === "spread_float")!.domain.range, {
      standing: "declared",
      min: "0",
      max: "0.25",
      minExclusive: true,
    });
    const dts = pullTypesOf(snap, "Live513", "../src/index.ts", { docs: true });
    assert.match(dts, /readonly fund_pretium_id: ColType<TStr<string, "fund">, false>;/);
    assert.match(dts, /readonly entity_pretium_id: ColType<TStr<string, "entity">, false>;/);
    assert.match(dts, /readonly raw_code: ColType<TStr, false>;/);

    const fac = (conn.db as unknown as Record<string, Record<string, any>>)[dbName]!["facilities"]!;
    // Offline advise() catches out-of-range rates, non-matching string literals/params, and branded-vs-raw comparisons:
    assert.ok(fac.filter((r: any) => r.all_in_rate_decimal.eq("103801.68")).advise().some((a: { code: string }) => a.code === "A-VALUE-OUTSIDE"));
    assert.ok(fac.filter((r: any) => r.all_in_rate_decimal.eq(0)).advise().some((a: { code: string }) => a.code === "A-VALUE-OUTSIDE"));
    assert.ok(fac.filter((r: any) => r.fund_pretium_id.eq("raw_code")).advise().some((a: { code: string }) => a.code === "A-VALUE-OUTSIDE"));
    assert.ok(fac.filter((r: any) => r.fund_pretium_id.eq(r.raw_code)).advise().some((a: { code: string }) => a.code === "A-SCHEME-MISMATCH"));
    assert.equal(fac.withRoles({ concordance: true }).filter((r: any) => r.fund_pretium_id.eq(r.raw_code)).advise().filter((a: { code: string }) => a.code === "A-SCHEME-MISMATCH").length, 0);

    // Pre-existing bad rows fail { check: true } runtime checks with E-LAW:
    await assert.rejects(
      () => fac.expect(law.between("all_in_rate_decimal", 0, 0.25, { minExclusive: true }), { check: true }).collect(),
      (err: unknown) => err instanceof ChdfError && err.code === "E-LAW",
    );
    // Nullable spread_float: NULL on fund:beta-2 passes check, while NaN on bad_id fails with E-LAW:
    const nonNullOnly = await fac
      .filter((r: any) => r.fund_pretium_id.matches("^fund:[a-z0-9_.-]+$"))
      .expect(law.between("spread_float", 0, 0.25, { minExclusive: true }), { check: true })
      .collect();
    assert.equal(nonNullOnly.numRows, 2);
    await assert.rejects(
      () => fac.expect(law.between("spread_float", 0, 0.25, { minExclusive: true }), { check: true }).collect(),
      (err: unknown) => err instanceof ChdfError && err.code === "E-LAW",
    );
    await assert.rejects(
      () => fac.expect(law.matches("fund_pretium_id", "^fund:[a-z0-9_.-]+$"), { check: true }).collect(),
      (err: unknown) => err instanceof ChdfError && err.code === "E-LAW",
    );

    // Filtered clean subset passes BOTH static filter proof and live { check: true } verification (including NULL row):
    const cleaned = await fac
      .filter((r: any) =>
        r.fund_pretium_id
          .matches("^fund:[a-z0-9_.-]+$")
          .and(r.all_in_rate_decimal.gt(0))
          .and(r.all_in_rate_decimal.le("0.25"))
          .and(r.spread_float.isNull().or(r.spread_float.gt(0).and(r.spread_float.le(0.25)))),
      )
      .expect(law.between("all_in_rate_decimal", 0, 0.25, { minExclusive: true }), { check: true })
      .expect(law.between("spread_float", 0, 0.25, { minExclusive: true }), { check: true })
      .expect(law.matches("fund_pretium_id", "^fund:[a-z0-9_.-]+$"), { check: true })
      .select("fund_pretium_id", "all_in_rate_decimal", "spread_float")
      .sortBy("fund_pretium_id")
      .collect();
    assert.equal(cleaned.numRows, 1);
    assert.equal(cleaned.col("fund_pretium_id").get(0), "fund:alpha_1");
    assert.equal(cleaned.col("all_in_rate_decimal").get(0)?.toString(), "0.0850");
    assert.ok(cleaned.meta.ledger.laws.every((l: { verdict: string; pending?: boolean }) => (l.verdict === "proved" || l.verdict === "checked") && !l.pending));
  } finally {
    await conn.disconnect();
    db.exec(`DROP DATABASE IF EXISTS ${dbName}`);
  }
});

test("S15, S16, S27 [fixture]: (#529) safe temporal casts handle zones, pre-1970 Date32, NULLs, cast_keep_nullable, zero schemaDrift over RowBinary/ArrowStream, and Code 395 range guards", async () => {
  const dbName = "e_529_casts";
  db.exec(`DROP DATABASE IF EXISTS ${dbName}`);
  db.exec(`CREATE DATABASE ${dbName}`);
  db.exec(`
    CREATE TABLE ${dbName}.t (
      id Int32,
      d Date,
      d32 Date32,
      nd Nullable(Date),
      nd32 Nullable(Date32),
      ts_utc DateTime('UTC'),
      ts_ny DateTime64(3, 'America/New_York'),
      nts_ny Nullable(DateTime64(3, 'America/New_York')),
      ts_p0 DateTime64(0, 'UTC'),
      ts_p6 DateTime64(6, 'Asia/Tokyo'),
      ts_unz DateTime,
      ts64_unz DateTime64(3)
    ) ENGINE = Memory
  `);
  db.exec(`
    INSERT INTO ${dbName}.t VALUES
      (1, '1970-01-01', '1969-12-31', '1970-01-01', '1900-01-01', '2026-07-01 12:34:56', '2026-03-08 04:30:00.123', '2026-03-07 23:59:59.999', '1970-01-01 00:00:00', '2026-01-01 00:00:00.123456', '2024-02-29 12:00:00', '2024-02-29 12:00:00.500'),
      (2, '2024-02-29', '2107-01-01', NULL,         NULL,         '1970-01-01 00:00:00', '2026-03-07 23:59:59.999', NULL,                      '2026-06-15 23:59:59', '1969-12-31 23:59:59.123456', '2026-06-01 00:00:00', '2026-06-01 00:00:00.250'),
      (3, '2026-12-31', '2262-01-01', '2026-12-31', '2026-03-15', '2026-03-08 05:00:00', '1969-12-31 23:59:59.500', '1969-12-31 23:59:59.500', '2026-12-31 23:59:59', '2026-11-01 01:02:03.654321', '2026-12-31 06:07:08', '2026-12-31 06:07:08.999')
  `);
  db.exec(`
    CREATE TABLE ${dbName}.oor (
      id Int32,
      d Date,
      nd Nullable(Date),
      d32 Date32,
      nd32 Nullable(Date32),
      ts3 DateTime64(3, 'UTC'),
      ts0 DateTime64(0, 'UTC')
    ) ENGINE = Memory
  `);
  db.exec(`
    INSERT INTO ${dbName}.oor VALUES
      (1, '2026-01-01', NULL,         '2026-01-01', NULL,         '2026-01-01 00:00:00.000', '2026-01-01 00:00:00'),
      (2, '2140-01-01', '2140-01-01', '2290-01-01', '2290-01-01', '2280-01-01 00:00:00.000', '2200-01-01 00:00:00')
  `);
  try {
    const snap = pull(db, [dbName], { pulledAt: "2026-12-04T00:00:00Z", stats: false });
    for (const codec of ["row_binary", "arrow_uncompressed"] as const) {
      const conn = buildConnection(snap, defaultCapabilities({ codec }), db.transport());
      try {
        const tbl = (conn.db as any)[dbName].t;
        const res = await tbl
          .select((r: any) => ({
            id: r.id,
            d_d32: r.d.cast(t.Date32),
            nd_d32: r.nd.cast(t.Date32),
            ts_d32: r.ts_utc.cast(t.Date32),
            tsny_d32: r.ts_ny.cast(t.Date32),
            ntsny_d32: r.nts_ny.cast(t.Date32),
            tsp6_d32: r.ts_p6.cast(t.Date32),
            d_dt_ny: r.d.cast(t.DateTime("America/New_York")),
            d_dt64_tyo: r.d.cast(t.DateTime64(3, "Asia/Tokyo")),
            nd_dt64: r.nd.cast(t.DateTime64(3, "UTC")),
            d32_dt64_ny: r.d32.cast(t.DateTime64(6, "America/New_York")),
            nd32_dt64_9: r.nd32.cast(t.DateTime64(9, "UTC")),
            ts_dt64: r.ts_utc.cast(t.DateTime64(3, "America/New_York")),
            tsny_dt64: r.ts_ny.cast(t.DateTime64(6, "UTC")),
            tsp0_dt: r.ts_p0.cast(t.DateTime("America/New_York")),
          }))
          .sortBy("id")
          .collect();
        assert.equal(res.meta.schemaDrift, undefined, `${codec} zoned/date temporal casts must have zero schemaDrift`);
        const unzRes = await tbl
          .select((r: any) => ({
            id: r.id,
            unz_dt64: r.ts_unz.cast(t.DateTime64(3)),
            unz64_dt64: r.ts64_unz.cast(t.DateTime64(6)),
          }))
          .sortBy("id")
          .collect();
        if (codec === "row_binary") assert.equal(unzRes.meta.schemaDrift, undefined, "row_binary unzoned DateTime64 casts must have zero schemaDrift");
        const rows = [...res.rows()] as Record<string, any>[];
        const unzRows = [...unzRes.rows()] as Record<string, any>[];
        assert.equal(rows[0]!.d_d32.toISOString(), "1970-01-01", codec);
        assert.equal(rows[0]!.d_dt_ny.toISOString(), "1970-01-01T05:00:00Z", codec);
        assert.equal(rows[0]!.d_dt64_tyo.toISOString(), "1969-12-31T15:00:00.000Z", codec);
        assert.equal(rows[0]!.d32_dt64_ny.toISOString(), "1969-12-31T05:00:00.000000Z", codec);
        assert.equal(rows[0]!.nd32_dt64_9.toISOString(), "1900-01-01T00:00:00.000000000Z", codec);
        assert.equal(rows[0]!.tsny_d32.toISOString(), "2026-03-08", codec);
        assert.equal(rows[0]!.ntsny_d32.toISOString(), "2026-03-07", codec);
        assert.equal(rows[0]!.tsp6_d32.toISOString(), "2026-01-01", codec);
        assert.equal(unzRows[0]!.unz64_dt64.toISOString(), "2024-02-29T12:00:00.500000Z", codec);
        assert.equal(rows[1]!.nd_d32, null, codec);
        assert.equal(rows[1]!.ntsny_d32, null, codec);
        assert.equal(rows[1]!.nd_dt64, null, codec);
        assert.equal(rows[1]!.nd32_dt64_9, null, codec);
        assert.equal(rows[1]!.tsny_d32.toISOString(), "2026-03-07", codec);
        assert.equal(rows[1]!.tsp6_d32.toISOString(), "1969-12-31", codec);
        assert.equal(rows[2]!.tsny_d32.toISOString(), "1969-12-31", codec);

        // Null-only filtered rows skip out-of-range throwIf guards cleanly.
        const oorTbl = (conn.db as any)[dbName].oor;
        const safeNull = await oorTbl
          .filter((r: any) => r.id.eq(1))
          .select((r: any) => ({
            id: r.id,
            nd_dt: r.nd.cast(t.DateTime("UTC")),
            nd32_dt9: r.nd32.cast(t.DateTime64(9, "UTC")),
            d_dt: r.d.cast(t.DateTime("UTC")),
            d32_dt9: r.d32.cast(t.DateTime64(9, "UTC")),
            ts3_dt9: r.ts3.cast(t.DateTime64(9, "UTC")),
            ts0_dt: r.ts0.cast(t.DateTime("UTC")),
          }))
          .collect();
        assert.equal(safeNull.meta.schemaDrift, undefined, `${codec} safe range must have zero schemaDrift`);
        const nr = [...safeNull.rows()][0] as Record<string, any>;
        assert.equal(nr.nd_dt, null);
        assert.equal(nr.nd32_dt9, null);
        assert.equal(nr.d_dt.toISOString(), "2026-01-01T00:00:00Z");
        assert.equal(nr.ts3_dt9.toISOString(), "2026-01-01T00:00:00.000000000Z");
      } finally {
        await conn.disconnect();
      }
    }

    // Out-of-range rows fail loudly (Code 395 / E-SERVER) under both cast_keep_nullable = 0 and 1.
    const oorRef = tableRef(dbName, "oor", {
      id: t.Int32,
      d: t.Date,
      nd: t.Nullable(t.Date),
      d32: t.Date32,
      nd32: t.Nullable(t.Date32),
      ts3: t.DateTime64(3, "UTC"),
      ts0: t.DateTime64(0, "UTC"),
    });
    const earlyRef = tableRef(dbName, "t", { id: t.Int32, d: t.Date });
    for (const keep of both) {
      assert.throws(() => db.run(earlyRef.filter((r) => r.id.eq(1)).select((r) => ({ x: r.d.cast(t.DateTime("Asia/Tokyo")) })), { cast_keep_nullable: keep }), /Code: 395|out of range/i);
      for (const exprFn of [
        (r: any) => r.d.cast(t.DateTime("UTC")),
        (r: any) => r.nd.cast(t.DateTime("UTC")),
        (r: any) => r.d32.cast(t.DateTime64(9, "UTC")),
        (r: any) => r.nd32.cast(t.DateTime64(9, "UTC")),
        (r: any) => r.ts3.cast(t.DateTime64(9, "UTC")),
        (r: any) => r.ts0.cast(t.DateTime("UTC")),
      ]) {
        assert.throws(() => db.run(oorRef.select((r) => ({ x: exprFn(r) })), { cast_keep_nullable: keep }), /Code: 395|out of range/i);
      }
      // Invariant across session_timezone and cast_keep_nullable: Date('1970-01-01') -> DateTime64(3, 'Asia/Tokyo') and unzoned upcasts.
      const refTbl = tableRef(dbName, "t", {
        id: t.Int32,
        d: t.Date,
        d32: t.Date32,
        nd: t.Nullable(t.Date),
        nd32: t.Nullable(t.Date32),
        ts_utc: t.DateTime("UTC"),
        ts_ny: t.DateTime64(3, "America/New_York"),
        nts_ny: t.Nullable(t.DateTime64(3, "America/New_York")),
        ts_p0: t.DateTime64(0, "UTC"),
        ts_p6: t.DateTime64(6, "Asia/Tokyo"),
        ts_unz: t.DateTime(),
        ts64_unz: t.DateTime64(3),
      });
      const q = refTbl.filter((r) => r.id.eq(1)).select((r) => ({
        s1: r.d.cast(t.DateTime64(3, "Asia/Tokyo")),
        s2: r.ts_unz.cast(t.DateTime64(3)),
      }));
      const c = q.sql();
      const got = db.query(`SELECT toString(toUnixTimestamp64Milli(s1)) AS ms1, toTypeName(s2) AS t2 FROM (${c.sql}) SETTINGS cast_keep_nullable = ${keep}`, wireParams(c), { session_timezone: "Asia/Tokyo" });
      assert.deepEqual(got, [{ ms1: String(-9 * 3600 * 1000), t2: "DateTime64(3)" }]);
    }
  } finally {
    db.exec(`DROP DATABASE IF EXISTS ${dbName}`);
  }
});

test("S15, S16, S25, L8 [fixture]: (#529) startOfWeek/Month/Year, endOfQuarter/Year, addYears/Weeks, { tz } on addMonths/addDays, calendar dt.diff, zero schemaDrift, and MergeTree pruning", async () => {
  const dbName = "e_529_cal";
  db.exec(`DROP DATABASE IF EXISTS ${dbName}`);
  db.exec(`CREATE DATABASE ${dbName}`);
  db.exec(`
    CREATE TABLE ${dbName}.cal (
      id Int32,
      d Date,
      d32 Date32,
      nd32 Nullable(Date32),
      ts_ny DateTime64(3, 'America/New_York'),
      nts_utc Nullable(DateTime64(3, 'UTC')),
      ts_unz DateTime,
      ts64_unz DateTime64(3),
      n Int32,
      nn Nullable(Int32)
    ) ENGINE = Memory
  `);
  db.exec(`
    INSERT INTO ${dbName}.cal VALUES
      (1, '1970-01-01', '1969-12-31', '2024-02-29', '2026-03-08 01:30:00.000', '2026-12-31 23:30:00.000', '2026-01-31 12:00:00', '2026-01-01 00:00:00.250', 1, -1),
      (2, '2149-06-06', '2026-04-30', NULL,         '2026-11-01 01:30:00.500', NULL,                      '2024-02-29 23:59:59', '2026-06-30 15:00:00.750', -2, NULL),
      (3, '2026-03-31', '2200-01-15', '1900-01-01', '1969-12-31 23:00:00.000', '2026-01-01 00:00:00.000', '2026-07-15 04:00:00', '2026-07-15 04:00:00.000', 0, 2)
  `);
  db.exec(`
    CREATE TABLE ${dbName}.mt (
      as_of_date Date32,
      v Int32
    ) ENGINE = MergeTree
    PARTITION BY toYYYYMM(as_of_date)
    ORDER BY as_of_date
    SETTINGS index_granularity = 4
  `);
  db.exec(`INSERT INTO ${dbName}.mt SELECT addDays(toDate32('2025-01-01'), number * 3), number FROM numbers(240)`);

  try {
    const snap = pull(db, [dbName], { pulledAt: "2026-12-04T00:00:00Z", stats: false });
    for (const codec of ["row_binary", "arrow_uncompressed"] as const) {
      const conn = buildConnection(snap, defaultCapabilities({ codec }), db.transport());
      try {
        const cal = (conn.db as any)[dbName].cal;
        const res = await cal
          .select((r: any) => ({
            id: r.id,
            sow_d: r.d.startOfWeek(),
            sow_d32: r.d32.startOfWeek(),
            sow_nd32: r.nd32.startOfWeek(),
            sow_ny: r.ts_ny.startOfWeek(),
            sow_utc: r.ts_ny.startOfWeek({ tz: "UTC" }),
            sow_unz: r.ts_unz.startOfWeek({ tz: "Asia/Tokyo" }),
            som_d: r.d.startOfMonth(),
            som_d32: r.d32.startOfMonth(),
            som_ny: r.ts_ny.startOfMonth(),
            soy_d: r.d.startOfYear(),
            soy_d32: r.d32.startOfYear(),
            soy_tok: r.nts_utc.startOfYear({ tz: "Asia/Tokyo" }),
            eoq_d: r.d.endOfQuarter(),
            eoq_d32: r.d32.endOfQuarter(),
            eoq_ny: r.ts_ny.endOfQuarter({ tz: "UTC" }),
            eoy_d: r.d.endOfYear(),
            eoy_d32: r.d32.endOfYear(),
            eoy_ny: r.ts_ny.endOfYear({ tz: "America/New_York" }),
            am_unz: r.ts_unz.addMonths(1, { tz: "America/New_York" }),
            ay_d: r.d.addYears(-1),
            ay_nd32: r.nd32.addYears(r.nn),
            ay_ny: r.ts_ny.addYears(1, { tz: "UTC" }),
            aw_d32: r.d32.addWeeks(r.n),
            diff_d_mo: r.d.dt.diff(r.d32, "mo"),
            diff_d_q: r.d.dt.diff(r.nd32, "q"),
            diff_d_y: r.d32.dt.diff(r.d, "y"),
            diff_ts_mo: r.ts_ny.dt.diff(r.nts_utc, "mo", { tz: "America/New_York" }),
            diff_ts_mo_rev: r.nts_utc.dt.diff(r.ts_ny, "mo", { tz: "America/New_York" }),
            diff_unz_y: r.ts_unz.dt.diff(r.ts64_unz, "y", { tz: "Asia/Tokyo" }),
          }))
          .sortBy("id")
          .collect();
        assert.equal(res.meta.schemaDrift, undefined, `${codec} zoned/date calendar primitives must have zero schemaDrift`);
        const unzRes = await cal
          .select((r: any) => ({
            id: r.id,
            ad_unz: r.ts64_unz.addDays(r.n, { tz: "Asia/Tokyo" }),
            aw_unz: r.ts64_unz.addWeeks(r.nn, { tz: "America/New_York" }),
          }))
          .sortBy("id")
          .collect();
        if (codec === "row_binary") assert.equal(unzRes.meta.schemaDrift, undefined, "row_binary unzoned calendar shifts must have zero schemaDrift");
        const rows = [...res.rows()] as Record<string, any>[];
        const unzRows = [...unzRes.rows()] as Record<string, any>[];
        // Date('1970-01-01') ISO Monday is 1969-12-29 (no 1970-01-01 clamp); Date('2149-06-06') ends cleanly in 2149.
        assert.equal(rows[0]!.sow_d.toISOString(), "1969-12-29", codec);
        assert.equal(rows[0]!.som_d.toISOString(), "1970-01-01", codec);
        assert.equal(rows[0]!.soy_d.toISOString(), "1970-01-01", codec);
        assert.equal(rows[0]!.sow_d32.toISOString(), "1969-12-29", codec);
        assert.equal(rows[0]!.som_d32.toISOString(), "1969-12-01", codec);
        assert.equal(rows[0]!.soy_d32.toISOString(), "1969-01-01", codec);
        assert.equal(rows[0]!.eoq_d32.toISOString(), "1969-12-31", codec);
        assert.equal(rows[0]!.eoy_d32.toISOString(), "1969-12-31", codec);
        assert.equal(rows[0]!.soy_tok.toISOString(), "2027-01-01", codec);
        assert.equal(rows[0]!.diff_ts_mo, -rows[0]!.diff_ts_mo_rev, codec);
        assert.equal(unzRows[0]!.ad_unz.toISOString(), "2026-01-02T00:00:00.250Z", codec);
        assert.equal(unzRows[0]!.aw_unz.toISOString(), "2025-12-25T00:00:00.250Z", codec);
        assert.equal(rows[1]!.eoq_d.toISOString(), "2149-06-30", codec);
        assert.equal(rows[1]!.eoy_d.toISOString(), "2149-12-31", codec);
        assert.equal(rows[1]!.ay_nd32, null, codec);
        assert.equal(rows[1]!.diff_d_q, null, codec);
      } finally {
        await conn.disconnect();
      }
    }

    // MergeTree EXPLAIN ESTIMATE pruning for RHS constant bounds across remaining calendar primitives.
    const Mt = tableRef(dbName, "mt", { as_of_date: t.Date32, v: t.Int32 });
    const est = (frame: { sql(): CompiledQuery }) => {
      const c = frame.sql();
      const [row] = db.query(`EXPLAIN ESTIMATE ${c.sql}`, wireParams(c));
      return { parts: BigInt(row!["parts"]!), rows: BigInt(row!["rows"]!) };
    };
    const estAll = est(Mt);
    const preds = [
      ["startOfWeek", Mt.filter((r) => r.as_of_date.ge(lit("2026-04-15", t.Date32).startOfWeek()))],
      ["startOfMonth", Mt.filter((r) => r.as_of_date.ge(lit("2026-04-15", t.Date32).startOfMonth()))],
      ["startOfYear", Mt.filter((r) => r.as_of_date.ge(lit("2026-04-15", t.Date32).startOfYear()))],
      ["endOfQuarter", Mt.filter((r) => r.as_of_date.ge(lit("2026-04-15", t.Date32).endOfQuarter()))],
      ["endOfYear", Mt.filter((r) => r.as_of_date.ge(lit("2026-04-15", t.Date32).endOfYear()))],
      ["addYears", Mt.filter((r) => r.as_of_date.ge(lit("2027-04-15", t.Date32).addYears(-1)))],
      ["addWeeks", Mt.filter((r) => r.as_of_date.ge(lit("2026-04-15", t.Date32).addWeeks(-2)))],
    ] as const;
    for (const [label, q] of preds) {
      const got = est(q);
      assert.ok(got.parts < estAll.parts && got.rows < estAll.rows, `${label} should prune MergeTree parts/rows: ${got.parts}/${estAll.parts} parts, ${got.rows}/${estAll.rows} rows`);
    }
  } finally {
    db.exec(`DROP DATABASE IF EXISTS ${dbName}`);
  }
});

test("L11, L12, S8, S15, S20 [fixture]: mixed-precision join({ knownAt/recordedAt: 'later' }), filter-before-withRoles, multi-hop bitemporal asofJoin, and temporal cast bounds execute with zero schemaDrift (#525)", async () => {
  db.exec("DROP TABLE IF EXISTS market.b525_l");
  db.exec("DROP TABLE IF EXISTS market.b525_r");
  db.exec("DROP TABLE IF EXISTS market.b525_d");
  db.exec("DROP TABLE IF EXISTS market.b525_d32");
  db.exec("DROP TABLE IF EXISTS market.b525_q1");
  db.exec("DROP TABLE IF EXISTS market.b525_q2");

  db.exec("CREATE TABLE market.b525_l (id UInt8, sym String, ka DateTime('UTC'), rec DateTime64(3, 'UTC')) ENGINE = Memory");
  db.exec("INSERT INTO market.b525_l VALUES (1, 'AAPL', '2026-01-01 10:00:00', '2026-01-01 10:00:00.100'), (2, 'MSFT', '2026-01-01 12:00:00', '2026-01-01 12:00:00.200'), (3, 'GOOG', '2026-01-01 09:00:00', '2026-01-01 09:00:00.300')");

  db.exec("CREATE TABLE market.b525_r (sym String, r_ka DateTime64(3, 'UTC'), r_rec Nullable(DateTime64(6, 'UTC'))) ENGINE = Memory");
  db.exec("INSERT INTO market.b525_r VALUES ('AAPL', '2026-01-01 11:00:00.250', '2026-01-01 11:00:00.123456'), ('MSFT', '2026-01-01 10:00:00.000', NULL)");

  db.exec("CREATE TABLE market.b525_d (id UInt8, d Date) ENGINE = Memory");
  db.exec("INSERT INTO market.b525_d VALUES (1, '2026-01-05'), (2, '2026-01-10')");
  db.exec("CREATE TABLE market.b525_d32 (id UInt8, d Nullable(Date32)) ENGINE = Memory");
  db.exec("INSERT INTO market.b525_d32 VALUES (1, '2026-02-01'), (2, NULL)");

  db.exec("CREATE TABLE market.b525_q1 (sym String, seq UInt64, q_ka DateTime('UTC'), q_rec DateTime('UTC'), px Float64) ENGINE = Memory");
  db.exec("INSERT INTO market.b525_q1 VALUES ('AAPL', 1, '2026-01-01 09:59:00', '2026-01-01 09:59:30', 100.5), ('AAPL', 2, '2026-01-01 10:30:00', '2026-01-01 10:30:00', 999.0)");

  db.exec("CREATE TABLE market.b525_q2 (sym String, seq UInt64, q2_ka DateTime64(6, 'UTC'), q2_rec DateTime64(6, 'UTC'), bid Float64) ENGINE = Memory");
  db.exec("INSERT INTO market.b525_q2 VALUES ('AAPL', 1, '2026-01-01 10:00:00.000000', '2026-01-01 10:00:00.050000', 100.2), ('AAPL', 2, '2026-01-01 10:00:00.000000', '2026-01-01 10:00:00.200000', 888.0)");

  const snap = snapshotOf([
    table("market", "b525_l", [["id", "UInt8"], ["sym", "String"], ["ka", "DateTime('UTC')"], ["rec", "DateTime64(3, 'UTC')"]]),
    table("market", "b525_r", [["sym", "String"], ["r_ka", "DateTime64(3, 'UTC')"], ["r_rec", "Nullable(DateTime64(6, 'UTC'))"]]),
    table("market", "b525_d", [["id", "UInt8"], ["d", "Date"]]),
    table("market", "b525_d32", [["id", "UInt8"], ["d", "Nullable(Date32)"]]),
    table("market", "b525_q1", [["sym", "String"], ["seq", "UInt64"], ["q_ka", "DateTime('UTC')"], ["q_rec", "DateTime('UTC')"], ["px", "Float64"]]),
    table("market", "b525_q2", [["sym", "String"], ["seq", "UInt64"], ["q2_ka", "DateTime64(6, 'UTC')"], ["q2_rec", "DateTime64(6, 'UTC')"], ["bid", "Float64"]]),
  ]);
  const conn = await connect({ url: "http://engine.invalid", transport: db.transport(), snapshot: snap });

  try {
    const lRaw = tableRef("market", "b525_l", { id: t.UInt8, sym: t.String, ka: t.DateTime("UTC"), rec: t.DateTime64(3, "UTC") });
    const l = lRaw.withRoles({ knownAt: { column: "ka" }, recordedAt: { column: "rec" } });
    const r = tableRef("market", "b525_r", { sym: t.String, r_ka: t.DateTime64(3, "UTC"), r_rec: t.Nullable(t.DateTime64(6, "UTC")) })
      .withRoles({ knownAt: { column: "r_ka" }, recordedAt: { column: "r_rec" } });

    // Seam 4a: Mixed DateTime('UTC') + DateTime64(3, 'UTC') and DateTime64(3, 'UTC') + Nullable(DateTime64(6, 'UTC'))
    // with zero schemaDrift across inner/left joins and unmatched left rows.
    const mixedLeft = l.leftJoin(r, { on: "sym", knownAt: "later", recordedAt: "later" }).select("id", "ka", "rec").sortBy("id");
    assert.equal(mixedLeft.info().fields.find((f) => f.name === "ka")!.typeText, "DateTime64(3, 'UTC')");
    assert.equal(mixedLeft.info().fields.find((f) => f.name === "ka")!.nullable, false);
    assert.equal(mixedLeft.info().fields.find((f) => f.name === "rec")!.typeText, "Nullable(DateTime64(6, 'UTC'))");
    assert.equal(mixedLeft.info().fields.find((f) => f.name === "rec")!.nullable, true);
    const mixedRes = await conn.attach(mixedLeft).collect();
    assert.equal(mixedRes.meta.schemaDrift, undefined);
    assert.deepEqual(
      [...mixedRes.rows()].map((row: any) => `${row["id"]} | ${row["ka"]?.toISOString()} | ${row["rec"]?.toISOString() ?? "null"}`),
      [
        "1 | 2026-01-01T11:00:00.250Z | 2026-01-01T11:00:00.123456Z",
        "2 | 2026-01-01T12:00:00.000Z | null",
        "3 | 2026-01-01T09:00:00.000Z | 2026-01-01T09:00:00.300000Z",
      ],
    );
    const legacy = db.query("SELECT count() AS n FROM system.settings WHERE name = 'least_greatest_legacy_null_behavior'")[0]?.["n"] === "1" ? both : [undefined];
    const mixedCompiled = mixedLeft.sql();
    const twoSidedLeft = l.leftJoin(r, { on: "sym", knownAt: "later", where: (_l, _r) => _l.ka.le(_r.r_ka) }).select("id", "ka").sortBy("id");
    const twoSidedCompiled = twoSidedLeft.sql();
    for (const join_use_nulls of both) {
      const types = db.query(`SELECT toTypeName(ka) AS kt, toTypeName(rec) AS rt FROM (${mixedCompiled.sql}) LIMIT 1`, wireParams(mixedCompiled), { join_use_nulls: String(join_use_nulls) })[0]!;
      assert.equal(types["kt"], "DateTime64(3, 'UTC')", `mixedLeft ka type join_use_nulls=${join_use_nulls}`);
      assert.equal(types["rt"], "Nullable(DateTime64(6, 'UTC'))", `mixedLeft rec type join_use_nulls=${join_use_nulls}`);
      const twoTypes = db.query(`SELECT toTypeName(ka) AS kt FROM (${twoSidedCompiled.sql}) LIMIT 1`, wireParams(twoSidedCompiled), { join_use_nulls: String(join_use_nulls) })[0]!;
      assert.equal(twoTypes["kt"], "DateTime64(3, 'UTC')", `twoSidedLeft ka type join_use_nulls=${join_use_nulls}`);
      assert.deepEqual(
        db.run(twoSidedLeft, { join_use_nulls }).map((row) => `${row["id"]} ${row["ka"]}`),
        ["1 2026-01-01 11:00:00.250", "2 2026-01-01 12:00:00.000", "3 2026-01-01 09:00:00.000"],
        `twoSidedLeft join_use_nulls=${join_use_nulls}`,
      );
      for (const flag of legacy) {
        const settings = { join_use_nulls, ...(flag === undefined ? {} : { least_greatest_legacy_null_behavior: flag }) };
        assert.deepEqual(
          db.run(mixedLeft, settings).map((row) => `${row["id"]} ${row["ka"]} ${row["rec"]}`),
          [
            "1 2026-01-01 11:00:00.250 2026-01-01 11:00:00.123456",
            "2 2026-01-01 12:00:00.000 null",
            "3 2026-01-01 09:00:00.000 2026-01-01 09:00:00.300000",
          ],
          `mixedLeft ${JSON.stringify(settings)}`,
        );
      }
    }

    // Downstream filter on promoted columns works cleanly under both rewrites on and off.
    for (const rewrites of [true, false]) {
      const fCompiled = l
        .leftJoin(r, { on: "sym", knownAt: "later", recordedAt: "later" })
        .filter((w: any) => w.ka.ge("2026-01-01T11:00:00.250Z"))
        .select("id")
        .sortBy("id")
        .sql({ rewrites });
      assert.deepEqual(db.query(fCompiled.sql, wireParams(fCompiled)).map((x) => String(x["id"])), ["1", "2"]);
    }

    // Seam 4b: Mixed Date + Nullable(Date32) promotes cleanly to Nullable(Date32) with zero schemaDrift.
    const ld = tableRef("market", "b525_d", { id: t.UInt8, d: t.Date }).withRoles({ knownAt: { column: "d" } });
    const rd = tableRef("market", "b525_d32", { id: t.UInt8, d: t.Nullable(t.Date32) }).withRoles({ knownAt: { column: "d" } });
    const dateRes = await conn.attach(ld.join(rd, { on: "id", how: "inner", knownAt: "later" }).select("id", "d").sortBy("id")).collect();
    assert.equal(dateRes.meta.schemaDrift, undefined);
    assert.deepEqual(
      [...dateRes.rows()].map((row: any) => `${row["id"]} | ${row["d"]?.toString() ?? "null"}`),
      ["1 | 2026-02-01", "2 | null"],
    );

    // Seams 1 + 2 + 3 combined end-to-end: filter-before-withRoles -> latestBy -> multi-hop bitemporal asofJoin -> cast-bounded join -> expect(law.causal()).
    const q1 = tableRef("market", "b525_q1", { sym: t.String, seq: t.UInt64, q_ka: t.DateTime("UTC"), q_rec: t.DateTime("UTC"), px: t.Float64 })
      .withRoles({ eventTime: "q_ka", tieBreakSeq: "seq", knownAt: { column: "q_ka" }, recordedAt: { column: "q_rec" } });
    const q2 = tableRef("market", "b525_q2", { sym: t.String, seq: t.UInt64, q2_ka: t.DateTime64(6, "UTC"), q2_rec: t.DateTime64(6, "UTC"), bid: t.Float64 })
      .withRoles({ eventTime: "q2_ka", tieBreakSeq: "seq", knownAt: { column: "q2_ka" }, recordedAt: { column: "q2_rec" } });

    const bitemp = lRaw
      .filter((row) => [
        row.ka.le("2026-01-01T12:00:00Z"),
        row.rec.cast(t.Nullable(t.DateTime64(6, "UTC"))).le("2026-01-01T12:00:00.500Z"),
      ])
      .withRoles({ knownAt: { column: "ka" }, recordedAt: { column: "rec" } })
      .latestBy({ key: "sym", orderBy: ["rec", "id"] })
      .asofJoin(q1, { on: "sym", time: ["ka", "q_ka"], recordedAt: ["rec", "q_rec"], tieBreak: "seq" })
      .asofJoin(q2, { on: "sym", time: ["ka", "q2_ka"], recordedAt: ["rec", "q2_rec"], tieBreak: "seq", suffix: "_q2" })
      .filter((row) => row.sym.eq("AAPL"))
      .select("id", "sym", "px", "bid")
      .expect(law.causal());

    const bRes = await conn.attach(bitemp).collect();
    assert.equal(bRes.meta.schemaDrift, undefined);
    assert.deepEqual(
      [...bRes.rows()].map((row: any) => `${row["id"]} | ${row["px"]} | ${row["bid"]}`),
      ["1 | 100.5 | 100.2"],
    );

    // Seam 3 standalone precision-widening cast in join({ where }) executes accurately and passes law.causal().
    const joinCast = l
      .filter((row) => row.sym.eq("AAPL"))
      .join(q2, {
        on: "sym",
        where: (_l, rQ2) => [
          rQ2.q2_ka.le(_l.ka),
          _l.rec.cast(t.DateTime64(6, "UTC")).ge(rQ2.q2_rec),
        ],
      })
      .select("id", "bid")
      .sortBy("bid")
      .expect(law.causal());
    const jcRes = await conn.attach(joinCast).collect();
    assert.equal(jcRes.meta.schemaDrift, undefined);
    assert.deepEqual([...jcRes.rows()].map((row: any) => String(row["bid"])), ["100.2"]);
  } finally {
    await conn.disconnect();
    db.exec("DROP TABLE IF EXISTS market.b525_l");
    db.exec("DROP TABLE IF EXISTS market.b525_r");
    db.exec("DROP TABLE IF EXISTS market.b525_d");
    db.exec("DROP TABLE IF EXISTS market.b525_d32");
    db.exec("DROP TABLE IF EXISTS market.b525_q1");
    db.exec("DROP TABLE IF EXISTS market.b525_q2");
  }
});

test("§4.1, §5.6, §5.7, §6.3, L5, L8, L12 [fixture]: live ConnectOptions.database, HTTP session params, introspectSnapshot parity, UnopenedTable.open() caching & Value/Table/one/maybeOne/scalar interop (#534)", async () => {
  const dbName = "ergonomics_live_534";
  db.exec(`DROP DATABASE IF EXISTS ${dbName}`);
  db.exec(`CREATE DATABASE ${dbName}`);
  db.exec(`
    CREATE TABLE ${dbName}.items (
      id UInt32,
      amt Decimal(12, 2),
      day Date,
      ts DateTime64(3, 'UTC'),
      note Nullable(String),
      CONSTRAINT c_pos CHECK id > 0,
      INDEX idx_note note TYPE bloom_filter GRANULARITY 2,
      PROJECTION p_amt (SELECT amt ORDER BY amt)
    ) ENGINE = MergeTree ORDER BY id
  `);
  db.exec(`
    INSERT INTO ${dbName}.items VALUES
      (1, 12.34, '2026-01-15', '2026-01-15 10:20:30.125', 'a | b'),
      (2, -5.50, '2026-01-16', '2026-01-16 00:00:00.000', NULL)
  `);

  const engineUrl = process.env["CHDF_ENGINE_URL"];
  const conn = await connect(
    engineUrl
      ? {
          url: engineUrl,
          database: dbName,
          databases: [dbName],
          settings: {
            quota_key: "default",
            session_id: "chdf_534_live",
            session_check: 0,
            session_timeout: 30,
          },
        }
      : {
          url: "http://127.0.0.1:8123",
          transport: db.transport(),
          databases: [dbName],
        },
  );
  const systemOnlyConn = await connect(
    engineUrl
      ? { url: engineUrl, databases: ["system"] }
      : { url: "http://127.0.0.1:8123", transport: db.transport(), databases: ["system"] },
  );

  try {
    if (engineUrl) {
      assert.equal(await conn.query(sql`SELECT currentDatabase() AS db`).scalar("db", { strict: true }), dbName);
    }
    const items = (conn.db as unknown as Record<string, Record<string, any>>)[dbName]!["items"]!;
    const [r1, r2] = await Promise.all([
      items.filter((r: any) => r.id.eq(1)).collect(),
      items.filter((r: any) => r.id.eq(2)).collect(),
    ]);
    assert.deepEqual([[...r1].length, [...r2].length], [1, 1]);

    // Live introspectSnapshot populates constraints & system.functions cleanly without pull snapshot fixture:
    assert.ok(items.filter((r: any) => r.id.eq(0)).advise().some((a: { code: string }) => a.code === "A-VALUE-OUTSIDE"));
    assert.equal(await items.filter((r: any) => r.id.eq(1)).select((r: any) => ({ ym: fn.toYYYYMM!(r.day).as(t.UInt32) })).scalar("ym", { strict: true }), 202601);

    // Cached lazy UnopenedTable.open() across repeated calls:
    const lazy = systemOnlyConn.table(dbName, "items");
    const [o1, o2] = await Promise.all([lazy.open(), lazy.open()]);
    assert.equal(o1, o2);
    assert.equal(systemOnlyConn.table(dbName, "items"), o1);

    // Table, Column, DecimalValue, InstantValue, DateValue interop on real ClickHouse rows:
    const collected = await items.sortBy("id").collect();
    assert.deepEqual(collected.col("id").toArray(), [1, 2]);
    assert.deepEqual([...collected.col("note")], ["a | b", null]);
    assert.equal([...collected].length, 2);

    const objs = collected.toObjects();
    assert.equal(objs.length, 2);
    assert.equal(Object.prototype.hasOwnProperty.call(objs[0], "amt"), true);
    assert.equal(objs[0]!.amt.toNumber(), 12.34);
    assert.equal(objs[0]!.amt.toFixed(1), "12.3");
    assert.equal(objs[0]!.amt.toJSON(), "12.34");
    assert.equal(objs[0]!.day.toDate().toISOString(), "2026-01-15T00:00:00.000Z");
    assert.equal(objs[0]!.day.toJSON(), "2026-01-15");
    assert.equal(objs[0]!.ts.epochMs, Date.parse("2026-01-15T10:20:30.125Z"));
    assert.equal(objs[0]!.ts.toDate().toISOString(), "2026-01-15T10:20:30.125Z");
    assert.equal(objs[0]!.ts.toJSON(), "2026-01-15T10:20:30.125Z");
    assert.doesNotThrow(() => JSON.stringify(objs));

    const arrs = collected.toArrays();
    assert.equal(arrs[1]![4], null);
    assert.match(collected.toMarkdown({ maxRows: 1 }), /\| id \| amt \| day \| ts \| note \|/);
    assert.match(collected.toMarkdown({ maxRows: 1 }), /_… and 1 more row \(2 total\)\._$/);

    // Frame.one(), maybeOne(), scalar({ strict: true }) against live ClickHouse:
    const single = await items.filter((r: any) => r.id.eq(1)).select("id", "note").one();
    assert.deepEqual(single, { id: 1, note: "a | b" });
    assert.equal(await items.filter((r: any) => r.id.eq(999)).maybeOne(), undefined);
    await assert.rejects(() => items.filter((r: any) => r.id.eq(999)).one(), (e: unknown) => e instanceof ChdfError && e.code === "E-LAW");
    await assert.rejects(() => items.select("note").scalar("note", { strict: true }), (e: unknown) => e instanceof ChdfError && e.code === "E-LAW");
    await assert.rejects(() => items.filter((r: any) => r.id.eq(999)).select("note").scalar("note", { strict: true }), (e: unknown) => e instanceof ChdfError && e.code === "E-LAW");
    // Row with note IS NULL returns null even under { strict: true }!
    assert.equal(await items.filter((r: any) => r.id.eq(2)).select("note").scalar("note", { strict: true }), null);
  } finally {
    await conn.disconnect();
    await systemOnlyConn.disconnect();
    db.exec(`DROP DATABASE IF EXISTS ${dbName}`);
  }
});

test("§8.1, §13, S15 [fixture]: unbrand() suppresses A-SCHEME-MISMATCH with zero SQL overhead, A-VIEW-SCAN & .final() enforce ClickHouse View/RMV metadata, and plus/minus/addDays/startOfQuarter prune MergeTree granules (#530)", async () => {
  const dbName = "m530_live";
  db.exec(`DROP DATABASE IF EXISTS ${dbName}`);
  db.exec(`CREATE DATABASE ${dbName}`);
  db.exec(`CREATE TABLE ${dbName}.orders (
    id UInt32,
    d Date,
    d32 Date32,
    ts DateTime('UTC'),
    fund_id String,
    raw_id String,
    CONSTRAINT chk_fund CHECK match(fund_id, '^fund:[a-z0-9_]+$')
  ) ENGINE = MergeTree ORDER BY (d32, d, ts, id) SETTINGS index_granularity = 4`);
  db.exec(`INSERT INTO ${dbName}.orders SELECT
    number,
    addDays(toDate('2025-01-01'), number),
    addDays(toDate32('2025-01-01'), number),
    addSeconds(toDateTime('2025-01-01 00:00:00', 'UTC'), number * 86400),
    concat('fund:f', toString(number)),
    concat('fund:f', toString(number))
  FROM numbers(200)`);
  db.exec(`CREATE TABLE ${dbName}.orders_rmt (id UInt32, v UInt64) ENGINE = ReplacingMergeTree ORDER BY id`);
  db.exec(`INSERT INTO ${dbName}.orders_rmt VALUES (1, 10), (1, 20)`);
  db.exec(`CREATE VIEW ${dbName}.v_orders AS SELECT id, d32, fund_id, raw_id FROM ${dbName}.orders`);
  db.exec(`CREATE VIEW ${dbName}.v_orders_stacked AS SELECT id, d32, fund_id FROM ${dbName}.v_orders`);
  db.exec(`CREATE TABLE ${dbName}.orders_mat (id UInt32, d32 Date32) ENGINE = MergeTree ORDER BY id`);
  db.exec(`CREATE MATERIALIZED VIEW ${dbName}.orders_mv TO ${dbName}.orders_mat AS SELECT id, d32 FROM ${dbName}.orders`);

  const snap = pull(db, [dbName], { pulledAt: "2026-12-17T00:00:00Z", stats: false });
  const conn = buildConnection(snap, defaultCapabilities(), db.transport());
  try {
    const orders = (conn.db as unknown as Record<string, Record<string, any>>)[dbName]!["orders"]!;
    const ordersRmt = (conn.db as unknown as Record<string, Record<string, any>>)[dbName]!["orders_rmt"]!;
    const plainView = (conn.db as unknown as Record<string, Record<string, any>>)[dbName]!["v_orders"]!;
    const stackedView = (conn.db as unknown as Record<string, Record<string, any>>)[dbName]!["v_orders_stacked"]!;
    const matView = (conn.db as unknown as Record<string, Record<string, any>>)[dbName]!["orders_mv"]!;

    // 1. unbrand() suppresses A-SCHEME-MISMATCH while cast(t.String) emits it, producing identical results:
    const qCast = orders.filter((r: any) => r.fund_id.cast(t.String).eq(r.raw_id)).select("id").limit(3);
    const qUnbrand = orders.filter((r: any) => r.fund_id.unbrand().eq(r.raw_id)).select("id").limit(3);
    assert.equal(qCast.advise().filter((a: { code: string }) => a.code === "A-SCHEME-MISMATCH").length, 1);
    assert.equal(qUnbrand.advise().filter((a: { code: string }) => a.code === "A-SCHEME-MISMATCH").length, 0);
    assert.equal(qUnbrand.sql().sql, orders.filter((r: any) => r.fund_id.eq(r.raw_id)).select("id").limit(3).sql().sql);
    const unbrandRes = await qUnbrand.collect();
    assert.equal(unbrandRes.meta.schemaDrift, undefined);
    assert.equal(unbrandRes.numRows, 3);

    // 2. Views emit A-VIEW-SCAN (with stacked Code 572 warning) and reject .final() while ReplacingMergeTree accepts .final():
    assert.deepEqual(plainView.advise().map((a: { code: string }) => a.code), ["A-VIEW-SCAN"]);
    const stackedAdv = stackedView.advise();
    assert.deepEqual(stackedAdv.map((a: { code: string }) => a.code), ["A-VIEW-SCAN"]);
    assert.match(stackedAdv[0].message, /572/);
    assert.throws(() => plainView.final(), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
    assert.throws(() => matView.final(), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
    const rmtRows = await ordersRmt.final().select("id", "v").collect();
    assert.deepEqual([...rmtRows.rows()].map((r: any) => String(r.v)), ["20"]);

    // 3. Monotonic lowerings on LHS actually prune ClickHouse granules (EXPLAIN indexes = 1):
    const T_d = tableRef(dbName, "orders", { id: t.UInt32, d: t.Date, d32: t.Date32, ts: t.DateTime("UTC") });
    const d32Prunes = [
      ["addDays", T_d.filter((r) => r.d32.addDays(-1).ge(lit("2025-05-01", t.Date32)))],
      ["plus", T_d.filter((r) => r.d32.plus("1d").ge(lit("2025-05-01", t.Date32)))],
      ["minus", T_d.filter((r) => r.d32.minus("1d").ge(lit("2025-05-01", t.Date32)))],
      ["startOfQuarter(Date32)", T_d.filter((r) => r.d32.startOfQuarter().ge(lit("2025-04-01", t.Date32)))],
    ] as const;
    for (const [label, frame] of d32Prunes) {
      const g = granules(frame, {}, "", "none");
      assert.notEqual(g, "none", `${label} must report PrimaryKey granules`);
      const [readG, totalG] = g.split("/").map(Number);
      assert.ok(readG! > 0 && readG! < totalG!, `${label} expected partial granule pruning, got ${g}`);
    }

    // Also verify Date, DateTime lead-key tables prune on EXPLAIN indexes = 1:
    db.exec(`CREATE TABLE ${dbName}.lead_d (d Date, ts DateTime('UTC')) ENGINE = MergeTree ORDER BY d SETTINGS index_granularity = 4`);
    db.exec(`CREATE TABLE ${dbName}.lead_dt (d Date, ts DateTime('UTC')) ENGINE = MergeTree ORDER BY ts SETTINGS index_granularity = 4`);
    db.exec(`INSERT INTO ${dbName}.lead_d SELECT addDays(toDate('2025-01-01'), number), addSeconds(toDateTime('2025-01-01 00:00:00', 'UTC'), number * 86400) FROM numbers(200)`);
    db.exec(`INSERT INTO ${dbName}.lead_dt SELECT d, ts FROM ${dbName}.lead_d`);
    const TD = tableRef(dbName, "lead_d", { d: t.Date, ts: t.DateTime("UTC") });
    const TDT = tableRef(dbName, "lead_dt", { d: t.Date, ts: t.DateTime("UTC") });
    for (const [label, frame] of [
      ["Date.startOfQuarter", TD.filter((r) => r.d.startOfQuarter().ge(lit("2025-04-01", t.Date)))],
      ["Date.plus", TD.filter((r) => r.d.plus("1d").ge(lit("2025-05-01", t.Date)))],
      ["Date.addDays", TD.filter((r) => r.d.addDays(-1).ge(lit("2025-05-01", t.Date)))],
      ["DateTime.plus", TDT.filter((r) => r.ts.plus("1h").ge("2025-05-01T00:00:00Z"))],
      ["DateTime.minus", TDT.filter((r) => r.ts.minus("1h").ge("2025-05-01T00:00:00Z"))],
      ["DateTime.addDays", TDT.filter((r) => r.ts.addDays(1).ge("2025-05-01T00:00:00Z"))],
      ["DateTime.startOfQuarter", TDT.filter((r) => r.ts.startOfQuarter({ tz: "UTC" }).ge(lit("2025-04-01", t.Date32)))],
    ] as const) {
      const g = granules(frame, {}, "", "none");
      assert.notEqual(g, "none", `${label} must report PrimaryKey granules`);
      const [readG, totalG] = g.split("/").map(Number);
      assert.ok(readG! > 0 && readG! < totalG!, `${label} expected partial granule pruning, got ${g}`);
    }
  } finally {
    await conn.disconnect();
    db.exec(`DROP DATABASE IF EXISTS ${dbName}`);
  }
});

test("S8, S10, L9 [fixture]: non-scalar Array/Map/Tuple/JSON outer joins (left/full/asof), unionByName(), dedup(), and qualify() match across join_use_nulls=0/1 and JIT (#533, decision 0178)", async () => {
  const dbName = "ergonomics_533_live";
  db.exec(`DROP DATABASE IF EXISTS ${dbName}`);
  db.exec(`CREATE DATABASE ${dbName}`);
  try {
    db.exec(`
      CREATE TABLE ${dbName}.j_left (
        k UInt32,
        ts DateTime64(3, 'UTC'),
        lx Int32,
        ltags Array(String),
        ldoc JSON
      ) ENGINE = Memory
    `);
    db.exec(`
      INSERT INTO ${dbName}.j_left VALUES
        (1, '2026-01-01 00:05:00.000', 10, ['a'], '{"side":"l1"}'),
        (2, '2026-01-01 00:05:00.000', 20, ['b'], '{"side":"l2"}')
    `);
    db.exec(`
      CREATE TABLE ${dbName}.j_right (
        k UInt32,
        ts DateTime64(3, 'UTC'),
        seq UInt32,
        rx Int32,
        tags Array(Nullable(String)),
        meta Map(String, Float64),
        pair Tuple(Nullable(Int32), Enum8('a' = 1, 'b' = 2)),
        doc JSON
      ) ENGINE = Memory
    `);
    db.exec(`
      INSERT INTO ${dbName}.j_right VALUES
        (1, '2026-01-01 00:04:00.000', 1, 5, ['t1', NULL], map('z', -0.0), tuple(NULL, 'b'), '{"p":1}'),
        (1, '2026-01-01 00:04:00.000', 2, 15, ['t2'], map('w', 2.5), tuple(7, 'b'), '{"p":2}'),
        (3, '2026-01-01 00:01:00.000', 1, 30, ['t3'], map('q', 1.0), tuple(9, 'a'), '{"p":3}')
    `);
    db.exec(`
      CREATE TABLE ${dbName}.u_a (
        id Int32,
        s String,
        d Decimal(9, 2),
        f Float32,
        dt Date,
        ts DateTime('UTC'),
        ip IPv4,
        arr Array(Int32),
        mp Map(String, Int32),
        doc JSON,
        only_a UInt16
      ) ENGINE = Memory
    `);
    db.exec(`
      INSERT INTO ${dbName}.u_a VALUES
        (1, 'hi', 1.25, 1.5, '2026-01-02', '2026-01-02 03:04:05', '1.2.3.4', [1, 2], map('x', 1), '{"a":1}', 7)
    `);
    db.exec(`
      CREATE TABLE ${dbName}.u_b (
        mp Map(String, Nullable(Int64)),
        arr Array(Nullable(Int64)),
        ip IPv6,
        ts DateTime64(3, 'UTC'),
        dt Date32,
        f Float64,
        d Decimal(18, 4),
        s Nullable(String),
        id Int64,
        fx FixedString(4),
        en Enum8('x' = 1, 'y' = 2)
      ) ENGINE = Memory
    `);
    db.exec(`
      INSERT INTO ${dbName}.u_b VALUES
        (map('y', NULL), [10, NULL], '::1', '2026-01-02 03:04:05.250', '2026-01-03', 2.5, 3.1250, NULL, 9007199254740993, 'ab', 'y')
    `);
    db.exec(`
      CREATE TABLE ${dbName}.u_c (
        id UInt32,
        s FixedString(4),
        en String,
        only_c Tuple(Int32, String)
      ) ENGINE = Memory
    `);
    db.exec(`
      INSERT INTO ${dbName}.u_c VALUES
        (3, 'cd', 'z', tuple(4, 'ok'))
    `);

    const lRef = tableRef(dbName, "j_left", {
      k: t.UInt32,
      ts: t.DateTime64(3, "UTC"),
      lx: t.Int32,
      ltags: t.Array(t.String),
      ldoc: t.JSON,
    });
    const rRef = tableRef(dbName, "j_right", {
      k: t.UInt32,
      ts: t.DateTime64(3, "UTC"),
      seq: t.UInt32,
      rx: t.Int32,
      tags: t.Array(t.Nullable(t.String)),
      meta: t.Map(t.String, t.Float64),
      pair: t.Tuple(t.Nullable(t.Int32), t.Enum8("a", "b")),
      doc: t.JSON,
    });
    const uA = tableRef(dbName, "u_a", {
      id: t.Int32,
      s: t.String,
      d: t.Decimal(9, 2),
      f: t.Float32,
      dt: t.Date,
      ts: t.DateTime("UTC"),
      ip: t.IPv4,
      arr: t.Array(t.Int32),
      mp: t.Map(t.String, t.Int32),
      doc: t.JSON,
      only_a: t.UInt16,
    });
    const uB = tableRef(dbName, "u_b", {
      mp: t.Map(t.String, t.Nullable(t.Int64)),
      arr: t.Array(t.Nullable(t.Int64)),
      ip: t.IPv6,
      ts: t.DateTime64(3, "UTC"),
      dt: t.Date32,
      f: t.Float64,
      d: t.Decimal(18, 4),
      s: t.Nullable(t.String),
      id: t.Int64,
      fx: t.FixedString(4),
      en: t.Enum8("x", "y"),
    });
    const uC = tableRef(dbName, "u_c", {
      id: t.UInt32,
      s: t.FixedString(4),
      en: t.String,
      only_c: t.Tuple(t.Int32, t.String),
    });

    const settingsList: Record<string, string | number>[] = [
      {},
      { join_use_nulls: 0 },
      { join_use_nulls: 1 },
      { join_use_nulls: 0, min_count_to_compile_expression: 0 },
      { join_use_nulls: 1, min_count_to_compile_expression: 0 },
    ];

    // 1. leftJoin (normal + two-sided where), fullJoin (normal + two-sided where), and asofJoin (native + fallback)
    const rDedup = rRef.sortBy(desc("seq")).dedup("k");
    const qLeft = lRef.leftJoin(rDedup, { on: "k", suffix: "_r" }).sortBy("k");
    const qLeftWhere = lRef.leftJoin(rRef, { on: "k", suffix: "_r", where: (l, r) => l.lx.lt(r.rx) }).sortBy("k", "seq");
    const qFull = lRef.join(rDedup, { on: "k", how: "full", suffix: "_r" }).sortBy("k");
    const qFullWhere = lRef.join(rRef, { on: "k", how: "full", suffix: "_r", where: (l, r) => l.lx.lt(r.rx) }).sortBy("k", "seq");
    const qAsofFallback = lRef.asofJoin(rRef, { on: "k", time: ["ts", "ts"], tieBreak: "seq", suffix: "_r" }).sortBy("k");
    const qAsofNative = lRef.asofJoin(rRef.expect(law.unique("k", "ts"), { assume: true }).filter((r) => r.seq.eq(2).or(r.k.eq(3))), { on: "k", time: ["ts", "ts"], tieBreak: "unique", suffix: "_r" }).sortBy("k");

    // Non-scalar columns stay non-nullable in info().fields; scalar columns become nullable.
    const leftNulls = Object.fromEntries(qLeft.info().fields.map((f) => [f.name, f.nullable]));
    assert.deepEqual([leftNulls["tags"], leftNulls["meta"], leftNulls["pair"], leftNulls["doc"], leftNulls["rx"]], [false, false, false, false, true]);
    const fullNulls = Object.fromEntries(qFull.info().fields.map((f) => [f.name, f.nullable]));
    assert.deepEqual([fullNulls["ltags"], fullNulls["ldoc"], fullNulls["lx"], fullNulls["tags"], fullNulls["meta"], fullNulls["pair"], fullNulls["doc"], fullNulls["rx"]], [false, false, true, false, false, false, false, true]);

    for (const settings of settingsList) {
      const tag = JSON.stringify(settings);
      const lRows = db.run(qLeft.assign((r) => ({ p: r.doc.jsonPath("p", t.Int64) })).drop("ldoc", "doc"), settings);
      assert.deepEqual(lRows, [
        { k: "1", ts: "2026-01-01 00:05:00.000", lx: "10", ltags: "['a']", ts_r: "2026-01-01 00:04:00.000", seq: "2", rx: "15", tags: "['t2']", meta: "{'w':2.5}", pair: "(7,'b')", p: "2" },
        { k: "2", ts: "2026-01-01 00:05:00.000", lx: "20", ltags: "['b']", ts_r: null, seq: null, rx: null, tags: "[]", meta: "{}", pair: "(NULL,'a')", p: null },
      ], tag);

      const lwRows = db.run(qLeftWhere.select("k", "seq", "tags", "meta", "pair", "rx"), settings);
      assert.deepEqual(lwRows, [
        { k: "1", seq: "2", tags: "['t2']", meta: "{'w':2.5}", pair: "(7,'b')", rx: "15" },
        { k: "2", seq: null, tags: "[]", meta: "{}", pair: "(NULL,'a')", rx: null },
      ], tag);

      const fRows = db.run(qFull.assign((r) => ({ lp: r.ldoc.jsonPath("side", t.String), rp: r.doc.jsonPath("p", t.Int64) })).select("k", "lx", "ltags", "lp", "rx", "tags", "meta", "pair", "rp"), settings);
      assert.deepEqual(fRows, [
        { k: "1", lx: "10", ltags: "['a']", lp: "l1", rx: "15", tags: "['t2']", meta: "{'w':2.5}", pair: "(7,'b')", rp: "2" },
        { k: "2", lx: "20", ltags: "['b']", lp: "l2", rx: null, tags: "[]", meta: "{}", pair: "(NULL,'a')", rp: null },
        { k: "3", lx: null, ltags: "[]", lp: null, rx: "30", tags: "['t3']", meta: "{'q':1}", pair: "(9,'a')", rp: "3" },
      ], tag);

      const fwRows = db.run(qFullWhere.select("k", "lx", "ltags", "rx", "tags", "pair"), settings);
      assert.deepEqual(fwRows, [
        { k: "1", lx: null, ltags: "[]", rx: "5", tags: "['t1',NULL]", pair: "(NULL,'b')" },
        { k: "1", lx: "10", ltags: "['a']", rx: "15", tags: "['t2']", pair: "(7,'b')" },
        { k: "2", lx: "20", ltags: "['b']", rx: null, tags: "[]", pair: "(NULL,'a')" },
        { k: "3", lx: null, ltags: "[]", rx: "30", tags: "['t3']", pair: "(9,'a')" },
      ], tag);

      const afRows = db.run(qAsofFallback.assign((r) => ({ rp: r.doc.jsonPath("p", t.Int64) })).select("k", "rx", "tags", "meta", "pair", "rp"), settings);
      assert.deepEqual(afRows, [
        { k: "1", rx: "15", tags: "['t2']", meta: "{'w':2.5}", pair: "(7,'b')", rp: "2" },
        { k: "2", rx: null, tags: "[]", meta: "{}", pair: "(NULL,'a')", rp: null },
      ], tag);

      const anRows = db.run(qAsofNative.assign((r) => ({ rp: r.doc.jsonPath("p", t.Int64) })).select("k", "rx", "tags", "meta", "pair", "rp"), settings);
      assert.deepEqual(anRows, [
        { k: "1", rx: "15", tags: "['t2']", meta: "{'w':2.5}", pair: "(7,'b')", rp: "2" },
        { k: "2", rx: null, tags: "[]", meta: "{}", pair: "(NULL,'a')", rp: null },
      ], tag);
    }

    // 2. unionByName() across 3 branches with reordering, widening, and missing scalar + non-scalar columns
    const qUnion = uA.unionByName(uB, uC).sortBy("id");
    assert.throws(() => uA.unionByName(uB, { allowMissing: false }).sql(), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
    const uFields = Object.fromEntries(qUnion.info().fields.map((f) => [f.name, { nullable: f.nullable, typeText: f.typeText }]));
    assert.equal(uFields["only_a"]?.nullable, true);
    assert.equal(uFields["only_c"]?.nullable, false);
    assert.equal(uFields["doc"]?.nullable, false);
    assert.equal(uFields["d"]?.typeText, "Nullable(Decimal(18, 4))");
    const uRows = db.run(qUnion.select("id", "s", "d", "f", "dt", "ts", "ip", "arr", "mp", "only_a", "fx", "en", "only_c"), { join_use_nulls: 1, min_count_to_compile_expression: 0 });
    assert.deepEqual(uRows, [
      { id: "1", s: "hi", d: "1.25", f: "1.5", dt: "2026-01-02", ts: "2026-01-02 03:04:05.000", ip: "::ffff:1.2.3.4", arr: "[1,2]", mp: "{'x':1}", only_a: "7", fx: null, en: null, only_c: "(0,'')" },
      { id: "3", s: "cd", d: null, f: null, dt: null, ts: null, ip: null, arr: "[]", mp: "{}", only_a: null, fx: null, en: "z", only_c: "(4,'ok')" },
      { id: "9007199254740993", s: null, d: "3.125", f: "2.5", dt: "2026-01-03", ts: "2026-01-02 03:04:05.250", ip: "::1", arr: "[10,NULL]", mp: "{'y':NULL}", only_a: null, fx: "ab\0\0", en: "y", only_c: "(0,'')" },
    ]);

    // 3. dedup() advisory + uniqueness proof, and qualify() without leaked helper columns
    assert.equal(rRef.dedup("k").advise().some((a) => a.code === "A-NONUNIQUE-ORDER"), true);
    assert.equal(rRef.sortBy(desc("seq")).dedup("k").expect(law.unique("k")).ledger().laws[0]?.verdict, "proved");
    const qQualify = rRef
      .expect(law.unique("k", "seq"), { assume: true })
      .qualify((r) => rowNumber({ orderBy: [desc("seq")] }).over({ by: r.k }).eq(1), (r) => r.rx.gt(0))
      .select("k", "seq", "rx", "tags")
      .sortBy("k");
    assert.deepEqual(qQualify.info().fields.map((f) => f.name), ["k", "seq", "rx", "tags"]);
    assert.deepEqual(db.run(qQualify, { min_count_to_compile_expression: 0 }), [
      { k: "1", seq: "2", rx: "15", tags: "['t2']" },
      { k: "3", seq: "1", rx: "30", tags: "['t3']" },
    ]);
  } finally {
    db.exec(`DROP DATABASE IF EXISTS ${dbName}`);
  }
});

test("L7, L8, L9, S19 [fixture]: #539 scalar ergonomics, typed accessors, sort-key argMax/argMin, dropMatching/renameWith, formula parity, and extended law SQL checks on ClickHouse", () => {
  const dbName = "chdf_t539";
  db.exec(`DROP DATABASE IF EXISTS ${dbName}`);
  db.create(dbName);
  try {
    db.exec(`CREATE TABLE ${dbName}.items (
      id Int64,
      grp String,
      prio Int32,
      opt_prio Nullable(Int32),
      ts DateTime64(3, 'UTC'),
      d Date,
      num Float64,
      den Float64,
      lo Float64,
      hi Float64,
      opt_val Nullable(Float64),
      s String,
      opt_k Nullable(String),
      fx FixedString(4),
      tags Array(String),
      nums Array(Int32),
      empty_nums Array(Int32),
      mp Map(String, Int64),
      tup Tuple(code Int64, label Nullable(String)),
      doc JSON,
      doc_s String
    ) ENGINE = MergeTree ORDER BY id`);

    db.exec(`INSERT INTO ${dbName}.items VALUES
      (1, 'G1', 2, 2, '2026-01-01 00:00:00.000', '2026-01-05', 10.0, 2.0, 1.0, 8.0, 100.0, 'Hello #12 and #34', 'a', 'ab\\0\\0', ['b', 'a', 'c'], [3, 1, 2], [], {'a': 10, 'b': 20}, (42, 'ok'), '{"user":{"age":30,"name":"Ada"},"extra":1}', '{"user":{"age":30,"name":"Ada"},"extra":1}'),
      (2, 'G1', 2, NULL, '2026-01-02 00:00:00.000', '2026-01-10', 10.0, 0.0, 0.0, 10.0, 200.0, 'hello world', NULL, 'cd\\0\\0', ['x'], [5, -1], [], {'a': 99}, (7, NULL), '{"other":true}', '{"other":true}'),
      (3, 'G1', 1, 1, '2026-01-03 00:00:00.000', '2026-01-15', nan, 4.0, 0.0, 5.0, NULL, 'no match', 'missing', 'ef\\0\\0', [], [], [], {}, (0, 'z'), '{}', '{}')
    `);

    const items = tableRef(dbName, "items", {
      id: t.Int64,
      grp: t.String,
      prio: t.Int32,
      opt_prio: t.Nullable(t.Int32),
      ts: t.DateTime64(3, "UTC"),
      d: t.Date,
      num: t.Float64,
      den: t.Float64,
      lo: t.Float64,
      hi: t.Float64,
      opt_val: t.Nullable(t.Float64),
      s: t.String,
      opt_k: t.Nullable(t.String),
      fx: t.FixedString(4),
      tags: t.Array(t.String),
      nums: t.Array(t.Int32),
      empty_nums: t.Array(t.Int32),
      mp: t.Map(t.String, t.Int64),
      tup: t.Tuple({ code: t.Int64, label: t.Nullable(t.String) }),
      doc: t.JSON,
      doc_s: t.String,
    });

    const hostile = "'; DROP TABLE x; --";
    const qScalar = items
      .select((r) => ({
        id: r.id,
        safe_div: r.num.div(r.den.nullIf(0)),
        clamped: r.num.clamp(r.lo, r.hi),
        mapped: r.grp.mapValues({ G1: hostile }, "Other"),
        mapped_nofb: r.opt_k.mapValues({ a: 1, missing: 2 }),
        btw_incl: r.num.between(r.lo, r.hi),
        btw_excl: r.num.between(r.lo, r.hi, { minExclusive: true, maxExclusive: true }),
        ilike: r.s.str.ilike("HELLO%"),
        rep1: r.s.str.replaceOne("#", "num-"),
        ext_all: r.s.str.extractAll("#([0-9]+)"),
        cat_p: r.grp.str.concat("-", param("suf", t.String)),
        joined: r.tags.arr.join("|"),
        rev: r.tags.arr.reverse(),
        sliced: r.tags.arr.slice(2, 2),
        idx: r.tags.arr.indexOf("a"),
        amin: r.nums.arr.min(),
        amax: r.nums.arr.max(),
        emin: r.empty_nums.arr.min(),
        sdesc: r.nums.arr.sort({ dir: "desc" }),
        mat: r.mp.map.at(r.opt_k),
        mkeys: r.mp.map.keys(),
        mvals: r.mp.map.values(),
        mhas: r.mp.map.contains(r.opt_k),
        mlen: r.mp.map.len(),
        tf_code: r.tup.tupleField("code"),
        tf_label: r.tup.tupleField("label"),
        jhas_n: r.doc.jsonHas("user.age"),
        jhas_s: r.doc_s.jsonHas("user.age"),
        jkeys_s: r.doc_s.jsonKeys("user"),
        jkeys_n: r.doc.jsonKeys("user"),
      }))
      .bind({ suf: "OK" })
      .sortBy("id");

    const qAgg = items
      .groupBy("grp")
      .agg((r) => ({
        // argMax (last in orderBy) & argMin (first in orderBy) with mixed directions and NULLs placement
        max_asc_desc: r.id.argMax(r.prio.asc(), r.ts.desc()),
        max_desc_asc: r.id.argMax(r.prio.desc(), r.ts.asc()),
        min_asc_desc: r.id.argMin(r.prio.asc(), r.ts.desc()),
        min_desc_desc: r.id.argMin(r.prio.desc(), r.ts.desc()),
        max_nulls_last: r.id.argMax(r.opt_prio.asc()),
        max_nulls_first: r.id.argMax(r.opt_prio.asc({ nulls: "first" })),
        min_nulls_first: r.id.argMin(r.opt_prio.asc({ nulls: "first" })),
        // Skips rows where value is NULL (id 3 has opt_val = NULL, prio = 1)
        val_skip_null: r.opt_val.argMin(r.prio.asc(), r.ts.asc()),
      }))
      .sortBy("grp");

    const qFormula = items
      .filter((r) => r.id.gt(0))
      .groupBy("grp")
      .agg({
        cnt_pos: expr`count().where(den > 0)`,
        sum_dist: expr`sum(prio).distinct()`,
        tier: expr`when(sum(prio) > 4, 'high', sum(prio) > 2, 'mid', 'low')`,
        flag: expr`if(count().where(den = 0) > 0, 'zero_seen', 'clean')`,
      })
      .assign({ rn: expr`rowNumber(grp)`.over() })
      .sortBy("grp");

    const qCols = items
      .select("id", "opt_k", "opt_val", "grp")
      .dropMatching(/^opt_/)
      .renameWith({ prefix: "c_" })
      .sortBy("c_id");

    const profiles: readonly (Record<string, string | number> | undefined)[] = [undefined, { min_count_to_compile_expression: 0 }];
    for (const settings of profiles) {
      const tag = JSON.stringify(settings ?? {});
      const sRows = db.run(qScalar, settings);
      assert.equal(sRows.length, 3, tag);
      assert.equal(sRows[0]!["safe_div"], "5", tag);
      assert.equal(sRows[1]!["safe_div"], null, tag);
      assert.equal(sRows[2]!["safe_div"], "nan", tag);
      assert.equal(sRows[0]!["clamped"], "8", tag);
      assert.equal(sRows[1]!["clamped"], "10", tag);
      assert.equal(sRows[2]!["clamped"], "nan", tag);
      assert.equal(sRows[0]!["mapped"], hostile, tag);
      assert.deepEqual(sRows.map((r) => r["mapped_nofb"]), ["1", null, "2"], tag);
      assert.deepEqual(sRows.map((r) => r["btw_incl"]), ["false", "true", "false"], tag);
      assert.deepEqual(sRows.map((r) => r["btw_excl"]), ["false", "false", "false"], tag);
      assert.deepEqual(sRows.map((r) => r["ilike"]), ["true", "true", "false"], tag);
      assert.equal(sRows[0]!["rep1"], "Hello num-12 and #34", tag);
      assert.deepEqual(sRows.map((r) => r["ext_all"]), ["['12','34']", "[]", "[]"], tag);
      assert.equal(sRows[0]!["cat_p"], "G1-OK", tag);
      assert.deepEqual(sRows.map((r) => r["joined"]), ["b|a|c", "x", ""], tag);
      assert.equal(sRows[0]!["rev"], "['c','a','b']", tag);
      assert.equal(sRows[0]!["sliced"], "['a','c']", tag);
      assert.deepEqual(sRows.map((r) => r["idx"]), ["2", "0", "0"], tag);
      assert.deepEqual(sRows.map((r) => r["amin"]), ["1", "-1", null], tag);
      assert.deepEqual(sRows.map((r) => r["amax"]), ["3", "5", null], tag);
      assert.deepEqual(sRows.map((r) => r["emin"]), [null, null, null], tag);
      assert.equal(sRows[0]!["sdesc"], "[3,2,1]", tag);
      assert.deepEqual(sRows.map((r) => r["mat"]), ["10", null, null], tag);
      assert.equal(sRows[0]!["mkeys"], "['a','b']", tag);
      assert.equal(sRows[0]!["mvals"], "[10,20]", tag);
      assert.deepEqual(sRows.map((r) => r["mhas"]), ["true", null, "false"], tag);
      assert.deepEqual(sRows.map((r) => r["mlen"]), ["2", "1", "0"], tag);
      assert.deepEqual(sRows.map((r) => r["tf_code"]), ["42", "7", "0"], tag);
      assert.deepEqual(sRows.map((r) => r["tf_label"]), ["ok", null, "z"], tag);
      assert.deepEqual(sRows.map((r) => r["jhas_n"]), ["true", "false", "false"], tag);
      assert.deepEqual(sRows.map((r) => r["jhas_s"]), ["true", "false", "false"], tag);
      assert.equal(sRows[0]!["jkeys_s"], "['age','name']", tag);
      assert.deepEqual(JSON.parse((sRows[0]!["jkeys_n"] as string).replace(/'/g, '"')).sort(), ["age", "name"], tag);

      const aRows = db.run(qAgg, settings);
      assert.deepEqual(aRows, [
        {
          grp: "G1",
          max_asc_desc: "1",
          max_desc_asc: "3",
          min_asc_desc: "3",
          min_desc_desc: "2",
          max_nulls_last: "1",
          max_nulls_first: "2",
          min_nulls_first: "2",
          val_skip_null: "100",
        },
      ], tag);

      const fRows = db.run(qFormula, settings);
      assert.deepEqual(fRows, [
        { grp: "G1", cnt_pos: "2", sum_dist: "3", tier: "high", flag: "zero_seen", rn: "1" },
      ], tag);

      const cRows = db.run(qCols, settings);
      assert.deepEqual(cRows, [
        { c_id: "1", c_grp: "G1" },
        { c_id: "2", c_grp: "G1" },
        { c_id: "3", c_grp: "G1" },
      ], tag);
    }

    // Extended law.between & law.in runtime SQL checks on ClickHouse (passing = 0, failing = 1 via LIMIT 1)
    const runChecks = (compiled: CompiledQuery): number[] =>
      compiled.checks.map((chk) => Number(db.query(chk.sql, wireParams(chk))[0]?.["_chdf_bad"] ?? -1));

    const passingLaws = items
      .expect(law.between("d", "2026-01-01", "2026-01-31"), { check: true })
      .expect(law.between("ts", { min: "2026-01-01T00:00:00Z" }), { check: true })
      .expect(law.between("id", { min: 1n, max: 3n }), { check: true })
      .expect(law.between("grp", { min: "A", max: "Z" }), { check: true })
      .expect(law.in("grp", ["G1", "G2"]), { check: true })
      .expect(law.in("id", [1n, 2n, 3n]), { check: true });
    assert.deepEqual(runChecks(passingLaws.sql()), [0, 0, 0, 0, 0, 0]);

    const failingLaws = items
      .expect(law.between("d", { min: "2026-01-10" }), { check: true })
      .expect(law.between("id", { max: 1n }), { check: true })
      .expect(law.in("grp", ["ONLY_G2"]), { check: true });
    assert.deepEqual(runChecks(failingLaws.sql()), [1, 1, 1]);
  } finally {
    db.exec(`DROP DATABASE IF EXISTS ${dbName}`);
  }
});

test("S10, S12, S20, L8, L9 [fixture]: asofJoin SortKeySpec tieBreak (backward/forward & dual-clock), Agg-grain when() exact nullability, coalesce/greatest/least with subquery(), arr.at/slice params, single-key resample, and variadic unionByName options execute with zero schemaDrift (#570, decision 0182)", async () => {
  type RefTable = import("./reference.ts").Table;
  const { interpret } = await import("./reference.ts");
  const { compare } = await import("./differential.ts");

  const dbName = "ch570";
  db.exec(`DROP DATABASE IF EXISTS ${dbName}`);
  db.exec(`CREATE DATABASE ${dbName}`);
  try {
    db.exec(`CREATE TABLE ${dbName}.l (id UInt8, sym String, ts DateTime64(3, 'UTC'), l_rec DateTime64(3, 'UTC')) ENGINE = Memory`);
    db.exec(`INSERT INTO ${dbName}.l VALUES
      (1, 'SPY', '2026-01-01 10:00:00.000', '2026-01-01 10:05:00.000'),
      (2, 'SPY', '2026-01-01 10:02:00.000', '2026-01-01 10:15:00.000'),
      (3, 'SPY', '2026-01-01 09:59:00.000', '2026-01-01 10:15:00.000')`);

    db.exec(`CREATE TABLE ${dbName}.r (sym String, ts DateTime64(3, 'UTC'), r_rec DateTime64(3, 'UTC'), seq Nullable(UInt32), ver UInt8, px Float64, opt_px Nullable(Float64), tags Array(String)) ENGINE = Memory`);
    db.exec(`INSERT INTO ${dbName}.r VALUES
      ('SPY', '2026-01-01 10:00:00.000', '2026-01-01 10:05:00.000', 1,    10, 101.0, NULL,  ['a', 'b', 'c']),
      ('SPY', '2026-01-01 10:00:00.000', '2026-01-01 10:05:00.000', 1,    20, 102.0, 50.0,  ['d', 'e']),
      ('SPY', '2026-01-01 10:00:00.000', '2026-01-01 10:05:00.000', 2,    10, 103.0, 60.0,  ['f']),
      ('SPY', '2026-01-01 10:00:00.000', '2026-01-01 10:05:00.000', NULL, 30, 104.0, NULL,  ['g', 'h']),
      ('SPY', '2026-01-01 10:02:00.000', '2026-01-01 10:15:00.000', 5,     1, 201.0, 70.0,  ['x', 'y', 'z']),
      ('SPY', '2026-01-01 10:02:00.000', '2026-01-01 10:15:00.000', 1,     2, 202.0, NULL,  ['u', 'v']),
      ('SPY', '2026-01-01 10:02:00.000', '2026-01-01 10:20:00.000', 0,    99, 999.0, 999.0, ['future'])`);

    const L = tableRef(dbName, "l", {
      id: t.UInt8,
      sym: t.String,
      ts: t.DateTime64(3, "UTC"),
      l_rec: t.DateTime64(3, "UTC"),
    });
    const R = tableRef(dbName, "r", {
      sym: t.String,
      ts: t.DateTime64(3, "UTC"),
      r_rec: t.DateTime64(3, "UTC"),
      seq: t.Nullable(t.UInt32),
      ver: t.UInt8,
      px: t.Float64,
      opt_px: t.Nullable(t.Float64),
      tags: t.Array(t.String),
    });

    const ms = (iso: string): string => String(Date.parse(iso));
    const lRef: RefTable = {
      columns: [
        { name: "id", type: "UInt8" },
        { name: "sym", type: "String" },
        { name: "ts", type: "DateTime64(3, 'UTC')" },
        { name: "l_rec", type: "DateTime64(3, 'UTC')" },
      ],
      rows: [
        ["1", "SPY", ms("2026-01-01T10:00:00.000Z"), ms("2026-01-01T10:05:00.000Z")],
        ["2", "SPY", ms("2026-01-01T10:02:00.000Z"), ms("2026-01-01T10:15:00.000Z")],
        ["3", "SPY", ms("2026-01-01T09:59:00.000Z"), ms("2026-01-01T10:15:00.000Z")],
      ],
    };
    const rRef: RefTable = {
      columns: [
        { name: "sym", type: "String" },
        { name: "ts", type: "DateTime64(3, 'UTC')" },
        { name: "r_rec", type: "DateTime64(3, 'UTC')" },
        { name: "seq", type: "Nullable(UInt32)" },
        { name: "ver", type: "UInt8" },
        { name: "px", type: "Float64" },
        { name: "opt_px", type: "Nullable(Float64)" },
        { name: "tags", type: "Array(String)" },
      ],
      rows: [
        ["SPY", ms("2026-01-01T10:00:00.000Z"), ms("2026-01-01T10:05:00.000Z"), "1", "10", "101", null, '["a","b","c"]'],
        ["SPY", ms("2026-01-01T10:00:00.000Z"), ms("2026-01-01T10:05:00.000Z"), "1", "20", "102", "50", '["d","e"]'],
        ["SPY", ms("2026-01-01T10:00:00.000Z"), ms("2026-01-01T10:05:00.000Z"), "2", "10", "103", "60", '["f"]'],
        ["SPY", ms("2026-01-01T10:00:00.000Z"), ms("2026-01-01T10:05:00.000Z"), null, "30", "104", null, '["g","h"]'],
        ["SPY", ms("2026-01-01T10:02:00.000Z"), ms("2026-01-01T10:15:00.000Z"), "5", "1", "201", "70", '["x","y","z"]'],
        ["SPY", ms("2026-01-01T10:02:00.000Z"), ms("2026-01-01T10:15:00.000Z"), "1", "2", "202", null, '["u","v"]'],
        ["SPY", ms("2026-01-01T10:02:00.000Z"), ms("2026-01-01T10:20:00.000Z"), "0", "99", "999", "999", '["future"]'],
      ],
    };
    const refTables = new Map<string, RefTable>([[`${dbName}.l`, lRef], [`${dbName}.r`, rRef]]);

    const snap = snapshotOf([
      table(dbName, "l", [["id", "UInt8"], ["sym", "String"], ["ts", "DateTime64(3, 'UTC')"], ["l_rec", "DateTime64(3, 'UTC')"]]),
      table(dbName, "r", [
        ["sym", "String"], ["ts", "DateTime64(3, 'UTC')"], ["r_rec", "DateTime64(3, 'UTC')"],
        ["seq", "Nullable(UInt32)"], ["ver", "UInt8"], ["px", "Float64"], ["opt_px", "Nullable(Float64)"], ["tags", "Array(String)"],
      ]),
    ]);
    const conn = await connect({ url: "http://engine.invalid", transport: db.transport(), snapshot: snap });

    const matrix: readonly Record<string, string | number>[] = [
      { join_use_nulls: 0, aggregate_functions_null_for_empty: 0 },
      { join_use_nulls: 1, aggregate_functions_null_for_empty: 0 },
      { join_use_nulls: 0, aggregate_functions_null_for_empty: 1 },
      { join_use_nulls: 1, aggregate_functions_null_for_empty: 1 },
    ];

    const verifyAsof = async (label: string, frame: any, due: Record<string, string | null>[]) => {
      for (const settings of matrix) {
        assert.deepEqual(db.run(frame, settings), due, `${label} (${JSON.stringify(settings)})`);
      }
      const ans = interpret(JSON.parse(canonicalize(frame.toIR())), refTables, new Map());
      assert.equal(compare(due, ans), undefined, `${label}: reference interpreter mismatch`);
      const res = await conn.attach(frame).collect();
      assert.equal(res.meta.schemaDrift, undefined, `${label}: schemaDrift`);
    };

    // 1a. Backward tieBreak: desc("seq") (nulls: "last" -> NULL wins at 10:00; seq=0 wins at 10:02)
    await verifyAsof(
      "backward desc(seq)",
      L.asofJoin(R, { on: "sym", time: ["ts", "ts"], tieBreak: desc("seq"), suffix: "_r" })
        .select("id", "seq", "ver", "px")
        .sortBy("id"),
      [
        { id: "1", seq: null, ver: "30", px: "104" },
        { id: "2", seq: "0", ver: "99", px: "999" },
        { id: "3", seq: null, ver: null, px: null },
      ],
    );

    // 1b. Backward multi-key mixed direction: [{ by: "seq", dir: "desc", nulls: "first" }, asc("ver")]
    await verifyAsof(
      "backward desc(seq) nulls first + asc(ver)",
      L.asofJoin(R, { on: "sym", time: ["ts", "ts"], tieBreak: [{ by: "seq", dir: "desc", nulls: "first" }, asc("ver")], suffix: "_r" })
        .select("id", "seq", "ver", "px")
        .sortBy("id"),
      [
        { id: "1", seq: "1", ver: "20", px: "102" },
        { id: "2", seq: "0", ver: "99", px: "999" },
        { id: "3", seq: null, ver: null, px: null },
      ],
    );

    // 1c. Backward multi-key same direction: [{ by: "seq", dir: "desc", nulls: "first" }, desc("ver")]
    await verifyAsof(
      "backward desc(seq) nulls first + desc(ver)",
      L.asofJoin(R, { on: "sym", time: ["ts", "ts"], tieBreak: [{ by: "seq", dir: "desc", nulls: "first" }, desc("ver")], suffix: "_r" })
        .select("id", "seq", "ver", "px")
        .sortBy("id"),
      [
        { id: "1", seq: "1", ver: "10", px: "101" },
        { id: "2", seq: "0", ver: "99", px: "999" },
        { id: "3", seq: null, ver: null, px: null },
      ],
    );

    // 1d. Dual-clock backward + mixed-direction tieBreak (excludes future r_rec=10:20 row G)
    await verifyAsof(
      "dual-clock backward desc(seq) nulls first + asc(ver)",
      L.asofJoin(R, {
        on: "sym",
        time: ["ts", "ts"],
        recordedAt: ["l_rec", "r_rec"],
        tieBreak: [{ by: "seq", dir: "desc", nulls: "first" }, asc("ver")],
        suffix: "_r",
      })
        .select("id", "seq", "ver", "px")
        .sortBy("id"),
      [
        { id: "1", seq: "1", ver: "20", px: "102" },
        { id: "2", seq: "1", ver: "2", px: "202" },
        { id: "3", seq: null, ver: null, px: null },
      ],
    );

    // 1e. Dual-clock forward + mixed-direction tieBreak (row 3 at 09:59 matches earliest ts=10:00 -> row B)
    await verifyAsof(
      "dual-clock forward desc(seq) nulls first + asc(ver)",
      L.asofJoin(R, {
        on: "sym",
        time: ["ts", "ts"],
        direction: "forward",
        recordedAt: ["l_rec", "r_rec"],
        tieBreak: [{ by: "seq", dir: "desc", nulls: "first" }, asc("ver")],
        suffix: "_r",
      })
        .select("id", "seq", "ver", "px")
        .sortBy("id"),
      [
        { id: "1", seq: "1", ver: "20", px: "102" },
        { id: "2", seq: "1", ver: "2", px: "202" },
        { id: "3", seq: "1", ver: "20", px: "102" },
      ],
    );

    // 2. Agg-grain when() exact ClickHouse nullability + coalesce/greatest/least with subquery()
    const globalMax = R.filter((r) => r.ver.lt(99)).agg((r) => ({ m: r.px.max() }));
    const qWhenAgg = R.filter((r) => r.ver.lt(99))
      .groupBy("sym")
      .agg((r) => ({
        tier_nonnull: when([[r.px.sum().gt(500), "hi"], [r.px.sum().gt(100), "mid"]], "lo"),
        tier_omit: when([[r.px.sum().gt(10_000), "huge"]]),
        tier_null: when([[r.px.sum().gt(10_000), "huge"]], null),
        sum_or_subq: when([[count().gt(0), r.px.sum()]], subquery(globalMax)),
        opt_or_subq: r.opt_px.min().coalesce(subquery(globalMax)),
        hi_vs_subq: greatest(r.px.min(), subquery(globalMax)),
        lo_vs_subq: least(r.px.max(), subquery(globalMax)),
      }));
    const whenCompiled = qWhenAgg.sql();
    const whenTypes = db.query(
      `SELECT toTypeName(tier_nonnull) AS t1, toTypeName(tier_omit) AS t2, toTypeName(tier_null) AS t3 FROM (${whenCompiled.sql}) LIMIT 1`,
      wireParams(whenCompiled),
    )[0]!;
    assert.equal(stripLowCardinality(String(whenTypes["t1"])), "String");
    assert.equal(stripLowCardinality(String(whenTypes["t2"])), "Nullable(String)");
    assert.equal(stripLowCardinality(String(whenTypes["t3"])), "Nullable(String)");
    assert.deepEqual(db.run(qWhenAgg), [
      {
        sym: "SPY",
        tier_nonnull: "hi",
        tier_omit: null,
        tier_null: null,
        sum_or_subq: "813",
        opt_or_subq: "50",
        hi_vs_subq: "202",
        lo_vs_subq: "202",
      },
    ]);
    assert.equal((await conn.attach(qWhenAgg).collect()).meta.schemaDrift, undefined);

    // Row-level coalesce/greatest/least with subquery()
    const qRowSubq = R.filter((r) => r.ver.eq(10).and(r.seq.eq(1)))
      .select((r) => ({
        coal_m: r.opt_px.coalesce(subquery(globalMax)),
        coal_f: coalesce(r.opt_px, subquery(globalMax)),
        gr_m: r.px.greatest(subquery(globalMax)),
        lt_f: least(r.px, subquery(globalMax)),
      }));
    assert.deepEqual(db.run(qRowSubq), [{ coal_m: "202", coal_f: "202", gr_m: "202", lt_f: "101" }]);
    assert.equal((await conn.attach(qRowSubq).collect()).meta.schemaDrift, undefined);

    // 3. arr.at() and arr.slice() with bound Placeholder<string>
    const qArrParam = R.filter((r) => r.ver.eq(10).and(r.seq.eq(1))).select((r) => ({
      elem: r.tags.arr.at(param("idx")),
      sub: r.tags.arr.slice(param("off"), param("len")),
    }));
    const arrCompiled = qArrParam.bind({ idx: 2, off: 2, len: 2 }).sql();
    assert.deepEqual(db.query(arrCompiled.sql, wireParams(arrCompiled)), [{ elem: "b", sub: "['b','c']" }]);

    // 4. resample() with single string `by` and variadic unionByName(..., { allowMissing: false })
    const qResample = R.filter((r) => r.ver.lt(99))
      .resample("1m", { on: "ts", by: "sym" })
      .agg((r) => ({ max_px: r.px.max() }))
      .sortBy("ts");
    assert.deepEqual(db.run(qResample), [
      { sym: "SPY", ts: "2026-01-01 10:00:00.000", max_px: "104" },
      { sym: "SPY", ts: "2026-01-01 10:02:00.000", max_px: "202" },
    ]);

    const u1 = R.filter((r) => r.ver.eq(10).and(r.seq.eq(1))).select("sym", "ver");
    const u2 = R.filter((r) => r.ver.eq(20)).select("ver", "sym");
    const u3 = R.filter((r) => r.ver.eq(30)).select("sym", "ver");
    const qUnion = u1.unionByName(u2, u3, { allowMissing: false }).sortBy("ver");
    assert.deepEqual(db.run(qUnion), [
      { sym: "SPY", ver: "10" },
      { sym: "SPY", ver: "20" },
      { sym: "SPY", ver: "30" },
    ]);
  } finally {
    db.exec(`DROP DATABASE IF EXISTS ${dbName}`);
  }
});

test("L8, L9, S2, S4, S5, S8, S16 [fixture]: #569 composition sugar (fillNull, dropNull, cast, assignEach, countBy, groupBy, topN, mixed select, selectMatching, ratio-safe withTotals, pivot, role-defaulted resample) executes accurately on ClickHouse (decision 0188)", () => {
  const dbName = `chdf_sugar_569_${Date.now().toString(36)}`;
  db.exec(`CREATE DATABASE ${dbName}`);
  try {
    db.exec(`CREATE TABLE ${dbName}.items (
      id UInt32,
      grp String,
      sub Nullable(String),
      status Enum8('open' = 1, 'closed' = 2),
      num Float64,
      den Float64,
      opt_val Nullable(Float64),
      score Int32,
      ts DateTime64(3, 'UTC'),
      yr UInt16
    ) ENGINE = Memory`);
    db.exec(`INSERT INTO ${dbName}.items VALUES
      (1, 'A', 'x',  'open',   10.0,  2.0,  1.5, 90, '2026-01-01 01:00:00.000', 2025),
      (2, 'A', 'y',  'closed', 30.0, 10.0, NULL, 80, '2026-01-01 12:00:00.000', 2026),
      (3, 'A', NULL, 'open',   20.0,  8.0,  2.5, 80, '2026-01-02 03:00:00.000', 2026),
      (4, 'B', 'x',  'closed', 40.0,  4.0,  3.0, 90, '2026-01-01 05:00:00.000', 2025),
      (5, 'B', 'z',  'closed', 60.0, 16.0, NULL, 70, '2026-01-02 06:00:00.000', 2026)`);

    const items = tableRef(dbName, "items", {
      id: t.UInt32,
      grp: t.String,
      sub: t.Nullable(t.String),
      status: t.Enum("open", "closed"),
      num: t.Float64,
      den: t.Float64,
      opt_val: t.Nullable(t.Float64),
      score: t.Int32,
      ts: t.DateTime64(3, "UTC"),
      yr: t.UInt16,
    });

    // 1. fillNull, cast, assignEach, mixed select, selectMatching
    const qClean = items
      .fillNull({ opt_val: 0, sub: "none" })
      .cast({ score: t.Float64, yr: t.String })
      .assignEach(["num", "den"], (c) => c.mul(2))
      .select("id", "grp", { sub_c: "sub", rate: (r) => r.num.div(r.den).round(2), yr_s: "yr", opt: "opt_val" })
      .sortBy("id");
    const qSelMatch = items.selectMatching(/^(id|grp|status)$/).sortBy("id");

    // 2. dropNull + law.notNull proof
    const qDropNamed = items.dropNull("opt_val").expect(law.notNull("opt_val")).select("id").sortBy("id");
    assert.equal(qDropNamed.ledger().laws[0]?.verdict, "proved");
    assert.equal(qDropNamed.sql().checks.length, 0);
    const qDropAll = items.dropNull().select("id").sortBy("id");

    // 3. countBy, Grouped.count, variadic & mixed groupBy
    const qCountBy = items.countBy("grp");
    const qCountByDrop = items.countBy("sub", { as: "rows", dropNull: true });
    const qGbCount = items.groupBy("grp", "status").count("n").sortBy("grp", "status");
    const qMixedGb = items
      .groupBy("grp", { day: (r) => r.ts.dt.floor("1d") })
      .agg((r) => ({ total_num: r.num.sum(), n: count() }))
      .sortBy("grp", "day");

    // 4. topN (global & grouped, with & without ties)
    const qTopGlobal = items.topN(2, [desc("score"), "id"]).select("id", "score");
    const qTopGlobalTies = items.topN(2, desc("score"), { ties: true }).select("id", "score").sortBy(desc("score"), "id");
    const qTopBy = items.topN(2, [desc("score"), "id"], { by: "grp" }).select("grp", "id", "score").sortBy("grp", "id");
    const qTopByTies = items.topN(2, desc("score"), { by: "grp", ties: true }).select("grp", "id", "score").sortBy("grp", "id");

    // 5. Ratio-safe withTotals (ratio sum(num)/sum(den) + nunique + sortBy + dropNull + empty + collision)
    // Group A: num=60, den=20 -> rate=3.0, uniq_sub=2 (x, y)
    // Group B: num=100, den=20 -> rate=5.0, uniq_sub=2 (x, z)
    // Grand total: num=160, den=40 -> rate=4.0 (ratio-safe!), uniq_sub=3 (x, y, z — NOT 2+2=4!)
    const qTotals = items
      .groupBy("grp")
      .agg((r) => ({
        total_num: r.num.sum(),
        rate: r.num.sum().div(r.den.sum()).round(2),
        uniq_sub: r.sub.nunique(),
      }))
      .sortBy(desc("total_num"))
      .withTotals();
    const qTotalsDrop = items.groupBy("sub", { dropNull: true }).withTotals().count("n");
    const qTotalsEmpty = items.filter((r) => r.id.gt(999)).groupBy("grp").agg((r) => ({ n: count(), s: r.num.sum() }), { totals: true });
    const qTotalsCollision = items.groupBy("grp").withTotals().agg(() => ({ __chdf_is_total: count() }));

    // 6. pivot (Enum auto-inferred, explicit numeric values with composite ratio + total, pivot + withTotals, ungrouped)
    const qPivotEnum = items.pivot({ by: "grp", on: "status", total: true }).sortBy("grp").withTotals();
    const qPivotRatio = items
      .pivot({
        by: "grp",
        on: "yr",
        values: [2025, 2026],
        agg: (r) => r.num.sum().div(r.den.sum().nullIf(0)).round(2),
        total: "overall",
      })
      .sortBy("grp");
    const qPivotUngrouped = items.pivot({ on: "status", total: true });

    // 7. Role-defaulted resample.on
    const qResDefault = items.withRoles({ eventTime: "ts" }).resample("1d", { by: "grp" }).agg((r) => ({ s: r.num.sum() })).sortBy("grp", "ts");
    const qResExplicit = items.resample("1d", { on: "ts", by: "grp" }).agg((r) => ({ s: r.num.sum() })).sortBy("grp", "ts");

    const profiles: readonly (Record<string, string | number> | undefined)[] = [undefined, { min_count_to_compile_expression: 0 }];
    for (const settings of profiles) {
      const tag = JSON.stringify(settings ?? {});

      const cleanRows = db.run(qClean, settings);
      assert.deepEqual(cleanRows, [
        { id: "1", grp: "A", sub_c: "x", rate: "5", yr_s: "2025", opt: "1.5" },
        { id: "2", grp: "A", sub_c: "y", rate: "3", yr_s: "2026", opt: "0" },
        { id: "3", grp: "A", sub_c: "none", rate: "2.5", yr_s: "2026", opt: "2.5" },
        { id: "4", grp: "B", sub_c: "x", rate: "10", yr_s: "2025", opt: "3" },
        { id: "5", grp: "B", sub_c: "z", rate: "3.75", yr_s: "2026", opt: "0" },
      ], tag);

      const selMatchRows = db.run(qSelMatch, settings);
      assert.deepEqual(Object.keys(selMatchRows[0]!), ["id", "grp", "status"], tag);
      assert.equal(selMatchRows.length, 5, tag);

      assert.deepEqual(db.run(qDropNamed, settings), [{ id: "1" }, { id: "3" }, { id: "4" }], tag);
      assert.deepEqual(db.run(qDropAll, settings), [{ id: "1" }, { id: "4" }], tag);

      assert.deepEqual(db.run(qCountBy, settings), [{ grp: "A", count: "3" }, { grp: "B", count: "2" }], tag);
      assert.deepEqual(db.run(qCountByDrop, settings), [{ sub: "x", rows: "2" }, { sub: "y", rows: "1" }, { sub: "z", rows: "1" }], tag);
      assert.deepEqual(db.run(qGbCount, settings), [
        { grp: "A", status: "open", n: "2" },
        { grp: "A", status: "closed", n: "1" },
        { grp: "B", status: "closed", n: "2" },
      ], tag);
      assert.deepEqual(db.run(qMixedGb, settings), [
        { grp: "A", day: "2026-01-01 00:00:00.000", total_num: "40", n: "2" },
        { grp: "A", day: "2026-01-02 00:00:00.000", total_num: "20", n: "1" },
        { grp: "B", day: "2026-01-01 00:00:00.000", total_num: "40", n: "1" },
        { grp: "B", day: "2026-01-02 00:00:00.000", total_num: "60", n: "1" },
      ], tag);

      assert.deepEqual(db.run(qTopGlobal, settings), [{ id: "1", score: "90" }, { id: "4", score: "90" }], tag);
      assert.deepEqual(db.run(qTopGlobalTies, settings), [{ id: "1", score: "90" }, { id: "4", score: "90" }], tag);
      assert.deepEqual(db.run(qTopBy, settings), [
        { grp: "A", id: "1", score: "90" },
        { grp: "A", id: "2", score: "80" },
        { grp: "B", id: "4", score: "90" },
        { grp: "B", id: "5", score: "70" },
      ], tag);
      // Group A has scores 90, 80, 80 -> ties: true includes all 3 rows for rank <= 2!
      assert.deepEqual(db.run(qTopByTies, settings), [
        { grp: "A", id: "1", score: "90" },
        { grp: "A", id: "2", score: "80" },
        { grp: "A", id: "3", score: "80" },
        { grp: "B", id: "4", score: "90" },
        { grp: "B", id: "5", score: "70" },
      ], tag);

      // Detail rows sorted desc by total_num (B then A), grand total LAST with ratio-safe rate=4 & uniq_sub=3.
      assert.deepEqual(db.run(qTotals, settings), [
        { grp: "B", total_num: "100", rate: "5", uniq_sub: "2" },
        { grp: "A", total_num: "60", rate: "3", uniq_sub: "2" },
        { grp: null, total_num: "160", rate: "4", uniq_sub: "3" },
      ], tag);
      const totDropRows = db.run(qTotalsDrop, settings);
      assert.equal(totDropRows[totDropRows.length - 1]!["sub"], null, tag);
      assert.equal(totDropRows[totDropRows.length - 1]!["n"], "4", tag);
      assert.deepEqual(db.run(qTotalsEmpty, settings), [{ grp: null, n: "0", s: "0" }], tag);
      const totColRows = db.run(qTotalsCollision, settings);
      assert.equal(totColRows.length, 3, tag);
      assert.equal(totColRows[2]!["grp"], null, tag);
      assert.equal(totColRows[2]!["__chdf_is_total"], "5", tag);

      assert.deepEqual(db.run(qPivotEnum, settings), [
        { grp: "A", open: "2", closed: "1", total: "3" },
        { grp: "B", open: "0", closed: "2", total: "2" },
        { grp: null, open: "2", closed: "3", total: "5" },
      ], tag);
      const pivRatioRows = db.run(qPivotRatio, settings);
      assert.deepEqual(qPivotRatio.info().fields.map((f) => f.name), ["grp", "2025", "2026", "overall"], tag);
      assert.deepEqual(pivRatioRows, [
        { grp: "A", "2025": "5", "2026": "2.78", overall: "3" },
        { grp: "B", "2025": "10", "2026": "3.75", overall: "5" },
      ], tag);
      assert.deepEqual(db.run(qPivotUngrouped, settings), [{ open: "2", closed: "3", total: "5" }], tag);

      assert.deepEqual(db.run(qResDefault, settings), db.run(qResExplicit, settings), tag);
    }
  } finally {
    db.exec(`DROP DATABASE IF EXISTS ${dbName}`);
  }
});

test("L8, L9, L10, S1, S3, S8, S14, S27 [fixture]: (decision 0184, #574) ClickHouse verification of 3-arg when, safe division, finiteness guards, tryCast, notIn, eqNullSafe, all/any, concat/concatWs, agoDate, str.icontains/Expr, arr.contains, dt.toUnixTimestamp, endOfMonth/endOfWeek, and widened fillNull", async () => {
  const dbName = "chdf_574_test";
  db.exec(`DROP DATABASE IF EXISTS ${dbName}`);
  db.exec(`CREATE DATABASE ${dbName}`);
  try {
    db.exec(`CREATE TABLE ${dbName}.items (
      id Int32,
      opt_i32 Nullable(Int32),
      big Int64,
      num Float64,
      den Float64,
      opt_f Nullable(Float64),
      dec Decimal(18, 4),
      raw String,
      s String,
      needle String,
      opt_s Nullable(String),
      side Enum8('BUY' = 1, 'SELL' = 2),
      tags Array(String),
      d Date,
      d32 Date32,
      ts DateTime('UTC'),
      ts3 DateTime64(3, 'UTC')
    ) ENGINE = Memory`);
    db.exec(`INSERT INTO ${dbName}.items VALUES
      (1, 10,   100, 10.0, 2.0, 1.5,  10.0000, '42.5', 'Hello World', 'WORLD', 'a',  'BUY',  ['alpha', 'beta'],     '2026-01-07', '2026-01-07', '2026-01-07 15:30:00', '2026-01-07 15:30:00.123'),
      (2, NULL, 200, 1.0,  0.0, NULL, 10.0000, 'NaN',  'ClickHouse',  'house', NULL, 'SELL', ['ClickHouse', 'sql'], '1970-01-01', '1969-12-31', '1970-01-01 00:00:00', '1969-12-31 23:59:59.500'),
      (3, NULL, 300, 0.0,  0.0, nan,  0.0000,  'bad',  'Alpha',       'zzz',   '',   'BUY',  [],                    '2024-02-15', '2024-02-15', '2024-02-15 00:00:00', '2024-02-15 00:00:00.000'),
      (4, 20,   400, -5.0, 0.0, -inf, 5.0000,  '1960-01-01 00:00:00', 'Beta', 'et', 'x', 'SELL', ['Beta'],          '2026-03-31', '2026-03-31', '2026-03-31 23:00:00', '2026-03-31 23:00:00.000')`);

    const T = tableRef(dbName, "items", {
      id: t.Int32,
      opt_i32: t.Nullable(t.Int32),
      big: t.Int64,
      num: t.Float64,
      den: t.Float64,
      opt_f: t.Nullable(t.Float64),
      dec: t.Decimal(18, 4),
      raw: t.String,
      s: t.String,
      needle: t.String,
      opt_s: t.Nullable(t.String),
      side: t.Enum("BUY", "SELL"),
      tags: t.Array(t.String),
      d: t.Date,
      d32: t.Date32,
      ts: t.DateTime("UTC"),
      ts3: t.DateTime64(3, "UTC"),
    });

    const snap = snapshotOf([
      table(dbName, "items", [
        ["id", "Int32"], ["opt_i32", "Nullable(Int32)"], ["big", "Int64"],
        ["num", "Float64"], ["den", "Float64"], ["opt_f", "Nullable(Float64)"], ["dec", "Decimal(18, 4)"],
        ["raw", "String"], ["s", "String"], ["needle", "String"], ["opt_s", "Nullable(String)"],
        ["side", "Enum8('BUY' = 1, 'SELL' = 2)"], ["tags", "Array(String)"],
        ["d", "Date"], ["d32", "Date32"], ["ts", "DateTime('UTC')"], ["ts3", "DateTime64(3, 'UTC')"],
      ]),
    ]);
    const conn = await connect({ url: "http://engine.invalid", transport: db.transport(), snapshot: snap });

    // 1. Safe division, finiteness, rsub/rdiv, eqNullSafe, 3-arg when, widened fillNull, concat/concatWs, str.icontains/Expr, arr.contains(expr/param), temporal accessors
    const qRow = T.select((r) => ({
      id: r.id,
      w3_nn: when(r.id.eq(1), "one", "other"),
      w3_null: when(r.id.eq(1), "one"),
      d_null: r.num.divOrNull(r.den),
      d_zero: r.num.divOrZero(r.den),
      dec_null: r.dec.divOrNull(r.id.sub(2)),
      dec_zero: r.dec.divOrZero(r.id.sub(2)),
      r_sub: r.id.rsub(10),
      r_div: r.den.rdiv(10),
      fin: r.num.div(r.den).isFinite(),
      inf: r.num.div(r.den).isInfinite(),
      fin_null: r.num.div(r.den).finiteOrNull(),
      opt_fin: r.opt_f.isFinite(),
      opt_inf: r.opt_f.isInfinite(),
      eq_ns_null: r.opt_f.eqNullSafe(lit(null, t.Float64)),
      eq_ns_self: r.opt_f.eqNullSafe(r.opt_f),
      not_in: r.side.notIn(["SELL"]),
      c_all: concat("#", r.id, ":", r.opt_s),
      c_ws: concatWs("-", r.opt_s, r.s, r.id),
      ic_lit: r.s.str.icontains("WORLD"),
      ic_col: r.s.str.icontains(r.needle),
      has_col: r.tags.arr.contains(r.s),
      has_param: r.tags.arr.contains(param("tag")),
      eom_d: r.d.endOfMonth(),
      eow_d: r.d.endOfWeek(),
      eow_d32: r.d32.dt.endOfWeek(),
      eom_ts: r.ts3.dt.endOfMonth({ tz: "UTC" }),
      eow_ts: r.ts3.endOfWeek({ tz: "UTC" }),
      ux_s: r.ts3.dt.toUnixTimestamp(),
      ux_ms: r.ts3.dt.toUnixTimestamp("ms"),
      ux_d: r.d32.dt.toUnixTimestamp("s"),
      widen_f: r.opt_i32.fillNull(r.num),
      widen_i64: r.opt_i32.fillNull(r.big),
      fill_p: r.opt_i32.fillNull(param("def_i32")),
      side_lbl: r.side.mapValues({ BUY: "B", SELL: "S" }, "?"),
    }))
      .bind({ tag: "alpha", def_i32: -1 })
      .sortBy("id");

    const rowCompiled = qRow.sql();
    const rowTypes = db.query(
      `SELECT toTypeName(w3_nn) AS t1, toTypeName(w3_null) AS t2, toTypeName(d_zero) AS t3, toTypeName(eq_ns_self) AS t4 FROM (${rowCompiled.sql}) LIMIT 1`,
      wireParams(rowCompiled),
    )[0]!;
    assert.equal(stripLowCardinality(String(rowTypes["t1"])), "String");
    assert.equal(stripLowCardinality(String(rowTypes["t2"])), "Nullable(String)");
    assert.equal(String(rowTypes["t3"]), "Float64");
    assert.equal(String(rowTypes["t4"]), "Bool");

    const rows = db.run(qRow);
    assert.equal(rows.length, 4);
    assert.equal(rows[0]!["w3_nn"], "one");
    assert.equal(rows[0]!["w3_null"], "one");
    assert.equal(rows[0]!["d_null"], "5");
    assert.equal(rows[0]!["d_zero"], "5");
    assert.equal(rows[0]!["fin"], "true");
    assert.equal(rows[0]!["inf"], "false");
    assert.equal(rows[0]!["fin_null"], "5");
    assert.equal(rows[0]!["eq_ns_null"], "false");
    assert.equal(rows[0]!["eq_ns_self"], "true");
    assert.equal(rows[0]!["not_in"], "true");
    assert.equal(rows[0]!["c_all"], "#1:a");
    assert.equal(rows[0]!["c_ws"], "a-Hello World-1");
    assert.equal(rows[0]!["ic_lit"], "true");
    assert.equal(rows[0]!["ic_col"], "true");
    assert.equal(rows[0]!["has_col"], "false");
    assert.equal(rows[0]!["has_param"], "true");
    assert.equal(rows[0]!["eom_d"], "2026-01-31");
    assert.equal(rows[0]!["eow_d"], "2026-01-11");
    assert.equal(rows[0]!["ux_s"], "1767799800");
    assert.equal(rows[0]!["ux_ms"], "1767799800123");
    assert.equal(rows[0]!["ux_d"], "1767744000");
    assert.equal(rows[0]!["widen_f"], "10");
    assert.equal(rows[0]!["widen_i64"], "10");
    assert.equal(rows[0]!["fill_p"], "10");
    assert.equal(rows[0]!["side_lbl"], "B");

    // Row 2: 1/0 = +Inf, dec/0 = NULL, opt_f = NULL, pre-1970 Date32/DateTime64
    assert.equal(rows[1]!["w3_null"], null);
    assert.equal(rows[1]!["d_null"], null);
    assert.equal(rows[1]!["d_zero"], "0");
    assert.equal(rows[1]!["dec_null"], null);
    assert.equal(rows[1]!["dec_zero"], "0");
    assert.equal(rows[1]!["fin"], "false");
    assert.equal(rows[1]!["inf"], "true");
    assert.equal(rows[1]!["fin_null"], null);
    assert.equal(rows[1]!["opt_fin"], null);
    assert.equal(rows[1]!["eq_ns_null"], "true");
    assert.equal(rows[1]!["eq_ns_self"], "true");
    assert.equal(rows[1]!["not_in"], "false");
    assert.equal(rows[1]!["c_all"], null);
    assert.equal(rows[1]!["c_ws"], "ClickHouse-2");
    assert.equal(rows[1]!["ic_col"], "true");
    assert.equal(rows[1]!["has_col"], "true");
    assert.equal(rows[1]!["eow_d"], "1970-01-04");
    assert.equal(rows[1]!["eow_d32"], "1970-01-04");
    assert.equal(rows[1]!["ux_ms"], "-500");
    assert.equal(rows[1]!["ux_d"], "-86400");
    assert.equal(rows[1]!["widen_f"], "1");
    assert.equal(rows[1]!["widen_i64"], "200");
    assert.equal(rows[1]!["fill_p"], "-1");

    // Row 3: 0/0 = NaN, opt_f = NaN (NaN <=> NaN is false per S27), opt_s = "" preserved by concatWs
    assert.equal(rows[2]!["d_null"], null);
    assert.equal(rows[2]!["d_zero"], "0");
    assert.equal(rows[2]!["fin"], "false");
    assert.equal(rows[2]!["inf"], "false");
    assert.equal(rows[2]!["opt_fin"], "false");
    assert.equal(rows[2]!["opt_inf"], "false");
    assert.equal(rows[2]!["eq_ns_self"], "false");
    assert.equal(rows[2]!["c_ws"], "-Alpha-3");
    assert.equal(rows[2]!["eom_d"], "2024-02-29");
    assert.equal(rows[2]!["eow_d"], "2024-02-18");

    // Row 4: opt_f = -Inf
    assert.equal(rows[3]!["opt_fin"], "false");
    assert.equal(rows[3]!["opt_inf"], "true");
    assert.equal(rows[3]!["eq_ns_self"], "true"); // -Inf == -Inf

    assert.equal((await conn.attach(qRow).collect()).meta.schemaDrift, undefined);

    // 2. tryCast() across scalar types, malformed strings, NaN/Inf, pre-1970 dates, Enum8, Bool
    const qCast = T.select((r) => ({
      id: r.id,
      f: r.raw.tryCast(t.Float64),
      f_clean: r.raw.tryCast(t.Float64).finiteOrNull(),
      i: r.raw.tryCast(t.Int64),
      dt_pre: r.raw.tryCast(t.DateTime("UTC")),
      dt64_pre: r.raw.tryCast(t.DateTime64(3, "UTC")),
      en: r.s.tryCast(t.Enum("Alpha", "Beta")),
      b: when(r.id.eq(1), "true", "bad").tryCast(t.Bool),
      d_oob: lit(70000, t.Int64).tryCast(t.Date),
      d_ok: lit(0, t.Int64).tryCast(t.Date),
    })).sortBy("id");
    const castRows = db.run(qCast);
    assert.equal(castRows[0]!["f"], "42.5");
    assert.equal(castRows[0]!["f_clean"], "42.5");
    assert.equal(castRows[0]!["i"], null);
    assert.equal(castRows[0]!["b"], "true");
    assert.equal(castRows[0]!["d_oob"], null);
    assert.equal(castRows[0]!["d_ok"], "1970-01-01");
    assert.equal(castRows[1]!["f"], "nan");
    assert.equal(castRows[1]!["f_clean"], null);
    assert.equal(castRows[2]!["f"], null);
    assert.equal(castRows[2]!["en"], "Alpha");
    assert.equal(castRows[3]!["dt_pre"], null); // 1960-01-01 out of DateTime range -> NULL (never clamped!)
    assert.equal(castRows[3]!["dt64_pre"], "1960-01-01 00:00:00.000");
    assert.equal(castRows[3]!["en"], "Beta");
    assert.equal((await conn.attach(qCast).collect()).meta.schemaDrift, undefined);

    // 3. Agg-grain 3-arg when(), divOrNull, divOrZero, isFinite/isInfinite/finiteOrNull + all/any + agoDate
    const qAgg = T.filter((r) => all(any(r.d32.ge(agoDate("7d", { tz: "UTC" })), r.id.eq(4)), undefined))
      .groupBy("side")
      .agg((r) => ({
        tier: when(count().gt(0), "present", "empty"),
        d_null: r.num.sum().divOrNull(count().sub(count())),
        d_zero: r.num.sum().divOrZero(count().sub(count())),
        fin: r.num.sum().div(count().sub(count())).isFinite(),
        inf: r.num.sum().div(count().sub(count())).isInfinite(),
        fin_null: r.num.sum().div(count().sub(count())).finiteOrNull(),
      }))
      .sortBy("side");
    const aggCompiled = qAgg.sql({ now: "2026-01-10T00:00:00Z" });
    const aggRows = db.query(aggCompiled.sql, wireParams(aggCompiled));
    assert.deepEqual(aggRows, [
      { side: "BUY", tier: "present", d_null: null, d_zero: "0", fin: "false", inf: "true", fin_null: null },
      { side: "SELL", tier: "present", d_null: null, d_zero: "0", fin: "false", inf: "true", fin_null: null },
    ]);
  } finally {
    db.exec(`DROP DATABASE IF EXISTS ${dbName}`);
  }
});

test("L8, L9, S6, S8, S9, S17, S20 [fixture]: (decision 0189, #571) window(), single-call rankings, lag/lead + default, mapped/role-defaulted asofJoin, crossJoin, fullJoin, and inline join select on ClickHouse", () => {
  const dbName = "chdf_571_ergo";
  db.exec(`DROP DATABASE IF EXISTS ${dbName}`);
  db.exec(`CREATE DATABASE ${dbName}`);
  try {
    db.exec(`
      CREATE TABLE ${dbName}.series (
        sym String,
        venue String,
        ts DateTime('UTC'),
        seq UInt32,
        px Int32,
        opt_px Nullable(Int32)
      ) ENGINE = Memory
    `);
    db.exec(`
      INSERT INTO ${dbName}.series VALUES
        ('A', 'X', '2026-01-01 00:00:01', 1, 10, 10),
        ('A', 'X', '2026-01-01 00:00:02', 2, 20, NULL),
        ('A', 'X', '2026-01-01 00:00:03', 3, 30, 30),
        ('B', 'Y', '2026-01-01 00:00:01', 1, 50, NULL),
        ('B', 'Y', '2026-01-01 00:00:02', 2, 50, 60)
    `);
    db.exec(`
      CREATE TABLE ${dbName}.quotes (
        ticker String,
        exchange String,
        q_ts DateTime('UTC'),
        q_seq UInt32,
        bid Int32,
        ask Int32,
        extra String
      ) ENGINE = Memory
    `);
    db.exec(`
      INSERT INTO ${dbName}.quotes VALUES
        ('A', 'X', '2026-01-01 00:00:01', 1, 9,  11, 'q1'),
        ('A', 'X', '2026-01-01 00:00:01', 2, 10, 12, 'q2'),
        ('A', 'X', '2026-01-01 00:00:03', 1, 29, 31, 'q3'),
        ('B', 'Y', '2026-01-01 00:00:02', 1, 49, 51, 'q4')
    `);
    db.exec(`
      CREATE TABLE ${dbName}.scenarios (
        scen String,
        sym String,
        mult Int32,
        note String
      ) ENGINE = Memory
    `);
    db.exec(`
      INSERT INTO ${dbName}.scenarios VALUES
        ('base', 'A', 1, 'n1'),
        ('stress', 'C', 2, 'n2')
    `);
    db.exec(`
      CREATE TABLE ${dbName}.empty_right (
        scen String,
        mult Int32
      ) ENGINE = Memory
    `);

    const series = tableRef(dbName, "series", {
      sym: t.String,
      venue: t.String,
      ts: t.DateTime("UTC"),
      seq: t.UInt32,
      px: t.Int32,
      opt_px: t.Nullable(t.Int32),
    }).withRoles({ entityKeys: ["sym"], eventTime: "ts", tieBreakSeq: "seq" });

    const quotes = tableRef(dbName, "quotes", {
      ticker: t.String,
      exchange: t.String,
      q_ts: t.DateTime("UTC"),
      q_seq: t.UInt32,
      bid: t.Int32,
      ask: t.Int32,
      extra: t.String,
    }).withRoles({ entityKeys: ["ticker", "exchange"], eventTime: "q_ts", tieBreakSeq: "q_seq" });

    const scenarios = tableRef(dbName, "scenarios", {
      scen: t.String,
      sym: t.String,
      mult: t.Int32,
      note: t.String,
    });
    const emptyRight = tableRef(dbName, "empty_right", {
      scen: t.String,
      mult: t.Int32,
    });

    // 1. window() reusable spec + bound rankings + single-call rankings + lag/lead + out-of-bounds default
    const wSym = window({ by: "sym", orderBy: ["ts", "seq"] });
    const wRoll2 = window({ by: "sym", orderBy: ["ts", "seq"], rows: 2, minPeriods: 1 });
    const qWin = series
      .select((r) => ({
        sym: r.sym,
        seq: r.seq,
        rn: wSym.rowNumber(),
        rk_px: rank({ by: "sym", orderBy: desc("px") }),
        dr_px: denseRank({ by: "sym", orderBy: desc("px") }),
        nt: wSym.ntile(2),
        nv2: wSym.nthValue(r.px, 2),
        sum_over: r.px.sum().over(wSym),
        sum_cum: r.px.sum().cum(wSym),
        sum_roll2: r.px.sum().over(wRoll2),
        lag_px: r.px.lag(1, { ...wSym, default: 99 }),
        lead_px: r.px.lead(1, { ...wSym, default: -1 }),
        lag_opt: r.opt_px.lag(1, { ...wSym, default: 99 }),
        lead_opt: r.opt_px.lead(1, { ...wSym, default: -1 }),
      }))
      .sortBy("sym", "seq");

    // Dynamic untyped frame lag with default preserves in-partition NULLs too!
    const qDynLag = series
      .untyped()
      .select((r) => ({
        sym: r.sym!,
        seq: r.seq!,
        lag_opt: r.opt_px!.lag(1, { ...wSym, default: 99 }),
      }))
      .sortBy("sym", "seq");

    // 2. asofJoin with mapped/mixed keys, role-defaulted tieBreak (q_seq), and inline { select }
    const qAsof = series
      .asofJoin(quotes, {
        on: [{ sym: "ticker" }, { venue: "exchange" }],
        time: ["ts", "q_ts"],
        select: { best_bid: "bid" },
      })
      .select("sym", "seq", "best_bid")
      .sortBy("sym", "seq");

    // 3. crossJoin with where (reading non-selected right col 'note'!), suffix, inline { select }, and empty right
    const qCross = series
      .filter((r) => r.seq.eq(1))
      .crossJoin(scenarios, {
        where: (l, r) => l.sym.ne(r.sym).and(r.note.ne("")),
        suffix: "_sc",
        select: { scenario: "scen", factor: "mult" },
      })
      .select("sym", "scenario", "factor")
      .sortBy("sym", "scenario");

    const qCrossEmpty = series.crossJoin(emptyRight, { select: ["scen"] });

    // 4. fullJoin with inline { select } + leftJoin with inline { select } & where reading non-selected right col
    const leftSyms = series.groupBy("sym").agg((r) => ({ max_px: r.px.max() }));
    const qFull = leftSyms
      .fullJoin(scenarios, { on: "sym", select: { scenario: "scen" } })
      .sortBy("sym");
    const qLeftSel = leftSyms
      .leftJoin(scenarios, {
        on: "sym",
        where: (_l, r) => r.note.eq("n1"),
        select: ["mult"],
      })
      .sortBy("sym");

    for (const jun of both) {
      const settings = { join_use_nulls: jun };
      const tag = `join_use_nulls=${jun}`;

      assert.deepEqual(db.run(qWin, settings), [
        { sym: "A", seq: "1", rn: "1", rk_px: "3", dr_px: "3", nt: "1", nv2: "20", sum_over: "60", sum_cum: "10", sum_roll2: "10", lag_px: "99", lead_px: "20", lag_opt: "99", lead_opt: null },
        { sym: "A", seq: "2", rn: "2", rk_px: "2", dr_px: "2", nt: "1", nv2: "20", sum_over: "60", sum_cum: "30", sum_roll2: "30", lag_px: "10", lead_px: "30", lag_opt: "10", lead_opt: "30" },
        { sym: "A", seq: "3", rn: "3", rk_px: "1", dr_px: "1", nt: "2", nv2: "20", sum_over: "60", sum_cum: "60", sum_roll2: "50", lag_px: "20", lead_px: "-1", lag_opt: null, lead_opt: "-1" },
        { sym: "B", seq: "1", rn: "1", rk_px: "1", dr_px: "1", nt: "1", nv2: "50", sum_over: "100", sum_cum: "50", sum_roll2: "50", lag_px: "99", lead_px: "50", lag_opt: "99", lead_opt: "60" },
        { sym: "B", seq: "2", rn: "2", rk_px: "1", dr_px: "1", nt: "2", nv2: "50", sum_over: "100", sum_cum: "100", sum_roll2: "100", lag_px: "50", lead_px: "-1", lag_opt: null, lead_opt: "-1" },
      ], tag);

      assert.deepEqual(db.run(qDynLag, settings), [
        { sym: "A", seq: "1", lag_opt: "99" },
        { sym: "A", seq: "2", lag_opt: "10" },
        { sym: "A", seq: "3", lag_opt: null },
        { sym: "B", seq: "1", lag_opt: "99" },
        { sym: "B", seq: "2", lag_opt: null },
      ], tag);

      // Role-defaulted tieBreak q_seq picks q_seq=2 (bid=10) on tie at 00:00:01!
      assert.deepEqual(db.run(qAsof, settings), [
        { sym: "A", seq: "1", best_bid: "10" },
        { sym: "A", seq: "2", best_bid: "10" },
        { sym: "A", seq: "3", best_bid: "29" },
        { sym: "B", seq: "1", best_bid: null },
        { sym: "B", seq: "2", best_bid: "49" },
      ], tag);

      assert.deepEqual(db.run(qCross, settings), [
        { sym: "A", scenario: "stress", factor: "2" },
        { sym: "B", scenario: "base", factor: "1" },
        { sym: "B", scenario: "stress", factor: "2" },
      ], tag);
      assert.deepEqual(db.run(qCrossEmpty, settings), [], tag);

      assert.deepEqual(db.run(qFull, settings), [
        { sym: "A", max_px: "30", scenario: "base" },
        { sym: "B", max_px: "50", scenario: null },
        { sym: "C", max_px: null, scenario: "stress" },
      ], tag);

      assert.deepEqual(db.run(qLeftSel, settings), [
        { sym: "A", max_px: "30", mult: "1" },
        { sym: "B", max_px: "50", mult: null },
      ], tag);
    }
  } finally {
    db.exec(`DROP DATABASE IF EXISTS ${dbName}`);
  }
});

test("L8, L9, S3, S4, S5 [fixture]: (decision 0193, #580) centered/forward roll, MergeTree SAMPLE BY, quantiles, topK, windowFunnel, unpivot, and withRollup/withCube match ClickHouse with zero schemaDrift and toLocal() parity", async () => {
  const dbName = "wave4_580_db";
  db.exec(`DROP DATABASE IF EXISTS ${dbName}`);
  db.exec(`CREATE DATABASE ${dbName}`);
  try {
    // 1. Real MergeTree WITH SAMPLE BY + ReplacingMergeTree WITH SAMPLE BY + plain MergeTree WITHOUT SAMPLE BY
    db.exec(`
      CREATE TABLE ${dbName}.sampled (
        k String,
        id UInt32,
        v Float64
      ) ENGINE = MergeTree
      ORDER BY (k, intHash32(id))
      SAMPLE BY intHash32(id)
    `);
    db.exec(`INSERT INTO ${dbName}.sampled SELECT if(number % 2 = 0, 'A', 'B'), toUInt32(number + 1), toFloat64(number) FROM numbers(500)`);

    db.exec(`
      CREATE TABLE ${dbName}.sampled_repl (
        id UInt32,
        ver UInt32,
        v Int32
      ) ENGINE = ReplacingMergeTree(ver)
      ORDER BY id
      SAMPLE BY id
    `);
    db.exec(`INSERT INTO ${dbName}.sampled_repl SELECT toUInt32(number + 1), 1, toInt32(number) FROM numbers(200)`);
    db.exec(`INSERT INTO ${dbName}.sampled_repl SELECT toUInt32(number + 1), 2, toInt32(number * 10) FROM numbers(200)`);

    db.exec(`CREATE TABLE ${dbName}.unsampled (id UInt32, v Int32) ENGINE = MergeTree ORDER BY id`);
    db.exec(`INSERT INTO ${dbName}.unsampled VALUES (1, 10), (2, 20)`);

    // 2. Analytical events table covering all types & edge cases
    db.exec(`
      CREATE TABLE ${dbName}.events (
        grp String,
        sub LowCardinality(String),
        flag Bool,
        seq UInt32,
        d Date,
        d32 Date32,
        dt DateTime('UTC'),
        ts Nullable(DateTime64(3, 'UTC')),
        t_i64 Int64,
        t_u64 UInt64,
        px Nullable(Float64),
        i128 Int128,
        dec Decimal(18, 2),
        tag Nullable(String),
        c1 Bool,
        c2 Nullable(Bool),
        c3 Bool
      ) ENGINE = Memory
    `);
    db.exec(`
      INSERT INTO ${dbName}.events VALUES
        ('A', 'x', true,  1, '2026-01-01', '2026-01-01', '2026-01-01 00:00:00', '2026-01-01 00:00:00.000', -10, 10, 10.0, 100, 10.50, 'red',   true,  false, false),
        ('A', 'x', true,  2, '2026-01-02', '2026-01-02', '2026-01-01 00:30:00', '2026-01-01 00:30:00.000',   0, 20, 20.0, 200, 20.50, 'red',   false, true,  false),
        ('A', 'y', false, 3, '2026-01-03', '2026-01-03', '2026-01-01 01:00:00', '2026-01-01 01:00:00.000',   5, 25, 30.0, 200, 20.50, 'blue',  true,  true,  false),
        ('A', 'y', false, 4, '2026-01-04', '2026-01-04', '2026-01-01 02:00:00', '2026-01-01 02:00:00.000',  15, 35, 40.0, 400, 40.50, NULL,    false, false, true),
        ('A', 'y', true,  5, '2026-01-05', '2026-01-05', '2026-01-01 05:00:00', NULL,                       30, 50, 50.0, 500, 50.50, 'red',   true,  true,  true),
        ('B', 'x', true,  1, '2026-01-01', '2026-01-01', '2026-01-01 00:00:00', '2026-01-01 00:00:00.000',   5,  5, nan,  100, 10.00, 'green', true,  NULL,  false),
        ('B', 'x', false, 2, '2026-01-01', '2026-01-01', '2026-01-01 00:10:00', '2026-01-01 00:10:00.000',   7,  7, nan,  100, 10.00, 'green', false, true,  true),
        ('B', 'y', false, 3, '2026-01-01', '2026-01-01', '2026-01-01 00:10:00', '2026-01-01 00:10:00.000',   7,  7, nan,  300, 30.00, NULL,    true,  false, true),
        ('C', 'z', false, 1, '2026-01-01', '2026-01-01', '2026-01-01 00:00:00', '2026-01-01 00:00:00.000',   1,  1, NULL, 100,  5.00, NULL,    false, false, false)
    `);

    // 3. Wide table for unpivot
    db.exec(`
      CREATE TABLE ${dbName}.wide (
        id Int32,
        sym LowCardinality(String),
        a Int32,
        b Float64,
        c Nullable(Float64),
        s1 String,
        s2 LowCardinality(String)
      ) ENGINE = Memory
    `);
    db.exec(`
      INSERT INTO ${dbName}.wide VALUES
        (1, 'AAPL', 10, 10.5, 11.25, 'foo', 'bar'),
        (2, 'MSFT', 20, 20.5, NULL,  'baz', 'qux')
    `);

    const snap = pull(db, [dbName], { pulledAt: "2026-12-22T00:00:00Z", stats: false });
    const conn = buildConnection(snap, defaultCapabilities({ codec: "row_binary" }), db.transport());
    try {
      const sampledTbl = (conn.db as any)[dbName].sampled;
      const replTbl = (conn.db as any)[dbName].sampled_repl;
      const unsampledTbl = (conn.db as any)[dbName].unsampled;
      const evTbl = (conn.db as any)[dbName].events;
      const wideTbl = (conn.db as any)[dbName].wide;

      // A. SAMPLE BY introspection + advisory + live ClickHouse execution
      assert.equal(sampledTbl.sample(0.5).advise().some((a: { code: string }) => a.code === "A-SAMPLE-NO-KEY"), false);
      assert.equal(unsampledTbl.sample(0.5).advise().some((a: { code: string }) => a.code === "A-SAMPLE-NO-KEY"), true);

      const sHalf1 = await sampledTbl.sample(0.5).select("id").collect();
      const sHalf2 = await sampledTbl.sample(0.5, { offset: 0.5 }).select("id").collect();
      assert.equal(sHalf1.meta.schemaDrift, undefined, "sample(0.5) zero schemaDrift");
      assert.equal(sHalf2.meta.schemaDrift, undefined, "sample(0.5, offset) zero schemaDrift");
      const set1 = new Set(sHalf1.toObjects().map((r: any) => r.id));
      const set2 = new Set(sHalf2.toObjects().map((r: any) => r.id));
      assert.equal(set1.size + set2.size, 500, "SAMPLE 0.5 + SAMPLE 0.5 OFFSET 0.5 partition all 500 MergeTree rows");
      for (const id of set1) assert.equal(set2.has(id), false, `SAMPLE halves disjoint for id=${id}`);

      const sFull = await sampledTbl.sample(1).count();
      assert.equal(sFull, 500n);
      const sRows = await sampledTbl.sample(100).select("id").collect();
      assert.ok(sRows.numRows > 0 && sRows.numRows <= 500);
      assert.equal(sRows.meta.schemaDrift, undefined);

      // FINAL + SAMPLE combined on ReplacingMergeTree
      const sFinal = await replTbl.final().sample(0.5).select("id", "ver", "v").collect();
      assert.equal(sFinal.meta.schemaDrift, undefined);
      assert.ok(sFinal.numRows > 0);
      assert.ok(sFinal.toObjects().every((r: any) => r.ver === 2), "FINAL deduplicated every sampled row to ver=2");

      // B. Centered & forward roll() under default + JIT, zero schemaDrift + toLocal() parity
      const evBase = await evTbl.collect();
      const evLocal = toLocal(evBase);
      const qRoll = (f: any) =>
        f
          .expect(law.unique("grp", "seq"), { check: true })
          .select((r: any) => ({
            grp: r.grp,
            seq: r.seq,
            c_row: r.px.mean().roll({ preceding: 1, following: 1, by: "grp", orderBy: "seq" }),
            f_row: r.px.sum().roll({ preceding: 0, following: 2, by: "grp", orderBy: "seq", minPeriods: 2 }),
            c_time_r: r.px.mean().roll({ preceding: "1h", following: "30m", on: "ts", by: "grp", closed: "right" }),
            c_time_b: r.px.mean().roll({ preceding: "1h", following: "30m", on: "ts", by: "grp", closed: "both", minPeriods: 2 }),
            f_time: r.px.sum().roll({ preceding: "0ns", following: "1h", on: "ts", by: "grp", closed: "both" }),
          }))
          .sortBy("grp", "seq");

      const rollRes = await qRoll(evTbl).collect();
      assert.equal(rollRes.meta.schemaDrift, undefined, "centered/forward roll zero schemaDrift");
      assert.deepEqual(rollRes.toObjects(), qRoll(evLocal).collect().toObjects(), "centered/forward roll matches toLocal()");
      for (const settings of [{}, { min_count_to_compile_expression: 0 }] as readonly Record<string, string | number>[]) {
        assert.deepEqual(db.run(qRoll(evTbl), settings), db.run(qRoll(evTbl), {}), `roll JIT ${JSON.stringify(settings)}`);
      }

      // C. quantiles(), topK(), windowFunnel() across types, modes, empty groups, and aggregate_functions_null_for_empty=0/1
      const qReds = (f: any) =>
        f
          .groupBy("grp")
          .agg((r: any) => ({
            qs: r.px.quantiles([0.25, 0.5, 0.75]),
            qs_dist_i128: r.i128.quantiles([0.5]).distinct(),
            qs_dist_dec: r.dec.quantiles([0, 1]).distinct(),
            tk_tag: r.tag.topK(1),
            tk_sub: r.sub.topK(1, { loadFactor: 4 }),
            tk_bool: r.flag.topK(2),
            wf_def: windowFunnel("2h", r.ts, r.c1, r.c2, r.c3),
            wf_dedup: windowFunnel({ window: "2h", on: r.ts, conditions: [r.c1, r.c2, r.c3], mode: "strict_deduplication" }),
            wf_ord: windowFunnel({ window: "2h", on: r.ts, conditions: [r.c1, r.c2, r.c3], mode: "strict_order" }),
            wf_inc: windowFunnel({ window: "2h", on: r.ts, conditions: [r.c1, r.c2, r.c3], mode: "strict_increase" }),
            wf_once: windowFunnel({ window: "2h", on: r.ts, conditions: [r.c1, r.c2, r.c3], mode: "strict_once" }),
            wf_d: windowFunnel("3d", r.d, r.c1, r.c2, r.c3),
            wf_d32: windowFunnel("3d", r.d32, r.c1, r.c2, r.c3),
            wf_dt: windowFunnel("2h", r.dt, r.c1, r.c2, r.c3),
            wf_i64: windowFunnel({ window: 20, on: r.t_i64, conditions: [r.c1, r.c2, r.c3], mode: "strict_once" }),
            wf_u64: windowFunnel({ window: 20, on: r.t_u64, conditions: [r.c1, r.c2, r.c3], mode: "strict_once" }),
          }))
          .sortBy("grp");

      const serRow = (r: unknown): string =>
        JSON.stringify(r, (_k, v) => (typeof v === "bigint" ? `${v}n` : typeof v === "number" && Number.isNaN(v) ? "NaN" : v));

      const redRes = await qReds(evTbl).collect();
      assert.equal(redRes.meta.schemaDrift, undefined, "quantiles/topK/windowFunnel zero schemaDrift");
      assert.deepEqual(
        redRes.toObjects().map(serRow),
        qReds(evLocal).collect().toObjects().map(serRow),
        "quantiles/topK/windowFunnel match toLocal()",
      );

      // Approx quantiles also executes with zero schemaDrift
      const qApprox = await evTbl.agg((r: any) => ({ qs: r.px.quantiles([0.5, 0.9], { approx: true }) })).collect();
      assert.equal(qApprox.meta.schemaDrift, undefined);
      assert.equal((qApprox.col("qs").get(0) as readonly number[]).length, 2);

      // Empty-table L9 invariance under aggregate_functions_null_for_empty=0 and 1!
      const qEmptyReds = evTbl.filter((r: any) => r.seq.gt(9999)).agg((r: any) => ({
        qs: r.px.quantiles([0.5, 0.9]),
        tk: r.tag.topK(2),
        wf: windowFunnel("2h", r.ts, r.c1, r.c2),
      }));
      const emptyCollect = await qEmptyReds.collect();
      assert.equal(emptyCollect.meta.schemaDrift, undefined, "empty quantiles/topK/windowFunnel zero schemaDrift");
      assert.deepEqual(emptyCollect.toObjects(), [{ qs: [], tk: [], wf: 0 }]);
      for (const nfe of both) {
        for (const jit of [1000, 0] as const) {
          assert.deepEqual(
            db.run(qEmptyReds, { aggregate_functions_null_for_empty: nfe, min_count_to_compile_expression: jit }),
            [{ qs: "[]", tk: "[]", wf: "0" }],
            `empty reds nfe=${nfe} jit=${jit}`,
          );
        }
      }

      // Windowed quantiles, topK, windowFunnel (over, cum, roll)
      const qWinReds = evTbl
        .expect(law.unique("grp", "seq"), { check: true })
        .select((r: any) => ({
          grp: r.grp,
          seq: r.seq,
          qs_ov: r.px.quantiles([0.5]).over({ by: "grp" }),
          tk_cum: r.sub.topK(1).cum({ by: "grp", orderBy: "seq" }),
          wf_roll: windowFunnel("2h", r.ts, r.c1, r.c2).roll({ rows: 3, by: "grp", orderBy: "seq", minPeriods: 2 }),
        }))
        .sortBy("grp", "seq");
      const winRedRes = await qWinReds.collect();
      assert.equal(winRedRes.meta.schemaDrift, undefined, "windowed quantiles/topK/windowFunnel zero schemaDrift");

      // D. unpivot() across join_use_nulls=0/1 & JIT, zero schemaDrift + toLocal() parity
      const wideBase = await wideTbl.collect();
      const wideLocal = toLocal(wideBase);
      const qUnpNum = (f: any) => f.unpivot({ columns: ["a", "b"] }).sortBy("id", "name");
      const qUnpNull = (f: any) => f.unpivot({ columns: ["a", "c"], nameAs: "metric", valueAs: "val" }).filter((r: any) => r.val.notNull()).sortBy("id", "metric");
      const qUnpStr = (f: any) => f.unpivot({ columns: ["s1", "s2"], nameAs: "k", valueAs: "v" }).sortBy("id", "k");
      for (const [label, buildQ] of [["unpivot int+float", qUnpNum], ["unpivot nullable+filter", qUnpNull], ["unpivot str+lc", qUnpStr]] as const) {
        const res = await buildQ(wideTbl).collect();
        assert.equal(res.meta.schemaDrift, undefined, `${label} zero schemaDrift`);
        assert.deepEqual(res.toObjects(), buildQ(wideLocal).collect().toObjects(), `${label} matches toLocal()`);
        for (const jun of both) {
          for (const jit of [1000, 0] as const) {
            assert.deepEqual(
              db.run(buildQ(wideTbl), { join_use_nulls: jun, min_count_to_compile_expression: jit }),
              db.run(buildQ(wideTbl), {}),
              `${label} jun=${jun} jit=${jit}`,
            );
          }
        }
      }

      // E. withRollup() & withCube() across LowCardinality, Bool, Float64, DateTime64, empty table, downstream verbs, aggregate_functions_null_for_empty=0/1, JIT
      const qRollup = (f: any) =>
        f
          .groupBy("grp", "sub", "flag")
          .withRollup()
          .agg((r: any) => ({ n: count(), sum_seq: r.seq.sum() }))
          .sortBy({ by: "grp", nulls: "last" }, { by: "sub", nulls: "last" }, { by: "flag", nulls: "last" });
      const qCube = (f: any) =>
        f
          .groupBy("grp", "sub")
          .withCube()
          .agg((r: any) => ({ n: count(), max_seq: r.seq.max() }))
          .filter((r: any) => r.n.ge(2))
          .sortBy({ by: "grp", nulls: "last" }, { by: "sub", nulls: "last" });
      const qRollupDt = (f: any) =>
        f
          .groupBy("dt", "grp")
          .withRollup()
          .count("rows")
          .sortBy({ by: "dt", nulls: "last" }, { by: "grp", nulls: "last" });

      for (const [label, buildQ] of [["withRollup 3-key", qRollup], ["withCube + filter", qCube], ["withRollup dt+count", qRollupDt]] as const) {
        const res = await buildQ(evTbl).collect();
        assert.equal(res.meta.schemaDrift, undefined, `${label} zero schemaDrift`);
        assert.deepEqual(
          res.toObjects().map(serRow),
          buildQ(evLocal).collect().toObjects().map(serRow),
          `${label} matches toLocal()`,
        );
        for (const nfe of both) {
          for (const jit of [1000, 0] as const) {
            assert.deepEqual(
              db.run(buildQ(evTbl), { aggregate_functions_null_for_empty: nfe, min_count_to_compile_expression: jit }),
              db.run(buildQ(evTbl), {}),
              `${label} nfe=${nfe} jit=${jit}`,
            );
          }
        }
      }

      // Empty table withRollup/withCube emits 0 rows (matching ClickHouse & toLocal()) with zero schemaDrift
      const emptyRoll = await evTbl.filter((r: any) => r.seq.gt(9999)).groupBy("grp", "sub").withRollup().agg(() => ({ n: count() })).collect();
      assert.equal(emptyRoll.meta.schemaDrift, undefined);
      assert.equal(emptyRoll.numRows, 0);

      // Downstream union of withRollup frames does not fuse stages
      const uRoll = await evTbl
        .groupBy("grp")
        .withRollup()
        .count("n")
        .union(evTbl.groupBy("grp").withCube().count("n"))
        .sortBy({ by: "grp", nulls: "last" })
        .collect();
      assert.equal(uRoll.meta.schemaDrift, undefined);
      assert.equal(uRoll.numRows, 8);
    } finally {
      await conn.disconnect();
    }
  } finally {
    db.exec(`DROP DATABASE IF EXISTS ${dbName}`);
  }
});

test("L8, L9, S23, S25 [fixture]: (#596) literal beside aggregate reduction and bare boolean in and()/or() match workarounds on ClickHouse", () => {
  const dbName = "fix_596_db";
  db.exec(`DROP DATABASE IF EXISTS ${dbName}`);
  db.exec(`CREATE DATABASE ${dbName}`);
  try {
    db.exec(`
      CREATE TABLE ${dbName}.orders (
        region String,
        late Float64,
        amount Float64,
        qty UInt32
      ) ENGINE = MergeTree ORDER BY (region, qty)
    `);
    db.exec(`
      INSERT INTO ${dbName}.orders VALUES
        ('east', 25, 100, 2),
        ('east', 15, 100, 1),
        ('west', 0, 50, 3),
        ('north', 10, 40, 4)
    `);

    const orders = tableRef(dbName, "orders", {
      region: t.String,
      late: t.Float64,
      amount: t.Float64,
      qty: t.UInt32,
    });

    const directAgg = orders
      .groupBy("region")
      .agg((r) => ({
        onTimeShare: expr`1 - sum(late) / sum(amount)`,
        latePct: expr`100 * sum(late) / sum(amount)`,
        negPlusSum: expr`-1 + sum(late)`,
        doubleCount: expr`2 * count()`,
        oneLtSum: expr`1 < sum(late)`,
        fluentSub: (lit(1, t.Float64) as any).sub(r.late.sum().div(r.amount.sum())),
        rsubAgg: r.late.sum().div(r.amount.sum()).rsub(1),
        rdivAgg: r.late.sum().add(1).rdiv(1),
        gtAndTrue: expr`sum(late) > 0 and true`,
        trueAndGt: expr`true and sum(late) > 0`,
        gtOrFalse: expr`sum(late) > 0 or false`,
        fluentAndTrue: (r.late.sum().gt(0) as any).and(true),
        fluentOrFalse: (r.late.sum().gt(0) as any).or(false),
      }))
      .sortBy("region");

    const workaroundAgg = orders
      .groupBy("region")
      .agg((r) => ({
        onTimeShare: r.late.sum().div(r.amount.sum()).neg().add(1),
        latePct: r.late.sum().div(r.amount.sum()).mul(100),
        negPlusSum: r.late.sum().add(-1),
        doubleCount: count().mul(2),
        oneLtSum: r.late.sum().gt(1),
        fluentSub: r.late.sum().div(r.amount.sum()).neg().add(1),
        rsubAgg: r.late.sum().div(r.amount.sum()).neg().add(1),
        rdivAgg: r.late.sum().add(1).pow(-1),
        gtAndTrue: r.late.sum().gt(0),
        trueAndGt: r.late.sum().gt(0),
        gtOrFalse: r.late.sum().gt(0),
        fluentAndTrue: r.late.sum().gt(0),
        fluentOrFalse: r.late.sum().gt(0),
      }))
      .sortBy("region");

    const directFilterAnd = orders.filter(where`qty > 1 and true`).sortBy("region", "qty");
    const workaroundFilterAnd = orders.filter(where`true and qty > 1`).sortBy("region", "qty");
    const directFilterOr = orders.filter(where`qty > 1 or false`).sortBy("region", "qty");
    const workaroundFilterOr = orders.filter(where`false or qty > 1`).sortBy("region", "qty");

    for (const jit of [1000, 0] as const) {
      const settings = { min_count_to_compile_expression: jit };
      const gotAgg = db.run(directAgg, settings);
      const wantAgg = db.run(workaroundAgg, settings);
      assert.deepEqual(gotAgg, wantAgg, `agg mismatch under jit=${jit}`);
      assert.equal(gotAgg.length, 3);
      assert.deepEqual(db.run(directFilterAnd, settings), db.run(workaroundFilterAnd, settings), `filter AND mismatch under jit=${jit}`);
      assert.deepEqual(db.run(directFilterOr, settings), db.run(workaroundFilterOr, settings), `filter OR mismatch under jit=${jit}`);
      assert.equal(db.run(directFilterAnd, settings).length, 3);
      assert.equal(db.run(directFilterOr, settings).length, 3);
    }

    // Verify expected values directly
    const rows = db.run(directAgg, {});
    assert.deepEqual(
      rows.map((r) => ({
        region: r["region"],
        onTimeShare: Number(r["onTimeShare"]),
        latePct: Number(r["latePct"]),
        negPlusSum: Number(r["negPlusSum"]),
        doubleCount: String(r["doubleCount"]),
        oneLtSum: String(r["oneLtSum"]),
      })),
      [
        { region: "east", onTimeShare: 0.8, latePct: 20, negPlusSum: 39, doubleCount: "4", oneLtSum: "true" },
        { region: "north", onTimeShare: 0.75, latePct: 25, negPlusSum: 9, doubleCount: "2", oneLtSum: "true" },
        { region: "west", onTimeShare: 1, latePct: 0, negPlusSum: -1, doubleCount: "2", oneLtSum: "false" },
      ],
    );
  } finally {
    db.exec(`DROP DATABASE IF EXISTS ${dbName}`);
  }
});

test("S7 [fixture]: (decision 0194, #594) join validate: true enforces uniqueness on the side(s) named by expect on ClickHouse", async () => {
  const dbName = "chdf_t594_validate";
  db.exec(`DROP DATABASE IF EXISTS ${dbName}`);
  db.exec(`CREATE DATABASE ${dbName}`);
  try {
    db.exec(`CREATE TABLE ${dbName}.customers (cid UInt32, credit Float64) ENGINE = MergeTree ORDER BY cid`);
    db.exec(`INSERT INTO ${dbName}.customers VALUES (1, 100), (2, 50)`);
    db.exec(`CREATE TABLE ${dbName}.profiles (cid UInt32, tier String) ENGINE = MergeTree ORDER BY cid`);
    db.exec(`INSERT INTO ${dbName}.profiles VALUES (1, 'gold'), (2, 'silver')`);
    db.exec(`CREATE TABLE ${dbName}.ord (oid UInt32, cid UInt32) ENGINE = MergeTree ORDER BY oid`);
    db.exec(`INSERT INTO ${dbName}.ord VALUES (10, 1), (11, 1), (12, 2)`);
    db.exec(`CREATE TABLE ${dbName}.ord_mapped (oid UInt32, cust_id UInt32) ENGINE = MergeTree ORDER BY oid`);
    db.exec(`INSERT INTO ${dbName}.ord_mapped VALUES (10, 1), (11, 1), (12, 2)`);

    const snap = pull(db, [dbName], { pulledAt: "2026-12-24T00:00:00Z", stats: false });
    const conn = buildConnection(snap, defaultCapabilities(), db.transport());
    try {
      const tables = (conn.db as unknown as Record<string, Record<string, any>>)[dbName]!;
      const customers = tables["customers"]!.withRoles({ measures: [["credit", { kind: "additive" }]] });
      const profiles = tables["profiles"]!;
      const ord = tables["ord"]!;
      const ordMapped = tables["ord_mapped"]!;

      const expectELaw = async (run: () => Promise<unknown>, label: string, side: "left" | "right", key: string): Promise<void> => {
        await assert.rejects(run, (err: unknown) => {
          if (!(err instanceof ChdfError) || err.code !== "E-LAW") return false;
          assert.match(err.message, new RegExp(`the ${side} side of the join on ${JSON.stringify(key)} has duplicate keys`), label);
          assert.doesNotMatch(err.message, /\{\s*(check|assume):\s*true\s*\}/, label);
          assert.doesNotMatch(err.suggestion, /\{\s*(check|assume):\s*true\s*\}/, label);
          return true;
        }, label);
      };

      // 1:1 true: runs and preserves credit = 150 with empty ledger.
      const ok11 = customers.join(profiles, { on: "cid", expect: "1:1", validate: true });
      assert.deepEqual(ok11.ledger().entries, []);
      const ok11Res = await ok11.agg((r: any) => ({ s: r.credit.sum() })).collect();
      assert.equal(Number([...ok11Res.rows()][0]!.s), 150);

      // 1:1 false on left (ord has duplicate cid=1): refused with E-LAW.
      await expectELaw(
        () => ord.join(customers, { on: "cid", expect: "1:1", validate: true }).agg((r: any) => ({ s: r.credit.sum() })).collect(),
        "1:1 false on left",
        "left",
        "cid",
      );
      // 1:1 false on right (ord has duplicate cid=1): refused with E-LAW.
      await expectELaw(
        () => customers.join(ord, { on: "cid", expect: "1:1", validate: true }).collect(),
        "1:1 false on right",
        "right",
        "cid",
      );

      // 1:m true (customers unique, ord has duplicate cid=1): returns 3 rows, emits A-FANOUT, drops left additive role.
      const ok1m = customers.join(ord, { on: "cid", expect: "1:m", validate: true }).sortBy("oid");
      assert.equal(ok1m.advise().filter((a: { code: string }) => a.code === "A-FANOUT").length, 1);
      assert.deepEqual(ok1m.roles().roles.measures ?? [], []);
      const ok1mRes = await ok1m.collect();
      assert.equal(ok1mRes.numRows, 3);
      assert.deepEqual([...ok1mRes.rows()].map((r: any) => Number(r.oid)), [10, 11, 12]);

      // 1:m false (ord has duplicate cid=1 on left): refused with E-LAW.
      await expectELaw(
        () => ord.join(customers, { on: "cid", expect: "1:m", validate: true }).collect(),
        "1:m false on left",
        "left",
        "cid",
      );

      // m:1 true and false: unchanged (checks right).
      const okM1 = await ord.join(customers, { on: "cid", expect: "m:1", validate: true }).sortBy("oid").collect();
      assert.equal(okM1.numRows, 3);
      await expectELaw(
        () => customers.join(ord, { on: "cid", expect: "m:1", validate: true }).collect(),
        "m:1 false on right",
        "right",
        "cid",
      );

      // m:m: unchanged (checks right).
      const okMM = await ord.join(customers, { on: "cid", expect: "m:m", validate: true }).collect();
      assert.equal(okMM.numRows, 3);
      await expectELaw(
        () => customers.join(ord, { on: "cid", expect: "m:m", validate: true }).collect(),
        "m:m false on right",
        "right",
        "cid",
      );

      // Mapped join keys: 1:m true succeeds; 1:1 false on right fails with E-LAW; 1:m false on left fails with E-LAW.
      const mapped1m = await customers.join(ordMapped, { on: { cid: "cust_id" }, expect: "1:m", validate: true }).sortBy("oid").collect();
      assert.equal(mapped1m.numRows, 3);
      await expectELaw(
        () => customers.join(ordMapped, { on: { cid: "cust_id" }, expect: "1:1", validate: true }).collect(),
        "mapped 1:1 false on right",
        "right",
        "cid",
      );
      await expectELaw(
        () => ordMapped.join(customers, { on: { cust_id: "cid" }, expect: "1:m", validate: true }).collect(),
        "mapped 1:m false on left",
        "left",
        "cust_id",
      );

      // Direct expect(..., { check: true }) failure on ClickHouse omits { check: true } / { assume: true }.
      await assert.rejects(
        () => ord.expect(law.unique("cid"), { check: true }).collect(),
        (err: unknown) => {
          if (!(err instanceof ChdfError) || err.code !== "E-LAW") return false;
          assert.match(err.message, /Runtime check failed: data violates unique\("cid"\)\./);
          assert.doesNotMatch(err.message, /\{\s*(check|assume):\s*true\s*\}/);
          assert.doesNotMatch(err.suggestion, /\{\s*(check|assume):\s*true\s*\}/);
          return true;
        },
      );
    } finally {
      await conn.disconnect();
    }
  } finally {
    db.exec(`DROP DATABASE IF EXISTS ${dbName}`);
  }
});

test("L6, L9, L11 [fixture]: live ClickHouse maxResultRows probe (head/collect/one/maybeOne/scalar strict), .cached() on scalar/count/exists/stream/toArrow, and schema/estimate settings (#615)", async () => {
  const dbName = "issue_615_live";
  db.exec(`DROP DATABASE IF EXISTS ${dbName}`);
  db.exec(`CREATE DATABASE ${dbName}`);
  try {
    db.exec(`CREATE TABLE ${dbName}.items (id UInt32, grp String, val Int64) ENGINE = MergeTree ORDER BY id`);
    db.exec(`INSERT INTO ${dbName}.items VALUES (1, 'a', 10), (2, 'a', 20), (3, 'b', 30), (4, 'b', 40), (5, 'c', 50), (6, 'c', 60)`);

    const liveUrl = process.env["CHDF_ENGINE_URL"];
    const events: import("../spec/contracts.ts").QueryEvent[] = [];
    const conn = liveUrl
      ? await connect({ url: liveUrl, databases: [dbName], onEvent: (ev) => events.push(ev) })
      : buildConnection(pull(db, [dbName], { pulledAt: "2026-12-24T00:00:00Z", stats: false }), defaultCapabilities(), db.transport(), {
          onEvent: (ev) => events.push(ev),
        });
    try {
      const items = (conn.db as unknown as Record<string, Record<string, any>>)[dbName]!["items"]!;
      const sorted = items.sortBy("id");

      // 1. head(n), collect({ maxRows: n }), one(), maybeOne(), scalar({ strict: true }) succeed with budget.maxResultRows = n!
      const h3 = await sorted.head(3, { budget: { maxResultRows: 3 } });
      assert.equal(h3.numRows, 3);
      assert.equal(h3.meta.complete, false);
      assert.deepEqual(h3.meta.incomplete, { reason: "limit" });

      const c3 = await sorted.collect({ maxRows: 3, budget: { maxResultRows: 3 } });
      assert.equal(c3.numRows, 3);
      assert.equal(c3.meta.complete, false);

      // maxRows > maxResultRows must still fail with E-SERVER (Code 396) or E-BUDGET!
      await assert.rejects(
        () => sorted.head(4, { budget: { maxResultRows: 3 } }),
        (e: unknown) => e instanceof ChdfError && (e.code === "E-BUDGET" || (e.code === "E-SERVER" && (e.server?.code === 396 || e.server?.code === 158))),
      );

      // one(), maybeOne(), scalar({ strict: true }) at budget.maxResultRows = 1
      const single = sorted.filter((r: any) => r.id.eq(2));
      const none = sorted.filter((r: any) => r.id.eq(999));
      assert.deepEqual(await single.select("id", "grp").one({ budget: { maxResultRows: 1 } }), { id: 2, grp: "a" });
      assert.deepEqual(await single.select("id", "grp").maybeOne({ budget: { maxResultRows: 1 } }), { id: 2, grp: "a" });
      assert.equal(await none.maybeOne({ budget: { maxResultRows: 1 } }), undefined);
      assert.equal(await single.select("val").scalar("val", { strict: true, budget: { maxResultRows: 1 } }), 20n);

      // Multi-row frames throw E-LAW (not TOO_MANY_ROWS / E-BUDGET)!
      await assert.rejects(
        () => sorted.one({ budget: { maxResultRows: 1 } }),
        (e: unknown) => e instanceof ChdfError && e.code === "E-LAW",
      );
      await assert.rejects(
        () => sorted.maybeOne({ budget: { maxResultRows: 1 } }),
        (e: unknown) => e instanceof ChdfError && e.code === "E-LAW",
      );
      await assert.rejects(
        () => sorted.select("val").scalar("val", { strict: true, budget: { maxResultRows: 1 } }),
        (e: unknown) => e instanceof ChdfError && e.code === "E-LAW",
      );

      // 2. .cached("60s") on scalar(), count(), exists(), stream(), and toArrow() against live ClickHouse!
      const cached = sorted.filter((r: any) => r.grp.eq("a")).cached("60s");
      events.length = 0;

      assert.equal(await cached.select("val").scalar("val"), 10n);
      assert.equal(await cached.select("val").scalar("val"), 10n);
      assert.equal(events.filter((e) => e.type === "end").at(-1)?.cache, "memory");

      assert.equal(await cached.count(), 2n);
      assert.equal(await cached.count(), 2n);
      assert.equal(events.filter((e) => e.type === "end").at(-1)?.cache, "memory");

      assert.equal(await cached.exists(), true);
      assert.equal(await cached.exists(), true);
      assert.equal(events.filter((e) => e.type === "end").at(-1)?.cache, "memory");

      const arr1 = await cached.toArrow();
      const b0 = arr1[0]!;
      arr1[0] = b0 ^ 0xff;
      structuredClone(arr1, { transfer: [arr1.buffer] });
      assert.equal(arr1.byteLength, 0);
      const arr2 = await cached.toArrow();
      assert.equal(arr2[0], b0);
      assert.equal(events.filter((e) => e.type === "end").at(-1)?.cache, "memory");

      let rows1 = 0;
      for await (const b of cached.stream()) rows1 += b.numRows;
      assert.equal(rows1, 2);
      let rows2 = 0;
      let streamHitCache: string | undefined;
      for await (const b of cached.stream()) {
        rows2 += b.numRows;
        streamHitCache = b.meta.cache;
      }
      assert.equal(rows2, 2);
      assert.equal(streamHitCache, "memory");

      // Cached truncated head(3) at budget.maxResultRows = 3 succeeds on both miss and memory cache hit!
      const cachedSorted = sorted.cached("60s");
      const ch1 = await cachedSorted.head(3, { budget: { maxResultRows: 3 } });
      assert.equal(ch1.numRows, 3);
      assert.equal(ch1.meta.complete, false);
      const ch2 = await cachedSorted.head(3, { budget: { maxResultRows: 3 } });
      assert.equal(ch2.numRows, 3);
      assert.equal(ch2.meta.cache, "memory");
      assert.equal(ch2.meta.complete, false);

      // 3. schema() & estimate() with settings execute cleanly against live ClickHouse.
      const cols = await sorted.schema({ settings: { use_hive_partitioning: 1 } });
      assert.deepEqual(cols.map((c: { name: string }) => c.name), ["id", "grp", "val"]);
      const est = await sorted.estimate({ settings: { use_hive_partitioning: 1 } });
      assert.ok(est.rows >= 6n);
    } finally {
      await conn.disconnect();
    }
  } finally {
    db.exec(`DROP DATABASE IF EXISTS ${dbName}`);
  }
});

test("S1, S8, S23, L7, L8, L9 [fixture]: (decision 0203, #611) ranked-window E-ORDER, typed param/ago/agoDate/now beside aggregates, and when() Array/null/ANY/param/numeric-widening execute accurately on ClickHouse", async () => {
  const dbName = "t611_expr";
  const fixedNow = "2026-10-10T12:00:00Z";
  db.exec(`DROP DATABASE IF EXISTS ${dbName}`);
  db.exec(`CREATE DATABASE ${dbName}`);
  try {
    db.exec(`
      CREATE TABLE ${dbName}.items (
        grp String,
        seq UInt32,
        flag Bool,
        flag2 Bool,
        price Float64,
        i32 Int32,
        u32 UInt32,
        i64 Int64,
        u64 UInt64,
        dec Decimal(18, 4),
        ts DateTime('UTC'),
        d Date,
        tags Array(String),
        opt_tags Array(Nullable(String))
      ) ENGINE = Memory
    `);
    db.exec(`
      INSERT INTO ${dbName}.items VALUES
        ('A', 1, true,  false, 10.5, -5, 10, -100, 200, 12.2500, '2026-10-08 00:00:00', '2026-10-08', ['x', 'y'], ['x', NULL]),
        ('A', 2, false, true,  20.0, 12, 30,   50,  90, 25.5000, '2026-10-09 00:00:00', '2026-10-09', ['z'],      ['z']),
        ('B', 1, false, false,  5.0,  3,  4,   10,  20,  1.1250, '2026-09-20 00:00:00', '2026-09-20', [],         [])
    `);

    const snap = pull(db, [dbName], {
      pulledAt: "2026-12-24T00:00:00Z",
      stats: false,
      annotations: [
        { database: dbName, table: "items", roles: { entityKeys: ["grp"], eventTime: "ts", tieBreakSeq: "seq" } },
      ],
    });
    const conn = buildConnection(snap, defaultCapabilities({ codec: "row_binary" }), db.transport(), { now: () => fixedNow });
    try {
      const items = (conn.db as any)[dbName].items;
      const itemsLocal = toLocal(await items.collect(), { now: fixedNow });

      // 1. Ranked windows: ntile/nthValue fail E-ORDER without tieBreakSeq, succeed with total order & record ledger; percentRank/cumeDist accept partial order.
      assert.throws(
        () => items.select((r: any) => ({ grp: r.grp, q: ntile(2, { orderBy: "ts" }).over({ by: "grp" }) })).sql(),
        (err: unknown) => err instanceof ChdfError && err.code === "E-ORDER",
      );
      assert.throws(
        () => items.select((r: any) => ({ grp: r.grp, v: nthValue(r.price, 1, { orderBy: "ts" }).over({ by: "grp" }) })).sql(),
        (err: unknown) => err instanceof ChdfError && err.code === "E-ORDER",
      );
      const rankedQ = items
        .select((r: any) => ({
          grp: r.grp,
          seq: r.seq,
          q: ntile(2, { orderBy: ["ts", "seq"] }).over({ by: "grp" }),
          nv: nthValue(r.price, 2, { orderBy: ["ts", "seq"] }).over({ by: "grp" }),
          pr: percentRank({ orderBy: "ts" }).over({ by: "grp" }),
          cd: cumeDist({ orderBy: "ts" }).over({ by: "grp" }),
        }))
        .sortBy("grp", "seq");
      assert.equal(rankedQ.ledger().entries.length, 1);
      assert.equal(rankedQ.ledger().entries[0].source, "role");
      assert.match(rankedQ.ledger().entries[0].what, /tieBreakSeq/);
      const rankedTable = await rankedQ.collect();
      assert.equal(rankedTable.meta.schemaDrift, undefined, "ranked windows zero schemaDrift");
      assert.deepEqual(rankedTable.toObjects(), [
        { grp: "A", seq: 1, q: 1n, nv: 20, pr: 0, cd: 0.5 },
        { grp: "A", seq: 2, q: 2n, nv: 20, pr: 1, cd: 1 },
        { grp: "B", seq: 1, q: 1n, nv: null, pr: 0, cd: 1 },
      ]);

      // 2. Typed param(name, type), ago(), agoDate(), now(), constant trees, and agg-grain when() (keyed AND keyless)
      const qAggKeyed = items
        .groupBy("grp")
        .agg((r: any) => ({
          aggMulParam: r.price.sum().mul(param("rate", t.Float64)),
          paramMulAgg: param("rate", t.Float64).mul(r.price.sum()),
          constTreeAgg: param("rate", t.Float64).add(1).mul(r.price.sum()),
          maxTsGtAgo: r.ts.max().gt(ago("7d")),
          agoLtMaxTs: ago("7d").lt(r.ts.max()),
          maxDGtAgoDate: r.d.max().gt(agoDate("7d")),
          agoDateLtMaxD: agoDate("7d").lt(r.d.max()),
          maxTsLtNow: r.ts.max().lt(now()),
          nowGtMaxTs: now().gt(r.ts.max()),
          cappedSum: when([[r.price.sum().gt(param("min", t.Float64)), r.price.sum()]], param("fallback", t.Float64)),
          nullAggBranch: when([[r.price.sum().gt(param("min", t.Float64)), null]], r.price.sum()),
        }))
        .bind({ rate: 2, min: 10, fallback: -1 })
        .sortBy("grp");

      const keyedRes = await qAggKeyed.collect();
      assert.equal(keyedRes.meta.schemaDrift, undefined, "keyed agg consts zero schemaDrift");
      assert.deepEqual(keyedRes.toObjects(), [
        { grp: "A", aggMulParam: 61, paramMulAgg: 61, constTreeAgg: 91.5, maxTsGtAgo: true, agoLtMaxTs: true, maxDGtAgoDate: true, agoDateLtMaxD: true, maxTsLtNow: true, nowGtMaxTs: true, cappedSum: 30.5, nullAggBranch: null },
        { grp: "B", aggMulParam: 10, paramMulAgg: 10, constTreeAgg: 15, maxTsGtAgo: false, agoLtMaxTs: false, maxDGtAgoDate: false, agoDateLtMaxD: false, maxTsLtNow: true, nowGtMaxTs: true, cappedSum: -1, nullAggBranch: 5 },
      ]);

      const qAggKeyless = items
        .agg((r: any) => ({
          totalScaled: param("rate", t.Float64).mul(r.price.sum()),
          recent: r.ts.max().gt(ago("7d")),
          beforeNow: now().gt(r.ts.max()),
          capped: when([[r.price.sum().gt(param("min", t.Float64)), r.price.sum()]], param("fallback", t.Float64)),
        }))
        .bind({ rate: 2, min: 10, fallback: 0 });
      const keylessRes = await qAggKeyless.collect();
      assert.equal(keylessRes.meta.schemaDrift, undefined, "keyless agg consts zero schemaDrift");
      assert.deepEqual(keylessRes.toObjects(), [
        { totalScaled: 71, recent: true, beforeNow: true, capped: 35.5 },
      ]);

      // 3. when() runtime fixes on typed schema: Array literals, null branches (Float64, String, Bool, formula), untyped param(), lossless numeric widening
      const qWhen = items
        .select((r: any) => ({
          grp: r.grp,
          seq: r.seq,
          arrColEmpty: when([[r.flag, r.tags]], []),
          arrLit: when(r.flag, ["a", "b"], ["c"]),
          arrLitNullElem: when(r.flag, [null, "a"], ["b"]),
          arrOptCol: when(r.flag, r.opt_tags, [null, "k"]),
          nullFloat: when([[r.flag, null]], r.price),
          nullFloat3: when(r.flag, null, r.price),
          nullStr: when(r.flag, null, "fallback"),
          nullBool: when(r.flag, null, r.flag2),
          nullFormulaIf: expr`if(flag, null, price)`,
          nullFormulaWhen: expr`when(flag, null, price)`,
          paramThen: when(r.flag, param("p_then"), r.price),
          paramElse: when(r.flag, r.price, param("p_else")),
          widenI32I64: when(r.flag, r.i32, r.i64),
          widenI32U32: when(r.flag, r.i32, r.u32),
          widenI32F64: when(r.flag, r.i32, r.price),
          widenI64U64: when(r.flag, r.i64, r.u64),
          widenDecI32: when(r.flag, r.dec, r.i32),
        }))
        .bind({ p_then: 99.5, p_else: -1.5 })
        .sortBy("grp", "seq");

      const whenRes = await qWhen.collect();
      assert.equal(whenRes.meta.schemaDrift, undefined, "when() fixes zero schemaDrift");
      assert.equal(stripLowCardinality(whenRes.columns.find((c: any) => c.name === "nullStr")!.typeText), "Nullable(String)");
      assert.equal(whenRes.columns.find((c: any) => c.name === "nullBool")!.typeText, "Nullable(Bool)");
      assert.equal(whenRes.columns.find((c: any) => c.name === "widenI32I64")!.typeText, "Int64");
      assert.equal(whenRes.columns.find((c: any) => c.name === "widenI32U32")!.typeText, "Int64");
      assert.equal(whenRes.columns.find((c: any) => c.name === "widenI32F64")!.typeText, "Float64");
      assert.equal(whenRes.columns.find((c: any) => c.name === "widenI64U64")!.typeText, "Int128");
      assert.equal(whenRes.columns.find((c: any) => c.name === "widenDecI32")!.typeText, "Decimal(18, 4)");

      const rows = whenRes.toObjects().map((row: any) => ({
        ...row,
        widenDecI32: row.widenDecI32.toString(),
      }));
      assert.deepEqual(rows, [
        {
          grp: "A", seq: 1,
          arrColEmpty: ["x", "y"], arrLit: ["a", "b"], arrLitNullElem: [null, "a"], arrOptCol: ["x", null],
          nullFloat: null, nullFloat3: null, nullStr: null, nullBool: null, nullFormulaIf: null, nullFormulaWhen: null,
          paramThen: 99.5, paramElse: 10.5,
          widenI32I64: -5n, widenI32U32: -5n, widenI32F64: -5, widenI64U64: -100n, widenDecI32: "12.2500",
        },
        {
          grp: "A", seq: 2,
          arrColEmpty: [], arrLit: ["c"], arrLitNullElem: ["b"], arrOptCol: [null, "k"],
          nullFloat: 20, nullFloat3: 20, nullStr: "fallback", nullBool: true, nullFormulaIf: 20, nullFormulaWhen: 20,
          paramThen: 20, paramElse: -1.5,
          widenI32I64: 50n, widenI32U32: 30n, widenI32F64: 20, widenI64U64: 90n, widenDecI32: "12.0000",
        },
        {
          grp: "B", seq: 1,
          arrColEmpty: [], arrLit: ["c"], arrLitNullElem: ["b"], arrOptCol: [null, "k"],
          nullFloat: 5, nullFloat3: 5, nullStr: "fallback", nullBool: false, nullFormulaIf: 5, nullFormulaWhen: 5,
          paramThen: 5, paramElse: -1.5,
          widenI32I64: 10n, widenI32U32: 4n, widenI32F64: 5, widenI64U64: 20n, widenDecI32: "3.0000",
        },
      ]);

      // 3b. when() with ANY / dynamic columns reconciled against typed branches
      const dynItems = items.untyped();
      const qDynWhen = dynItems
        .select((r: any) => ({
          grp: r.grp,
          seq: r.seq,
          anyFirst: when(r.flag, r.price, lit(0, t.Float64)),
          anySecond: when(r.flag, lit(0, t.Float64), r.price),
        }))
        .sortBy("grp", "seq");
      const dynRes = await qDynWhen.collect();
      assert.equal(dynRes.meta.schemaDrift, undefined, "dynamic ANY when() zero schemaDrift");
      assert.deepEqual(dynRes.toObjects(), [
        { grp: "A", seq: 1, anyFirst: 10.5, anySecond: 0 },
        { grp: "A", seq: 2, anyFirst: 0, anySecond: 20 },
        { grp: "B", seq: 1, anyFirst: 0, anySecond: 5 },
      ]);

      // Verify toLocal() parity on the parameter-free subset of ago/agoDate/now + when()
      const qParityAgg = (f: any) =>
        f
          .groupBy("grp")
          .agg((r: any) => ({
            maxTsGtAgo: r.ts.max().gt(ago("7d")),
            maxDGtAgoDate: r.d.max().gt(agoDate("7d")),
            maxTsLtNow: r.ts.max().lt(now()),
          }))
          .sortBy("grp");
      assert.deepEqual(
        (await qParityAgg(items).collect()).toObjects(),
        qParityAgg(itemsLocal).collect().toObjects(),
        "ago/agoDate/now agg matches toLocal()",
      );

      // Verify JIT invariance (min_count_to_compile_expression=0) across keyed agg and when() queries
      const jitSettings = { min_count_to_compile_expression: 0 };
      const jitKeyed = await qAggKeyed.collect({ settings: jitSettings });
      const jitWhen = await qWhen.collect({ settings: jitSettings });
      const jitDyn = await qDynWhen.collect({ settings: jitSettings });
      assert.equal(jitKeyed.meta.schemaDrift, undefined, "keyed agg JIT zero schemaDrift");
      assert.equal(jitWhen.meta.schemaDrift, undefined, "when() JIT zero schemaDrift");
      assert.equal(jitDyn.meta.schemaDrift, undefined, "dynamic ANY when() JIT zero schemaDrift");
      assert.deepEqual(jitKeyed.toObjects(), keyedRes.toObjects(), "keyed agg JIT parity");
      assert.deepEqual(
        jitWhen.toObjects().map((row: any) => ({ ...row, widenDecI32: row.widenDecI32.toString() })),
        rows,
        "when() JIT parity",
      );
      assert.deepEqual(jitDyn.toObjects(), dynRes.toObjects(), "dynamic ANY when() JIT parity");
    } finally {
      await conn.disconnect();
    }
  } finally {
    db.exec(`DROP DATABASE IF EXISTS ${dbName}`);
  }
});

test("L8, L9, L10, S8, S9, S15 [fixture]: (#613) live ClickHouse verification of tableRef({ roles }).final()/insertInto(), pivot Date & dictGet, mapped join select right keys, arrayCol filter map, and schemaless inRange(Date)", async () => {
  const dbName = "issue_613_live";
  db.exec(`DROP DATABASE IF EXISTS ${dbName}`);
  db.exec(`CREATE DATABASE ${dbName}`);
  try {
    // 1. ReplacingMergeTree for tableRef({ roles }).final() and insertInto(tableRef({ roles }))
    db.exec(`CREATE TABLE ${dbName}.rmt (id UInt32, ver UInt32, ts DateTime('UTC'), v Int32) ENGINE = ReplacingMergeTree(ver) ORDER BY id`);
    db.exec(`INSERT INTO ${dbName}.rmt VALUES (1, 1, '2025-01-01 00:00:00', 10), (2, 1, '2025-01-01 01:00:00', 20)`);
    db.exec(`INSERT INTO ${dbName}.rmt VALUES (1, 2, '2025-01-01 02:00:00', 99)`);
    db.exec(`CREATE TABLE ${dbName}.rmt_dst (id UInt32, ver UInt32, ts DateTime('UTC'), v Int32) ENGINE = MergeTree ORDER BY id`);

    // 2. Pivot table + dictionary for Date/Date32/DateTime pivot and dictGet inside pivot agg
    db.exec(`CREATE TABLE ${dbName}.piv (grp String, d Date, d32 Date32, ts DateTime('UTC'), k UInt32, v Int32, fb String) ENGINE = MergeTree ORDER BY (grp, d, k)`);
    db.exec(`INSERT INTO ${dbName}.piv VALUES
      ('a', '2025-01-01', '1950-06-15', '2025-01-01 12:00:00', 1, 10, 'f1'),
      ('a', '2025-01-02', '2025-01-01', '2025-01-01 13:00:00', 2, 20, 'f2'),
      ('b', '2025-01-01', '1950-06-15', '2025-01-01 12:00:00', 2, 30, 'f3'),
      ('b', '2025-01-02', '2025-01-01', '2025-01-01 13:00:00', 9, 40, 'f4')`);
    db.exec(`CREATE TABLE ${dbName}.dict_src (k UInt32, label String) ENGINE = MergeTree ORDER BY k`);
    db.exec(`INSERT INTO ${dbName}.dict_src VALUES (1, 'one'), (2, 'two')`);
    db.exec(`CREATE DICTIONARY ${dbName}.lbl_dict (k UInt32, label String) PRIMARY KEY k SOURCE(CLICKHOUSE(DB '${dbName}' TABLE 'dict_src')) LIFETIME(0) LAYOUT(FLAT())`);

    // 3. Join tables for mapped-key and same-named select right keys
    db.exec(`CREATE TABLE ${dbName}.orders (order_id UInt32, user_id UInt32, ts DateTime('UTC')) ENGINE = MergeTree ORDER BY order_id`);
    db.exec(`INSERT INTO ${dbName}.orders VALUES (1, 10, '2025-01-01 12:00:00'), (2, 20, '2025-01-01 13:00:00'), (3, 99, '2025-01-01 14:00:00')`);
    db.exec(`CREATE TABLE ${dbName}.users (id UInt32, name String, r_ts DateTime('UTC'), seq UInt64) ENGINE = MergeTree ORDER BY id`);
    db.exec(`INSERT INTO ${dbName}.users VALUES (10, 'Alice', '2025-01-01 11:00:00', 1), (20, 'Bob', '2025-01-01 12:00:00', 2), (30, 'Carol', '2025-01-01 12:30:00', 3)`);
    db.exec(`CREATE TABLE ${dbName}.same_l (id UInt32, x Int32) ENGINE = MergeTree ORDER BY id`);
    db.exec(`INSERT INTO ${dbName}.same_l VALUES (10, 100), (99, 200)`);

    // 4. Array filter table (including LowCardinality and Nullable element arrays)
    db.exec(`CREATE TABLE ${dbName}.arrs (id UInt32, tags Array(String), lc_tags Array(LowCardinality(String)), ntags Array(Nullable(String))) ENGINE = MergeTree ORDER BY id`);
    db.exec(`INSERT INTO ${dbName}.arrs VALUES
      (1, ['a', 'b'], ['a', 'b'], ['a', NULL]),
      (2, ['c'], ['c'], ['c']),
      (3, [], [], []),
      (4, ['b', 'a'], ['b', 'a'], ['a', 'b'])`);

    // 5. Schemaless Date & Date32 table for inRange("YYYY-MM-DD", "YYYY-MM-DD")
    db.exec(`CREATE TABLE ${dbName}.dates (id UInt32, d Date, d32 Date32) ENGINE = MergeTree ORDER BY id`);
    db.exec(`INSERT INTO ${dbName}.dates VALUES
      (1, '2024-12-31', '1949-12-31'),
      (2, '2025-01-01', '1950-01-01'),
      (3, '2025-01-15', '1955-06-15'),
      (4, '2025-02-01', '1960-01-01')`);

    const rmtSchema = { id: t.UInt32, ver: t.UInt32, ts: t.DateTime("UTC"), v: t.Int32 };
    const rmtRoled = tableRef(`${dbName}.rmt`, rmtSchema, { roles: { eventTime: "ts" } });
    const rmtDstRoled = tableRef(`${dbName}.rmt_dst`, rmtSchema, { roles: { eventTime: "ts" } });
    const pivRef = tableRef(`${dbName}.piv`, {
      grp: t.String, d: t.Date, d32: t.Date32, ts: t.DateTime("UTC"), k: t.UInt32, v: t.Int32, fb: t.String,
    });
    const ordRef = tableRef(`${dbName}.orders`, { order_id: t.UInt32, user_id: t.UInt32, ts: t.DateTime("UTC") });
    const usrRef = tableRef(`${dbName}.users`, { id: t.UInt32, name: t.String, r_ts: t.DateTime("UTC"), seq: t.UInt64 });
    const sameRef = tableRef(`${dbName}.same_l`, { id: t.UInt32, x: t.Int32 });
    const arrRef = tableRef(`${dbName}.arrs`, {
      id: t.UInt32, tags: t.Array(t.String), lc_tags: t.Array(t.String), ntags: t.Array(t.Nullable(t.String)),
    });
    const dynDates = tableRef(`${dbName}.dates`);

    // 1a. tableRef({ roles }).final() deduplicates ReplacingMergeTree cleanly
    assert.deepEqual(db.run(rmtRoled.final().select("id", "v").sortBy("id")), [
      { id: "1", v: "99" },
      { id: "2", v: "20" },
    ]);
    // 1b. insertInto(tableRef({ roles })) compiles & executes cleanly on ClickHouse
    const ins = rmtRoled.final().insertInto(rmtDstRoled);
    db.query(ins.sql, wireParams(ins));
    assert.deepEqual(db.run(rmtDstRoled.select("id", "v").sortBy("id")), [
      { id: "1", v: "99" },
      { id: "2", v: "20" },
    ]);

    // 2. pivot() Date / Date32 / DateTime
    assert.deepEqual(
      db.run(pivRef.pivot({ by: "grp", on: "d", values: [new Date("2025-01-01T00:00:00Z"), new Date("2025-01-02T00:00:00Z")], agg: (r) => r.v.sum() }).sortBy("grp")),
      [
        { grp: "a", "2025-01-01": "10", "2025-01-02": "20" },
        { grp: "b", "2025-01-01": "30", "2025-01-02": "40" },
      ],
    );
    assert.deepEqual(
      db.run(pivRef.pivot({ by: "grp", on: "d32", values: [new Date("1950-06-15T00:00:00Z"), new Date("2025-01-01T00:00:00Z")], agg: (r) => r.v.sum() }).sortBy("grp")),
      [
        { grp: "a", "1950-06-15": "10", "2025-01-01": "20" },
        { grp: "b", "1950-06-15": "30", "2025-01-01": "40" },
      ],
    );

    // 3. Mapped-key & same-named join({ select }) under join_use_nulls = 0 and 1
    for (const jun of both) {
      const settings = { join_use_nulls: jun };
      assert.deepEqual(
        db.run(ordRef.leftJoin(usrRef, { on: { user_id: "id" }, select: ["id", "name"] }).select("order_id", "user_id", "id", "name").sortBy("order_id"), settings),
        [
          { order_id: "1", user_id: "10", id: "10", name: "Alice" },
          { order_id: "2", user_id: "20", id: "20", name: "Bob" },
          { order_id: "3", user_id: "99", id: null, name: null },
        ],
        `mapped leftJoin join_use_nulls=${jun}`,
      );
      assert.deepEqual(
        db.run(ordRef.fullJoin(usrRef, { on: { user_id: "id" }, select: ["id", "name"] }).select("order_id", "user_id", "id", "name").sortBy("user_id", "order_id"), settings),
        [
          { order_id: "1", user_id: "10", id: "10", name: "Alice" },
          { order_id: "2", user_id: "20", id: "20", name: "Bob" },
          { order_id: null, user_id: "30", id: "30", name: "Carol" },
          { order_id: "3", user_id: "99", id: null, name: null },
        ],
        `mapped fullJoin join_use_nulls=${jun}`,
      );
      assert.deepEqual(
        db.run(sameRef.leftJoin(usrRef, { on: "id", select: ["id", "name"] }).sortBy("id"), settings),
        [
          { id: "10", x: "100", id_right: "10", name: "Alice" },
          { id: "99", x: "200", id_right: null, name: null },
        ],
        `same-named leftJoin join_use_nulls=${jun}`,
      );
      assert.deepEqual(
        db.run(ordRef.asofJoin(usrRef, { on: { user_id: "id" }, time: ["ts", "r_ts"], tieBreak: "seq", select: ["id", "name"] }).select("order_id", "id", "name").sortBy("order_id"), settings),
        [
          { order_id: "1", id: "10", name: "Alice" },
          { order_id: "2", id: "20", name: "Bob" },
          { order_id: "3", id: null, name: null },
        ],
        `mapped asofJoin join_use_nulls=${jun}`,
      );
    }

    // 4. filter({ arrayCol: [...] }) on Array(String), Array(LowCardinality(String)), Array(Nullable(String))
    assert.deepEqual(db.run(arrRef.filter({ tags: ["a", "b"] }).select("id").sortBy("id")), [{ id: "1" }]);
    assert.deepEqual(db.run(arrRef.filter({ tags: [] }).select("id").sortBy("id")), [{ id: "3" }]);
    assert.deepEqual(db.run(arrRef.filter({ tags: [["a", "b"], ["c"]] }).select("id").sortBy("id")), [{ id: "1" }, { id: "2" }]);
    assert.deepEqual(db.run(arrRef.filter({ lc_tags: ["a", "b"] }).select("id").sortBy("id")), [{ id: "1" }]);
    assert.deepEqual(db.run(arrRef.filter({ ntags: ["a", null] }).select("id").sortBy("id")), [{ id: "1" }]);

    // 5. Schemaless inRange("YYYY-MM-DD", "YYYY-MM-DD") against both Date and Date32 columns
    assert.deepEqual(
      db.run(dynDates.filter(dynDates.col("d").inRange("2025-01-01", "2025-02-01")).select("id").sortBy("id")),
      [{ id: "2" }, { id: "3" }],
    );
    assert.deepEqual(
      db.run(dynDates.filter(dynDates.col("d32").inRange("1950-01-01", "1960-01-01")).select("id").sortBy("id")),
      [{ id: "2" }, { id: "3" }],
    );

    // 2b. dictGet inside pivot() agg (both key agg and default agg restricted per pivot bucket) + zero schemaDrift check
    const conn = await connect({ url: "http://127.0.0.1:8123", transport: db.transport(), databases: [dbName] });
    try {
      const pivLive = (conn.db as any)[dbName].piv;
      const dictPiv = await pivLive
        .pivot({
          by: "grp",
          on: "d",
          values: [new Date("2025-01-01T00:00:00Z"), new Date("2025-01-02T00:00:00Z")],
          agg: (r: any) => dictGet(`${dbName}.lbl_dict`, "label", r.k.argMax(r.ts).fillNull(0), { default: r.fb.any().fillNull("none") }),
        })
        .sortBy("grp")
        .collect();
      assert.equal(dictPiv.meta.schemaDrift, undefined);
      assert.deepEqual(dictPiv.toObjects(), [
        { grp: "a", "2025-01-01": "one", "2025-01-02": "two" },
        { grp: "b", "2025-01-01": "two", "2025-01-02": "f4" },
      ]);
      const mRes = await conn.attach(ordRef).leftJoin(usrRef, { on: { user_id: "id" }, select: ["id", "name"] }).sortBy("order_id").collect();
      assert.equal(mRes.meta.schemaDrift, undefined);
      const aRes = await conn.attach(arrRef).filter({ tags: ["a", "b"] }).collect();
      assert.equal(aRes.meta.schemaDrift, undefined);
    } finally {
      await conn.disconnect();
    }
  } finally {
    db.exec(`DROP DATABASE IF EXISTS ${dbName}`);
  }
});

test("L5, L8, L9, L10, S1, S23, S25 [fixture]: live ClickHouse & toLocal() parity for scalar({ strict }), shift/lag/lead WindowSpec + { default } + untyped param() + lossless numeric widening (#629, decision 0219)", async () => {
  const dbName = `chdf_t629_${process.pid}`;
  db.exec(`DROP DATABASE IF EXISTS ${dbName}`);
  db.exec(`CREATE DATABASE ${dbName}`);
  try {
    db.exec(`
      CREATE TABLE ${dbName}.panel (
        grp String,
        seq Int32,
        i32 Int32,
        opt_i32 Nullable(Int32),
        i64 Int64,
        u64 UInt64,
        f64 Float64,
        opt_f64 Nullable(Float64),
        dec Decimal(18, 2),
        lc LowCardinality(String),
        opt_lc LowCardinality(Nullable(String))
      ) ENGINE = Memory
    `);
    db.exec(`
      INSERT INTO ${dbName}.panel VALUES
        ('a', 1, 10,  100,  1000, 5, 1.5, 10.5, 10.25, 'x', 'nx'),
        ('a', 2, 20,  NULL, 2000, 6, 2.5, NULL, 20.50, 'y', NULL),
        ('a', 3, 30,  300,  3000, 7, 3.5, 30.5, 30.75, 'z', 'nz'),
        ('b', 1, 40,  400,  4000, 8, 4.5, 40.5, 40.00, 'w', 'nw')
    `);

    const panelRef = tableRef(dbName, "panel", {
      grp: t.String,
      seq: t.Int32,
      i32: t.Int32,
      opt_i32: t.Nullable(t.Int32),
      i64: t.Int64,
      u64: t.UInt64,
      f64: t.Float64,
      opt_f64: t.Nullable(t.Float64),
      dec: t.Decimal(18, 2),
      lc: t.LowCardinality(t.String),
      opt_lc: t.LowCardinality(t.Nullable(t.String)),
    }).expect(law.unique("grp", "seq"), { assume: true });

    const w = window({ by: "grp", orderBy: "seq" });
    const q = panelRef
      .assign((r) => ({
        lag_3arg: r.i32.lag(1, w, { default: -1 }),
        lead_win_opt: r.i32.lead(1, { window: w, default: 999 }),
        lag_param: r.i32.lag(1, w, { default: param("p_i32") }),
        lag_opt_param: r.opt_i32.lag(1, w, { default: param("p_opt") }),
        lead_lc_param: r.lc.lead(1, w, { default: param("p_lc") }),
        lag_opt_lc_param: r.opt_lc.lag(1, w, { default: param("p_lc") }),
        widen_i32_i64: r.i32.lag(1, w, { default: r.i64 }),
        widen_i32_f64: r.i32.shift(1, w, { default: r.f64 }),
        widen_f64_i32: r.f64.lead(1, w, { default: r.i32 }),
        widen_opt_i32_i64: r.opt_i32.lag(1, w, { default: r.i64 }),
        widen_i32_opt_f64: r.i32.lag(1, w, { default: r.opt_f64 }),
        widen_dec_i32: r.dec.lag(1, w, { default: r.i32 }),
        widen_i64_u64: r.i64.lag(1, w, { default: r.u64 }),
        formula_3arg: expr`lag(i32, 1, ${w}, ${{ default: param("p_i32") }})`,
        formula_win_opt: expr`lead(i32, 1, ${{ window: w, default: 999 }})`,
      }))
      .bind({ p_i32: -7, p_opt: -99, p_lc: "END" })
      .sortBy("grp", "seq");

    const conn = await connect({ url: "http://127.0.0.1:8123", transport: db.transport(), databases: [dbName] });
    try {
      const livePanel = conn.attach(panelRef);
      const liveQ = conn.attach(q);
      const remoteTbl = await liveQ.collect();
      assert.equal(remoteTbl.meta.schemaDrift, undefined);

      // Verify exact values returned by ClickHouse
      assert.deepEqual(remoteTbl.col("lag_3arg").toArray(), [-1, 10, 20, -1]);
      assert.deepEqual(remoteTbl.col("lead_win_opt").toArray(), [20, 30, 999, 999]);
      assert.deepEqual(remoteTbl.col("lag_param").toArray(), [-7, 10, 20, -7]);
      assert.deepEqual(remoteTbl.col("lag_opt_param").toArray(), [-99, 100, null, -99]);
      assert.deepEqual(remoteTbl.col("lead_lc_param").toArray(), ["y", "z", "END", "END"]);
      assert.deepEqual(remoteTbl.col("lag_opt_lc_param").toArray(), ["END", "nx", null, "END"]);
      assert.deepEqual(remoteTbl.col("widen_i32_i64").toArray(), [1000n, 10n, 20n, 4000n]);
      assert.deepEqual(remoteTbl.col("widen_i32_f64").toArray(), [1.5, 10, 20, 4.5]);
      assert.deepEqual(remoteTbl.col("widen_f64_i32").toArray(), [2.5, 3.5, 30, 40]);
      assert.deepEqual(remoteTbl.col("widen_opt_i32_i64").toArray(), [1000n, 100n, null, 4000n]);
      assert.deepEqual(remoteTbl.col("widen_i32_opt_f64").toArray(), [10.5, 10, 20, 40.5]);
      assert.deepEqual(remoteTbl.col("widen_dec_i32").toArray().map(String), ["10.00", "10.25", "20.50", "40.00"]);
      assert.deepEqual(remoteTbl.col("widen_i64_u64").toArray(), [5n, 1000n, 2000n, 8n]);
      assert.deepEqual(remoteTbl.col("formula_3arg").toArray(), [-7, 10, 20, -7]);
      assert.deepEqual(remoteTbl.col("formula_win_opt").toArray(), [20, 30, 999, 999]);

      // Verify ClickHouse result column types (stripping LowCardinality on 26.12 multiIf strings)
      const colTypes = Object.fromEntries(remoteTbl.columns.map((c) => [c.name, stripLowCardinality(c.typeText)]));
      assert.equal(colTypes["lag_param"], "Int32");
      assert.equal(colTypes["lag_opt_param"], "Nullable(Int32)");
      assert.equal(colTypes["lead_lc_param"], "String");
      assert.equal(colTypes["lag_opt_lc_param"], "Nullable(String)");
      assert.equal(colTypes["widen_i32_i64"], "Int64");
      assert.equal(colTypes["widen_i32_f64"], "Float64");
      assert.equal(colTypes["widen_f64_i32"], "Float64");
      assert.equal(colTypes["widen_opt_i32_i64"], "Nullable(Int64)");
      assert.equal(colTypes["widen_i32_opt_f64"], "Nullable(Float64)");
      assert.equal(colTypes["widen_dec_i32"], "Decimal(18, 2)");
      assert.equal(colTypes["widen_i64_u64"], "Int128");

      // Verify Frame.scalar({ strict: true }) without undefined against live ClickHouse
      const totalRows = await livePanel.agg(() => ({ n: count() })).scalar({ strict: true });
      assert.equal(totalRows, 4n);
      const singleVal = await livePanel.filter({ grp: "b" }).select("i32").scalar({ strict: true });
      assert.equal(singleVal, 40);
      await assert.rejects(
        () => livePanel.filter({ grp: "missing" }).select("i32").scalar({ strict: true }),
        (e: unknown) => e instanceof ChdfError && e.code === "E-LAW",
      );
      await assert.rejects(
        () => livePanel.filter({ grp: "a" }).select("i32").scalar({ strict: true }),
        (e: unknown) => e instanceof ChdfError && e.code === "E-LAW",
      );

      // Verify 100% parity with direct toLocal(rows, schema) + LocalFrame.scalar({ strict: true })
      const localPanel = toLocal(
        [
          { grp: "a", seq: 1, i32: 10, opt_i32: 100 as number | null, i64: 1000n, u64: 5n, f64: 1.5, opt_f64: 10.5 as number | null, dec: "10.25", lc: "x", opt_lc: "nx" as string | null },
          { grp: "a", seq: 2, i32: 20, opt_i32: null as number | null, i64: 2000n, u64: 6n, f64: 2.5, opt_f64: null as number | null, dec: "20.50", lc: "y", opt_lc: null as string | null },
          { grp: "a", seq: 3, i32: 30, opt_i32: 300 as number | null, i64: 3000n, u64: 7n, f64: 3.5, opt_f64: 30.5 as number | null, dec: "30.75", lc: "z", opt_lc: "nz" as string | null },
          { grp: "b", seq: 1, i32: 40, opt_i32: 400 as number | null, i64: 4000n, u64: 8n, f64: 4.5, opt_f64: 40.5 as number | null, dec: "40.00", lc: "w", opt_lc: "nw" as string | null },
        ],
        {
          grp: t.String,
          seq: t.Int32,
          i32: t.Int32,
          opt_i32: t.Nullable(t.Int32),
          i64: t.Int64,
          u64: t.UInt64,
          f64: t.Float64,
          opt_f64: t.Nullable(t.Float64),
          dec: t.Decimal(18, 2),
          lc: t.LowCardinality(t.String),
          opt_lc: t.LowCardinality(t.Nullable(t.String)),
        },
      ).expect(law.unique("grp", "seq"), { check: true });
      assert.equal(localPanel.agg(() => ({ n: count() })).scalar({ strict: true }), totalRows);
      assert.equal(localPanel.filter({ grp: "b" }).select("i32").scalar({ strict: true }), singleVal);

      const localTbl = localPanel
        .assign((r) => ({
          lag_3arg: r.i32.lag(1, w, { default: -1 }),
          lead_win_opt: r.i32.lead(1, { window: w, default: 999 }),
          lag_param: r.i32.lag(1, w, { default: param("p_i32") }),
          lag_opt_param: r.opt_i32.lag(1, w, { default: param("p_opt") }),
          lead_lc_param: r.lc.lead(1, w, { default: param("p_lc") }),
          lag_opt_lc_param: r.opt_lc.lag(1, w, { default: param("p_lc") }),
          widen_i32_i64: r.i32.lag(1, w, { default: r.i64 }),
          widen_i32_f64: r.i32.shift(1, w, { default: r.f64 }),
          widen_f64_i32: r.f64.lead(1, w, { default: r.i32 }),
          widen_opt_i32_i64: r.opt_i32.lag(1, w, { default: r.i64 }),
          widen_i32_opt_f64: r.i32.lag(1, w, { default: r.opt_f64 }),
          widen_dec_i32: r.dec.lag(1, w, { default: r.i32 }),
          widen_i64_u64: r.i64.lag(1, w, { default: r.u64 }),
          formula_3arg: expr`lag(i32, 1, ${w}, ${{ default: param("p_i32") }})`,
          formula_win_opt: expr`lead(i32, 1, ${{ window: w, default: 999 }})`,
        }))
        .bind({ p_i32: -7, p_opt: -99, p_lc: "END" })
        .sortBy("grp", "seq")
        .collect();

      for (const colName of [
        "lag_3arg", "lead_win_opt", "lag_param", "lag_opt_param", "lead_lc_param", "lag_opt_lc_param",
        "widen_i32_i64", "widen_i32_f64", "widen_f64_i32", "widen_opt_i32_i64", "widen_i32_opt_f64",
        "widen_dec_i32", "widen_i64_u64", "formula_3arg", "formula_win_opt",
      ] as const) {
        const rv = remoteTbl.col(colName).toArray().map((v) => (v === null ? null : String(v)));
        const lv = localTbl.col(colName).toArray().map((v) => (v === null ? null : String(v)));
        assert.deepEqual(lv, rv, `ClickHouse vs toLocal() parity mismatch on ${colName}`);
      }
    } finally {
      await conn.disconnect();
    }
  } finally {
    db.exec(`DROP DATABASE IF EXISTS ${dbName}`);
  }
});

test("L4, L5, L8/wire, L9 [fixture]: native JSON & nested Array/Map/Tuple JSON, Frame.describe(), and nested Array(Array(T)) params hold L4 Arrow/RowBinary parity and JIT invariance (#652)", async () => {
  const dbName = `chdf_w1a_652_${Date.now().toString(36)}`;
  db.exec(`DROP DATABASE IF EXISTS ${dbName}`);
  db.exec(`CREATE DATABASE ${dbName}`);
  try {
    db.exec(`CREATE TABLE ${dbName}.semi (
      id UInt32,
      doc JSON,
      docs Array(JSON),
      mp Map(String, JSON),
      tup Tuple(Int32, JSON),
      ntup Tuple(k Int32, v JSON),
      pt Point,
      pts Array(Point),
      vr Variant(String, Int64),
      dy Dynamic
    ) ENGINE = Memory`);
    db.exec(`INSERT INTO ${dbName}.semi VALUES
      (1, '{"a":1,"b":"hi"}', ['{"x":1}', '{}'], map('k1', '{"m":10}'), (10, '{"t":1}'), (10, '{"t":1}'), (1.5, 2.5), [(1.5, 2.5)], CAST('hello', 'Variant(String, Int64)'), CAST('dyn1', 'Dynamic')),
      (2, '{"a":1,"b":"hi"}', [], map(), (20, '{"t":2}'), (20, '{"t":2}'), (3.0, 4.0), [], CAST(toInt64(99), 'Variant(String, Int64)'), CAST(toInt64(7), 'Dynamic')),
      (3, '{}', ['{"y":"café 😀"}'], map('k2', '{"m":20}'), (30, '{}'), (30, '{}'), (0.0, 0.0), [(0.0, 0.0)], CAST(NULL, 'Variant(String, Int64)'), CAST(NULL, 'Dynamic'))`);

    const conn = await connect({ url: "http://127.0.0.1:8123", transport: db.transport(), databases: [dbName] });
    try {
      const f = conn.db[dbName]!.semi!.sortBy("id");
      for (const settings of [undefined, { min_count_to_compile_expression: 0 }] as const) {
        const tag = settings ? "JIT" : "default";
        const arrowRes = await f.collect({ cache: false, ...(settings ? { settings } : {}) });
        assert.equal(arrowRes.meta.schemaDrift, undefined, `${tag} Arrow schemaDrift`);
        assert.equal(arrowRes.numRows, 3);
        assert.equal(arrowRes.col("doc").get(0), '{"a":1,"b":"hi"}');
        assert.equal(arrowRes.col("doc").get(2), "{}");
        assert.deepEqual(arrowRes.col("docs").get(0), ['{"x":1}', "{}"]);
        assert.deepEqual(arrowRes.col("docs").get(1), []);
        assert.deepEqual(arrowRes.col("docs").get(2), ['{"y":"café 😀"}']);
        assert.equal((arrowRes.col("mp").get(0) as Map<string, string>).get("k1"), '{"m":10}');
        assert.equal((arrowRes.col("mp").get(1) as Map<string, string>).size, 0);
        assert.deepEqual(arrowRes.col("tup").get(0), [10, '{"t":1}']);
        assert.deepEqual(arrowRes.col("ntup").get(0), [10, '{"t":1}']);
        assert.deepEqual(arrowRes.col("pt").get(0), [1.5, 2.5]);
        assert.equal(arrowRes.col("vr").get(0), "hello");
        assert.equal(arrowRes.col("vr").get(1), "99");
        assert.equal(arrowRes.col("dy").get(0), "dyn1");

        const rbRes = await f.head(10, { cache: false, ...(settings ? { settings } : {}) });
        assert.equal(rbRes.meta.schemaDrift, undefined, `${tag} RB schemaDrift`);
        assert.deepEqual(
          rbRes.columns.map((c) => [c.name, c.typeText]),
          arrowRes.columns.map((c) => [c.name, c.typeText]),
          `${tag} L4 schema parity`,
        );
        assert.deepEqual(rbRes.toObjects(), arrowRes.toObjects(), `${tag} L4 row parity`);
      }

      // Explicit Array(opaque("Point")) projects element-wise across ArrowStream & RowBinary.
      const ptsRef = tableRef(dbName, "semi", { id: t.UInt32, pts: t.Array(t.opaque("Point")) });
      const ptsArrow = await conn.attach(ptsRef).sortBy("id").collect({ cache: false });
      const ptsRb = await conn.attach(ptsRef).sortBy("id").head(10, { cache: false });
      assert.equal(ptsArrow.meta.schemaDrift, undefined);
      assert.deepEqual(ptsArrow.col("pts").get(0), ["(1.5,2.5)"]);
      assert.deepEqual(ptsRb.toObjects(), ptsArrow.toObjects());

      // Nullable(JSON) from argMaxOrNull preserves NULL and JSON values cleanly.
      const aggJson = await conn.db[dbName]!.semi!.agg((r) => ({
        hit: r.doc!.argMax(r.id!),
        miss: r.doc!.argMax(r.id!).where(r.id!.gt(999)),
      })).collect({ cache: false });
      assert.equal(aggJson.meta.schemaDrift, undefined);
      assert.equal(aggJson.col("hit").get(0), "{}");
      assert.equal(aggJson.col("miss").get(0), null);

      // Frame.describe() succeeds on JSON, Array(JSON), Map(String, JSON), Tuple, Point, and Variant.
      const prof = await f.describe({ cache: false });
      const docSum = prof.columns.find((c) => c.column === "doc");
      assert.equal(docSum?.typeText, "JSON");
      assert.equal(docSum?.distinct.count, 2n);
      assert.equal(docSum?.top[0]?.value, '{"a":1,"b":"hi"}');
      assert.equal(docSum?.top[0]?.count, "2");

      // H-06: Nested 2D & 3D array query parameters bind cleanly across ArrowStream and RowBinary.
      const nRef = tableRef(dbName, "semi", { id: t.UInt32 });
      const nestedFrame = conn.attach(nRef)
        .filter((r) => r.id.eq(1))
        .select(() => ({
          i2: param("i2", t.Array(t.Array(t.Int32))),
          ni2: param("ni2", t.Array(t.Array(t.Nullable(t.Int32)))),
          f2: param("f2", t.Array(t.Array(t.Float64))),
          nf2: param("nf2", t.Array(t.Array(t.Nullable(t.Float64)))),
          d2: param("d2", t.Array(t.Array(t.Decimal(10, 2)))),
          s2: param("s2", t.Array(t.Array(t.String))),
          dt2: param("dt2", t.Array(t.Array(t.Date))),
          i3: param("i3", t.Array(t.Array(t.Array(t.Int32)))),
        }))
        .bind({
          i2: [[1, 2], [3], []],
          ni2: [[1, null], [3]],
          f2: [[1.5, 2.5], [3.25]],
          nf2: [[1.5, null], [2.5]],
          d2: [["1.25", "-2.50"], ["3.50"]],
          s2: [["a", "b'c", "d\\e", "f\ng"], ["café 😀"]],
          dt2: [["2026-01-15"], ["1970-01-01"]],
          i3: [[[1, 2], []], [[3]]],
        } as unknown as Record<string, never>);
      const nArrow = await nestedFrame.collect({ cache: false });
      const nRb = await nestedFrame.head(5, { cache: false });
      assert.deepEqual(nArrow.col("i2").get(0), [[1, 2], [3], []]);
      assert.deepEqual(nArrow.col("ni2").get(0), [[1, null], [3]]);
      assert.deepEqual(nArrow.col("f2").get(0), [[1.5, 2.5], [3.25]]);
      assert.deepEqual(nArrow.col("nf2").get(0), [[1.5, null], [2.5]]);
      assert.deepEqual((nArrow.col("d2").get(0) as readonly (readonly { toString(): string }[])[]).map((r) => r.map((v) => v.toString())), [["1.25", "-2.50"], ["3.50"]]);
      assert.deepEqual(nArrow.col("s2").get(0), [["a", "b'c", "d\\e", "f\ng"], ["café 😀"]]);
      assert.deepEqual((nArrow.col("dt2").get(0) as readonly (readonly { toISOString(): string }[])[]).map((r) => r.map((v) => v.toISOString())), [["2026-01-15"], ["1970-01-01"]]);
      assert.deepEqual(nArrow.col("i3").get(0), [[[1, 2], []], [[3]]]);
      assert.deepEqual(nRb.toObjects(), nArrow.toObjects());
    } finally {
      await conn.disconnect();
    }
  } finally {
    db.exec(`DROP DATABASE IF EXISTS ${dbName}`);
  }
});


test("L5, L8, L9, L10, S1, S2, S8 [fixture]: (#657) live ClickHouse verification of schemaless #closeKeepingOrder, shift/lag/lead/nthValue toNullable, schemaless unpivot EXCEPT hygiene, and FixedString withTotals()", async () => {
  const dbName = `chdf_t657_${process.pid}`;
  db.exec(`DROP DATABASE IF EXISTS ${dbName}`);
  db.exec(`CREATE DATABASE ${dbName}`);
  try {
    // 1. Schemaless series table for H-14 (#closeKeepingOrder) and H-15 (shift/lag/lead/nthValue)
    db.exec(`
      CREATE TABLE ${dbName}.series (
        id UInt32,
        ts Int32,
        a Int64,
        v Int64,
        nv Nullable(Int64)
      ) ENGINE = MergeTree ORDER BY id
    `);
    db.exec(`
      INSERT INTO ${dbName}.series VALUES
        (1, 30, 1, 300, 3000),
        (2, 10, 5, 100, 1000),
        (3, 20, 0, 200, NULL),
        (4, 50, 7, 500, 5000),
        (5, 40, 2, 400, 4000),
        (6, 60, 9, 600, 6000)
    `);

    // 2. Wide tables for H-16 (schemaless unpivot — with and without colliding column names)
    db.exec(`CREATE TABLE ${dbName}.wide (id UInt32, q1 Int32, q2 Int32) ENGINE = MergeTree ORDER BY id`);
    db.exec(`INSERT INTO ${dbName}.wide VALUES (1, 10, 20), (2, 30, 40)`);
    db.exec(`CREATE TABLE ${dbName}.wide_collide (id UInt32, name String, value Int32, q1 Int32, q2 Int32) ENGINE = MergeTree ORDER BY id`);
    db.exec(`INSERT INTO ${dbName}.wide_collide VALUES (1, 'orig_a', 999, 10, 20), (2, 'orig_b', 888, 30, 40)`);

    // 3. FixedString tables for M-12 (withTotals on FixedString, Nullable(FixedString), LowCardinality(FixedString))
    db.exec(`CREATE TABLE ${dbName}.fs (code FixedString(4), ncode Nullable(FixedString(4)), lc_code LowCardinality(FixedString(4)), v Int64) ENGINE = MergeTree ORDER BY code`);
    db.exec(`
      INSERT INTO ${dbName}.fs VALUES
        (toFixedString('US', 4), toFixedString('US', 4), toFixedString('US', 4), 10),
        (toFixedString('EU', 4), NULL,                   toFixedString('EU', 4), 20),
        (toFixedString('US', 4), toFixedString('US', 4), toFixedString('US', 4), 5)
    `);

    const dynSeries = tableRef(dbName, "series");
    const dynSeriesUnique = dynSeries.expect(law.unique("ts"), { assume: true });
    const dynWide = tableRef(dbName, "wide");
    const dynWideCollide = tableRef(dbName, "wide_collide");
    const fsRef = tableRef(dbName, "fs", {
      code: t.FixedString(4),
      ncode: t.Nullable(t.FixedString(4)),
      lc_code: t.LowCardinality(t.FixedString(4)),
      v: t.Int64,
    });

    // H-14a: sortBy().select({ ts, lag(...) }) preserves outer order on schemaless tableRef
    assert.deepEqual(
      db.run(dynSeriesUnique.sortBy(desc("ts")).select({ ts: expr`ts`, x: expr`lag(v, 1, orderBy: ts)` })),
      [
        { ts: "60", x: "500" },
        { ts: "50", x: "400" },
        { ts: "40", x: "300" },
        { ts: "30", x: "200" },
        { ts: "20", x: "100" },
        { ts: "10", x: null },
      ],
    );

    // H-14b: sortBy().limit().filter() preserves order and never leaks _chdf_* internal columns
    const top4Filtered = db.run(dynSeries.sortBy("ts").limit(4).filter(dynSeries.col("a").gt(lit(0, t.Int64))));
    assert.deepEqual(
      top4Filtered.map((r) => Object.keys(r)),
      [
        ["id", "ts", "a", "v", "nv"],
        ["id", "ts", "a", "v", "nv"],
        ["id", "ts", "a", "v", "nv"],
      ],
    );
    assert.deepEqual(top4Filtered.map((r) => r["ts"]), ["10", "30", "40"]);

    // H-14c: plain limit().filter() and nested sortBy().limit().filter().limit().filter()
    assert.equal(db.run(dynSeries.limit(3).filter(dynSeries.col("a").gt(lit(0, t.Int64)))).length, 2);
    const nested = db.run(
      dynSeries
        .sortBy(desc("ts"))
        .limit(5)
        .filter(dynSeries.col("a").gt(lit(0, t.Int64)))
        .limit(2)
        .filter(dynSeries.col("v").gt(lit(400, t.Int64))),
    );
    assert.deepEqual(nested.map((r) => Object.keys(r)), [["id", "ts", "a", "v", "nv"], ["id", "ts", "a", "v", "nv"]]);
    assert.deepEqual(nested.map((r) => r["ts"]), ["60", "50"]);

    // H-14d: sortBy().qualify(lag(...)) preserves order and drops internal window/order aliases
    const qualified = db.run(dynSeriesUnique.sortBy(desc("ts")).qualify(dynSeriesUnique.col("v").lag(1, { orderBy: "ts" }).notNull()));
    assert.deepEqual(qualified.map((r) => r["ts"]), ["60", "50", "40", "30", "20"]);
    assert.deepEqual(Object.keys(qualified[0]!), ["id", "ts", "a", "v", "nv"]);

    // H-15: schemaless shift(), lag(), lead(), lag({ default }), and nthValue() on non-nullable & nullable columns
    const winRes = db.run(
      dynSeriesUnique
        .select({
          ts: dynSeriesUnique.col("ts"),
          s1: dynSeriesUnique.col("v").shift(1, { orderBy: "ts" }),
          l1: dynSeriesUnique.col("v").lag(1, { orderBy: "ts" }),
          ld1: dynSeriesUnique.col("v").lead(1, { orderBy: "ts" }),
          l_def: dynSeriesUnique.col("v").lag(1, { orderBy: "ts", default: lit(-1, t.Int64) }),
          l_nv: dynSeriesUnique.col("nv").lag(1, { orderBy: "ts" }),
          nth2: nthValue(dynSeriesUnique.col("v"), 2, { orderBy: "ts" }).over({}),
          nth99: nthValue(dynSeriesUnique.col("v"), 99, { orderBy: "ts" }).over({}),
        })
        .sortBy("ts"),
    );
    assert.deepEqual(winRes[0], { ts: "10", s1: null, l1: null, ld1: "200", l_def: "-1", l_nv: null, nth2: "200", nth99: null });
    assert.deepEqual(winRes[1], { ts: "20", s1: "100", l1: "100", ld1: "300", l_def: "100", l_nv: "1000", nth2: "200", nth99: null });
    assert.deepEqual(winRes[5], { ts: "60", s1: "500", l1: "500", ld1: null, l_def: "500", l_nv: "5000", nth2: "200", nth99: null });

    // H-16: schemaless unpivot() drops melted columns and avoids leaking _chdf_0.* on name collision
    const uDefault = db.run(dynWide.unpivot({ columns: ["q1", "q2"] }).sortBy("id", "name"));
    assert.deepEqual(uDefault, [
      { id: "1", name: "q1", value: "10" },
      { id: "1", name: "q2", value: "20" },
      { id: "2", name: "q1", value: "30" },
      { id: "2", name: "q2", value: "40" },
    ]);
    const uCollideMelted = db.run(dynWide.unpivot({ columns: ["q1", "q2"], nameAs: "q1", valueAs: "q2" }).sortBy("id", "q1"));
    assert.deepEqual(uCollideMelted, [
      { id: "1", q1: "q1", q2: "10" },
      { id: "1", q1: "q2", q2: "20" },
      { id: "2", q1: "q1", q2: "30" },
      { id: "2", q1: "q2", q2: "40" },
    ]);
    const uCollidePreserved = db.run(dynWideCollide.unpivot({ columns: ["q1", "q2"] }).sortBy("id", "name"));
    assert.deepEqual(uCollidePreserved, [
      { id: "1", name: "q1", value: "10" },
      { id: "1", name: "q2", value: "20" },
      { id: "2", name: "q1", value: "30" },
      { id: "2", name: "q2", value: "40" },
    ]);
    const uChained = db.run(
      dynWide
        .unpivot({ columns: ["q1", "q2"] })
        .sortBy("id", "name")
        .limit(3)
        .filter(dynWide.col("value").gt(lit(15, t.Int64))),
    );
    assert.deepEqual(uChained, [
      { id: "1", name: "q2", value: "20" },
      { id: "2", name: "q1", value: "30" },
    ]);

    // M-12: withTotals() on FixedString, Nullable(FixedString), and LowCardinality(FixedString) — zero schemaDrift + toLocal() parity
    const conn = await connect({ url: "http://127.0.0.1:8123", transport: db.transport(), databases: [dbName] });
    try {
      const liveFs = conn.attach(fsRef);
      const rawFs = await liveFs.collect();
      const localFs = toLocal(rawFs);

      const qFsTot = (f: any) => f.groupBy("code").agg((r: any) => ({ s: r.v.sum(), n: count() })).sortBy("code").withTotals();
      const rFsTot = await qFsTot(liveFs).collect();
      const lFsTot = qFsTot(localFs).collect();
      assert.equal(rFsTot.meta.schemaDrift, undefined);
      assert.deepEqual(rFsTot.col("code").toArray(), ["EU\0\0", "US\0\0", null]);
      assert.deepEqual(rFsTot.col("s").toArray(), [20n, 15n, 35n]);
      assert.deepEqual(rFsTot.col("n").toArray(), [1n, 2n, 3n]);
      assert.deepEqual(lFsTot.col("code").toArray(), rFsTot.col("code").toArray());
      assert.deepEqual(lFsTot.col("s").toArray(), rFsTot.col("s").toArray());
      assert.deepEqual(lFsTot.col("n").toArray(), rFsTot.col("n").toArray());

      const rRollup = await liveFs.groupBy("code").withRollup().agg((r) => ({ s: r.v.sum(), n: count() })).sortBy("code").collect();
      assert.equal(rRollup.meta.schemaDrift, undefined);
      assert.deepEqual(rFsTot.col("code").toArray(), rRollup.col("code").toArray());
      assert.deepEqual(rFsTot.col("s").toArray(), rRollup.col("s").toArray());

      const rNfsTot = await liveFs.groupBy("ncode").agg((r) => ({ s: r.v.sum(), n: count() })).sortBy("ncode").withTotals().collect();
      const lNfsTot = localFs.groupBy("ncode").agg((r) => ({ s: r.v.sum(), n: count() })).sortBy("ncode").withTotals().collect();
      assert.equal(rNfsTot.meta.schemaDrift, undefined);
      assert.deepEqual(rNfsTot.col("ncode").toArray(), ["US\0\0", null, null]);
      assert.deepEqual(rNfsTot.col("s").toArray(), [15n, 20n, 35n]);
      assert.deepEqual(lNfsTot.col("ncode").toArray(), rNfsTot.col("ncode").toArray());
      assert.deepEqual(lNfsTot.col("s").toArray(), rNfsTot.col("s").toArray());

      const rLcTot = await liveFs.groupBy("lc_code").agg((r) => ({ s: r.v.sum(), n: count() })).sortBy("lc_code").withTotals().collect();
      assert.equal(rLcTot.meta.schemaDrift, undefined);
      assert.deepEqual(rLcTot.col("lc_code").toArray(), ["EU\0\0", "US\0\0", null]);
      assert.deepEqual(rLcTot.col("s").toArray(), [20n, 15n, 35n]);
    } finally {
      await conn.disconnect();
    }
  } finally {
    db.exec(`DROP DATABASE IF EXISTS ${dbName}`);
  }
});

test("S3, S8, S23, S27, L8, L9 [fixture]: (#658) ClickHouse vs toLocal() parity for Tuple(Nullable) eqNullSafe/eq/isIn, composite float -0/NaN, bound composite params, when() composite literals, and keyword-named Tuple", async () => {
  const dbName = `chdf_t658_${process.pid}`;
  db.exec(`DROP DATABASE IF EXISTS ${dbName}`);
  db.exec(`CREATE DATABASE ${dbName}`);
  try {
    db.exec(`
      CREATE TABLE ${dbName}.comp (
        id Int32,
        nt Tuple(Nullable(Int32), String),
        nt2 Tuple(Nullable(Int32), String),
        nested Tuple(Tuple(Nullable(Int32), Float64), String),
        arr_tup Tuple(Array(Nullable(Int32)), String),
        named Tuple(code Nullable(Int32), tag String),
        af Array(Float64),
        af32 Array(Float32),
        aaf Array(Array(Float64)),
        tf Tuple(Float64, String),
        tnf Tuple(Nullable(Float64), String),
        mf Map(String, Float64),
        kw Tuple(Date Date, String String, Int32 Int32, Array Array(Int32))
      ) ENGINE = Memory
    `);
    db.exec(`
      INSERT INTO ${dbName}.comp VALUES
        (1, (NULL, 'a'), (NULL, 'a'), ((NULL, -0.0), 'a'), ([NULL, 1], 'a'), (NULL, 'a'), [-0.0], [toFloat32(-0.0)], [[-0.0]], (-0.0, 'a'), (nan, 'a'),  map('k', -0.0), (toDate('2026-01-01'), 's1', 10, [1, 2])),
        (2, (1, 'a'),    (NULL, 'a'), ((1, 0.0), 'a'),     ([1, 2], 'a'),    (1, 'a'),    [0.0],  [toFloat32(0.0)],  [[0.0]],  (0.0, 'a'),  (NULL, 'a'), map('k', 0.0),  (toDate('2026-01-02'), 's2', 20, [3])),
        (3, (1, 'b'),    (1, 'b'),    ((1, 1.0), 'b'),     ([NULL, 1], 'b'), (1, 'b'),    [1.0],  [toFloat32(1.0)],  [[1.0]],  (nan, 'a'),  (1.0, 'b'),  map('k', 1.0),  (toDate('2026-01-03'), 's3', 30, []))
    `);

    const compSchema = {
      id: t.Int32,
      nt: t.Tuple(t.Nullable(t.Int32), t.String),
      nt2: t.Tuple(t.Nullable(t.Int32), t.String),
      nested: t.Tuple(t.Tuple(t.Nullable(t.Int32), t.Float64), t.String),
      arr_tup: t.Tuple(t.Array(t.Nullable(t.Int32)), t.String),
      named: t.Tuple({ code: t.Nullable(t.Int32), tag: t.String }),
      af: t.Array(t.Float64),
      af32: t.Array(t.Float32),
      aaf: t.Array(t.Array(t.Float64)),
      tf: t.Tuple(t.Float64, t.String),
      tnf: t.Tuple(t.Nullable(t.Float64), t.String),
      mf: t.Map(t.String, t.Float64),
      kw: t.Tuple({ Date: t.Date, String: t.String, Int32: t.Int32, Array: t.Array(t.Int32) }),
    };
    const compRef = tableRef(dbName, "comp", compSchema);

    const localComp = toLocal(
      [
        {
          id: 1,
          nt: [null, "a"], nt2: [null, "a"],
          nested: [[null, -0], "a"], arr_tup: [[null, 1], "a"], named: { code: null, tag: "a" },
          af: [-0], af32: [-0], aaf: [[-0]], tf: [-0, "a"], tnf: [NaN, "a"], mf: new Map([["k", -0]]),
          kw: { Date: "2026-01-01", String: "s1", Int32: 10, Array: [1, 2] },
        },
        {
          id: 2,
          nt: [1, "a"], nt2: [null, "a"],
          nested: [[1, 0], "a"], arr_tup: [[1, 2], "a"], named: { code: 1, tag: "a" },
          af: [0], af32: [0], aaf: [[0]], tf: [0, "a"], tnf: [null, "a"], mf: new Map([["k", 0]]),
          kw: { Date: "2026-01-02", String: "s2", Int32: 20, Array: [3] },
        },
        {
          id: 3,
          nt: [1, "b"], nt2: [1, "b"],
          nested: [[1, 1], "b"], arr_tup: [[null, 1], "b"], named: { code: 1, tag: "b" },
          af: [1], af32: [1], aaf: [[1]], tf: [NaN, "a"], tnf: [1, "b"], mf: new Map([["k", 1]]),
          kw: { Date: "2026-01-03", String: "s3", Int32: 30, Array: [] },
        },
      ],
      compSchema,
    );

    const bindings = {
      p_af: [[0]] as never,
      p_tf: [[0, "a"]] as never,
      p_mf: [new Map([["k", 0]])] as never,
      p_nt: [[null, "a"], [1, "b"]] as never,
      p_nt_one: [null, "a"] as never,
    };

    const project = (r: typeof compRef.c) => ({
      id: r.id,
      // H-13
      nt_ns_lit: r.nt.eqNullSafe([null, "a"]),
      nt_ns_col: r.nt.eqNullSafe(r.nt2),
      nt_ns_param: r.nt.eqNullSafe(param("p_nt_one")),
      nt_eq_lit: r.nt.eq([null, "a"]),
      nt_ne_lit: r.nt.ne([null, "a"]),
      nt_in: r.nt.isIn([[null, "a"], [1, "b"]]),
      nt_notin: r.nt.notIn([[null, "a"], [1, "b"]]),
      nt_in_param: r.nt.isIn(param("p_nt")),
      nt_empty: r.nt.isIn([]),
      nested_ns: r.nested.eqNullSafe([[null, 0], "a"]),
      arr_tup_eq: r.arr_tup.eq([[null, 1], "a"]),
      // H-17
      af_in_pos0: r.af.isIn([[0], [9]]),
      af_in_neg0: r.af.isIn([[-0], [9]]),
      af_in_param: r.af.isIn(param("p_af")),
      af32_in_pos0: r.af32.isIn([[0]]),
      aaf_in_pos0: r.aaf.isIn([[[0]]]),
      tf_in_pos0: r.tf.isIn([[0, "a"]]),
      tf_in_neg0: r.tf.isIn([[-0, "a"]]),
      tf_in_param: r.tf.isIn(param("p_tf")),
      tf_eq_self: r.tf.eq(r.tf),
      tf_ns_self: r.tf.eqNullSafe(r.tf),
      tnf_ns_self: r.tnf.eqNullSafe(r.tnf),
      mf_in_pos0: r.mf.isIn([{ k: 0 }]),
      mf_in_neg0: r.mf.isIn([{ k: -0 }]),
      mf_in_param: r.mf.isIn(param("p_mf")),
      // M-09
      w_nt: when(r.id.eq(1), r.nt, [9, "other"]),
      w_named: when(r.id.eq(1), r.named, { code: 9, tag: "other" }),
      w_mf: when(r.id.eq(1), r.mf, new Map([["k", 9]])),
    });

    const notNullCols = ["nt_ns_lit", "nt_ns_col", "nt_ns_param", "nt_empty", "nested_ns", "arr_tup_eq", "tf_ns_self", "tnf_ns_self"] as const;

    const localMain = localComp
      .select(project)
      .bind(bindings)
      .expect(law.notNull(...notNullCols))
      .sortBy("id")
      .collect();
    const localEmptyAgg = localComp
      .filter((r) => r.id.eq(999))
      .agg((r) => ({
        opt_ns_lit: r.nt.any().eqNullSafe([null, "a"]),
        opt_ns_null: r.nt.any().eqNullSafe(null),
        opt_ns_self: r.nt.any().eqNullSafe(r.nt2.any()),
        opt_tf_in: r.tf.any().isIn(param("p_tf")),
      }))
      .bind({ p_tf: [[0, "a"]] as never })
      .expect(law.notNull("opt_ns_lit", "opt_ns_null", "opt_ns_self"))
      .collect();

    const normalize = (v: unknown): unknown => {
      if (typeof v === "number" && Object.is(v, -0)) return 0;
      if (Array.isArray(v)) return v.map(normalize);
      if (v !== null && typeof v === "object") {
        return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, val]) => [k, normalize(val)]));
      }
      return v;
    };

    const conn = await connect({ url: "http://127.0.0.1:8123", transport: db.transport(), databases: [dbName] });
    try {
      for (const tni of both) {
        const remoteMain = await conn
          .attach(compRef)
          .select(project)
          .bind(bindings)
          .expect(law.notNull(...notNullCols))
          .sortBy("id")
          .collect({ settings: { transform_null_in: tni } });
        assert.equal(remoteMain.meta.schemaDrift, undefined, `main schemaDrift (transform_null_in=${tni})`);
        assert.deepEqual(
          normalize(remoteMain.toSerializableRows()),
          normalize(localMain.toSerializableRows()),
          `ClickHouse vs toLocal() parity mismatch (transform_null_in=${tni})`,
        );

        const remoteEmptyAgg = await conn
          .attach(compRef)
          .filter((r) => r.id.eq(999))
          .agg((r) => ({
            opt_ns_lit: r.nt.any().eqNullSafe([null, "a"]),
            opt_ns_null: r.nt.any().eqNullSafe(null),
            opt_ns_self: r.nt.any().eqNullSafe(r.nt2.any()),
            opt_tf_in: r.tf.any().isIn(param("p_tf")),
          }))
          .bind({ p_tf: [[0, "a"]] as never })
          .expect(law.notNull("opt_ns_lit", "opt_ns_null", "opt_ns_self"))
          .collect({ settings: { transform_null_in: tni } });
        assert.equal(remoteEmptyAgg.meta.schemaDrift, undefined, `empty agg schemaDrift (transform_null_in=${tni})`);
        assert.deepEqual(remoteEmptyAgg.toSerializableRows(), localEmptyAgg.toSerializableRows());
      }

      // M-11: live catalog discovery of Tuple(Date Date, String String, Int32 Int32, Array Array(Int32))
      const liveTypeName = db.query(`SELECT toTypeName(kw) AS ty FROM ${dbName}.comp LIMIT 1`)[0]?.["ty"] ?? "";
      assert.equal(parseDtype(liveTypeName).kind, "tuple", `live toTypeName(kw) must parse as tuple, got: ${liveTypeName}`);
      const discovered = conn.db[dbName]!.comp!;
      const kwTbl = await discovered
        .select((r) => ({
          id: r.id!,
          d: r.kw!.tupleField("Date"),
          s: r.kw!.tupleField("String"),
          i: r.kw!.tupleField("Int32"),
          a: r.kw!.tupleField("Array"),
        }))
        .sortBy("id")
        .collect();
      assert.deepEqual(kwTbl.toSerializableRows(), [
        { id: 1, d: "2026-01-01", s: "s1", i: 10, a: [1, 2] },
        { id: 2, d: "2026-01-02", s: "s2", i: 20, a: [3] },
        { id: 3, d: "2026-01-03", s: "s3", i: 30, a: [] },
      ]);
    } finally {
      await conn.disconnect();
    }
  } finally {
    db.exec(`DROP DATABASE IF EXISTS ${dbName}`);
  }
});

test("S8, L8, L9 [fixture]: #659 H-18 map.values() Nullable values, H-19 Nullable(Tuple) tupleAt/tupleField + insertInto(), and M-10 jsonPath(Tuple/Map) on JSON/Nullable(JSON) match ClickHouse and toLocal()", async () => {
  const dbName = `chdf_659_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  db.exec(`CREATE DATABASE ${dbName}`);
  try {
    db.exec(`CREATE TABLE ${dbName}.m_src (id UInt8, m Map(String, Nullable(Int32))) ENGINE = Memory`);
    db.exec(`INSERT INTO ${dbName}.m_src VALUES (1, map('a', 10, 'b', NULL)), (2, map())`);

    db.exec(`CREATE TABLE ${dbName}.t_src (
      grp String,
      keep Bool,
      pos Tuple(Array(Int32), Map(String, Int32), Int32),
      named Tuple(tags Array(String), meta Map(String, Nullable(Int32)), score Int32)
    ) ENGINE = Memory`);
    db.exec(`INSERT INTO ${dbName}.t_src VALUES
      ('hit', true, ([1, 2], map('k', 7), 42), (['x', 'y'], map('a', 1, 'b', NULL), 99)),
      ('miss', false, ([9], map('z', 8), 11), (['q'], map('c', 3), 12))`);

    db.exec(`CREATE TABLE ${dbName}.t_dst (
      grp String,
      a Array(Int32),
      m Map(String, Int32),
      s Nullable(Int32),
      tags Array(String),
      meta Map(String, Nullable(Int32)),
      score Nullable(Int32)
    ) ENGINE = Memory`);

    db.exec(`CREATE TABLE ${dbName}.j_src (
      grp String,
      keep Bool,
      j JSON,
      ns Nullable(String)
    ) ENGINE = Memory`);
    db.exec(`INSERT INTO ${dbName}.j_src VALUES
      ('a_hit', true, '{"p":{"a":5,"b":"ok"},"arr":[7,"hi"],"m":{"x":1,"y":2}}', '{"p":{"a":5,"b":"ok"}}'),
      ('b_missing', true, '{"other":1}', '{"other":1}'),
      ('c_null', false, '{"p":{"a":9,"b":"skip"},"arr":[3,"no"],"m":{"z":9}}', NULL)`);

    const mRef = tableRef(dbName, "m_src", { id: t.UInt8, m: t.Map(t.String, t.Nullable(t.Int32)) });
    const tRef = tableRef(dbName, "t_src", {
      grp: t.String,
      keep: t.Bool,
      pos: t.Tuple(t.Array(t.Int32), t.Map(t.String, t.Int32), t.Int32),
      named: t.Tuple({ tags: t.Array(t.String), meta: t.Map(t.String, t.Nullable(t.Int32)), score: t.Int32 }),
    });
    const tDstRef = tableRef(dbName, "t_dst", {
      grp: t.String,
      a: t.Array(t.Int32),
      m: t.Map(t.String, t.Int32),
      s: t.Nullable(t.Int32),
      tags: t.Array(t.String),
      meta: t.Map(t.String, t.Nullable(t.Int32)),
      score: t.Nullable(t.Int32),
    });
    const jRef = tableRef(dbName, "j_src", { grp: t.String, keep: t.Bool, j: t.JSON, ns: t.Nullable(t.String) });

    const qMap = mRef.select((r) => ({ id: r.id, vals: r.m.map.values() })).sortBy("id");
    const qTup = tRef
      .groupBy("grp")
      .agg((r) => ({ p: r.pos.any().where(r.keep), n: r.named.any().where(r.keep) }))
      .select((r) => ({
        grp: r.grp,
        a: r.p.tupleAt(1),
        m: r.p.tupleAt(2),
        s: r.p.tupleAt(3),
        tags: r.n.tupleField("tags"),
        meta: r.n.tupleField("meta"),
        score: r.n.tupleField("score"),
      }))
      .sortBy("grp");
    const qJson = jRef
      .groupBy("grp")
      .agg((r) => ({ nj: r.j.any().where(r.keep), ns0: r.ns.any().where(r.keep) }))
      .select((r) => ({
        grp: r.grp,
        named: r.nj.jsonPath("p", t.Tuple({ a: t.Int32, b: t.String })),
        named_a: r.nj.jsonPath("p", t.Tuple({ a: t.Int32, b: t.String })).tupleField("a"),
        pos: r.nj.jsonPath("arr", t.Tuple(t.Int32, t.String)),
        mp: r.nj.jsonPath("m", t.Map(t.String, t.Int32)),
        named_ns: r.ns0.jsonPath("p", t.Tuple({ a: t.Int32, b: t.String })),
      }))
      .sortBy("grp");

    const conn = await connect({ url: "http://127.0.0.1:8123", transport: db.transport(), databases: [dbName] });
    try {
      // H-18: map.values() preserves Array(Nullable(Int32)) with zero schemaDrift and matches toLocal()
      const remoteMap = await conn.attach(qMap).collect();
      assert.equal(remoteMap.meta.schemaDrift, undefined);
      assert.equal(remoteMap.columns.find((c) => c.name === "vals")?.typeText, "Array(Nullable(Int32))");
      const localMap = toLocal(await conn.attach(mRef).collect())
        .select((r) => ({ id: r.id, vals: r.m.map.values() }))
        .sortBy("id")
        .collect();
      assert.deepEqual(remoteMap.toSerializableRows(), localMap.toSerializableRows());
      assert.deepEqual(remoteMap.toSerializableRows(), [
        { id: 1, vals: [10, null] },
        { id: 2, vals: [] },
      ]);

      // H-19: tupleAt()/tupleField() on Nullable(Tuple) match toLocal(), have zero schemaDrift, and insertInto() runs cleanly on ClickHouse
      const remoteTup = await conn.attach(qTup).collect();
      assert.equal(remoteTup.meta.schemaDrift, undefined);
      const localTup = toLocal(await conn.attach(tRef).collect())
        .groupBy("grp")
        .agg((r) => ({ p: r.pos.any().where(r.keep), n: r.named.any().where(r.keep) }))
        .select((r) => ({
          grp: r.grp,
          a: r.p.tupleAt(1),
          m: r.p.tupleAt(2),
          s: r.p.tupleAt(3),
          tags: r.n.tupleField("tags"),
          meta: r.n.tupleField("meta"),
          score: r.n.tupleField("score"),
        }))
        .sortBy("grp")
        .collect();
      assert.deepEqual(remoteTup.toSerializableRows(), localTup.toSerializableRows());
      assert.deepEqual(remoteTup.toSerializableRows(), [
        { grp: "hit", a: [1, 2], m: { k: 7 }, s: 42, tags: ["x", "y"], meta: { a: 1, b: null }, score: 99 },
        { grp: "miss", a: [], m: {}, s: null, tags: [], meta: {}, score: null },
      ]);

      const ins = qTup.insertInto(tDstRef);
      db.exec(ins.sql);
      const inserted = await conn.attach(tDstRef.sortBy("grp")).collect();
      assert.deepEqual(inserted.toSerializableRows(), remoteTup.toSerializableRows());

      // M-10: jsonPath(Tuple/Map) on Nullable(JSON) and Nullable(String) execute cleanly with zero schemaDrift and match toLocal()
      const remoteJson = await conn.attach(qJson).collect();
      assert.equal(remoteJson.meta.schemaDrift, undefined);
      assert.deepEqual(remoteJson.toSerializableRows(), [
        { grp: "a_hit", named: [5, "ok"], named_a: 5, pos: [7, "hi"], mp: { x: 1, y: 2 }, named_ns: [5, "ok"] },
        { grp: "b_missing", named: [0, ""], named_a: 0, pos: [0, ""], mp: {}, named_ns: [0, ""] },
        { grp: "c_null", named: [0, ""], named_a: 0, pos: [0, ""], mp: {}, named_ns: [0, ""] },
      ]);
      const localJson = toLocal(
        [
          { grp: "a_hit", keep: true, j: { p: { a: 5, b: "ok" }, arr: [7, "hi"], m: { x: 1, y: 2 } }, ns: '{"p":{"a":5,"b":"ok"}}' },
          { grp: "b_missing", keep: true, j: { other: 1 }, ns: '{"other":1}' },
          { grp: "c_null", keep: false, j: { p: { a: 9, b: "skip" }, arr: [3, "no"], m: { z: 9 } }, ns: null },
        ],
        { grp: t.String, keep: t.Bool, j: t.JSON, ns: t.Nullable(t.String) },
      )
        .groupBy("grp")
        .agg((r) => ({ nj: r.j.any().where(r.keep), ns0: r.ns.any().where(r.keep) }))
        .select((r) => ({
          grp: r.grp,
          named: r.nj.jsonPath("p", t.Tuple({ a: t.Int32, b: t.String })),
          named_a: r.nj.jsonPath("p", t.Tuple({ a: t.Int32, b: t.String })).tupleField("a"),
          pos: r.nj.jsonPath("arr", t.Tuple(t.Int32, t.String)),
          mp: r.nj.jsonPath("m", t.Map(t.String, t.Int32)),
          named_ns: r.ns0.jsonPath("p", t.Tuple({ a: t.Int32, b: t.String })),
        }))
        .sortBy("grp")
        .collect();
      assert.deepEqual(localJson.toSerializableRows(), remoteJson.toSerializableRows());
    } finally {
      await conn.disconnect();
    }
  } finally {
    db.exec(`DROP DATABASE IF EXISTS ${dbName}`);
  }
});

test("S8, L4, L9 [fixture]: unionByName() over Nullable(Tuple)/Tuple and Nullable(JSON)/JSON in both orders succeeds with zero schemaDrift and matches toLocal() (#702, decision 0229)", async () => {
  const dbName = "chdf_wave_a1_702";
  db.exec(`DROP DATABASE IF EXISTS ${dbName}`);
  db.exec(`CREATE DATABASE ${dbName}`);
  try {
    db.exec(`CREATE TABLE ${dbName}.br_a (id Int32, keep Bool, p Tuple(Int32, String), np Tuple(a Int32, b String), j JSON) ENGINE = Memory`);
    db.exec(`INSERT INTO ${dbName}.br_a VALUES (1, true, (10, 'hit'), (10, 'hit'), '{"k":1}'), (2, false, (20, 'skip'), (20, 'skip'), '{"k":2}')`);
    db.exec(`CREATE TABLE ${dbName}.br_b (id Int32, p Tuple(Int64, String), p_same Tuple(Int32, String), np Tuple(a Int64, b String), j JSON) ENGINE = Memory`);
    db.exec(`INSERT INTO ${dbName}.br_b VALUES (3, (30, 'wide'), (31, 'same'), (30, 'wide'), '{"k":3}')`);
    db.exec(`CREATE TABLE ${dbName}.br_c (id Int32) ENGINE = Memory`);
    db.exec(`INSERT INTO ${dbName}.br_c VALUES (4)`);

    const aRef = tableRef(dbName, "br_a", {
      id: t.Int32,
      keep: t.Bool,
      p: t.Tuple(t.Int32, t.String),
      np: t.Tuple({ a: t.Int32, b: t.String }),
      j: t.JSON,
    });
    const bRef = tableRef(dbName, "br_b", {
      id: t.Int32,
      p: t.Tuple(t.Int64, t.String),
      p_same: t.Tuple(t.Int32, t.String),
      np: t.Tuple({ a: t.Int64, b: t.String }),
      j: t.JSON,
    });
    const cRef = tableRef(dbName, "br_c", { id: t.Int32 });

    const aAgg = aRef.groupBy("id").agg((r) => ({
      p: r.p.any().where(r.keep),
      p_same: r.p.any().where(r.keep),
      np: r.np.any().where(r.keep),
      j: r.j.any().where(r.keep),
    }));
    const bSel = bRef.select("id", "p", "p_same", "np", "j");

    const conn = await connect({ url: "http://127.0.0.1:8123", transport: db.transport(), databases: [dbName] });
    try {
      const locA = toLocal(
        [
          { id: 1, keep: true, p: [10, "hit"] as const, np: [10, "hit"] as const, j: { k: 1 } },
          { id: 2, keep: false, p: [20, "skip"] as const, np: [20, "skip"] as const, j: { k: 2 } },
        ],
        { id: t.Int32, keep: t.Bool, p: t.Tuple(t.Int32, t.String), np: t.Tuple({ a: t.Int32, b: t.String }), j: t.JSON },
      ).groupBy("id").agg((r) => ({
        p: r.p.any().where(r.keep),
        p_same: r.p.any().where(r.keep),
        np: r.np.any().where(r.keep),
        j: r.j.any().where(r.keep),
      }));
      const locB = toLocal(
        [{ id: 3, p: [30n, "wide"] as const, p_same: [31, "same"] as const, np: [30n, "wide"] as const, j: { k: 3 } }],
        { id: t.Int32, p: t.Tuple(t.Int64, t.String), p_same: t.Tuple(t.Int32, t.String), np: t.Tuple({ a: t.Int64, b: t.String }), j: t.JSON },
      ).select("id", "p", "p_same", "np", "j");
      const locC = toLocal([{ id: 4 }], { id: t.Int32 });
      const normalizeJson = (rows: readonly Record<string, unknown>[]) =>
        rows.map((r) => ({ ...r, j: r["j"] !== null && typeof r["j"] === "object" ? JSON.stringify(r["j"]) : r["j"] }));

      for (const [label, qRemote, qLocal] of [
        ["null first", aAgg.unionByName(bSel).sortBy("id"), locA.unionByName(locB).sortBy("id")],
        ["non-null first", bSel.unionByName(aAgg).sortBy("id"), locB.unionByName(locA).sortBy("id")],
        ["with missing branch", bSel.unionByName(aAgg, cRef).sortBy("id"), locB.unionByName(locA, locC).sortBy("id")],
      ] as const) {
        const remote = await conn.attach(qRemote).collect();
        assert.equal(remote.meta.schemaDrift, undefined, `${label} schemaDrift`);
        const cols = Object.fromEntries(remote.columns.map((c) => [c.name, c.typeText]));
        const infoFields = Object.fromEntries(qRemote.info().fields.map((f) => [f.name, { typeText: f.typeText, nullable: f.nullable }]));
        assert.equal(infoFields["j"]?.typeText, "Nullable(JSON)", `${label} info j`);
        assert.equal(infoFields["j"]?.nullable, true, `${label} info j nullable`);
        assert.equal(cols["p"], "Nullable(Tuple(Int64, String))", `${label} p`);
        assert.equal(cols["p_same"], "Nullable(Tuple(Int32, String))", `${label} p_same`);
        assert.equal(cols["np"], "Nullable(Tuple(a Int64, b String))", `${label} np`);
        assert.equal(cols["j"], "Nullable(String)", `${label} wire-projected j`);
        const localRows = qLocal.collect().toSerializableRows();
        assert.deepEqual(remote.toSerializableRows(), normalizeJson(localRows as readonly Record<string, unknown>[]), `${label} matches toLocal`);
      }

      // JIT execution check via conn.attach(...).collect({ settings: { min_count_to_compile_expression: 0 } })
      const jitNullFirst = (await conn.attach(aAgg.unionByName(bSel).sortBy("id")).collect({ settings: { min_count_to_compile_expression: 0 } })).toSerializableRows();
      const jitNonNullFirst = (await conn.attach(bSel.unionByName(aAgg).sortBy("id")).collect({ settings: { min_count_to_compile_expression: 0 } })).toSerializableRows();
      assert.deepEqual(jitNullFirst, jitNonNullFirst);
      assert.deepEqual(jitNullFirst, [
        { id: 1, p: [10, "hit"], p_same: [10, "hit"], np: [10, "hit"], j: '{"k":1}' },
        { id: 2, p: null, p_same: null, np: null, j: null },
        { id: 3, p: [30, "wide"], p_same: [31, "same"], np: [30, "wide"], j: '{"k":3}' },
      ]);
    } finally {
      await conn.disconnect();
    }
  } finally {
    db.exec(`DROP DATABASE IF EXISTS ${dbName}`);
  }
});

test("S15/buckets, S16, S27, L8, L9, L13 [fixture]: (#712, ADR 0235) EXPLAIN primary-key pruning for Nullable isIn(subquery), full 3VL truth table under transform_null_in=0/1 & JIT, pre-1970/post-2106/DST monotonic resample(), and single-scan WITH FILL incl. Enum8 & Tuple(Enum8)", async () => {
  const dbName = `chdf_712_${process.pid}`;
  db.exec(`DROP DATABASE IF EXISTS ${dbName}`);
  db.exec(`CREATE DATABASE ${dbName}`);
  try {
    db.exec(`CREATE TABLE ${dbName}.pk_nk (nk Nullable(Int32), v Int32) ENGINE = MergeTree ORDER BY nk SETTINGS allow_nullable_key = 1, index_granularity = 100`);
    db.exec(`INSERT INTO ${dbName}.pk_nk SELECT if(number >= 9000, NULL, toInt32(number)), toInt32(number) FROM numbers(10000)`);
    db.exec(`CREATE TABLE ${dbName}.pk_sub (s Nullable(Int32)) ENGINE = MergeTree ORDER BY tuple()`);
    db.exec(`INSERT INTO ${dbName}.pk_sub VALUES (150), (151), (NULL)`);

    db.exec(`CREATE TABLE ${dbName}.xs (id Int32, x Nullable(Int32), f Nullable(Float64)) ENGINE = MergeTree ORDER BY id`);
    db.exec(`INSERT INTO ${dbName}.xs VALUES (1, NULL, NULL), (2, 1, 0.0), (3, 2, -0.0), (4, 3, nan), (5, 4, 5.0)`);
    db.exec(`CREATE TABLE ${dbName}.s_empty (v Nullable(Int32), f Nullable(Float64)) ENGINE = MergeTree ORDER BY tuple()`);
    db.exec(`CREATE TABLE ${dbName}.s_null (v Nullable(Int32), f Nullable(Float64)) ENGINE = MergeTree ORDER BY tuple()`);
    db.exec(`INSERT INTO ${dbName}.s_null VALUES (NULL, NULL)`);
    db.exec(`CREATE TABLE ${dbName}.s_nan (v Nullable(Int32), f Nullable(Float64)) ENGINE = MergeTree ORDER BY tuple()`);
    db.exec(`INSERT INTO ${dbName}.s_nan VALUES (99, nan)`);
    db.exec(`CREATE TABLE ${dbName}.s_mix (v Nullable(Int32), f Nullable(Float64)) ENGINE = MergeTree ORDER BY tuple()`);
    db.exec(`INSERT INTO ${dbName}.s_mix VALUES (1, 0.0), (NULL, NULL)`);
    db.exec(`CREATE TABLE ${dbName}.s_miss (v Nullable(Int32), f Nullable(Float64)) ENGINE = MergeTree ORDER BY tuple()`);
    db.exec(`INSERT INTO ${dbName}.s_miss VALUES (99, 99.0), (NULL, NULL)`);

    db.exec(`CREATE TABLE ${dbName}.ts_mono (ts DateTime64(3, 'UTC'), ts_s DateTime('UTC'), ts_ny DateTime64(3, 'America/New_York'), d Date, d32 Date32, g Nullable(String), e Enum8('a' = 1, 'b' = 2), te Tuple(Enum8('a' = 1, 'b' = 2), Int32), v Int64) ENGINE = MergeTree ORDER BY ts SETTINGS index_granularity = 100`);
    db.exec(`INSERT INTO ${dbName}.ts_mono SELECT toDateTime64('2026-01-01 00:00:00.000', 3, 'UTC') + toIntervalSecond(number * 10), toDateTime('2026-01-01 00:00:00', 'UTC') + toIntervalSecond(number * 10), toDateTime64('2026-01-01 00:00:00.000', 3, 'America/New_York') + toIntervalSecond(number * 10), toDate('2026-01-01') + toIntervalDay(number % 30), toDate32('1969-12-25') + toIntervalDay(number % 30), if(number % 3 = 0, NULL, 's'), CAST(if(number % 2 = 0, 'a', 'b') AS Enum8('a' = 1, 'b' = 2)), tuple(CAST(if(number % 2 = 0, 'a', 'b') AS Enum8('a' = 1, 'b' = 2)), toInt32(number)), number FROM numbers(5000)`);

    db.exec(`CREATE TABLE ${dbName}.ts_edges (ts DateTime64(3, 'UTC'), ts_ny DateTime64(3, 'America/New_York'), d Date, d32 Date32, e Enum8('a' = 1, 'b' = 2), te Tuple(Enum8('a' = 1, 'b' = 2), Int32), v Int64) ENGINE = MergeTree ORDER BY ts`);
    db.exec(`INSERT INTO ${dbName}.ts_edges VALUES
      (toDateTime64('1969-12-31 23:59:59.500', 3, 'UTC'), toDateTime64('1969-12-31 22:30:00.000', 3, 'America/New_York'), toDate('1970-01-01'), toDate32('1969-12-31'), 'a', ('a', 1), 10),
      (toDateTime64('1970-01-01 00:00:00.500', 3, 'UTC'), toDateTime64('2026-03-08 06:59:59.500', 3, 'UTC'), toDate('1970-01-08'), toDate32('1970-01-01'), 'b', ('b', 2), 20),
      (toDateTime64('1970-01-01 02:00:00.000', 3, 'UTC'), toDateTime64('2026-03-08 07:00:00.500', 3, 'UTC'), toDate('2026-06-15'), toDate32('2026-06-15'), 'a', ('a', 3), 30),
      (toDateTime64('2260-06-15 12:34:56.789', 3, 'UTC'), toDateTime64('2026-11-01 05:30:00.000', 3, 'UTC'), toDate('2149-06-06'), toDate32('2149-06-06'), 'b', ('b', 4), 40)`);

    const pkNk = tableRef(dbName, "pk_nk", { nk: t.Nullable(t.Int32), v: t.Int32 });
    const pkSub = tableRef(dbName, "pk_sub", { s: t.Nullable(t.Int32) });
    const xs = tableRef(dbName, "xs", { id: t.Int32, x: t.Nullable(t.Int32), f: t.Nullable(t.Float64) });
    const tsMono = tableRef(dbName, "ts_mono", {
      ts: t.DateTime64(3, "UTC"),
      ts_s: t.DateTime("UTC"),
      ts_ny: t.DateTime64(3, "America/New_York"),
      d: t.Date,
      d32: t.Date32,
      g: t.Nullable(t.String),
      e: t.Enum8("a", "b"),
      te: t.Tuple(t.Enum8("a", "b"), t.Int32),
      v: t.Int64,
    });
    const tsEdges = tableRef(dbName, "ts_edges", {
      ts: t.DateTime64(3, "UTC"),
      ts_ny: t.DateTime64(3, "America/New_York"),
      d: t.Date,
      d32: t.Date32,
      e: t.Enum8("a", "b"),
      te: t.Tuple(t.Enum8("a", "b"), t.Int32),
      v: t.Int64,
    });

    const conn = await connect({ url: "http://127.0.0.1:8123", transport: db.transport(), databases: [dbName] });
    try {
      // 1. EXPLAIN indexes = 1 proves MergeTree primary-key pruning on Nullable isIn(subquery) filter
      const pkQuery = pkNk.filter((r) => r.nk.isIn(pkSub.select("s"))).agg(() => ({ n: count() }));
      const pkExplain = await conn.attach(pkQuery).explain({ indexes: true });
      const pkGran = /Granules:\s*(\d+)\/(\d+)/.exec(pkExplain.slice(pkExplain.indexOf("PrimaryKey")));
      assert.ok(pkGran && Number(pkGran[1]) < Number(pkGran[2]) && Number(pkGran[1]) <= 2, `expected primary-key pruning on Nullable isIn(subquery):\n${pkExplain}`);

      // 2. Full 3VL & 2VL truth table across transform_null_in = 0/1 & JIT default/0
      const expected3vl: Readonly<Record<string, readonly { id: number; xi: boolean | null; xn: boolean | null; fi: boolean | null; fn: boolean | null; w_in: boolean; w_not: boolean }[]>> = {
        s_empty: [
          { id: 1, xi: false, xn: true, fi: false, fn: true, w_in: false, w_not: true },
          { id: 2, xi: false, xn: true, fi: false, fn: true, w_in: false, w_not: true },
          { id: 3, xi: false, xn: true, fi: false, fn: true, w_in: false, w_not: true },
          { id: 4, xi: false, xn: true, fi: false, fn: true, w_in: false, w_not: true },
          { id: 5, xi: false, xn: true, fi: false, fn: true, w_in: false, w_not: true },
        ],
        s_null: [
          { id: 1, xi: false, xn: true, fi: false, fn: true, w_in: false, w_not: true },
          { id: 2, xi: false, xn: true, fi: false, fn: true, w_in: false, w_not: true },
          { id: 3, xi: false, xn: true, fi: false, fn: true, w_in: false, w_not: true },
          { id: 4, xi: false, xn: true, fi: false, fn: true, w_in: false, w_not: true },
          { id: 5, xi: false, xn: true, fi: false, fn: true, w_in: false, w_not: true },
        ],
        s_nan: [
          { id: 1, xi: null, xn: null, fi: null, fn: null, w_in: false, w_not: false },
          { id: 2, xi: false, xn: true, fi: false, fn: true, w_in: false, w_not: true },
          { id: 3, xi: false, xn: true, fi: false, fn: true, w_in: false, w_not: true },
          { id: 4, xi: false, xn: true, fi: false, fn: true, w_in: false, w_not: true },
          { id: 5, xi: false, xn: true, fi: false, fn: true, w_in: false, w_not: true },
        ],
        s_mix: [
          { id: 1, xi: null, xn: null, fi: null, fn: null, w_in: false, w_not: false },
          { id: 2, xi: true, xn: false, fi: true, fn: false, w_in: true, w_not: false },
          { id: 3, xi: false, xn: true, fi: true, fn: false, w_in: false, w_not: true },
          { id: 4, xi: false, xn: true, fi: false, fn: true, w_in: false, w_not: true },
          { id: 5, xi: false, xn: true, fi: false, fn: true, w_in: false, w_not: true },
        ],
        s_miss: [
          { id: 1, xi: null, xn: null, fi: null, fn: null, w_in: false, w_not: false },
          { id: 2, xi: false, xn: true, fi: false, fn: true, w_in: false, w_not: true },
          { id: 3, xi: false, xn: true, fi: false, fn: true, w_in: false, w_not: true },
          { id: 4, xi: false, xn: true, fi: false, fn: true, w_in: false, w_not: true },
          { id: 5, xi: false, xn: true, fi: false, fn: true, w_in: false, w_not: true },
        ],
      };

      for (const sName of Object.keys(expected3vl)) {
        const sRef = tableRef(dbName, sName, { v: t.Nullable(t.Int32), f: t.Nullable(t.Float64) });
        const q3 = xs
          .select((r) => ({
            id: r.id,
            xi: r.x.isIn(sRef.select("v")),
            xn: r.x.notIn(sRef.select("v")),
            fi: r.f.isIn(sRef.select("f")),
            fn: r.f.notIn(sRef.select("f")),
          }))
          .sortBy("id");
        const qWin = xs.filter((r) => r.x.isIn(sRef.select("v"))).select("id").sortBy("id");
        const qWnot = xs.filter((r) => r.x.notIn(sRef.select("v"))).select("id").sortBy("id");
        const qWorNot = xs.filter((r) => r.x.isIn(sRef.select("v")).or(r.id.eq(99)).not()).select("id").sortBy("id");
        const exp = expected3vl[sName]!;
        for (const transform_null_in of [0, 1]) {
          for (const min_count_to_compile_expression of [1000, 0]) {
            const settings = { transform_null_in, min_count_to_compile_expression };
            const rows3 = (await conn.attach(q3).collect({ settings })).toSerializableRows();
            assert.deepEqual(
              rows3,
              exp.map(({ id, xi, xn, fi, fn }) => ({ id, xi, xn, fi, fn })),
              `${sName} 3VL tni=${transform_null_in} jit=${min_count_to_compile_expression}`,
            );
            const inIds = (await conn.attach(qWin).collect({ settings })).toSerializableRows().map((r) => r["id"]);
            const notIds = (await conn.attach(qWnot).collect({ settings })).toSerializableRows().map((r) => r["id"]);
            const orNotIds = (await conn.attach(qWorNot).collect({ settings })).toSerializableRows().map((r) => r["id"]);
            assert.deepEqual(inIds, exp.filter((e) => e.w_in).map((e) => e.id), `${sName} WHERE isIn tni=${transform_null_in}`);
            assert.deepEqual(notIds, exp.filter((e) => e.w_not).map((e) => e.id), `${sName} WHERE notIn tni=${transform_null_in}`);
            assert.deepEqual(orNotIds, exp.filter((e) => e.w_not).map((e) => e.id), `${sName} WHERE NOT(isIn OR false) tni=${transform_null_in}`);
          }
        }
      }

      // Agg, GROUP BY, and nested isIn(subquery) under transform_null_in = 1 & JIT
      const sMix = tableRef(dbName, "s_mix", { v: t.Nullable(t.Int32) });
      const sEmpty = tableRef(dbName, "s_empty", { v: t.Nullable(t.Int32) });
      const grpQ = xs
        .assign((r) => ({ b: r.x.isIn(sMix.select("v")) }))
        .groupBy("b")
        .agg(() => ({ n: count() }))
        .sortBy("b");
      assert.deepEqual(
        (await conn.attach(grpQ).collect({ settings: { transform_null_in: 1, min_count_to_compile_expression: 0 } })).toSerializableRows(),
        [{ b: false, n: 3 }, { b: true, n: 1 }, { b: null, n: 1 }],
      );
      const nestedHit = xs
        .select((r) => ({
          id: r.id,
          h: r.x.isIn(xs.filter((y) => y.x.isIn(sMix.select("v"))).select("x")),
          e: r.x.isIn(xs.filter((y) => y.x.isIn(sEmpty.select("v"))).select("x")),
        }))
        .sortBy("id");
      assert.deepEqual(
        (await conn.attach(nestedHit).collect({ settings: { transform_null_in: 1, min_count_to_compile_expression: 0 } })).toSerializableRows(),
        [
          { id: 1, h: null, e: false },
          { id: 2, h: true, e: false },
          { id: 3, h: false, e: false },
          { id: 4, h: false, e: false },
          { id: 5, h: false, e: false },
        ],
      );

      // 3. Monotonic resample() unlocks AggregatingInOrderTransform and single-scan WITH FILL (ReadFromMergeTree = 1)
      const qMono = tsMono.resample("1m", { on: "ts" }).agg((r) => ({ s: r.v.sum() }));
      const qMonoSql = qMono.sql();
      const pipe = db.query(`EXPLAIN PIPELINE ${qMonoSql.sql}`, wireParams(qMonoSql), { optimize_aggregation_in_order: "1" }).map((r) => Object.values(r)[0] ?? "").join("\n");
      assert.match(pipe, /AggregatingInOrderTransform/, pipe);

      const qFillMono = tsMono.resample("5m", { on: "ts", fill: "zero" }).agg((r) => ({ s: r.v.sum() }));
      const qFillSql = qFillMono.sql();
      const fillPlan = db.query(`EXPLAIN ${qFillSql.sql}`, wireParams(qFillSql)).map((r) => Object.values(r)[0] ?? "").join("\n");
      assert.equal((fillPlan.match(/ReadFromMergeTree/g) ?? []).length, 1, fillPlan);
      const fillPipe = db.query(`EXPLAIN PIPELINE ${qFillSql.sql}`, wireParams(qFillSql), { optimize_aggregation_in_order: "1" }).map((r) => Object.values(r)[0] ?? "").join("\n");
      assert.match(fillPipe, /AggregatingInOrderTransform/, fillPipe);

      // 4. Pre-1970, post-2106, DST, non-nullable Enum8 (no value 0), and Tuple(Enum8, Int32) fallback correctness
      const utcHour = (await conn.attach(tsEdges.resample("1h", { on: "ts" }).agg((r) => ({ s: r.v.sum() })).sortBy("ts")).collect()).toSerializableRows();
      assert.deepEqual(utcHour.map((r) => [String(r["ts"]), r["s"]]), [
        ["1969-12-31T23:00:00.000Z", 10],
        ["1970-01-01T00:00:00.000Z", 20],
        ["1970-01-01T02:00:00.000Z", 30],
        ["2260-06-15T12:00:00.000Z", 40],
      ]);

      const nyHour = (await conn.attach(tsEdges.resample("1h", { on: "ts_ny" }).agg((r) => ({ s: r.v.sum() })).sortBy("ts_ny")).collect()).toSerializableRows();
      assert.deepEqual(nyHour.map((r) => [String(r["ts_ny"]), r["s"]]), [
        ["1970-01-01T03:00:00.000Z", 10],
        ["2026-03-08T06:00:00.000Z", 20],
        ["2026-03-08T07:00:00.000Z", 30],
        ["2026-11-01T05:00:00.000Z", 40],
      ]);

      const dWeek = (await conn.attach(tsEdges.resample("1w", { on: "d" }).agg((r) => ({ s: r.v.sum() })).sortBy("d")).collect()).toSerializableRows();
      assert.deepEqual(dWeek.map((r) => [String(r["d"]), r["s"]]), [
        ["1970-01-01T00:00:00Z", 10],
        ["1970-01-08T00:00:00Z", 20],
        ["2026-06-11T00:00:00Z", 30],
        ["2149-06-05T00:00:00Z", 40],
      ]);

      const dMonth = (await conn.attach(tsEdges.resample("1mo", { on: "d", tz: "America/New_York" }).agg((r) => ({ s: r.v.sum() })).sortBy("d")).collect()).toSerializableRows();
      assert.deepEqual(dMonth.map((r) => [String(r["d"]), r["s"]]), [
        ["1970-01-01T05:00:00Z", 30],
        ["2026-06-01T04:00:00Z", 30],
        ["2149-06-01T04:00:00Z", 40],
      ]);

      const d32Week = (await conn.attach(tsEdges.resample("1w", { on: "d32" }).agg((r) => ({ s: r.v.sum() })).sortBy("d32")).collect()).toSerializableRows();
      assert.deepEqual(d32Week.map((r) => [String(r["d32"]), r["s"]]), [
        ["1969-12-25T00:00:00Z", 10],
        ["1970-01-01T00:00:00Z", 20],
        ["2026-06-11T00:00:00Z", 30],
        ["2149-06-05T00:00:00Z", 40],
      ]);

      // Non-nullable Enum8 (values 1, 2 — no 0!) via WITH FILL + locf AND Tuple(Enum8, Int32) via CTE fallback
      const enumLocf = (
        await conn
          .attach(
            tsEdges
              .filter((r) => r.ts.lt("1970-01-02T00:00:00.000Z"))
              .resample("1h", { on: "ts", fill: "locf" })
              .agg((r) => ({
                e: r.e.any().coalesce(lit("a", t.Enum8("a", "b"))),
                te: r.te.any().coalesce(lit(["a", 0] as const, t.Tuple(t.Enum8("a", "b"), t.Int32))),
              }))
              .sortBy("ts"),
          )
          .collect({ settings: { min_count_to_compile_expression: 0 } })
      ).toSerializableRows();
      assert.deepEqual(enumLocf.map((r) => [String(r["ts"]), r["e"], r["te"]]), [
        ["1969-12-31T23:00:00.000Z", "a", ["a", 1]],
        ["1970-01-01T00:00:00.000Z", "b", ["b", 2]],
        ["1970-01-01T01:00:00.000Z", "b", ["b", 2]],
        ["1970-01-01T02:00:00.000Z", "a", ["a", 3]],
      ]);

      const enumOnlyLocf = (
        await conn
          .attach(
            tsEdges
              .filter((r) => r.ts.lt("1970-01-02T00:00:00.000Z"))
              .resample("1h", { on: "ts", fill: "locf" })
              .agg((r) => ({ e: r.e.any().coalesce(lit("a", t.Enum8("a", "b"))) }))
              .sortBy("ts"),
          )
          .collect({ settings: { min_count_to_compile_expression: 0 } })
      ).toSerializableRows();
      assert.deepEqual(enumOnlyLocf.map((r) => [String(r["ts"]), r["e"]]), [
        ["1969-12-31T23:00:00.000Z", "a"],
        ["1970-01-01T00:00:00.000Z", "b"],
        ["1970-01-01T01:00:00.000Z", "b"],
        ["1970-01-01T02:00:00.000Z", "a"],
      ]);
    } finally {
      await conn.disconnect();
    }
  } finally {
    db.exec(`DROP DATABASE IF EXISTS ${dbName}`);
  }
});

test("L8, L9, L11 [fixture]: #715 Wave D2 live HTTP Connection.insert(), Connection.exec(), Refreshable MV synthesis, and synthesizeBackfill round-trip cleanly", async () => {
  const url = process.env["CHDF_ENGINE_URL"];
  if (!url) return;
  const { encodeArrowStream } = await import("../src/arrow.ts");
  const { synthesizeBackfill, synthesizeMv } = await import("../src/seal.ts");
  const dbName = `chdf_w715_${Date.now()}_${Math.floor(Math.random() * 10000)}`;
  db.exec(`DROP DATABASE IF EXISTS ${dbName}`);
  db.exec(`CREATE DATABASE ${dbName}`);
  try {
    const ch = await connect({ url, database: dbName });
    try {
      // 1. Create schema via exec({ sql, params? }) including hostile column name and Enum8.
      await ch.exec({
        sql: `CREATE TABLE \`${dbName}\`.\`orders\` (
          \`d\` Date,
          \`id\` Int32,
          \`user_id\` Int32,
          \`side\` Enum8('buy' = 1, 'sell' = 2),
          \`amount\` Float64,
          \`note\` Nullable(String)
        ) ENGINE = MergeTree PARTITION BY toYYYYMM(d) ORDER BY (d, id)`,
      });
      await ch.exec({
        sql: `CREATE TABLE \`${dbName}\`.\`users\` (
          \`user_id\` Int32,
          \`tier\` String
        ) ENGINE = MergeTree ORDER BY user_id`,
      });
      await ch.exec({
        sql: `CREATE TABLE \`${dbName}\`.\`orders_copy\` AS \`${dbName}\`.\`orders\``,
      });

      // 2. ch.insert() with rows (ArrowStream), Table, AsyncIterable, and raw ArrowStream Uint8Array bytes!
      const insRows = await ch.insert(`${dbName}.orders`, [
        { d: "2026-01-15", id: 1, user_id: 10, side: "buy", amount: 100.5, note: "row1" },
        { d: "2026-01-16", id: 2, user_id: 20, side: "sell", amount: 50.0, note: null },
        { d: "2026-02-10", id: 3, user_id: 10, side: "buy", amount: 200.0, note: "feb" },
      ], { batchRows: 2 });
      assert.equal(insRows.format, "arrow");
      assert.equal(insRows.batches, 2);
      assert.equal(insRows.rowsWritten, 3n);

      await ch.insert([dbName, "users"], [
        { user_id: 10, tier: "gold" },
        { user_id: 20, tier: "silver" },
      ]);

      // Reject Enum / unknown col / nullability loudly before write.
      await assert.rejects(() => ch.insert(`${dbName}.orders`, [{ d: "2026-01-15", id: 9, user_id: 10, side: "invalid", amount: 1 }] as never), (e: unknown) => e instanceof ChdfError && e.code === "E-VALUE");
      await assert.rejects(() => ch.insert(`${dbName}.orders`, [{ d: "2026-01-15", id: 9, user_id: 10, side: "buy", amount: 1, nope: 1 }] as never), (e: unknown) => e instanceof ChdfError && e.code === "E-NAME");

      // Verify client-side cache invalidation on live HTTP insert (separate from ClickHouse server-side use_query_cache).
      const ordersTbl = await ch.table(dbName, "orders").open();
      const usersTbl = await ch.table(dbName, "users").open();
      const copyTbl = await ch.table(dbName, "orders_copy").open();
      const cachedCnt = ordersTbl.agg((r) => ({ n: count() })).cached("1m");
      assert.equal(String(await cachedCnt.scalar("n")), "3");
      assert.equal(ch.cache.stats().entries, 1);
      const missesBeforeIns = ch.cache.stats().misses;
      await ch.insert(ordersTbl, [{ d: "2026-02-11", id: 4, user_id: 20, side: "sell", amount: 75.0, note: "new" }]);
      assert.equal(ch.cache.stats().entries, 0, "insert() must evict client-side cache entry for target table");
      assert.equal(String(await ordersTbl.count()), "4");
      assert.equal(String(await cachedCnt.scalar("n", { settings: { use_query_cache: 0 } })), "4");
      assert.ok(ch.cache.stats().misses > missesBeforeIns, "re-reading after insert() must miss client cache");

      // Insert Table, AsyncIterable, and raw ArrowStream bytes (into orders_copy).
      const collected = await ordersTbl.filter((r) => r.id!.eq(1)).collect();
      await ch.insert(copyTbl, collected);
      await ch.insert(copyTbl, encodeArrowStream(collected));
      async function* stream() {
        yield [{ d: "2026-01-20", id: 5, user_id: 10, side: "buy", amount: 10, note: "async" }];
      }
      await ch.insert(`${dbName}.orders_copy`, stream());
      // JSONEachRow fallback + asyncInsert + waitForAsyncInsert.
      await ch.insert(`${dbName}.orders_copy`, [{ d: "2026-01-21", id: 6, user_id: 20, side: "sell", amount: 20, note: "json" }], {
        format: "json",
        asyncInsert: true,
        waitForAsyncInsert: true,
      });
      assert.equal(String(await copyTbl.count()), "4");

      // 3. ch.exec(frame.insertInto(target)) + client cache invalidation + parameterized exec.
      const cachedCopyCnt = copyTbl.agg((r) => ({ n: count() })).cached("1m");
      assert.equal(String(await cachedCopyCnt.scalar("n", { settings: { use_query_cache: 0 } })), "4");
      const entriesBeforeExec = ch.cache.stats().entries;
      assert.ok(entriesBeforeExec >= 1);
      const execIns = await ch.exec(ordersTbl.filter((r) => r.id!.eq(3)).insertInto(copyTbl));
      assert.deepEqual(execIns.invalidatedTables, [`${dbName}.orders_copy`]);
      assert.ok(ch.cache.stats().entries < entriesBeforeExec, "exec(insertInto) must evict target table client cache tag");
      assert.equal(String(await cachedCopyCnt.scalar("n", { settings: { use_query_cache: 0 } })), "5");

      await ch.exec({
        sql: `INSERT INTO \`${dbName}\`.\`orders_copy\` (\`d\`, \`id\`, \`user_id\`, \`side\`, \`amount\`, \`note\`) VALUES ({d:Date}, {id:Int32}, {uid:Int32}, {side:String}, {amt:Float64}, {note:Nullable(String)})`,
        params: { d: "2026-02-12", id: 7, uid: 10, side: "buy", amt: 30.25, note: "bound'val" },
      });
      assert.equal(String(await copyTbl.count()), "6");

      // 4. Refreshable MV synthesis on multi-table join + window + qualify, created & refreshed live!
      const joinedTop = ordersTbl
        .join(usersTbl, { on: ["user_id"] })
        .expect(law.unique("id"), { assume: true })
        .assign((r) => ({ rn: rowNumber({ orderBy: [desc(r.amount!), desc(r.id!)] }).over({ by: r.tier }) }))
        .qualify((r) => r.rn!.eq(1))
        .select("id", "tier", "amount");
      const rmv = synthesizeMv(joinedTop, {
        mode: "refreshable",
        database: dbName,
        tableName: "top_by_tier",
        viewName: "top_by_tier_rmv",
        orderBy: ["tier", "id"],
        refresh: { every: "1 HOUR", empty: true },
      });
      await ch.exec({ sql: rmv.tableDdl });
      await ch.exec({ sql: rmv.viewDdl });
      await ch.exec({ sql: `SYSTEM REFRESH VIEW \`${dbName}\`.\`top_by_tier_rmv\`` });
      await ch.exec({ sql: `SYSTEM WAIT VIEW \`${dbName}\`.\`top_by_tier_rmv\`` });
      const rmvRows = (await ch.attach(rmv.readFrame! as never).sortBy("tier").collect()).toSerializableRows();
      assert.deepEqual(rmvRows, [
        { id: 3, tier: "gold", amount: 200 },
        { id: 4, tier: "silver", amount: 75 },
      ]);

      // 5. synthesizeBackfill: insert & replacePartition executed step-by-step via ch.exec!
      await ch.exec({ sql: `CREATE TABLE \`${dbName}\`.\`orders_bf\` AS \`${dbName}\`.\`orders\`` });
      const bfInsert = synthesizeBackfill(ordersTbl, `${dbName}.orders_bf`, {
        partitionColumn: "d",
        partitionBy: "toYYYYMM(d)",
        partitions: [202601, 202602],
      });
      for (const step of bfInsert.steps) {
        for (const stmt of step.statements) await ch.exec(stmt);
      }
      assert.equal(String(await (await ch.table(dbName, "orders_bf").open()).count()), "4");

      const bfReplace = synthesizeBackfill(ordersTbl, `${dbName}.orders_bf`, {
        partitionColumn: "d",
        partitionBy: "toYYYYMM(d)",
        mode: "replacePartition",
        partitions: [202601],
      });
      for (const step of bfReplace.steps) {
        for (const stmt of step.statements) await ch.exec(stmt);
      }
      // Atomic replacement keeps count === 4 (no duplicates in partition 202601!).
      assert.equal(String(await (await ch.table(dbName, "orders_bf").open()).count()), "4");
    } finally {
      await ch.disconnect();
    }
  } finally {
    db.exec(`DROP DATABASE IF EXISTS ${dbName}`);
  }
});




test("L4, L5, L8, L9, S2, S26 [fixture]: (#717) live sealed JSON/NDJSON REST, streaming RowBinary, parameterized .after(cursor), and 9 domain pack expansions", async () => {
  const { seal } = await import("../src/seal.ts");
  const { createSealedHandler, createSealedClient, decodeCursor } = await import("../src/sealed.ts");
  const { counterRate, histogramQuantiles } = await import("../src/packs/otel.ts");
  const { retrievalMetrics, conversationSummary } = await import("../src/packs/genai.ts");
  const { userPaths, cohortLtv } = await import("../src/packs/analytics.ts");
  const { replicaHealth, diskCacheHealth, dictionaryHealth } = await import("../src/packs/ops.ts");

  const dbName = `chdf_w717_${process.pid}_${Math.floor(Math.random() * 1e6)}`;
  const serverUrl = process.env["CHDF_ENGINE_URL"];
  db.exec(`CREATE DATABASE IF NOT EXISTS ${dbName}`);
  try {
    db.exec(`CREATE TABLE ${dbName}.items (ts DateTime64(3, 'UTC'), id UInt64, note Nullable(String), amt Decimal(18, 2)) ENGINE = MergeTree ORDER BY (ts, id)`);
    db.exec(`INSERT INTO ${dbName}.items VALUES
      ('2026-01-01 00:00:00.000', 9007199254740993, NULL, 10.50),
      ('2026-01-01 00:00:00.000', 9007199254740994, 'b', 20.25),
      ('2026-01-01 00:00:01.000', 9007199254740995, 'c', 30.00),
      ('2026-01-01 00:00:02.000', 9007199254740996, NULL, 40.75)`);

    db.exec(`CREATE TABLE ${dbName}.counters (service String, timestamp DateTime64(3, 'UTC'), value Float64) ENGINE = MergeTree ORDER BY (service, timestamp)`);
    db.exec(`INSERT INTO ${dbName}.counters VALUES
      ('api', '2026-01-01 00:00:00.000', 100),
      ('api', '2026-01-01 00:00:10.000', 150),
      ('api', '2026-01-01 00:00:20.000', 20)`);

    db.exec(`CREATE TABLE ${dbName}.hist (service String, explicit_bounds Array(Float64), bucket_counts Array(UInt64)) ENGINE = MergeTree ORDER BY service`);
    db.exec(`INSERT INTO ${dbName}.hist VALUES ('api', [10, 50, 100], [2, 6, 2, 0])`);

    db.exec(`CREATE TABLE ${dbName}.rag (index_name String, retrieval_latency_ms Float64, chunks_retrieved UInt32, context_tokens UInt32, max_context_tokens UInt32, top_score Float64, hit UInt8) ENGINE = MergeTree ORDER BY index_name`);
    db.exec(`INSERT INTO ${dbName}.rag VALUES ('docs', 10, 4, 400, 1000, 0.9, 1), ('docs', 30, 6, 600, 1000, 0.7, 0)`);

    db.exec(`CREATE TABLE ${dbName}.turns (session_id String, timestamp DateTime64(3, 'UTC'), input_tokens UInt32, output_tokens UInt32, cost_usd Float64, status String) ENGINE = MergeTree ORDER BY (session_id, timestamp)`);
    db.exec(`INSERT INTO ${dbName}.turns VALUES
      ('s1', '2026-01-01 00:00:00.000', 100, 20, 0.01, 'OK'),
      ('s1', '2026-01-01 00:00:30.000', 200, 40, 0.02, 'ERROR'),
      ('s2', '2026-01-01 00:01:00.000', 50, 10, 0.005, 'OK')`);

    db.exec(`CREATE TABLE ${dbName}.events (user_id String, ts DateTime64(3, 'UTC'), event String) ENGINE = MergeTree ORDER BY (user_id, ts)`);
    db.exec(`INSERT INTO ${dbName}.events VALUES
      ('u1', '2026-01-01 00:00:00.000', 'home'),
      ('u1', '2026-01-01 00:01:00.000', 'search'),
      ('u1', '2026-01-01 00:02:00.000', 'buy'),
      ('u2', '2026-01-01 00:00:00.000', 'home'),
      ('u2', '2026-01-01 00:01:00.000', 'exit')`);

    db.exec(`CREATE TABLE ${dbName}.orders (user_id String, ts DateTime64(3, 'UTC'), revenue Float64) ENGINE = MergeTree ORDER BY (user_id, ts)`);
    db.exec(`INSERT INTO ${dbName}.orders VALUES
      ('u1', '2026-01-05 00:00:00.000', 10),
      ('u1', '2026-02-05 00:00:00.000', 30),
      ('u2', '2026-01-10 00:00:00.000', 20)`);

    const itemsRef = tableRef(dbName, "items", {
      ts: t.DateTime64(3, "UTC"),
      id: t.UInt64,
      note: t.Nullable(t.String),
      amt: t.Decimal(18, 2),
    });

    const conn = serverUrl
      ? await connect({ url: serverUrl })
      : await connect({ url: "http://engine.invalid", transport: db.transport() });
    try {
      const settingsList: readonly (Readonly<Record<string, string | number | boolean>> | undefined)[] = [
        undefined,
        { min_count_to_compile_expression: 0 },
      ];
      for (const settings of settingsList) {
        if (!serverUrl) {
          // Run via connected embedded chdb transport so bound parameters are passed (L8).
          const cr = await conn.attach(
            tableRef(dbName, "counters", { service: t.String, timestamp: t.DateTime64(3, "UTC"), value: t.Float64 })
              .withRoles({ entityKeys: ["service"], eventTime: "timestamp", uniqueOrder: true })
              .pipe(counterRate({ by: "service" }))
              .sortBy("timestamp"),
          ).collect();
          assert.equal(cr.numRows, 3);
          const p1 = await conn.attach(itemsRef.sortBy("ts", "id").limit(2)).collect();
          assert.equal(p1.numRows, 2);
          const c1 = p1.nextCursor(["ts", "id"])!;
          const d1 = decodeCursor(c1);
          assert.equal(d1["id"], 9007199254740994n);
          const p2 = await conn.attach(itemsRef.sortBy("ts", "id").after(d1 as never).limit(2)).collect();
          assert.equal(p2.numRows, 2);
          assert.deepEqual(p2.col("id").toArray(), [9007199254740995n, 9007199254740996n]);
          break;
        }
        const opt = settings ? { settings } : {};
        const qExec = (f: unknown) => conn.attach(f as never);

        // 1. Sealed parameterized .after(cursor) with nullable & composite sort keys!
        const pagedQ = itemsRef
          .sortBy("ts", "id")
          .after({ ts: param.optional("after_ts", t.DateTime64(3, "UTC")), id: param.optional("after_id", t.UInt64) })
          .limit(2);
        const sealed = seal({ itemsPage: pagedQ }, { target: "endpoints" });
        const handler = createSealedHandler(sealed.endpoints!, { url: serverUrl });
        const client = createSealedClient(sealed.manifest, {
          url: "http://gw.invalid",
          fetch: ((input: RequestInfo | URL, init?: RequestInit) => handler(new Request(input, init))) as typeof globalThis.fetch,
          arrow: false,
        });

        const p1 = await client.run("itemsPage", {}, opt);
        assert.equal(p1.numRows, 2);
        const c1 = p1.nextCursor(["ts", "id"])!;
        const d1 = decodeCursor(c1);
        assert.equal(d1["id"], 9007199254740994n);
        const p2 = await client.run("itemsPage", { after_ts: d1["ts"] as never, after_id: d1["id"] as never }, opt);
        assert.equal(p2.numRows, 2);
        assert.deepEqual(p2.col("id").toArray(), [9007199254740995n, 9007199254740996n]);

        // 2. REST JSON lossless BigInt/Decimal + NDJSON streaming through createSealedHandler!
        const route = sealed.endpoints![0]!.route;
        const rJson = await handler(new Request(`http://gw.invalid${route}`, { headers: { accept: "application/json" } }));
        assert.equal(rJson.status, 200);
        const jBody = (await rJson.json()) as { rowCount: number; rows: Record<string, unknown>[] };
        assert.equal(jBody.rowCount, 2);
        assert.equal(jBody.rows[0]!["id"], "9007199254740993");
        assert.equal(jBody.rows[0]!["amt"], "10.50");

        const rNd = await handler(new Request(`http://gw.invalid${route}`, { headers: { accept: "application/x-ndjson" } }));
        assert.equal(rNd.status, 200);
        const ndLines = (await rNd.text()).trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
        assert.equal(ndLines.length, 2);
        assert.equal(ndLines[1]!["id"], "9007199254740994");

        // 3. Incremental RowBinary streaming in SealedClient.stream().
        const streamedIds: unknown[] = [];
        for await (const batch of client.stream("itemsPage", {}, opt)) {
          streamedIds.push(...batch.col("id").toArray());
        }
        assert.deepEqual(streamedIds, [9007199254740993n, 9007199254740994n]);

        // 4. All 9 domain pack macros live on ClickHouse 26.8 & latest!
        const crRows = (await qExec(tableRef(dbName, "counters", { service: t.String, timestamp: t.DateTime64(3, "UTC"), value: t.Float64 }).withRoles({ entityKeys: ["service"], eventTime: "timestamp", uniqueOrder: true }).pipe(counterRate({ by: "service" })).sortBy("timestamp")).collect(opt)).toObjects();
        assert.deepEqual(crRows.map((r) => [r["increase"], r["rate"], r["is_reset"]]), [[null, null, false], [50, 5, false], [20, 2, true]]);

        const hqRow = (await qExec(tableRef(dbName, "hist", { service: t.String, explicit_bounds: t.Array(t.Float64), bucket_counts: t.Array(t.UInt64) }).pipe(histogramQuantiles({ bounds: [10, 50, 100], by: "service", quantiles: [0.5, 0.9] }))).collect(opt)).one();
        assert.equal(hqRow["count"], 10);
        assert.equal(hqRow["p50"], 30);
        assert.equal(hqRow["p90"], 75);

        const ragRow = (await qExec(tableRef(dbName, "rag", { index_name: t.String, retrieval_latency_ms: t.Float64, chunks_retrieved: t.UInt32, context_tokens: t.UInt32, max_context_tokens: t.UInt32, top_score: t.Float64, hit: t.UInt8 }).pipe(retrievalMetrics({ by: "index_name", quantiles: [0.5] }))).collect(opt)).one();
        assert.equal(ragRow["retrieval_count"], 2n);
        assert.equal(ragRow["hit_rate"], 0.5);

        const convRows = (await qExec(tableRef(dbName, "turns", { session_id: t.String, timestamp: t.DateTime64(3, "UTC"), input_tokens: t.UInt32, output_tokens: t.UInt32, cost_usd: t.Float64, status: t.String }).pipe(conversationSummary())).collect(opt)).toObjects();
        assert.equal(convRows.length, 2);
        assert.equal(convRows[0]!["token_growth"], 120);
        assert.equal(convRows[0]!["ended_with_error"], true);

        const upRows = (await qExec(tableRef(dbName, "events", { user_id: t.String, ts: t.DateTime64(3, "UTC"), event: t.String }).withRoles({ entityKeys: ["user_id"], eventTime: "ts", uniqueOrder: true }).pipe(userPaths({ maxSteps: 3, topN: 5 }))).collect(opt)).toObjects();
        assert.equal(upRows[0]!["path"], "home -> exit");
        assert.equal(upRows[1]!["path"], "home -> search -> buy");

        const ltvRows = (await qExec(tableRef(dbName, "orders", { user_id: t.String, ts: t.DateTime64(3, "UTC"), revenue: t.Float64 }).pipe(cohortLtv({ unit: "month", maxAge: 2 }))).collect(opt)).toObjects();
        assert.equal(ltvRows[0]!["ltv"], 15);
        assert.equal(ltvRows[1]!["ltv"], 30);

        // Live system.* checks (0 rows okay for system.replicas / system.dictionaries on fresh single-node container).
        await qExec(tableRef("system", "replicas", { database: t.String, table: t.String, is_readonly: t.UInt8, is_session_expired: t.UInt8, queue_size: t.UInt32, absolute_delay: t.UInt32, total_replicas: t.UInt8, active_replicas: t.UInt8 }).pipe(replicaHealth())).collect(opt);
        const disks = await qExec(tableRef("system", "disks", { name: t.String, free_space: t.UInt64, total_space: t.UInt64, unreserved_space: t.UInt64, keep_free_space: t.UInt64, type: t.String }).pipe(diskCacheHealth())).collect(opt);
        assert.ok(disks.numRows >= 1);
        await qExec(tableRef("system", "dictionaries", { database: t.String, name: t.String, status: t.String, bytes_allocated: t.UInt64, element_count: t.UInt64, last_exception: t.String }).pipe(dictionaryHealth())).collect(opt);

        // Nullable sort key pagination with nullsFirst & nullsLast via cursor tokens (S2),
        // and verify S26 rejects nullable param.optional() slots clearly with E-PARAM.
        assert.throws(
          () =>
            itemsRef
              .sortBy(asc("note", { nulls: "first" }), "id")
              .after({ note: param.optional("after_note", t.Nullable(t.String)), id: param.optional("after_id", t.UInt64) }),
          (e: unknown) => e instanceof ChdfError && e.code === "E-PARAM",
        );
        const nf1 = await qExec(itemsRef.sortBy(asc("note", { nulls: "first" }), "id").limit(2)).collect(opt);
        assert.deepEqual(nf1.col("note").toArray(), [null, null]);
        const nf2 = await qExec(
          itemsRef.sortBy(asc("note", { nulls: "first" }), "id").after(nf1.nextCursor(["note", "id"])!).limit(2),
        ).collect(opt);
        assert.deepEqual(nf2.col("note").toArray(), ["b", "c"]);

        const nl1 = await qExec(itemsRef.sortBy(asc("note", { nulls: "last" }), "id").limit(2)).collect(opt);
        assert.deepEqual(nl1.col("note").toArray(), ["b", "c"]);
        const nl2 = await qExec(
          itemsRef.sortBy(asc("note", { nulls: "last" }), "id").after(nl1.nextCursor(["note", "id"])!).limit(2),
        ).collect(opt);
        assert.deepEqual(nl2.col("note").toArray(), [null, null]);
      }
    } finally {
      await conn.disconnect();
    }
  } finally {
    db.exec(`DROP DATABASE IF EXISTS ${dbName}`);
  }
});
