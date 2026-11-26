// Does the SQL mean what the spec says? Checked on a real ClickHouse, embedded,
// under each value of the session settings a lowering must not depend on (L9).
// Expected values are pinned literals, worked out by hand from test/fixture.ts.

import assert from "node:assert/strict";
import { test } from "node:test";
import { inspect } from "node:util";
import { count, lit, param, t, tableRef, wireParams, type BindValue } from "../src/index.ts";
import { corpus } from "./corpus.ts";
import { setParams } from "../dogfood/engine.ts";
import { engine, trades, wide } from "./fixture.ts";
import { rng } from "./generate.ts";

const db = engine();
const both = [0, 1] as const;

/** 64 symbols K00 to K63 in a table sorted by them, one granule each, with qty the number: what a presence flag is read on (S26). Made once. */
let keyedTable: ReturnType<typeof tableRef<{ sym: typeof t.String; qty: typeof t.UInt32 }>> | undefined;
function flagged() {
  if (keyedTable) return keyedTable;
  db.exec("CREATE TABLE market.flagged (sym String, qty UInt32) ENGINE = MergeTree ORDER BY sym SETTINGS index_granularity = 1");
  db.exec("INSERT INTO market.flagged SELECT concat('K', leftPad(toString(number), 2, '0')), number FROM numbers(64)");
  return (keyedTable = tableRef("market", "flagged", { sym: t.String, qty: t.UInt32 }));
}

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
  // 11 over 4, both integers. `intDiv` gives 2, and so would `/` under an integer-division session.
  const frame = trades.agg((r) => ({ per_row: r.qty.sum().div(count()) }));
  const truly = [{ per_row: "2.75" }];
  // On every server, under the session as it is: the baseline has no setting that could change `/`, and is held to the same answer.
  assert.deepEqual(db.run(frame), truly);
  assert.deepEqual(db.query(`SELECT toTypeName(per_row) AS type FROM (${frame.sql().sql})`, wireParams(frame.sql())), [{ type: "Float64" }]);
  // And under each value of the setting, on every server that has it (§14: `run` pins a setting where it exists).
  const pinned = Object.keys(db.existing({ sql_compatible_division_for_integers: 1 })).length;
  assert.equal(pinned, Number(db.query("SELECT count() AS n FROM system.settings WHERE name = 'sql_compatible_division_for_integers'")[0]?.["n"]), "the pin is dropped only where the server has no such setting");
  for (const value of both) {
    assert.deepEqual(db.run(frame, { sql_compatible_division_for_integers: value }), truly);
    if (pinned) assert.deepEqual(db.query(`SELECT intDiv(11, 4) AS whole, getSetting('sql_compatible_division_for_integers') AS pin SETTINGS sql_compatible_division_for_integers = ${value}`), [{ whole: "2", pin: value ? "true" : "false" }]);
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

test("S14, S24 [fixture]: an integer of 128 bits or more beside a float and under pow, and neg of UInt64 and UInt128, give the contracts' answer, whatever the session says (decisions/0026)", () => {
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

test("S26 [fixture]: the server folds a presence flag before it reads the key, and refuses an unset substitution", () => {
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

test("S26 [fixture]: an optional parameter left unbound compiles behind its presence flag: sent as omitted or set it gives the rows of the query with the criterion removed or bound, and reads the key as that query does", () => {
  // What `sql()` writes for spec §10's presence flags, on real values.
  const keyed = flagged();
  const p = (name: string) => param.optional(name);
  const total = (frame: typeof keyed) => frame.agg((r) => ({ s: r.qty.sum(), n: count() }));
  const row = (s: number, n: number) => [{ s: String(s), n: String(n) }];
  /** A frame, the values that set its parameters, and the pinned answer for each set of them that is sent: "" is none. */
  const cases: readonly (readonly [what: string, frame: ReturnType<typeof total>, values: Record<string, BindValue>, answers: Record<string, ReturnType<typeof row>>])[] = [
    ["beside an and", total(keyed.filter((r) => r.sym.eq(p("a")))), { a: "K07" }, { "": row(2016, 64), a: row(7, 1) }],
    ["beside an or", total(keyed.filter((r) => r.sym.eq(p("a")).or(r.sym.eq("K01")))), { a: "K07" }, { "": row(1, 1), a: row(8, 2) }],
    ["under a not", total(keyed.filter((r) => r.sym.eq(p("a")).not())), { a: "K07" }, { "": row(2016, 64), a: row(2009, 63) }],
    ["a list", total(keyed.filter((r) => r.sym.isIn(p("a")))), { a: ["K07", "K08"] }, { "": row(2016, 64), a: row(15, 2) }],
    ["a range, each bound on its own", total(keyed.filter((r) => r.sym.between(p("a"), p("b")))), { a: "K10", b: "K12" }, { "": row(2016, 64), a: row(1971, 54), b: row(78, 13), "a,b": row(33, 3) }],
    ["two parameters in one criterion, which goes when either does", total(keyed.filter((r) => r.qty.add(param.optional("a", t.UInt32)).lt(param.optional("b", t.UInt64)))), { a: 5, b: 20 }, { "": row(2016, 64), a: row(2016, 64), b: row(2016, 64), "a,b": row(105, 15) }],
    ["an or with an operand that stays, under a not", total(keyed.filter((r) => r.sym.eq(p("a")).or(r.sym.eq("K01")).not())), { a: "K07" }, { "": row(2015, 63), a: row(2008, 62) }],
    ["one parameter in two criteria", total(keyed.filter((r) => [r.sym.ge(p("a")), r.sym.le(p("a")).or(r.qty.gt(60))])), { a: "K30" }, { "": row(186, 3), a: row(216, 4) }],
    ["an and with an operand that stays, beside an or", total(keyed.filter((r) => r.sym.ge(p("a")).and(r.qty.lt(40)).or(r.sym.eq(p("b")).and(r.qty.gt(1))))), { a: "K38", b: "K50" }, { "": row(2016, 64), a: row(2015, 62), b: row(830, 41), "a,b": row(127, 3) }],
    ["a reduction's where", keyed.agg((r) => ({ s: r.qty.sum().where(r.sym.eq(p("a"))), n: count().where(r.sym.eq(p("a")).not()) })), { a: "K07" }, { "": row(2016, 64), a: row(7, 63) }],
  ];
  /** Granules the primary key selects, as EXPLAIN prints them: "selected/all". A plan with no condition on the key prints none, and reads them all. */
  const granules = (frame: ReturnType<typeof total>, sent: Record<string, unknown>, tail: string) => {
    const compiled = frame.sql();
    const plan = db.query(`EXPLAIN indexes = 1 ${compiled.sql} ${tail}`, { ...wireParams(compiled), ...sent }).map((line) => Object.values(line)[0]).join("\n");
    return /Granules: (\d+\/\d+)/.exec(plan.slice(plan.indexOf("PrimaryKey")))?.[1] ?? "64/64";
  };
  for (const analyzer of both) {
    const tail = `SETTINGS enable_analyzer = ${analyzer}`;
    for (const [what, frame, values, answers] of cases) {
      assert.deepEqual(frame.sql().unbound.map((u) => [u.name, u.required]), Object.keys(values).map((name) => [name, false]), what);
      for (const [names, answer] of Object.entries(answers)) {
        const which = `${what}, sent: ${names || "none"}, analyzer ${analyzer}`;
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
    const [, one, value] = cases[0]!;
    assert.match(granules(one, setParams(one, value), tail), /^[12]\/64$/, `analyzer ${analyzer}`);
    assert.equal(granules(one, {}, tail), "64/64", `analyzer ${analyzer}`);
  }
  // The text itself: the two spellings of spec §10, and no other spelling of a flag.
  const where = (frame: { sql(): { sql: string } }) => / WHERE (.*)$/.exec(frame.sql().sql)?.[1];
  assert.equal(where(cases[0]![1]), "({_chdf_set_a:UInt8} = 0 OR (_chdf_0.`sym` = {a:String}))");
  assert.equal(where(cases[1]![1]), "(({_chdf_set_a:UInt8} = 1 AND (_chdf_0.`sym` = {a:String})) OR (_chdf_0.`sym` = {_chdf_p0:String}))");
  // Whoever runs it sends every flag, and a value for a parameter that is omitted too: the server reads each substitution.
  const [, frame] = cases[0]!;
  assert.deepEqual(wireParams(frame.sql()), { _chdf_set_a: "0", a: "" });
  assert.throws(() => db.query(frame.sql().sql, { _chdf_set_a: "0" }), /Substitution `a` is not set/);

  // What the two forms cannot say is refused by name (decision 0031): an or whose every operand may go, beside an and.
  // S26 says the or goes with its operands, which is true there; the forms make it false.
  const either = total(keyed.filter((r) => r.sym.eq(p("a")).or(r.sym.eq(p("b")))));
  assert.throws(() => either.sql(), /^ChdfError: E-CAPABILITY: sql\(\) with "a", "b" unbound where every operand of an or/);
  // With one of the two bound, or omitted where the plan is compiled, an operand stays or the or is one criterion: it compiles.
  const half = either.bind({ b: "K09" });
  assert.deepEqual(db.run(half, {}, setParams(half, { a: "K07" })), row(16, 2));
  assert.deepEqual(db.run(half), row(9, 1));
  assert.deepEqual(db.run(either.bind({ b: undefined })), row(2016, 64));
  // Measured for whoever rules on it, and not written by `sql()`: a condition on the flags alone before the or says when it
  // has gone. It gives the rows S26 gives and reads the key as the specialised query does, with the analyzer on and off.
  const [fa, fb] = ["{_chdf_set_a:UInt8}", "{_chdf_set_b:UInt8}"];
  const guarded = `((${fa} = 0 AND ${fb} = 0) OR ((${fa} = 1 AND sym = {a:String}) OR (${fb} = 1 AND sym = {b:String})))`;
  const raw = (where: string, params: Record<string, unknown>, tail: string) => {
    const sum = db.query(`SELECT ifNull(sum(qty), 0) AS s FROM market.flagged WHERE ${where} ${tail}`, params)[0]?.["s"];
    const plan = db.query(`EXPLAIN indexes = 1 SELECT sum(qty) AS s FROM market.flagged WHERE ${where} ${tail}`, params).map((line) => Object.values(line)[0]).join("\n");
    return [sum, /Granules: (\d+\/\d+)/.exec(plan.slice(plan.indexOf("PrimaryKey")))?.[1] ?? "64/64"];
  };
  for (const analyzer of both) {
    const tail = `SETTINGS enable_analyzer = ${analyzer}`;
    const sent = (a: number, b: number) => ({ _chdf_set_a: a, a: a ? "K07" : "", _chdf_set_b: b, b: b ? "K09" : "" });
    assert.deepEqual(raw(guarded, sent(0, 0), tail), ["2016", "64/64"], `analyzer ${analyzer}`);
    assert.deepEqual(raw(guarded, sent(1, 0), tail), raw("sym = {a:String}", { a: "K07" }, tail), `analyzer ${analyzer}`);
    assert.deepEqual(raw(guarded, sent(0, 1), tail), raw("sym = {b:String}", { b: "K09" }, tail), `analyzer ${analyzer}`);
    assert.deepEqual(raw(guarded, sent(1, 1), tail), raw("(sym = {a:String} OR sym = {b:String})", { a: "K07", b: "K09" }, tail), `analyzer ${analyzer}`);
    assert.equal(raw(guarded, sent(1, 1), tail)[0], "16");
  }
});

test("presence flags: on drawn trees of and, or and not over criteria on optional parameters, what is sent with each set of them is what the query with the other criteria removed gives", () => {
  // The server is to make the removal S26 makes (spec §10). Every tree a seed draws is run flagged, once for each set of its
  // parameters, beside the same frame with those bound and the others omitted where it is compiled.
  const keyed = flagged();
  const values: Record<string, BindValue> = { a: "K07", b: 20, c: "K50" };
  const next = rng(26);
  const pick = <T>(from: readonly T[]): T => from[Math.floor(next() * from.length)]!;
  type R = (typeof keyed)["c"];
  const criterion = (r: R) => pick([() => r.sym.eq(param.optional("a")), () => r.sym.ge(param.optional("a")), () => r.qty.lt(param.optional("b")), () => r.sym.le(param.optional("c")), () => r.qty.add(param.optional("b", t.UInt32)).gt(70), () => r.sym.eq("K01"), () => r.qty.gt(40)])();
  const tree = (r: R, depth: number): ReturnType<typeof criterion> => {
    const roll = next();
    if (depth === 0 || roll < 0.25) return criterion(r);
    if (roll < 0.4) return tree(r, depth - 1).not();
    return roll < 0.7 ? tree(r, depth - 1).and(tree(r, depth - 1)) : tree(r, depth - 1).or(tree(r, depth - 1));
  };
  let [refused, compared] = [0, 0];
  for (let drawn = 0; drawn < 60; drawn++) {
    const frame = keyed.filter((r) => Array.from({ length: 1 + Math.floor(next() * 2) }, () => tree(r, 3))).agg((r) => ({ s: r.qty.sum(), n: count(), lo: r.sym.min() }));
    let compiled: ReturnType<typeof frame.sql>;
    try {
      compiled = frame.sql();
    } catch (error) {
      // A tree the two forms cannot say: refused by name, never written another way.
      assert.match(String(error), /^ChdfError: E-CAPABILITY: sql\(\) with .* unbound where every operand of an or/, `tree ${drawn}`);
      refused++;
      continue;
    }
    assert.ok(!/_chdf_set_\w+:UInt8\} = 0 AND |_chdf_set_\w+:UInt8\} = 1 OR /.test(compiled.sql), `tree ${drawn}: a flag in a form that is not one of the two\n${compiled.sql}`);
    const names = compiled.unbound.map((u) => u.name);
    for (let set = 0; set < 1 << names.length; set++) {
      const sent = Object.fromEntries(names.filter((_, i) => set & (1 << i)).map((name) => [name, values[name]!]));
      const specialised = frame.bind(Object.fromEntries(names.map((name) => [name, sent[name]])));
      assert.deepEqual(db.run(frame, {}, setParams(frame, sent)), db.run(specialised), `tree ${drawn}, sent: ${Object.keys(sent).join(",") || "none"}\n${compiled.sql}`);
      compared++;
    }
  }
  assert.ok(refused >= 3 && refused <= 30 && compared >= 100, `${refused} trees refused, ${compared} comparisons`);
});

test("S26 [fixture]: an omitted parameter removes its criterion from a reduction's where, and a where left with nothing restricts nothing", () => {
  // Found by the differential test (test/reference.test.ts): this used to refuse, and to advise the bind that had been made.
  const frame = trades.agg((r) => ({ all: count().where(r.qty.gt(param.optional("lo"))), buys: r.qty.sum().where(r.side.is.BUY.and(r.qty.le(param.optional("hi")))), either: count().where(r.qty.gt(param.optional("lo")).or(r.side.is.SELL)) }));
  assert.deepEqual(db.run(frame.bind({ lo: undefined, hi: undefined })), [{ all: "4", buys: "10", either: "1" }]);
  assert.deepEqual(db.run(frame.bind({ lo: 2, hi: undefined })), [{ all: "2", buys: "10", either: "3" }]);
  assert.deepEqual(db.run(frame.bind({ lo: undefined, hi: 2 })), [{ all: "4", buys: "2", either: "1" }]);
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

test("L8 [fixture]: every float arrives as itself, bit for bit, alone and in a list (decisions/0023)", () => {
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
  assert.ok(nearD.length > 3800 && nearS.length > 3800, "nearly every value has two neighbours that are not in the table");
  assert.equal(found("d", nearD), "0");
  assert.equal(found("s", nearS), "0");
  // And a level between 0 and 1, where an aggregate function takes it: a constant to the server, old analyzer and new.
  for (const enable_analyzer of both) {
    assert.deepEqual(db.run(trades.agg((r) => ({ q: r.price.quantile(0.25) })), { enable_analyzer }), [{ q: "17.5" }]);
  }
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
