// Does the SQL mean what the spec says? Checked on a real ClickHouse, embedded,
// under each value of the session settings a lowering must not depend on (L9).
// Expected values are pinned literals, worked out by hand from test/fixture.ts.

import assert from "node:assert/strict";
import { test } from "node:test";
import { count, param, t, tableRef, type BindValue } from "../src/index.ts";
import { engine, trades } from "./fixture.ts";

const db = engine();
const both = [0, 1] as const;

test("the engine is ClickHouse 26 or later", () => {
  assert.ok(Number(db.version().split(".")[0]) >= 26, db.version());
});

test("filter, group and reduce give the pinned values", () => {
  const frame = trades
    .groupBy("symbol")
    .agg((r) => ({ n: count(), volume: r.qty.sum(), mean_px: r.price.mean(), fees: r.fee.sum(), with_fee: r.fee.count(), vwap: r.price.mul(r.qty).sum().div(r.qty.sum()) }))
    .sortBy("symbol");
  assert.deepEqual(db.run(frame), [
    { symbol: "QQQ", n: "2", volume: "5", mean_px: "35", fees: "0.25", with_fee: "1", vwap: "36" },
    { symbol: "SPY", n: "2", volume: "6", mean_px: "15", fees: "0.5", with_fee: "1", vwap: "11.666666666666666" },
  ]);
});

test("S4 [fixture]: over no rows, counts and sums are 0 and the rest are NULL, whatever the session says", () => {
  const frame = trades
    .filter((r) => r.qty.gt(1000))
    .agg((r) => ({ n: count(), nf: r.fee.count(), u: r.qty.nunique(), s: r.qty.sum(), fs: r.fee.sum(), mean: r.price.mean(), lo: r.qty.min(), hi: r.price.max(), q: r.price.quantile(0.5) }));
  for (const value of both) {
    assert.deepEqual(db.run(frame, { aggregate_functions_null_for_empty: value }), [
      { n: "0", nf: "0", u: "0", s: "0", fs: "0", mean: null, lo: null, hi: null, q: null },
    ]);
  }
});

test("S3, S11 [fixture]: NULL is skipped, rows are counted apart from values, and quantiles are exact", () => {
  const frame = trades.agg((r) => ({ rows: count(), fees: r.fee.count(), venues: r.venue.nunique(), median_px: r.price.median(), median_qty: r.qty.quantile(0.5), buys: count().where(r.side.is.BUY), buy_qty: r.qty.sum().where(r.side.is.BUY) }));
  assert.deepEqual(db.run(frame), [{ rows: "4", fees: "2", venues: "2", median_px: "25", median_qty: "2.5", buys: "3", buy_qty: "10" }]);
});

test("S14 [fixture]: / is true division, whatever the session says about integers", () => {
  const frame = trades.agg((r) => ({ per_row: r.qty.sum().div(count()) }));
  for (const value of both) {
    assert.deepEqual(db.run(frame, { sql_compatible_division_for_integers: value }), [{ per_row: "2.75" }]);
  }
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

test("S15 [fixture]: a range is half-open, to the tick", () => {
  const n = (from: string, to: string) => db.run(trades.filter((r) => r.ts.inRange(from, to)).agg(() => ({ n: count() })))[0]?.["n"];
  assert.equal(n("2026-10-05T14:31:00Z", "2026-10-05T14:33:00.500Z"), "2");
  assert.equal(n("2026-10-05T14:31:00Z", "2026-10-05T14:33:00.501Z"), "3");
  assert.equal(n("2026-10-05T16:31:00+02:00", "2026-10-05T14:31:00.001Z"), "1");
});

test("S25, S26 [fixture]: parameters bind by type, and an omitted one removes its criterion", () => {
  const frame = trades.filter((r) => [r.side.eq(param("side")), r.symbol.isIn(param.optional("symbols")), r.qty.between(param.optional("lo"), param.optional("hi"))]).agg(() => ({ n: count() }));
  const n = (values: Record<string, BindValue>) => db.run(frame.bind(values))[0]?.["n"];
  assert.equal(n({ side: "BUY", symbols: undefined, lo: undefined, hi: undefined }), "3");
  assert.equal(n({ side: "BUY", symbols: ["QQQ"], lo: undefined, hi: undefined }), "2");
  assert.equal(n({ side: "BUY", symbols: ["QQQ", "SPY"], lo: 3, hi: undefined }), "2");
  assert.equal(n({ side: "BUY", symbols: undefined, lo: 2, hi: 3 }), "2");
});

test("§4.4: value lists are ordinary plans", () => {
  assert.deepEqual(db.run(trades.valueCounts("symbol")), [{ value: "QQQ", count: "2" }, { value: "SPY", count: "2" }]);
  assert.deepEqual(db.run(trades.valueCounts("side")), [{ value: "BUY", count: "3" }, { value: "SELL", count: "1" }]);
  assert.deepEqual(db.run(trades.distinctValues("venue")), [{ value: "ARCA" }, { value: "NYSE" }, { value: null }]);
  assert.deepEqual(db.run(trades.distinctValues("venue", { dropNull: true })), [{ value: "ARCA" }, { value: "NYSE" }]);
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
