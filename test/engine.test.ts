// Does the SQL mean what the spec says? Checked on a real ClickHouse, embedded,
// under each value of the session settings a lowering must not depend on (L9).
// Expected values are pinned literals, worked out by hand from test/fixture.ts.

import assert from "node:assert/strict";
import { test } from "node:test";
import { inspect } from "node:util";
import { count, lit, param, t, tableRef, wireParams, type BindValue } from "../src/index.ts";
import { corpus } from "./corpus.ts";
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

test("S14 [fixture]: neg, abs, widen and pow mean what they say, whatever the session says", () => {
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

test("§3.1 rule 3, L8: canonical text survives the wire, for every type that takes a literal", () => {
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
  }
  // One second has no wire form yet: the server reads "-0.500" as +0.500. It is refused by name, not sent.
  const lastSecond = trades.select(() => ({ v: lit("1969-12-31T23:59:59.500Z", t.DateTime64(3, "UTC")) })).sql();
  assert.equal(lastSecond.params[0]?.value, "-500");
  assert.throws(() => wireParams(lastSecond), /E-CAPABILITY/);
  assert.deepEqual(db.query("SELECT toUnixTimestamp64Milli({p:DateTime64(3, 'UTC')}) AS ms", { p: "-0.500" }), [{ ms: "500" }], "if this fails the server has changed, and the refusal can go");
});

test("L8, S25 [fixture]: a bound list reaches the server as a list of its type, numbers included", () => {
  const qty = (list: BindValue, on: "qty" | "price" | "symbol" | "ts") =>
    db.run(trades.filter((r) => (r[on] as typeof r.qty).isIn(param("list"))).bind({ list }).select("qty").sortBy("qty")).map((row) => row["qty"]);
  assert.deepEqual(qty([1, 5, 4_000_000_000], "qty"), ["1", "5"]);
  assert.deepEqual(qty([10, 40, NaN, -Infinity, 1e21, -0], "price"), ["3", "5"]);
  assert.deepEqual(qty(["QQQ", "it's", "a,b", "[", "\\"], "symbol"), ["2", "3"]);
  assert.deepEqual(qty(["2026-10-05T14:33:00.500Z", new Date("2026-10-05T14:30:00Z")], "ts"), ["3", "5"]);
  assert.deepEqual(qty([], "qty"), []);
});

test("L8 [fixture]: every value in the injection corpus reaches the server as itself", () => {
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

test("L8 [fixture]: every name in the injection corpus that is a name reaches the server as itself", () => {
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
