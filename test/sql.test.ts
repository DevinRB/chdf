// Golden SQL, and the errors a plan raises before any SQL is written.

import assert from "node:assert/strict";
import { test } from "node:test";
import { ChdfError, aggFn, ago, asc, build, catalog, count, desc, expr, law, lit, loadPlan, now, nthValue, param, planHash, rowNumber, subquery, t, tableRef, type CompiledQuery as Compiled, type Plan, when, wireParams } from "../src/index.ts";
import { formatSql } from "../src/format.ts";
import { parseSource, toSource } from "../src/source.ts";
import { compile } from "../src/bind.ts";
import { REWRITE_MOST, slotType, sourceKey, type Col } from "../src/sql.ts";
import { trades } from "./fixture.ts";
import { mapFaults } from "./sourcemap.ts";

const code = (fn: () => unknown): string => {
  try {
    fn();
  } catch (error) {
    if (error instanceof ChdfError) return error.code;
    throw error;
  }
  return "no error";
};

/** The fixture's trades, as a plan's table: what a golden case written as source compiles over. */
const SOURCES = new Map([[sourceKey("market", "trades"), (trades as unknown as { cols: readonly Col[] }).cols]]);
/**
 * A golden case written as canonical source (spec §5.4): the chain is the text, read without eval and compiled over the
 * fixture's trades. The header is the same for every case, and written once here.
 */
function fromSource(text: string): { toIR(): Plan; sql(): Compiled } {
  const plan = parseSource(`chdf 0.5.0\n${text}`, { mode: "safe" });
  return { toIR: () => plan, sql: () => compile(plan.root as never, SOURCES, new Map()) as unknown as Compiled };
}

test("golden: filter, group, reduce", () => {
  const q = fromSource("scan(market, trades).filter(symbol.eq('SPY':String), side.eq('BUY':Enum8('BUY' = 1, 'SELL' = 2))).groupBy(symbol: symbol).agg(n: count(), volume: qty.sum(), mean_px: price.mean())").sql();
  assert.equal(
    q.sql,
    "SELECT _chdf_0.`symbol` AS `symbol`, count() AS `n`, ifNull(sum(_chdf_0.`qty`), 0) AS `volume`, avgOrNull(_chdf_0.`price`) AS `mean_px` " +
      "FROM `market`.`trades` AS _chdf_0 " +
      "WHERE (_chdf_0.`symbol` = {_chdf_p0:String}) AND (_chdf_0.`side` = {_chdf_p1:String}) " +
      "GROUP BY _chdf_0.`symbol`",
  );
  assert.deepEqual(q.params, [
    { name: "_chdf_p0", type: "String", value: "SPY" },
    { name: "_chdf_p1", type: "String", value: "BUY" },
  ]);
});

test("golden: sort is explicit about NULLs, last by default in both directions (S2)", () => {
  const q = fromSource("scan(market, trades).select(symbol: symbol, fee: fee).sortBy(fee.desc(), symbol.asc()).limit(3, offset: 1)").sql();
  assert.match(q.sql, /ORDER BY _chdf_0\.`fee` DESC NULLS LAST, _chdf_0\.`symbol` ASC NULLS LAST LIMIT 3 OFFSET 1$/);
});

test("S3, S4, S21, L8, L9 [fixture]: argMax/argMin compile to argMaxOrNull[If]/argMinOrNull[If] with tuple keys, NULL/NaN guards, and window scopes (#511)", () => {
  const quotes = tableRef("market", "quotes_sql_511", {
    loan_id: t.String,
    series_id: t.String,
    as_of_date: t.Nullable(t.Date32),
    ingested_at: t.DateTime64(3, "UTC"),
    ltv: t.Nullable(t.Float64),
    rate: t.Nullable(t.Decimal(18, 4)),
    weight: t.Nullable(t.Float64),
    flag: t.Bool,
    tags: t.Array(t.String),
  });

  // Single key + .where(), multi-key priority tuple with Nullable key and Float key.
  const q1 = quotes
    .groupBy("loan_id")
    .agg((r) => ({
      curr_ltv: r.ltv.argMax(r.as_of_date).where(r.ltv.notNull().and(r.ltv.gt(0))),
      first_ltv: r.ltv.argMin(r.as_of_date),
      best_rate: r.rate.argMax([r.series_id.eq("DGS10"), r.ingested_at]),
      min_with_null_key: r.rate.argMin([r.as_of_date, r.ingested_at]),
      by_float: r.rate.argMax([r.weight, r.ingested_at]),
      min_by_float: r.rate.argMin([r.weight, r.ingested_at]).where(r.flag),
      arr_val: r.tags.argMax(r.ingested_at).where(r.flag),
    }))
    .sql();

  assert.match(q1.sql, /argMaxOrNullIf\(_chdf_0\.`ltv`, _chdf_0\.`as_of_date`, \(\(NOT \(_chdf_0\.`ltv` IS NULL\)\) AND \(_chdf_0\.`ltv` > \{_chdf_p0:Float64\}\)\)\) AS `curr_ltv`/);
  assert.match(q1.sql, /argMinOrNull\(_chdf_0\.`ltv`, _chdf_0\.`as_of_date`\) AS `first_ltv`/);
  assert.match(q1.sql, /argMaxOrNull\(_chdf_0\.`rate`, tuple\(\(_chdf_0\.`series_id` = \{_chdf_p1:String\}\), _chdf_0\.`ingested_at`\)\) AS `best_rate`/);
  assert.match(q1.sql, /argMinOrNullIf\(_chdf_0\.`rate`, tuple\(_chdf_0\.`as_of_date`, _chdf_0\.`ingested_at`\), isNotNull\(_chdf_0\.`as_of_date`\)\) AS `min_with_null_key`/);
  assert.match(q1.sql, /argMaxOrNullIf\(_chdf_0\.`rate`, tuple\(ifNull\(NOT isNaN\(_chdf_0\.`weight`\), 0\), _chdf_0\.`weight`, _chdf_0\.`ingested_at`\), isNotNull\(_chdf_0\.`weight`\)\) AS `by_float`/);
  assert.match(q1.sql, /argMinOrNullIf\(_chdf_0\.`rate`, tuple\(ifNull\(isNaN\(_chdf_0\.`weight`\), 0\), _chdf_0\.`weight`, _chdf_0\.`ingested_at`\), \(\(_chdf_0\.`flag`\) AND \(isNotNull\(_chdf_0\.`weight`\)\)\)\) AS `min_by_float`/);
  assert.match(q1.sql, /argMaxOrNullIf\(_chdf_0\.`tags`, _chdf_0\.`ingested_at`, _chdf_0\.`flag`\) AS `arr_val`/);
  assert.deepEqual(q1.params, [
    { name: "_chdf_p0", type: "Float64", value: "0" },
    { name: "_chdf_p1", type: "String", value: "DGS10" },
  ]);

  // Keyless compound reduction isolation (#159), L9 Bool, and window scopes.
  const qCompound = quotes.agg((r) => ({ ok: r.flag.argMax(r.ingested_at).eq(true) })).sql();
  assert.match(qCompound.sql, /argMaxOrNull\(_chdf_0\.`flag`, _chdf_0\.`ingested_at`\)/);

  const qWin = quotes
    .expect(law.unique("loan_id", "ingested_at"), { assume: true })
    .assign((r) => ({
      overMx: r.ltv.argMax(r.ingested_at).over({ by: r.loan_id }),
      cumMn: r.ltv.argMin([r.as_of_date, r.ingested_at]).cum({ by: r.loan_id, orderBy: ["ingested_at"] }),
    }))
    .sql();
  assert.match(qWin.sql, /argMaxOrNull\(_chdf_0\.`ltv`, _chdf_0\.`ingested_at`\) OVER \(PARTITION BY _chdf_0\.`loan_id`\) AS `overMx`/);
  assert.match(qWin.sql, /argMinOrNullIf\(_chdf_0\.`ltv`, tuple\(_chdf_0\.`as_of_date`, _chdf_0\.`ingested_at`\), isNotNull\(_chdf_0\.`as_of_date`\)\) OVER \(PARTITION BY _chdf_0\.`loan_id` ORDER BY _chdf_0\.`ingested_at` ASC NULLS LAST ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW\) AS `cumMn`/);

  // Single scalar float key lowers bare without tuple wrapper; composite first/last .where() lowers via -OrNullIf (not Variant if(..., NULL)) (#521).
  const q521 = quotes
    .expect(law.unique("ingested_at"), { assume: true })
    .agg((r) => ({
      f_single: r.rate.argMax(r.weight),
      n_single: r.rate.argMin(r.weight),
      arr_f_w: r.tags.first({ orderBy: r.ingested_at }).where(r.flag),
      arr_l_w: r.tags.last({ orderBy: r.ingested_at }).where(r.flag),
    }))
    .sql();
  assert.match(q521.sql, /argMaxOrNull\(_chdf_0\.`rate`, _chdf_0\.`weight`\) AS `f_single`/);
  assert.match(q521.sql, /argMinOrNull\(_chdf_0\.`rate`, _chdf_0\.`weight`\) AS `n_single`/);
  assert.match(q521.sql, /argMinOrNullIf\(_chdf_0\.`tags`, tuple\(_chdf_0\.`ingested_at`\), _chdf_0\.`flag`\) AS `arr_f_w`/);
  assert.match(q521.sql, /argMaxOrNullIf\(_chdf_0\.`tags`, tuple\(_chdf_0\.`ingested_at`\), _chdf_0\.`flag`\) AS `arr_l_w`/);
});

test("L8 [fixture]: every value is a parameter and every identifier is quoted", () => {
  const hostile = "x'; DROP TABLE market.trades; --";
  const odd = tableRef("we`ird", "ta\\ble", { "co`l": t.String, n: t.UInt8 });
  const q = odd.filter((r) => r["co`l"].eq(hostile)).sql();
  assert.ok(!q.sql.includes("DROP"), "the value is not in the SQL text");
  assert.equal(q.params[0]?.value, hostile);
  assert.ok(q.sql.includes("`we\\`ird`.`ta\\\\ble`"));
  assert.ok(q.sql.includes("_chdf_0.`co\\`l`"));
  assert.equal(code(() => t.DateTime64(3, "UTC'); DROP")), "E-TYPE");
  assert.equal(code(() => t.opaque("String) --")), "E-TYPE");
});

test("L8 [fixture]: float literals and arrays bind in typed slots and serialize as canonical text (decisions/0023)", () => {
  const floats = tableRef("x", "y", { d: t.Nullable(t.Float64), s: t.LowCardinality(t.Float32) });
  const q = floats
    .filter((r) => [r.d.eq(1.5), r.s.eq(1.5), r.d.eq(Infinity), r.d.eq(-0), r.d.eq(5e-324), r.d.eq(-Infinity), r.s.eq(16777217), r.d.isIn(param("ds")), r.s.isIn(param("ss")), r.d.isIn(param("none"))])
    .bind({ ds: [1, 2, 0.1], ss: [0.1, 3.4028234663852886e38], none: [] })
    .agg((r) => ({ p: r.d.quantile(0.95) }))
    .sql();
  // The slot has the type the parameter reports, for a literal, a list and the level of a quantile alike (L8).
  assert.equal(
    q.sql,
    "SELECT quantileExactInclusiveOrNull({_chdf_p7:Float64})(_chdf_0.`d`) AS `p` FROM `x`.`y` AS _chdf_0 WHERE " +
      [
        ...(["d", "s", "d", "d", "d", "d", "s"] as const).map((column, n) => `(_chdf_0.\`${column}\` = {_chdf_p${n}:Float${column === "d" ? 64 : 32}})`),
        // d can be NULL, and the empty list holds nothing, NULL included (S27, #145).
        "(((_chdf_0.`d` IN {ds:Array(Float64)}) OR (isNull(_chdf_0.`d`) AND NULL)) AND materialize(notEmpty({ds:Array(Float64)})))",
        "(_chdf_0.`s` IN {ss:Array(Float32)})",
        "(((_chdf_0.`d` IN {none:Array(Float64)}) OR (isNull(_chdf_0.`d`) AND NULL)) AND materialize(notEmpty({none:Array(Float64)})))",
      ].join(" AND "),
  );
  assert.ok(!/reinterpret|unhex/.test(q.sql), "floats should bind as text rather than hex/reinterpret bytes (decisions/0023)");
  // What a compiled query says of a parameter is unchanged: its type, and its value in canonical text (§3.1).
  assert.deepEqual(q.params.map((p) => [p.name, p.type, p.value]), [
    ["_chdf_p0", "Float64", "1.5"],
    ["_chdf_p1", "Float32", "1.5"],
    ["_chdf_p2", "Float64", "Infinity"],
    ["_chdf_p3", "Float64", "-0"],
    ["_chdf_p4", "Float64", "5e-324"],
    ["_chdf_p5", "Float64", "-Infinity"],
    ["_chdf_p6", "Float32", "16777216"],
    ["_chdf_p7", "Float64", "0.95"],
    ["ds", "Array(Float64)", ["1", "2", "0.1"]],
    ["ss", "Array(Float32)", ["0.1", "3.4028235e+38"]],
    ["none", "Array(Float64)", []],
  ]);
  // On the wire: the canonical text itself, the shortest that reads back as the same float, and a list is one text.
  // The supported servers read each of these exactly, `Infinity`, `-Infinity` and `-0` included, and `NaN` (test/engine.test.ts).
  assert.deepEqual(wireParams(q), {
    _chdf_p0: "1.5",
    _chdf_p1: "1.5",
    _chdf_p2: "Infinity",
    _chdf_p3: "-0",
    _chdf_p4: "5e-324",
    _chdf_p5: "-Infinity",
    _chdf_p6: "16777216",
    ds: "[1,2,0.1]",
    ss: "[0.1,3.4028235e+38]",
    none: "[]",
    _chdf_p7: "0.95",
  });
  // A NaN in a comparison is refused (S27): it is false for every row, or true for every row under ne. Where it is still a value,
  // selected, it is bound in a slot of its own type as its canonical text, as every float is.
  assert.equal(code(() => floats.filter((r) => r.d.eq(NaN))), "E-TYPE");
  const nan = floats.select(() => ({ v: lit(NaN, t.Float64), w: lit(NaN, t.Float32) })).sql();
  assert.deepEqual(nan.params.map((p) => [p.name, p.type, p.value]), [["_chdf_p0", "Float64", "NaN"], ["_chdf_p1", "Float32", "NaN"]]);
  assert.deepEqual(wireParams(nan), { _chdf_p0: "NaN", _chdf_p1: "NaN" });
  assert.match(nan.sql, /^SELECT \{_chdf_p0:Float64\} AS `v`, \{_chdf_p1:Float32\} AS `w` FROM/);
  // A list of floats has no place for NULL, and a bound one has already been refused (S26). The wire does not send one as something else.
  assert.equal(code(() => floats.filter((r) => r.d.isIn(param("ds"))).bind({ ds: [1, null] as never }).sql()), "E-TYPE");
  assert.equal(code(() => wireParams({ params: [{ name: "ds", type: "Array(Float64)", value: ["1", null] }] } as never)), "E-CAPABILITY");
  // Every other number travels the same way.
  const ints = tableRef("x", "z", { n: t.UInt64, m: t.Decimal(18, 4) });
  const plain = ints.filter((r) => [r.n.isIn(param("ns")), r.m.eq("1.5")]).bind({ ns: [1n, 18446744073709551615n] }).sql();
  assert.match(plain.sql, /IN \{ns:Array\(UInt64\)\}\) AND \(_chdf_0\.`m` = \{_chdf_p0:Decimal\(18, 4\)\}\)$/);
  assert.deepEqual(wireParams(plain), { ns: "[1,18446744073709551615]", _chdf_p0: "1.5000" });
});

test("S15 [fixture]: timestamps normalize to exact ticks and bind as UTC text in UTC-typed parameter slots", () => {
  const q = trades.filter((r) => r.ts.inRange("2026-10-05T14:30:00.250Z", new Date("2026-10-05T16:31:00+02:00"))).sql();
  assert.deepEqual(q.params.map((p) => p.value), ["1791210600250", "1791210660000"]);
  assert.deepEqual(wireParams(q), { _chdf_p0: "2026-10-05 14:30:00.250", _chdf_p1: "2026-10-05 14:31:00.000" });
  assert.equal(code(() => trades.filter((r) => r.ts.gt("2026-10-05 14:30:00"))), "E-TYPE");
  assert.equal(code(() => trades.filter((r) => r.ts.gt("2026-02-30T00:00:00Z"))), "E-TYPE");
  assert.equal(code(() => trades.filter((r) => r.ts.gt("2026-10-05T14:30:00.0001Z"))), "E-TYPE");
  // The slot is typed in UTC at the column's precision, whatever zone the column names, or none (decision 0032). The plan keeps the
  // column's own type in its literal, so no plan hash moved; what the compiled query reports is the slot.
  const zoned = tableRef("x", "z", { plain: t.DateTime(), tokyo: t.DateTime("Asia/Tokyo"), fine: t.DateTime64(3), ny: t.Nullable(t.DateTime64(6, "America/New_York")), day: t.Date });
  const at = "2026-10-05T14:30:00Z";
  const beside = zoned.filter((r) => [r.plain.ge(at), r.tokyo.lt(at), r.fine.eq(at), r.ny.isIn([at]), r.day.eq("2026-10-05"), r.tokyo.ge(param("from")), r.fine.isIn(param("these")), r.ny.le(param.optional("to"))]).sql();
  assert.equal(
    / WHERE (.*)$/.exec(beside.sql)?.[1],
    "(_chdf_0.`plain` >= {_chdf_p0:DateTime('UTC')}) AND (_chdf_0.`tokyo` < {_chdf_p0:DateTime('UTC')}) AND (_chdf_0.`fine` = {_chdf_p1:DateTime64(3, 'UTC')}) AND ((_chdf_0.`ny` IN ({_chdf_p2:DateTime64(6, 'UTC')})) OR (isNull(_chdf_0.`ny`) AND NULL)) AND (_chdf_0.`day` = {_chdf_p3:Date})" +
      " AND (_chdf_0.`tokyo` >= {from:DateTime('UTC')}) AND (_chdf_0.`fine` IN {these:Array(DateTime64(3, 'UTC'))}) AND ({_chdf_set_to:UInt8} = 0 OR (_chdf_0.`ny` <= {to:DateTime64(6, 'UTC')}))",
  );
  assert.deepEqual(beside.params.map((p) => p.type), ["DateTime('UTC')", "DateTime64(3, 'UTC')", "DateTime64(6, 'UTC')", "Date"]);
  assert.deepEqual(beside.unbound.map((p) => [p.name, p.type]), [["from", "DateTime('UTC')"], ["these", "Array(DateTime64(3, 'UTC'))"], ["to", "DateTime64(6, 'UTC')"]]);
  // Every instant in a type is retyped, at any depth, and nothing else is: a label in quotes is not looked into, the name of a tuple's field is not a type,
  // a type that only begins like one is another type, and a spelling the server does not write is left as it stands.
  for (const [type, slot] of [
    ["DateTime", "DateTime('UTC')"], ["DateTime('Asia/Tokyo')", "DateTime('UTC')"], ["DateTime64(0)", "DateTime64(0, 'UTC')"], ["DateTime64(6, 'America/New_York')", "DateTime64(6, 'UTC')"],
    ["Array(DateTime64(3, 'Asia/Tokyo'))", "Array(DateTime64(3, 'UTC'))"], ["Array(Array(DateTime))", "Array(Array(DateTime('UTC')))"], ["Map(String, DateTime64(3))", "Map(String, DateTime64(3, 'UTC'))"],
    ["Tuple(a DateTime, b String, c DateTime64(6, 'UTC'))", "Tuple(a DateTime('UTC'), b String, c DateTime64(6, 'UTC'))"],
    ["Tuple(DateTime DateTime, DateTime64 DateTime64(3))", "Tuple(DateTime DateTime('UTC'), DateTime64 DateTime64(3, 'UTC'))"], ["Nullable(DateTime)", "Nullable(DateTime('UTC'))"],
  ] as const) assert.equal(slotType(type), slot);
  for (const same of ["DateTime('UTC')", "DateTime64(9, 'UTC')", "Enum8('DateTime' = 1, 'DateTime64(3)' = 2, 'it\\'s DateTime(\\'x\\')' = 3)", "DateTime32", "Date", "Date32", "Array(Date)", "String", "LowCardinality(String)", "Decimal(18, 4)", "FixedString(8)", "DateTime64( 3)", "DateTime64(3,'UTC')", "DateTime()", "DateTime(3)", "DateTime64"]) assert.equal(slotType(same), same);
  // One parameter may stand beside two time columns that differ in zone alone: it is one instant, sent once. Beside two precisions it is two types.
  assert.equal(zoned.filter((r) => [r.plain.ge(param("p")), r.tokyo.lt(param("p"))]).sql().unbound[0]?.type, "DateTime('UTC')");
  assert.throws(() => zoned.filter((r) => [r.plain.ge(param("p")), r.fine.lt(param("p"))]).sql(), /E-TYPE: Parameter "p" is used with conflicting types: DateTime and DateTime64\(3\) \(S25\)/);

  // The text is the calendar date and time of the ticks in UTC, at the precision of the type, in whole numbers: before 1970, a leap day, a
  // century that is no leap year, the years 1 and 9999, and the ends of 64 bits of nanoseconds.
  const sent = (type: string, value: string | readonly string[]) => wireParams({ params: [{ name: "p", type, value: value as never }] })["p"];
  assert.equal(sent("DateTime('UTC')", "0"), "1970-01-01 00:00:00");
  assert.equal(sent("DateTime('UTC')", "4294967295"), "2106-02-07 06:28:15");
  assert.equal(sent("DateTime64(0, 'UTC')", "1709164800"), "2024-02-29 00:00:00");
  assert.equal(sent("DateTime64(3, 'UTC')", "-1"), "1969-12-31 23:59:59.999");
  assert.equal(sent("DateTime64(3, 'UTC')", "951782400000"), "2000-02-29 00:00:00.000");
  assert.equal(sent("DateTime64(3, 'UTC')", "-2203891200000"), "1900-03-01 00:00:00.000");
  assert.equal(sent("DateTime64(3, 'UTC')", "-62135596800000"), "0001-01-01 00:00:00.000");
  assert.equal(sent("DateTime64(6, 'UTC')", "253402300799999999"), "9999-12-31 23:59:59.999999");
  assert.equal(sent("DateTime64(9, 'UTC')", "-9223372036854775808"), "1677-09-21 00:12:43.145224192");
  assert.equal(sent("DateTime64(9, 'UTC')", "9223372036854775807"), "2262-04-11 23:47:16.854775807");
  assert.deepEqual(sent("Array(DateTime('UTC'))", ["0", "86400"]), ["1970-01-01 00:00:00", "1970-01-02 00:00:00"]);
  // And against the calendar JavaScript has, on 4 000 instants drawn over the years 1 to 9999, to the millisecond.
  let seed = 15;
  const next = (): number => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  for (let i = 0; i < 4000; i++) {
    const ms = Math.floor(-62135596800000 + next() * (253402300799999 + 62135596800000));
    assert.equal(sent("DateTime64(3, 'UTC')", String(ms)), new Date(ms).toISOString().replace("T", " ").replace("Z", ""), String(ms));
  }
  // A timestamp string is read with its year in full. `Date.UTC` takes a year from 0 to 99 as 1900 to 1999, which refused the years 1 to 99
  // as "not a calendar date" (issue #140). So the first instant the type holds can be written, and is the instant a Date of it is.
  const early = (value: string | Date) => zoned.filter((r) => r.fine.ge(value)).sql();
  assert.equal(early("0001-01-01T00:00:00Z").params[0]?.value, "-62135596800000");
  assert.deepEqual(wireParams(early("0001-01-01T00:00:00Z")), { _chdf_p0: "0001-01-01 00:00:00.000" });
  assert.equal(early("0050-01-01T00:00:00Z").params[0]?.value, early(new Date(-60589296000000)).params[0]?.value);
  assert.equal(early("0099-12-31T23:59:59.999Z").params[0]?.value, "-59011459200001");
  assert.equal(early("0004-02-29T12:00:00+01:00").params[0]?.value, "-62035851600000");
  // A year the type cannot hold is refused for its range, as a Date of it is, and a day the calendar lacks for that: the year 100 has no leap day.
  assert.throws(() => early("0000-12-31T23:59:59Z"), /E-TYPE: "0000-12-31T23:59:59Z" is outside the range of DateTime64\(3\)\./);
  assert.throws(() => early("0001-01-01T00:00:00+01:00"), /is outside the range of DateTime64\(3\)\./);
  assert.throws(() => zoned.filter((r) => r.plain.ge("0050-01-01T00:00:00Z")), /E-TYPE: "0050-01-01T00:00:00Z" is outside the range of DateTime\./);
  assert.throws(() => early("0100-02-29T00:00:00Z"), /E-TYPE: "0100-02-29T00:00:00Z" is not a calendar date and time\./);
});

test("S23, S25 [fixture]: literals enforce strict numeric types and reject out-of-domain enum values", () => {
  assert.equal(code(() => trades.filter((r) => r.qty.gt(1.5))), "E-TYPE");
  assert.equal(code(() => trades.filter((r) => r.qty.gt(-1))), "E-TYPE");
  assert.equal(code(() => trades.filter((r) => r.qty.gt(2 ** 40))), "E-TYPE");
  assert.equal(code(() => trades.filter((r) => r.side.isIn(["BUY", "HOLD" as "SELL"]))), "E-VALUE");
  assert.equal(code(() => trades.filter((r) => r.side.eq(param("side"))).bind({ side: "HOLD" }).sql()), "E-VALUE");
  assert.equal(trades.filter((r) => r.qty.gt(7n)).sql().params[0]?.value, "7");
});

test("S25 [fixture]: untyped parameters infer their type from the compared column and reject conflicting uses", () => {
  const q = trades.filter((r) => [r.side.eq(param("side")), r.symbol.isIn(param("symbols")), r.fee.ge(param("fee"))]).sql();
  assert.deepEqual(q.unbound, [
    { name: "side", type: "Enum8('BUY' = 1, 'SELL' = 2)", required: true, many: false },
    { name: "symbols", type: "Array(String)", required: true, many: true },
    { name: "fee", type: "Float64", required: true, many: false },
  ]);
  assert.equal(code(() => trades.filter((r) => [r.side.eq(param("x")), r.qty.gt(param("x"))]).sql()), "E-TYPE");
});

test("S26 [fixture]: omitting an optional parameter strips its predicate from the generated WHERE clause", () => {
  const p = () => param.optional("p");
  const where = (frame: { sql(): { sql: string } }) => / WHERE (.*)$/.exec(frame.sql().sql)?.[1] ?? "(no filter)";
  const omit = { p: undefined };
  // A criterion, and a negated criterion, both let every row through.
  assert.equal(where(trades.filter((r) => r.symbol.eq(p())).bind(omit)), "(no filter)");
  assert.equal(where(trades.filter((r) => r.symbol.eq(p()).not()).bind(omit)), "(no filter)");
  // An `or` loses the operand and keeps the other.
  assert.equal(where(trades.filter((r) => r.symbol.eq(p()).or(r.qty.gt(1))).bind(omit)), "(_chdf_0.`qty` > {_chdf_p0:UInt32})");
  // A range with one bound omitted keeps the other.
  assert.equal(where(trades.filter((r) => r.qty.between(p(), 4)).bind(omit)), "(_chdf_0.`qty` <= {_chdf_p0:UInt32})");
  // Nested: (a = p AND qty > 1) OR fee IS NULL keeps qty > 1.
  assert.equal(
    where(trades.filter((r) => r.symbol.eq(p()).and(r.qty.gt(1)).or(r.fee.isNull())).bind(omit)),
    "((_chdf_0.`qty` > {_chdf_p0:UInt32}) OR (_chdf_0.`fee` IS NULL))",
  );
  // Bound, it is an ordinary parameter.
  assert.equal(where(trades.filter((r) => r.symbol.eq(p())).bind({ p: "SPY" })), "(_chdf_0.`symbol` = {p:String})");
});

test("S26 [fixture]: unknown, non-omittable, or conflicting required/optional parameters fail with E-PARAM", () => {
  const filtered = trades.filter((r) => r.side.eq(param.optional("side")));
  assert.equal(code(() => filtered.bind({ sied: "BUY" }).sql()), "E-PARAM");
  assert.equal(code(() => trades.assign((r) => ({ x: r.price.mul(param.optional("k", t.Float64)) })).bind({ k: undefined }).sql()), "E-PARAM");
  assert.equal(code(() => trades.filter((r) => [r.side.eq(param("s")), r.side.ne(param.optional("s"))]).bind({ s: "BUY" }).sql()), "E-PARAM");
  assert.equal(code(() => filtered.bind({ side: null }).sql()), "E-TYPE");
});

test("S14 [fixture]: neg, abs, widen, and pow lower directly and reject invalid operand types before SQL generation", () => {
  const wide = tableRef("x", "y", { u: t.UInt64, i: t.Int8, s: t.String, f: t.Float32 });
  const q = wide.select((r) => ({ a: r.i.neg().abs(), b: r.i.widen(), c: r.f.widen(), d: r.i.pow(2), e: r.u.pow(r.i) })).sql();
  assert.equal(
    q.sql,
    "SELECT abs(negate(_chdf_0.`i`)) AS `a`, toInt16(_chdf_0.`i`) AS `b`, toFloat64(_chdf_0.`f`) AS `c`, pow(_chdf_0.`i`, {_chdf_p0:Float64}) AS `d`, pow(_chdf_0.`u`, _chdf_0.`i`) AS `e` FROM `x`.`y` AS _chdf_0",
  );
  assert.deepEqual(q.params, [{ name: "_chdf_p0", type: "Float64", value: "2" }]);
  // A signed operand beside an unsigned one of 64 bits or more has no result type: the contracts' `TInvalid`, at run time.
  for (const op of ["add", "sub", "mul"] as const) assert.equal(code(() => wide.select((r) => ({ x: (r.u[op] as (other: unknown) => never)(r.i) }))), "E-TYPE");
  assert.equal(code(() => wide.select((r) => ({ x: (r.s as unknown as typeof r.i).neg() }))), "E-TYPE");
  assert.equal(code(() => wide.select((r) => ({ x: (r.i.pow as () => never)() }))), "E-TYPE");
  // A parameter inside a conversion is still found: an optional one has no criterion to leave (S26).
  assert.equal(code(() => wide.select((r) => ({ x: r.i.add(param.optional("k", t.Int8)).widen() })).sql()), "E-PARAM");
});

test("S14, S24 [fixture]: wide integers cast to Float64 with floats or pow(), and UInt64/UInt128 widen before negate() (decisions/0026)", () => {
  const wide = tableRef("x", "y", { a: t.Int128, b: t.Nullable(t.UInt256), u: t.UInt64, v: t.Nullable(t.UInt128), w: t.UInt256, n: t.UInt32, f: t.Float32, g: t.Nullable(t.Float64) });
  const q = wide.select((r) => ({ add: r.a.add(r.f), sub: r.g.sub(r.b), mul: r.b.mul(r.f), ints: r.a.add(r.a), neg64: r.u.neg(), neg128: r.v.neg(), neg256: r.w.neg(), neg32: r.n.neg(), base: r.a.pow(r.n), exponent: r.f.pow(r.b), both: r.a.pow(r.b), number: r.b.pow(2) }));
  assert.equal(
    q.sql().sql,
    "SELECT (toFloat64(_chdf_0.`a`) + _chdf_0.`f`) AS `add`, (_chdf_0.`g` - toFloat64(_chdf_0.`b`)) AS `sub`, (toFloat64(_chdf_0.`b`) * _chdf_0.`f`) AS `mul`, (_chdf_0.`a` + _chdf_0.`a`) AS `ints`, " +
      "negate(toInt128(_chdf_0.`u`)) AS `neg64`, negate(toInt256(_chdf_0.`v`)) AS `neg128`, negate(_chdf_0.`w`) AS `neg256`, negate(_chdf_0.`n`) AS `neg32`, " +
      "pow(toFloat64(_chdf_0.`a`), _chdf_0.`n`) AS `base`, pow(_chdf_0.`f`, toFloat64(_chdf_0.`b`)) AS `exponent`, pow(toFloat64(_chdf_0.`a`), toFloat64(_chdf_0.`b`)) AS `both`, pow(toFloat64(_chdf_0.`b`), {_chdf_p0:Float64}) AS `number` FROM `x`.`y` AS _chdf_0",
  );
  assert.deepEqual(q.sql().params, [{ name: "_chdf_p0", type: "Float64", value: "2" }]);
  // The types are the contracts': a float beside a wide integer, one size up for a negated unsigned integer, and NULL under pow when either operand is.
  const types = Object.fromEntries((q as unknown as { cols: { name: string; rt: { text: string; nullable: boolean } }[] }).cols.map((c) => [c.name, c.rt.nullable ? `Nullable(${c.rt.text})` : c.rt.text]));
  assert.deepEqual(types, {
    add: "Float64", sub: "Nullable(Float64)", mul: "Nullable(Float64)", ints: "Int128", neg64: "Int128", neg128: "Nullable(Int256)", neg256: "Int256", neg32: "Int64",
    base: "Float64", exponent: "Nullable(Float64)", both: "Nullable(Float64)", number: "Nullable(Float64)",
  });
  // A literal of a wide type is a parameter of that type, and is converted where it stands like a column (L8).
  const literal = wide.select((r) => ({ x: r.f.mul(lit(2n ** 100n, t.Int128)) })).sql();
  assert.equal(literal.sql, "SELECT (_chdf_0.`f` * toFloat64({_chdf_p0:Int128})) AS `x` FROM `x`.`y` AS _chdf_0");
  assert.deepEqual(literal.params, [{ name: "_chdf_p0", type: "Int128", value: "1267650600228229401496703205376" }]);
});

test("unknown, duplicate, and reserved column or parameter names fail with E-NAME or E-DUPCOL", () => {
  assert.equal(code(() => trades.select("symbl" as "symbol")), "E-NAME");
  assert.equal(code(() => trades.groupBy("symbol").agg((r) => ({ symbol: r.qty.sum() }))), "E-DUPCOL");
  assert.equal(code(() => trades.rename({ qty: "price" })), "E-DUPCOL");
  assert.equal(code(() => trades.assign((r) => ({ _chdf_x: r.qty }))), "E-NAME");
  assert.equal(code(() => param("_chdf_p0")), "E-NAME");
  // A reference is a name: used in a frame that lacks the column, it fails at plan compile.
  const other = tableRef("x", "y", { zzz: t.UInt8 });
  assert.equal(code(() => trades.filter(other.c.zzz.gt(1) as never).sql()), "E-NAME");
});

test("unlowered casts fail with E-CAPABILITY, offline terminals fail with E-OFFLINE, and built features compile", () => {
  // Built pack constructors and causal checker succeed cleanly.
  assert.equal(build.planOf(trades).kind, "scan");
  assert.equal(trades.checkCausal().ok, true);
  // Two-sided where on a left join now compiles (A11c, decision 0094); a cast with no safe lowering builds its plan and refuses E-CAPABILITY.
  const leftTwoSided = trades.join(trades, { on: "symbol", how: "left", where: (l, r) => l.price.gt(r.price) });
  assert.equal(leftTwoSided.toIR().root.kind, "join");
  assert.equal(code(() => leftTwoSided.sql()), "no error");
  const unlowered = trades.select((r) => ({ x: r.symbol.cast(t.Date) }));
  assert.equal(unlowered.toIR().root.kind, "project");
  assert.equal(code(() => unlowered.sql()), "E-CAPABILITY");
  assert.equal(code(() => trades.asofJoin(trades, { on: "symbol", time: ["ts", "ts"], tieBreak: "unique" }).sql()), "no error");
  // What depends on the order of rows, in an order that is total (S1): what refuses it is the lowering. first has one (decision
  // 0058), and so has a window of rows (decision 0072); a window of time has none yet.
  const ordered = trades.expect(law.unique("ts"), { assume: true }).withRoles({ eventTime: "ts" });
  assert.equal(code(() => ordered.agg((r) => ({ s: r.price.first() })).sql()), "no error");
  assert.equal(code(() => trades.select((r) => ({ s: r.symbol.str.len() })).sql()), "no error");
  assert.equal(code(() => trades.select((r) => ({ s: r.ts.dt.hour() })).sql()), "no error");
  assert.equal(code(() => ordered.select((r) => ({ s: r.price.sum().roll({ rows: 3 }) })).sql()), "no error");
  assert.equal(code(() => ordered.select((r) => ({ s: r.price.sum().roll({ window: "1h", on: "ts" }) })).sql()), "no error");
  // A relative time compiles (#229), and on a Date, where a date begins at 00:00 in UTC or in the zone given (#249). A zone is
  // for a Date: on a time it is E-TYPE, and a zone must be a name.
  assert.equal(code(() => trades.last("1h", { on: "ts" }).sql()), "no error");
  assert.equal(code(() => tableRef("market", "days", { day: t.Date }).last("1d", { on: "day" }).sql()), "no error");
  assert.equal(code(() => tableRef("market", "days", { day: t.Date }).last("1d", { on: "day", tz: "Asia/Kolkata" }).sql()), "no error");
  assert.equal(code(() => trades.last("1h", { on: "ts", tz: "UTC" })), "E-TYPE");
  assert.equal(code(() => tableRef("market", "days", { day: t.Date }).last("1d", { on: "day", tz: "not a zone" })), "E-TYPE");
  assert.equal(code(() => trades.head(5)), "E-OFFLINE");
  assert.equal(code(() => trades.groupBy("symbol").agg((r) => ({ x: r.qty.sum().add(r.qty as never) }))), "E-COMBO");
});

// ---- staging and the source map (spec §10, decision 0039) ---------------------------------------------

/** The single-stage chains of decision 0039: each verb joins the stage it follows where SQL evaluates what it adds after what the stage holds. */
const staged = {
  "a filter and a sort after a grouping are HAVING and ORDER BY, over the reductions written again": [
    fromSource(`scan(market, trades).groupBy(symbol: symbol).agg(n: count(), qty: qty.sum()).filter(qty.gt(5:UInt64)).sortBy(n.desc())`),
    "SELECT _chdf_0.`symbol` AS `symbol`, count() AS `n`, ifNull(sum(_chdf_0.`qty`), 0) AS `qty` FROM `market`.`trades` AS _chdf_0 GROUP BY _chdf_0.`symbol` HAVING (ifNull(sum(_chdf_0.`qty`), 0) > {_chdf_p0:UInt64}) ORDER BY count() DESC NULLS LAST",
  ],
  "a filter after a reduction of every row opens a stage: no HAVING follows a grouping with no key (point 10)": [
    fromSource(`scan(market, trades).agg(n: count()).filter(n.gt(3:UInt64))`),
    "SELECT _chdf_1.`_chdf_a0` AS `n` FROM (SELECT count() AS `_chdf_a0` FROM `market`.`trades` AS _chdf_0) AS _chdf_1 WHERE (_chdf_1.`_chdf_a0` > {_chdf_p0:UInt64})",
  ],
  "a projection after a projection, and a filter on what the second made, are one stage": [
    fromSource(`scan(market, trades).assign(notional: price.mul(qty)).select(symbol: symbol, double: notional.mul(2:Float64)).filter(double.gt(10:Float64))`),
    "SELECT _chdf_0.`symbol` AS `symbol`, ((_chdf_0.`price` * _chdf_0.`qty`) * {_chdf_p0:Float64}) AS `double` FROM `market`.`trades` AS _chdf_0 WHERE (((_chdf_0.`price` * _chdf_0.`qty`) * {_chdf_p0:Float64}) > {_chdf_p1:Float64})",
  ],
  "a grouping after a filter and a projection reduces the expression the projection made": [
    fromSource(`scan(market, trades).filter(side.eq('BUY':Enum8('BUY' = 1, 'SELL' = 2))).assign(notional: price.mul(qty)).groupBy(symbol: symbol).agg(total: notional.sum())`),
    "SELECT _chdf_0.`symbol` AS `symbol`, ifNull(sum((_chdf_0.`price` * _chdf_0.`qty`)), 0) AS `total` FROM `market`.`trades` AS _chdf_0 WHERE (_chdf_0.`side` = {_chdf_p0:String}) GROUP BY _chdf_0.`symbol`",
  ],
  "a sort and a limit after distinct join it, the sort over the float key as distinct wrote it (S5)": [
    fromSource(`scan(market, trades).select(symbol: symbol, price: price).distinct().sortBy(price.asc()).limit(2)`),
    "SELECT DISTINCT _chdf_0.`symbol` AS `symbol`, if(isNaN(_chdf_0.`price`), nan, _chdf_0.`price` + 0) AS `price` FROM `market`.`trades` AS _chdf_0 ORDER BY if(isNaN(_chdf_0.`price`), nan, _chdf_0.`price` + 0) ASC NULLS LAST LIMIT 2",
  ],
  "a sort after a sort replaces it (S1, S2)": [
    fromSource(`scan(market, trades).select(price: price, qty: qty).sortBy(price.asc()).sortBy(qty.desc())`),
    "SELECT _chdf_0.`price` AS `price`, _chdf_0.`qty` AS `qty` FROM `market`.`trades` AS _chdf_0 ORDER BY _chdf_0.`qty` DESC NULLS LAST",
  ],
  "a projection after a sort and a limit joins them, and the sort key is the input column whatever the output is called": [
    fromSource(`scan(market, trades).sortBy(price.asc()).limit(2).select(qty: price, price: qty)`),
    "SELECT _chdf_0.`price` AS `qty`, _chdf_0.`qty` AS `price` FROM `market`.`trades` AS _chdf_0 ORDER BY _chdf_0.`price` ASC NULLS LAST LIMIT 2",
  ],
  "a renamed column is its input column where it is used": [
    fromSource(`scan(market, trades).select(symbol: symbol, qty: qty).rename(qty: q).filter(q.gt(1:UInt32)).sortBy(q.asc())`),
    "SELECT _chdf_0.`symbol` AS `symbol`, _chdf_0.`qty` AS `q` FROM `market`.`trades` AS _chdf_0 WHERE (_chdf_0.`qty` > {_chdf_p0:UInt32}) ORDER BY _chdf_0.`qty` ASC NULLS LAST",
  ],
  "a filter after a limit opens a stage and repeats ORDER BY on the outer stage (decisions/0091)": [
    fromSource(`scan(market, trades).select(qty: qty).sortBy(qty.asc()).limit(2).filter(qty.gt(1:UInt32))`),
    "SELECT _chdf_1.`_chdf_a0` AS `qty` FROM (SELECT _chdf_0.`qty` AS `_chdf_a0`, _chdf_0.`qty` AS `_chdf_a1` FROM `market`.`trades` AS _chdf_0 ORDER BY _chdf_0.`qty` ASC NULLS LAST LIMIT 2) AS _chdf_1 WHERE (_chdf_1.`_chdf_a0` > {_chdf_p0:UInt32}) ORDER BY _chdf_1.`_chdf_a1` ASC NULLS LAST",
  ],
  "a reduction with a presence flag is read by name from the next stage, never written again: it could stand under a not (§10, pass 3)": [
    fromSource(`scan(market, trades).agg(n: count().where(symbol.eq($s?))).filter(n.gt(1:UInt64))`),
    "SELECT _chdf_1.`_chdf_a0` AS `n` FROM (SELECT countIf(({_chdf_set_s:UInt8} = 0 OR (_chdf_0.`symbol` = {s:String}))) AS `_chdf_a0` FROM `market`.`trades` AS _chdf_0) AS _chdf_1 WHERE (_chdf_1.`_chdf_a0` > {_chdf_p0:UInt64})",
  ],
} as const;

test("golden: compatible verbs fuse into one SELECT stage without referencing output aliases (decision 0039)", () => {
  for (const [what, [frame, sql]] of Object.entries(staged)) assert.equal(frame.sql().sql, sql, what);
  // A grouping with no key is an aggregation only while a reduction is written in its stage: a projection that keeps none
  // opens a stage, found by the differential run (decision 0039). With a key, GROUP BY keeps it one, and it joins.
  assert.equal(
    trades.agg(() => ({ n: count() })).assign(() => ({ n: lit(1, t.UInt8) })).sql().sql,
    "SELECT {_chdf_p0:UInt8} AS `n` FROM (SELECT count() AS `_chdf_a0` FROM `market`.`trades` AS _chdf_0) AS _chdf_1",
  );
  // Nor is a new expression over the reductions enough: the server may fold it to a constant, as it folds this empty range
  // (`optimize_redundant_comparisons`, decision 0038), and over no rows there would then be no row. A reduction kept as written is.
  assert.equal(
    trades.agg((r) => ({ s: r.qty.sum() })).select((r) => ({ a: r.s.between(7, 0) })).sql().sql,
    "SELECT toBool(((_chdf_1.`_chdf_a0` >= {_chdf_p0:UInt64}) AND (_chdf_1.`_chdf_a0` <= {_chdf_p1:UInt64}))) AS `a` FROM (SELECT ifNull(sum(_chdf_0.`qty`), 0) AS `_chdf_a0` FROM `market`.`trades` AS _chdf_0) AS _chdf_1",
  );
  assert.equal(
    trades.agg((r) => ({ s: r.qty.sum() })).assign((r) => ({ a: r.s.between(7, 0) })).sql().sql,
    "SELECT ifNull(sum(_chdf_0.`qty`), 0) AS `s`, toBool(((ifNull(sum(_chdf_0.`qty`), 0) >= {_chdf_p0:UInt64}) AND (ifNull(sum(_chdf_0.`qty`), 0) <= {_chdf_p1:UInt64}))) AS `a` FROM `market`.`trades` AS _chdf_0",
  );
  assert.equal(
    trades.groupBy("symbol").agg(() => ({ n: count() })).assign(() => ({ n: lit(1, t.UInt8) })).sql().sql,
    "SELECT _chdf_0.`symbol` AS `symbol`, {_chdf_p0:UInt8} AS `n` FROM `market`.`trades` AS _chdf_0 GROUP BY _chdf_0.`symbol`",
  );
  // The design's own example (issue #52): a sort after a grouping attaches to its stage.
  assert.equal(
    trades.groupBy("symbol").agg(() => ({ runs: count() })).sortBy({ by: "runs", dir: "desc" }).sql().sql,
    "SELECT _chdf_0.`symbol` AS `symbol`, count() AS `runs` FROM `market`.`trades` AS _chdf_0 GROUP BY _chdf_0.`symbol` ORDER BY count() DESC NULLS LAST",
  );
});

test("golden: computed columns inline only up to REWRITE_MOST nodes so repeated doubling scales SQL linearly (L13)", () => {
  assert.equal(REWRITE_MOST, 16);
  const doubled = (n: number) => {
    let frame = trades.select("qty") as unknown as { assign(f: (r: Record<string, { add(x: unknown): unknown }>) => Record<string, unknown>): typeof frame; sql(): { sql: string } };
    for (let i = 0; i < n; i++) frame = frame.assign((r) => ({ qty: r["qty"]!.add(r["qty"]) }));
    return frame.sql().sql;
  };
  // 1, 3, 7, 15 nodes are written twice; the column of 31 is read by name from a stage of its own.
  assert.equal(
    doubled(6),
    "SELECT ((_chdf_1.`_chdf_a0` + _chdf_1.`_chdf_a0`) + (_chdf_1.`_chdf_a0` + _chdf_1.`_chdf_a0`)) AS `qty` FROM (SELECT " +
      "((((_chdf_0.`qty` + _chdf_0.`qty`) + (_chdf_0.`qty` + _chdf_0.`qty`)) + ((_chdf_0.`qty` + _chdf_0.`qty`) + (_chdf_0.`qty` + _chdf_0.`qty`))) + (((_chdf_0.`qty` + _chdf_0.`qty`) + (_chdf_0.`qty` + _chdf_0.`qty`)) + ((_chdf_0.`qty` + _chdf_0.`qty`) + (_chdf_0.`qty` + _chdf_0.`qty`))))" +
      " AS `_chdf_a0` FROM `market`.`trades` AS _chdf_0) AS _chdf_1",
  );
  // Four doublings a stage: 40 doublings are 10 stages, and each stage's text is the same size, not twice the last.
  const [small, large] = [doubled(20), doubled(40)];
  assert.equal(large.split("SELECT").length - 1, 10);
  assert.ok(large.length < small.length * 2.1, `${small.length} then ${large.length} characters`);
  // Moving a column, which writes it once, is not writing it again: a large column selected by name stays in its stage.
  let frame = trades.select("qty") as unknown as { assign(f: (r: Record<string, { add(x: unknown): unknown }>) => Record<string, unknown>): typeof frame; select(...names: string[]): typeof frame; rename(m: Record<string, string>): typeof frame; sql(): { sql: string } };
  for (let i = 0; i < 5; i++) frame = frame.assign((r) => ({ qty: r["qty"]!.add(r["qty"]) }));
  assert.equal(frame.sql().sql.split("SELECT").length - 1, 2);
  assert.equal(frame.select("qty").rename({ qty: "q" }).sql().sql.split("SELECT").length - 1, 2);
});

test("§10 source map [fixture]: source maps trace every SQL span to its IR path and verb index across pinned chains", () => {
  const frame = trades.filter((r) => r.price.gt(15)).groupBy("symbol").agg(() => ({ runs: count() })).sortBy({ by: "runs", dir: "desc" });
  const q = frame.sql();
  const at = (path: readonly (string | number)[]) => q.map.filter((e) => JSON.stringify(e.path) === JSON.stringify(path)).map((e) => [e.verb, q.sql.slice(...e.range)]);
  // The scan is verb 0, the filter 1, the aggregate 2 and the sort 3. The stage's words are its last verb's, the sort's.
  assert.deepEqual(at(["root"]), [
    [3, q.sql],
    [3, "ORDER BY count() DESC NULLS LAST"],
  ]);
  assert.deepEqual(at(["root", "source", "source", "source"]), [[0, "`market`.`trades`"]]);
  assert.deepEqual(at(["root", "source", "source", "predicates", 0]), [[1, "(_chdf_0.`price` > {_chdf_p0:Float64})"]]);
  assert.deepEqual(at(["root", "source", "source", "predicates", 0, "lhs"]), [[1, "_chdf_0.`price`"]]);
  assert.deepEqual(at(["root", "source"]), [
    [2, "_chdf_0.`symbol` AS `symbol`"],
    [2, "count() AS `runs`"],
    [2, "GROUP BY _chdf_0.`symbol`"],
  ]);
  // The reduction maps to the aggregate where it is defined, in the projection and again where the sort uses it, inside the sort's entry.
  assert.deepEqual(at(["root", "source", "measures", 0, 1]), [[2, "count()"], [2, "count()"]]);
  assert.deepEqual(at(["root", "source", "keys", 0, 1]), [[2, "_chdf_0.`symbol`"], [2, "_chdf_0.`symbol`"]]);
  const order = q.map.find((e) => e.path.length === 1 && e.range[0] > 0)!;
  const reused = q.map.filter((e) => JSON.stringify(e.path) === JSON.stringify(["root", "source", "measures", 0, 1]))[1]!;
  assert.ok(order.range[0] <= reused.range[0] && reused.range[1] <= order.range[1]);
  assert.deepEqual(mapFaults(q, frame.toIR()), []);
  // A plan loaded back from its bytes and compiled again has the same SQL and the same map: the map is a function of the plan.
  const loaded = loadPlan(JSON.stringify(frame.toIR()), { mode: "safe" });
  const again = compile(loaded.root as never, new Map([[sourceKey("market", "trades"), (trades as unknown as { cols: readonly Col[] }).cols]]), new Map());
  assert.equal(again.sql, q.sql);
  assert.deepEqual(again.map, q.map);
  for (const [what, [chain]] of Object.entries(staged)) assert.deepEqual(mapFaults(chain.sql(), chain.toIR()), [], what);
  for (const chain of [trades, trades.valueCounts("symbol"), trades.distinctValues("venue", { dropNull: true }), trades.groupBy("venue", { dropNull: true }).agg((r) => ({ q: r.qty.quantile(0.9) })).sortBy("venue")]) {
    assert.deepEqual(mapFaults(chain.sql(), chain.toIR()), []);
  }
  // An omitted parameter's criterion is removed, and what is left maps to where it sits in the plan.
  const omitted = trades.filter((r) => r.symbol.eq(param.optional("p")).and(r.qty.gt(1)).or(r.fee.isNull())).bind({ p: undefined });
  const left = omitted.sql();
  assert.deepEqual(mapFaults(left, omitted.toIR()), []);
  assert.deepEqual(
    left.map.filter((e) => e.path.length > 2).map((e) => [e.path.slice(1).join("."), left.sql.slice(...e.range)]),
    [
      ["predicates.0", "((_chdf_0.`qty` > {_chdf_p0:UInt32}) OR (_chdf_0.`fee` IS NULL))"],
      ["predicates.0.lhs.rhs", "(_chdf_0.`qty` > {_chdf_p0:UInt32})"],
      ["predicates.0.lhs.rhs.lhs", "_chdf_0.`qty`"],
      ["predicates.0.lhs.rhs.rhs", "{_chdf_p0:UInt32}"],
      ["predicates.0.rhs", "(_chdf_0.`fee` IS NULL)"],
      ["predicates.0.rhs.arg", "_chdf_0.`fee`"],
    ],
  );
});

test("golden: projections after keyless agg() fuse only when at least one raw aggregate measure stays in SELECT (decision 0039, point 6)", () => {
  const derived = trades.agg((r) => ({ s: r.qty.sum() })).assign((r) => ({ t: r.s.between(7, 0) }));
  // The assign keeps s, the measure, so it joins; a verb that leaves only t, which holds the reduction inside a comparison, opens a stage.
  assert.equal(derived.sql().sql.split("SELECT ").length - 1, 1);
  for (const frame of [derived.select("t"), derived.drop("s"), derived.drop("s").rename({ t: "u" }), trades.agg((r) => ({ s: r.qty.sum() })).select((r) => ({ t: r.s.gt(100).and(r.s.lt(5)) }))]) {
    assert.equal(frame.sql().sql.split("SELECT ").length - 1, 2, frame.sql().sql);
  }
  // A measure moved and renamed is still the measure.
  assert.equal(trades.agg((r) => ({ s: r.qty.sum() })).rename({ s: "total" }).select("total").sql().sql.split("SELECT ").length - 1, 1);
});

test("S4, S14, S26 [fixture]: compound-only keyless agg() isolates reductions, deduplicates leaves, keeps flags out of NOT, and isolates subqueries (§10, #159)", () => {
  const cmp = trades.agg((r) => ({
    gtLt: r.qty.sum().gt(7).and(r.qty.sum().lt(0)),
    eqEq: r.qty.sum().eq(7).and(r.qty.sum().eq(0)),
    btw: r.qty.sum().between(7, 0),
  }));
  const q = cmp.sql();
  assert.equal(q.sql.split("SELECT ").length - 1, 2, q.sql);
  // Identical sum(qty) leaves across measures are deduplicated into one inner aggregate column.
  assert.equal((q.sql.match(/ifNull\(sum\(/g) ?? []).length, 1, q.sql);
  assert.deepEqual(mapFaults(q, cmp.toIR()), []);

  // A bare measure sibling keeps the aggregate single-stage.
  const bareSibling = trades.agg((r) => ({ n: count(), b: r.qty.sum().gt(7).and(r.qty.sum().lt(0)) }));
  assert.equal(bareSibling.sql().sql.split("SELECT ").length - 1, 1, bareSibling.sql().sql);
  assert.deepEqual(mapFaults(bareSibling.sql(), bareSibling.toIR()), []);

  // Unbound optional parameter in reduction .where() stays inside inner aggIf and never lands inside outer (NOT ...).
  const flaggedNot = trades.agg((r) => ({ b: r.price.mean().where(r.qty.gt(param.optional("a"))).le(25).not() }));
  const qFlag = flaggedNot.sql();
  assert.equal(qFlag.sql.split("SELECT ").length - 1, 2, qFlag.sql);
  assert.ok(qFlag.sql.includes("_chdf_set_a"), qFlag.sql);
  for (let at = qFlag.sql.indexOf("(NOT "); at >= 0; at = qFlag.sql.indexOf("(NOT ", at + 1)) {
    let [depth, to] = [0, at];
    do depth += qFlag.sql[to] === "(" ? 1 : qFlag.sql[to] === ")" ? -1 : 0; while (depth > 0 && ++to < qFlag.sql.length);
    assert.ok(!qFlag.sql.slice(at, to).includes("_chdf_set_"), qFlag.sql);
  }
  assert.deepEqual(mapFaults(qFlag, flaggedNot.toIR()), []);

  // A scalar subquery nested inside or wrapping a compound keyless aggregate preserves independent stage/extracted isolation.
  const subInner = trades.agg((r) => ({ m: r.qty.max().add(1) }));
  const subInWhere = trades.agg((r) => ({ b: r.qty.sum().where(r.qty.lt(subquery(subInner).coalesce(0n))).gt(0n) }));
  const qSubInWhere = subInWhere.sql();
  assert.equal(qSubInWhere.sql.split("SELECT ").length - 1, 4, qSubInWhere.sql);
  assert.ok(qSubInWhere.map.length > 0);

  const wrapSub = trades.select((r) => ({ r: r.symbol, ok: subquery(cmp.select("gtLt")) }));
  const qWrap = wrapSub.sql();
  assert.equal(qWrap.sql.split("SELECT ").length - 1, 3, qWrap.sql);
  assert.ok(qWrap.map.length > 0);
});

test("golden: columns containing presence flags or large computed floats open a new stage before expression reuse or S5 wrapping (decision 0039, points 3 and 5)", () => {
  const flagged = trades.groupBy("symbol").agg((r) => ({ m: r.price.mean().where(r.qty.gt(param.optional("a"))) }));
  const noFlagUnderNot = (sql: string) => {
    for (let at = sql.indexOf("(NOT "); at >= 0; at = sql.indexOf("(NOT ", at + 1)) {
      let [depth, to] = [0, at];
      do depth += sql[to] === "(" ? 1 : sql[to] === ")" ? -1 : 0; while (depth > 0 && ++to < sql.length);
      assert.ok(!sql.slice(at, to).includes("_chdf_set_"), sql);
    }
  };
  // Used inside a new expression, in a select or an assign: a stage of its own, where the flag stands once, and never under the not.
  for (const frame of [flagged.select((r) => ({ symbol: r.symbol, c: r.m.le(25).not() })), flagged.assign((r) => ({ c: r.m.le(25).not() }))]) {
    const { sql } = frame.sql();
    assert.equal(sql.split("SELECT ").length - 1, 2, sql);
    assert.equal(sql.split("{_chdf_set_a:UInt8}").length - 1, 1, sql);
    noFlagUnderNot(sql);
  }
  // Moved, it stays.
  assert.equal(flagged.select("m").sql().sql.split("SELECT ").length - 1, 1);
  // Under distinct the float reduction would be its S5 key, written three times: a stage of its own, the flag once.
  const distinct = flagged.distinct().sql().sql;
  assert.equal(distinct.split("SELECT ").length - 1, 2, distinct);
  assert.equal(distinct.split("{_chdf_set_a:UInt8}").length - 1, 1, distinct);
  // And for any computed float past the bound, flagged or not: under distinct and in nunique.
  let large = trades.select("price") as unknown as { assign(f: (r: Record<string, { add(x: unknown): unknown }>) => Record<string, unknown>): typeof large; distinct(): { sql(): { sql: string } }; agg(f: (r: Record<string, { nunique(): unknown }>) => Record<string, unknown>): { sql(): { sql: string } }; sql(): { sql: string } };
  for (let i = 0; i < 4; i++) large = large.assign((r) => ({ price: r["price"]!.add(r["price"]) }));
  assert.equal(large.sql().sql.split("SELECT ").length - 1, 1);
  assert.equal(large.distinct().sql().sql.split("SELECT ").length - 1, 2);
  assert.equal(large.agg((r) => ({ n: r["price"]!.nunique() })).sql().sql.split("SELECT ").length - 1, 2);
});

test("golden: nullable isIn() with bound or empty arrays evaluates its receiver once and fuses in place (S27, decisions 0039/0040)", () => {
  type Large = { assign(f: (r: Record<string, { add(x: unknown): unknown }>) => Record<string, unknown>): Large; select(f: (r: Record<string, { isIn(x: unknown): unknown }>) => Record<string, unknown>): { sql(): { sql: string } } };
  const grow = (start: Large, name: string): Large => {
    let large = start;
    for (let i = 0; i < 4; i++) large = large.assign((r) => ({ [name]: r[name]!.add(r[name]) }));
    return large;
  };
  const fee = grow(trades.select("fee") as unknown as Large, "fee");
  const qty = grow(trades.select("qty") as unknown as Large, "qty");
  const stages = (frame: { sql(): { sql: string } }) => frame.sql().sql.split("SELECT ").length - 1;
  for (const list of [param("l"), []]) {
    // ((x IN l) AND materialize(notEmpty(l))): fee once, written in place.
    assert.equal(stages(fee.select((r) => ({ b: r["fee"]!.isIn(list) }))), 1);
    // (x IN l): qty once, written in place.
    assert.equal(stages(qty.select((r) => ({ b: r["qty"]!.isIn(list) }))), 1);
  }
  assert.match(trades.select((r) => ({ b: r.fee.isIn([]) })).sql().sql, /^SELECT toBool\(\(\(\(_chdf_0\.`fee` IN \{_chdf_p0:Array\(Float64\)\}\) OR \(isNull\(_chdf_0\.`fee`\) AND NULL\)\) AND materialize\(notEmpty\(\{_chdf_p0:Array\(Float64\)\}\)\)\)\) AS `b` /);
});

test("golden: multi-reference reductions open an inner stage for large computed arguments while single-reference reductions fuse in place (decisions 0039/0041)", () => {
  type Large = { assign(f: (r: Record<string, { add(x: unknown): unknown }>) => Record<string, unknown>): Large; agg(f: (r: Record<string, any>) => Record<string, unknown>): { sql(): { sql: string } } };
  let large = trades.select("price", "qty") as unknown as Large;
  for (let i = 0; i < 4; i++) large = large.assign((r) => ({ price: r["price"]!.add(r["price"]) }));
  const stages = (frame: { sql(): { sql: string } }) => frame.sql().sql.split("SELECT ").length - 1;
  // Written once: in place. Twice (the count of var, and var), three times (and the value times 0 under ddof 0), four (the S5 key
  // of each under distinct): from the stage before.
  assert.equal(stages(large.agg((r) => ({ s: r["price"].sum() }))), 1);
  assert.equal(stages(large.agg((r) => ({ v: r["price"].var() }))), 2);
  assert.equal(stages(large.agg((r) => ({ v: r["price"].var({ ddof: 0 }) }))), 2);
  assert.equal(stages(large.agg((r) => ({ v: r["price"].var().distinct() }))), 2);
  assert.equal(stages(large.agg((r) => ({ c: r["price"].cov(r["qty"]) }))), 2);
  assert.equal(stages(large.agg((r) => ({ w: r["price"].wavg(r["qty"]) }))), 1);
  assert.equal(stages(large.agg((r) => ({ m: r["price"].mean() }))), 1);
  // Of a decimal the mean is the sum over the count, and the wavg the sum of the products over the sum of the weights where the value
  // is present (S13, decision 0045): each argument twice, so from the stage before. Its sum is written once, in place.
  let exact = tableRef("market", "ledger", { amount: t.Nullable(t.Decimal(18, 4)), n: t.Int32 }) as unknown as Large;
  for (let i = 0; i < 4; i++) exact = exact.assign((r) => ({ amount: r["amount"]!.add(r["amount"]), n: r["n"]!.add(r["n"]) }));
  assert.equal(stages(exact.agg((r) => ({ s: r["amount"].sum() }))), 1);
  assert.equal(stages(exact.agg((r) => ({ m: r["amount"].mean() }))), 2);
  assert.equal(stages(exact.agg((r) => ({ w: r["amount"].wavg(r["n"]) }))), 2);
  // An integer by a decimal weight is a Float64 (S11), written once, and counted as a decimal's is: a decimal is among its arguments.
  assert.equal(stages(exact.agg((r) => ({ w: r["n"].wavg(r["amount"]) }))), 2);
  assert.equal(stages(exact.agg((r) => ({ m: r["n"].mean() }))), 1);
  // The joint count tests NULL only of what can be NULL (E18): of two columns that cannot be, it is count().
  assert.equal(trades.agg((r) => ({ c: r.price.cov(r.qty) })).sql().sql, "SELECT if(count() >= 2, covarSampStable(_chdf_0.`price`, _chdf_0.`qty`), NULL) AS `c` FROM `market`.`trades` AS _chdf_0");
  assert.equal(trades.agg((r) => ({ c: r.fee.corr(r.price) })).sql().sql, "SELECT if(count(_chdf_0.`fee`) >= 2, corrStable(_chdf_0.`fee`, _chdf_0.`price`), NULL) AS `c` FROM `market`.`trades` AS _chdf_0");
});

test("golden: overwriting an input column name fuses only when the new expression reads that column; otherwise a new stage opens (decision 0039, point 9)", () => {
  // price reads price: one stage.
  assert.equal(
    trades.select("price", "qty").assign((r) => ({ price: r.price.mul(2), total: r.price.add(r.qty) })).sql().sql,
    "SELECT (_chdf_0.`price` * {_chdf_p0:Float64}) AS `price`, _chdf_0.`qty` AS `qty`, (_chdf_0.`price` + _chdf_0.`qty`) AS `total` FROM `market`.`trades` AS _chdf_0",
  );
  // price does not read price and total does: the assign opens a stage over internal names, and its parameter is numbered as if it had joined.
  assert.equal(
    trades.select("price", "qty").assign((r) => ({ price: r.qty.mul(2), total: r.price.add(r.qty) })).sql().sql,
    "SELECT (_chdf_1.`_chdf_a1` * {_chdf_p0:UInt32}) AS `price`, _chdf_1.`_chdf_a1` AS `qty`, (_chdf_1.`_chdf_a0` + _chdf_1.`_chdf_a1`) AS `total` FROM (SELECT _chdf_0.`price` AS `_chdf_a0`, _chdf_0.`qty` AS `_chdf_a1` FROM `market`.`trades` AS _chdf_0) AS _chdf_1",
  );
  // distinct makes two moved floats computed, each named after the other's column: it opens a stage too.
  assert.equal(
    trades.select((r) => ({ fee: r.price, price: r.fee })).distinct().sql().sql,
    "SELECT DISTINCT if(isNaN(_chdf_1.`_chdf_a0`), nan, _chdf_1.`_chdf_a0` + 0) AS `fee`, if(isNaN(_chdf_1.`_chdf_a1`), nan, _chdf_1.`_chdf_a1` + 0) AS `price` FROM (SELECT _chdf_0.`price` AS `_chdf_a0`, _chdf_0.`fee` AS `_chdf_a1` FROM `market`.`trades` AS _chdf_0) AS _chdf_1",
  );
  // A criterion with an omitted parameter is gone, so it reads nothing: price = qty * 2 hides nothing once the filter on price goes.
  assert.equal(trades.filter((r) => r.price.gt(param.optional("p"))).bind({ p: undefined }).assign((r) => ({ price: r.qty.mul(2) })).sql().sql.split("SELECT ").length - 1, 1);
  assert.equal(trades.filter((r) => r.price.gt(param.optional("p"))).bind({ p: 1 }).assign((r) => ({ price: r.qty.mul(2) })).sql().sql.split("SELECT ").length - 1, 2);
});

test("golden: literal-like column names isolate into a scan stage, post-keyless-agg filters open a stage, and nullable nunique uses uniqExactIf (decisions 0039/0040)", () => {
  // A column named 0 is what 26.8 without the analyzer names a filter that folds to false: the table is a stage of its own.
  assert.equal(
    tableRef("market", "zero", { "0": t.Bool, b: t.Nullable(t.Float64) }).filter((r) => r.b.isNull()).sql().sql,
    "SELECT _chdf_1.`_chdf_a0` AS `0`, _chdf_1.`_chdf_a1` AS `b` FROM (SELECT _chdf_0.`0` AS `_chdf_a0`, _chdf_0.`b` AS `_chdf_a1` FROM `market`.`zero` AS _chdf_0) AS _chdf_1 WHERE (_chdf_1.`_chdf_a1` IS NULL)",
  );
  // The same chain over ordinary names is one stage.
  assert.equal(tableRef("market", "plain", { a: t.Bool, b: t.Nullable(t.Float64) }).filter((r) => r.b.isNull()).sql().sql, "SELECT _chdf_0.`a` AS `a`, _chdf_0.`b` AS `b` FROM `market`.`plain` AS _chdf_0 WHERE (_chdf_0.`b` IS NULL)");
  // Nothing but the move: the table alone is read and named in one stage.
  assert.equal(tableRef("market", "zero", { "0": t.Bool }).sql().sql, "SELECT _chdf_0.`0` AS `0` FROM `market`.`zero` AS _chdf_0");
  for (const name of ["false", "NULL", "Nan", "inf", "x y", "né", "2024"]) assert.equal(tableRef("market", "z", { [name]: t.UInt8, b: t.Nullable(t.Float64) }).filter((r) => (r as unknown as { b: { isNull(): never } }).b.isNull()).sql().sql.split("SELECT ").length - 1, 2, name);
  for (const name of ["a", "_x", "nulls", "falsey", "Infinity"]) assert.equal(tableRef("market", "z", { [name]: t.UInt8, b: t.Nullable(t.Float64) }).filter((r) => (r as unknown as { b: { isNull(): never } }).b.isNull()).sql().sql.split("SELECT ").length - 1, 1, name);
  assert.equal(
    trades.agg(() => ({ n: count() })).filter((r) => r.n.gt(2)).sql().sql,
    "SELECT _chdf_1.`_chdf_a0` AS `n` FROM (SELECT count() AS `_chdf_a0` FROM `market`.`trades` AS _chdf_0) AS _chdf_1 WHERE (_chdf_1.`_chdf_a0` > {_chdf_p0:UInt64})",
  );
  const grouped = trades.groupBy("venue").agg(() => ({ n: count() })).agg((r) => ({ u: r.venue.nunique() }));
  assert.equal(
    grouped.sql().sql,
    "SELECT uniqExactIf(_chdf_1.`_chdf_a0`, (_chdf_1.`_chdf_a0` IS NOT NULL)) AS `u` FROM (SELECT _chdf_0.`venue` AS `_chdf_a0` FROM `market`.`trades` AS _chdf_0 GROUP BY _chdf_0.`venue`) AS _chdf_1",
  );
  assert.equal(
    grouped.sql({ rewrites: false }).sql,
    "SELECT uniqExactIf(_chdf_1.`_chdf_a0`, (_chdf_1.`_chdf_a0` IS NOT NULL)) AS `u` FROM (SELECT _chdf_0.`venue` AS `_chdf_a0`, count() AS `_chdf_a1` FROM `market`.`trades` AS _chdf_0 GROUP BY _chdf_0.`venue`) AS _chdf_1",
  );
});

test("golden: non-nullable isNull/notNull wrap in toNullable and empty isIn() lowers as a bound empty array parameter (decision 0040)", () => {
  const nullable = tableRef("market", "n", { a: t.Int8, b: t.Nullable(t.Int8), arr: t.Array(t.Int8) });
  assert.equal(nullable.select((r) => ({ x: r.a.isNull(), y: r.a.notNull() })).sql().sql, "SELECT toBool((toNullable(_chdf_0.`a`) IS NULL)) AS `x`, toBool((NOT (toNullable(_chdf_0.`a`) IS NULL))) AS `y` FROM `market`.`n` AS _chdf_0");
  assert.equal(nullable.select((r) => ({ x: r.b.isNull(), y: r.b.notNull() })).sql().sql, "SELECT toBool((_chdf_0.`b` IS NULL)) AS `x`, toBool((NOT (_chdf_0.`b` IS NULL))) AS `y` FROM `market`.`n` AS _chdf_0");
  // An expression whose type cannot be NULL is tested over toNullable too; a composite, which cannot be made Nullable, stays as it is.
  assert.equal(nullable.select((r) => ({ x: r.a.add(1).isNull() })).sql().sql, "SELECT toBool((toNullable((_chdf_0.`a` + {_chdf_p0:Int8})) IS NULL)) AS `x` FROM `market`.`n` AS _chdf_0");
  assert.equal(nullable.select((r) => ({ x: r.arr.isNull() })).sql().sql, "SELECT toBool((_chdf_0.`arr` IS NULL)) AS `x` FROM `market`.`n` AS _chdf_0");
  // The empty list: a parameter typed as a bound list beside the argument, sent as the empty list; where the argument can be NULL, also asked whether it is NULL or the list is not empty (S27).
  const empty = nullable.select((r) => ({ v: r.a.isIn([]), w: r.b.isIn([]) })).sql();
  assert.equal(empty.sql, "SELECT toBool((_chdf_0.`a` IN {_chdf_p0:Array(Int8)})) AS `v`, toBool((((_chdf_0.`b` IN {_chdf_p0:Array(Int8)}) OR (isNull(_chdf_0.`b`) AND NULL)) AND materialize(notEmpty({_chdf_p0:Array(Int8)})))) AS `w` FROM `market`.`n` AS _chdf_0");
  assert.deepEqual(empty.params, [{ name: "_chdf_p0", type: "Array(Int8)", value: [] }]);
  assert.deepEqual(wireParams(empty), { _chdf_p0: "[]" });
  // Written or bound, one shape.
  const bound = nullable.select((r) => ({ v: r.a.isIn(param("l")) })).bind({ l: [] }).sql();
  assert.equal(bound.sql.replace("{l:", "{_chdf_p0:"), nullable.select((r) => ({ v: r.a.isIn([]) })).sql().sql);
  assert.doesNotMatch([empty.sql, nullable.filter((r) => [r.a.gt(0), r.a.isIn([])]).sql().sql].join(), /false|\(0 = [01]\)/);
});

test("golden: keyless agg() whose only measure is isNull() or empty isIn() retains the aggregate expression in SELECT (decision 0040)", () => {
  // A constant there would leave no reduction in the stage, and no aggregation: a row for every input row.
  for (const frame of [trades.agg((r) => ({ z: r.qty.sum().isNull() })), trades.agg((r) => ({ z: r.qty.sum().isIn([]) })), trades.agg((r) => ({ z: r.fee.mean().isIn([]) }))]) {
    assert.match(frame.sql().sql, /(ifNull\(sum|avgOrNull)\(/, frame.sql().sql);
  }
});

test("S15/buckets, S16, L8 [fixture]: resample() SQL structure, parameters, source map, Date bucketing, and refusals (#230)", () => {
  const tbl = tableRef("market", "bars", {
    ts: t.DateTime64(3, "UTC"),
    nts: t.Nullable(t.DateTime("UTC")),
    plain: t.DateTime64(3),
    d: t.Date,
    sym: t.String,
    qty: t.Int32,
    px: t.Nullable(t.Float64),
    dec: t.Decimal(9, 2),
  });

  // fill: "none" lowers to a direct GROUP BY without a CTE, and passes mapFaults cleanly.
  const none = tbl.resample("5m", { on: "ts", by: ["sym"] }).agg((r) => ({ n: count(), vol: r.qty.sum() }));
  const qNone = none.sql();
  assert.doesNotMatch(qNone.sql, /\bWITH _chdf_r/);
  assert.match(qNone.sql, /^SELECT .* AS `ts`, _chdf_0\.`sym` AS `sym`, count\(\) AS `n`, ifNull\(sum\(_chdf_0\.`qty`\), 0\) AS `vol` FROM `market`\.`bars` AS _chdf_0 GROUP BY /);
  assert.deepEqual(mapFaults(qNone, none.toIR()), []);

  // Nullable `on` filters out NULL rows before bucketing and emits non-nullable bucket labels.
  const nullableOn = tbl.resample("1h", { on: "nts", label: "right" }).agg(() => ({ n: count() }));
  const qNull = nullableOn.sql();
  assert.match(qNull.sql, /WHERE \(_chdf_0\.`nts` IS NOT NULL\)/);
  assert.match(qNull.sql, /assumeNotNull\(_chdf_0\.`nts`\)/);
  assert.deepEqual(mapFaults(qNull, nullableOn.toIR()), []);

  // Date weekly keeps toDate32 calendar math because CH 26.8's toStartOfInterval(Date, toIntervalDay) clamps past 2106-02-07 (ADR 0235).
  const dateWeekly = tbl.resample("1w", { on: "d" }).agg(() => ({ n: count() }));
  const qDate = dateWeekly.sql();
  assert.match(qDate.sql, /toDateTime64\(.*toDate32\(/);
  assert.ok(qDate.params.some((p) => p.type === "String" && p.value === "UTC"));
  assert.deepEqual(mapFaults(qDate, dateWeekly.toIR()), []);

  // Filled policies emit single-scan ORDER BY ... WITH FILL STEP 1 (no WITH CTE double-scan, ADR 0235) + clean source map.
  for (const fill of ["zero", "locf", "linear", { policy: "locf", stalenessCap: "10m" }, { policy: "linear", stalenessCap: "10m" }] as const) {
    const f = tbl.resample("5m", { on: "ts", fill }).agg((r) => ({ n: count(), vol: r.qty.sum(), px: r.px.mean(), dec: r.dec.sum() }));
    const compiled = f.sql();
    assert.doesNotMatch(compiled.sql, /\bWITH _chdf_r\d+ AS \(/);
    assert.match(compiled.sql, /\bORDER BY _chdf_k ASC WITH FILL STEP 1 INTERPOLATE \(_chdf_[a-z]\d+ AS toUInt8\(0\)\)/);
    assert.match(compiled.sql, /\btoStartOfInterval\(/);
    assert.deepEqual(mapFaults(compiled, f.toIR()), [], JSON.stringify(fill));
  }

  // Hostile column names and values never splice into resample SQL (L8).
  const hostile = tableRef("db`1", "tbl\\2", { "at`col": t.DateTime("UTC"), "by`col": t.String, "val`col": t.Int32 });
  const h = hostile
    .filter((r) => r["by`col"].eq("x'; DROP TABLE bars; --"))
    .resample("1h", { on: "at`col", by: ["by`col"], fill: { policy: "linear", stalenessCap: "3h" } })
    .agg((r) => ({ "out`m": r["val`col"].sum() }));
  const qHostile = h.sql();
  assert.ok(!qHostile.sql.includes("DROP"), "value is never spliced");
  assert.ok(qHostile.sql.includes("`db\\`1`.`tbl\\\\2`"));
  assert.ok(qHostile.sql.includes("`at\\`col`") && qHostile.sql.includes("`by\\`col`") && qHostile.sql.includes("`out\\`m`"));
  assert.equal(qHostile.params.some((p) => p.value === "x'; DROP TABLE bars; --"), true);
  assert.deepEqual(mapFaults(qHostile, h.toIR()), []);

  // Refusals: non-numeric measures under zero/linear, unzoned DateTime with day-or-coarser step, non-scalar measure under fill.
  assert.equal(code(() => tbl.resample("5m", { on: "ts", fill: "zero" }).agg((r) => ({ s: r.sym.max() }))), "E-TYPE");
  assert.equal(code(() => tbl.resample("5m", { on: "ts", fill: "linear" }).agg((r) => ({ s: r.sym.max() }))), "E-TYPE");
  assert.equal(code(() => tbl.resample("1d", { on: "plain" })), "E-TYPE");
  const withArr = tableRef("market", "arrs", { ts: t.DateTime("UTC"), a: t.Array(t.Int32) }).expect(law.unique("ts"));
  assert.equal(code(() => withArr.resample("1h", { on: "ts", fill: { policy: "locf", stalenessCap: "2h" } }).agg((r) => ({ f: r.a.first({ orderBy: "ts" }) })).sql()), "E-CAPABILITY");
});

test("S1, S10, L8 [fixture]: shift(), diff(), pctChange(), and latestBy() SQL shapes, unique vs fallback tie-break, source map, and hostile identifiers (#232)", () => {
  const tbl = tableRef("market", "ticks", {
    sym: t.String,
    ts: t.DateTime64(3, "UTC"),
    seq: t.UInt64,
    px: t.Float64,
    qty: t.Nullable(t.Int32),
  }).withRoles({ entityKeys: ["sym"], eventTime: "ts", tieBreakSeq: "seq" });

  // shift(1), shift(-2), diff(), pctChange() take default by=["sym"] and orderBy=["ts","seq"] (§8.5) and emit lagInFrame / leadInFrame.
  const shifted = tbl.assign((r) => ({
    prev: r.px.shift(1),
    next2: r.qty.shift(-2),
    d: r.px.diff(),
    pc: r.px.pctChange(),
  }));
  const qShift = shifted.sql();
  assert.match(qShift.sql, /\blagInFrame\(toNullable\(_chdf_0\.`px`\), 1, NULL\) OVER \(PARTITION BY _chdf_0\.`sym` ORDER BY _chdf_0\.`ts` ASC NULLS LAST, _chdf_0\.`seq` ASC NULLS LAST ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING\)/);
  assert.match(qShift.sql, /\bleadInFrame\(_chdf_0\.`qty`, 2, NULL\) OVER \(PARTITION BY _chdf_0\.`sym` ORDER BY _chdf_0\.`ts` ASC NULLS LAST, _chdf_0\.`seq` ASC NULLS LAST ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING\)/);
  assert.deepEqual(mapFaults(qShift, shifted.toIR()), []);

  // S18: filter after shift splits into an outer stage so WHERE runs after the window.
  const filteredShift = tbl.assign((r) => ({ prev: r.px.shift(1) })).filter((r) => r.prev.notNull());
  const qFiltShift = filteredShift.sql();
  assert.match(qFiltShift.sql, /^SELECT .* FROM \(SELECT .*lagInFrame\(.*\) AS _chdf_1 WHERE \(NOT \(_chdf_1\.`_chdf_a5` IS NULL\)\)$/);
  assert.deepEqual(mapFaults(qFiltShift, filteredShift.toIR()), []);

  // latestBy() with uniqueness evidence (entityKey + eventTime + tieBreakSeq) omits fallback tie-break columns from ordTuple.
  const uniqueLatest = tbl.latestBy({ key: "sym", orderBy: ["ts", "seq"] });
  const qUnique = uniqueLatest.sql();
  assert.match(qUnique.sql, /\bargMax\(tuple\(_chdf_0\.`sym`, _chdf_0\.`ts`, _chdf_0\.`seq`, _chdf_0\.`px`, _chdf_0\.`qty`\), tuple\(_chdf_0\.`ts`, _chdf_0\.`seq`\)\)/);
  assert.match(qUnique.sql, /\bassumeNotNull\(tupleElement\(_chdf_1\.`_chdf_a0`, 1\)\) AS `sym`/);
  assert.deepEqual(uniqueLatest.advise(), []);
  assert.deepEqual(mapFaults(qUnique, uniqueLatest.toIR()), []);

  // latestBy() without uniqueness evidence appends every input column deterministically and emits A-NONUNIQUE-ORDER.
  const plain = tableRef("market", "ticks", { sym: t.String, ts: t.DateTime64(3, "UTC"), px: t.Float64, qty: t.Nullable(t.Int32) });
  const fallbackLatest = plain.latestBy({ key: "sym", orderBy: [{ by: "ts", dir: "desc" }] });
  const qFallback = fallbackLatest.sql();
  assert.match(qFallback.sql, /\bargMin\(tuple\(_chdf_0\.`sym`, _chdf_0\.`ts`, _chdf_0\.`px`, _chdf_0\.`qty`\), tuple\(_chdf_0\.`ts`, _chdf_0\.`sym`, _chdf_0\.`ts`, isNaN\(_chdf_0\.`px`\), _chdf_0\.`px`, isNull\(_chdf_0\.`qty`\), _chdf_0\.`qty`\)\)/);
  assert.deepEqual(fallbackLatest.advise().map((a) => a.code), ["A-NONUNIQUE-ORDER"]);
  assert.deepEqual(mapFaults(qFallback, fallbackLatest.toIR()), []);

  // L8: hostile identifiers and values never splice into shift or latestBy SQL.
  const hostile = tableRef("db`1", "tbl\\2", { "k`1": t.String, "t`1": t.Int32, "v`1": t.Float64 }).expect(law.unique("k`1", "t`1"), { assume: true });
  const h = hostile
    .filter((r) => r["k`1"].ne("x'; DROP TABLE ticks; --"))
    .assign((r) => ({ "d`1": r["v`1"].diff(1, { by: "k`1", orderBy: "t`1" }) }))
    .latestBy({ key: "k`1", orderBy: "t`1" });
  const qHostile = h.sql();
  assert.ok(!qHostile.sql.includes("DROP"), "value is never spliced");
  assert.ok(qHostile.sql.includes("`db\\`1`.`tbl\\\\2`"));
  assert.ok(qHostile.sql.includes("`k\\`1`") && qHostile.sql.includes("`t\\`1`") && qHostile.sql.includes("`d\\`1`"));
  assert.deepEqual(mapFaults(qHostile, h.toIR()), []);
});

test("S17, L8 [fixture]: roll() over time SQL shapes across DateTime, DateTime64, Date, Nullable, closed right/both, minPeriods, §8.5 default on, offset ceiling, and hostile identifiers (#259)", () => {
  const tbl = tableRef("market", "events", {
    sym: t.String,
    ts: t.DateTime("UTC"),
    ts9: t.DateTime64(9, "UTC"),
    nts: t.Nullable(t.DateTime64(3, "UTC")),
    d: t.Date,
    px: t.Float64,
    qty: t.Nullable(t.Int32),
  }).withRoles({ eventTime: "ts" });

  // DateTime('UTC'): (t - 7d, t] => 604799s; omitted `on` resolves to `ts` (§8.5).
  const dtRight = tbl.assign((r) => ({ s: r.px.sum().roll({ window: "7d", by: "sym" }) }));
  const qDt = dtRight.sql();
  assert.match(qDt.sql, /ORDER BY toInt64\(toUInt32\(_chdf_0\.`ts`\)\) ASC NULLS LAST RANGE BETWEEN 604799 PRECEDING AND CURRENT ROW\)/);
  assert.deepEqual(mapFaults(qDt, dtRight.toIR()), []);

  // DateTime64(9, 'UTC'): (t - 1500ms, t] => 1499999999 ns; [t - 1500ms, t] => 1500000000 ns.
  const nsBoth = tbl.select((r) => ({
    r1: r.px.sum().roll({ window: "1500ms", on: "ts9" }),
    r2: r.px.sum().roll({ window: "1500ms", on: "ts9", closed: "both" }),
  }));
  const qNs = nsBoth.sql();
  assert.match(qNs.sql, /ORDER BY reinterpretAsInt64\(_chdf_0\.`ts9`\) ASC NULLS LAST RANGE BETWEEN 1499999999 PRECEDING AND CURRENT ROW\)/);
  assert.match(qNs.sql, /ORDER BY reinterpretAsInt64\(_chdf_0\.`ts9`\) ASC NULLS LAST RANGE BETWEEN 1500000000 PRECEDING AND CURRENT ROW\)/);
  assert.deepEqual(mapFaults(qNs, nsBoth.toIR()), []);

  // Date: toInt32(d) with day offset.
  const onDate = tbl.select((r) => ({ s: r.px.sum().roll({ window: "7d", on: "d", closed: "both" }) }));
  const qDate = onDate.sql();
  assert.match(qDate.sql, /ORDER BY toInt32\(_chdf_0\.`d`\) ASC NULLS LAST RANGE BETWEEN 7 PRECEDING AND CURRENT ROW\)/);
  assert.deepEqual(mapFaults(qDate, onDate.toIR()), []);

  // Nullable DateTime64(3): isolates NULL via PARTITION BY isNull(nts) + ifNull(reinterpretAsInt64(nts), toInt64(0)) + outer if(isNull(nts), NULL, ...).
  const onNull = tbl.select((r) => ({
    s0: r.px.sum().roll({ window: "10s", on: "nts", by: "sym" }),
    s2: r.qty.sum().roll({ window: "10s", on: "nts", minPeriods: 2 }),
  }));
  const qNull = onNull.sql();
  assert.match(qNull.sql, /if\(isNull\(_chdf_0\.`nts`\), NULL, ifNull\(sum\(_chdf_0\.`px`\) OVER \(PARTITION BY _chdf_0\.`sym`, isNull\(_chdf_0\.`nts`\) ORDER BY ifNull\(reinterpretAsInt64\(_chdf_0\.`nts`\), toInt64\(0\)\) ASC NULLS LAST RANGE BETWEEN 9999 PRECEDING AND CURRENT ROW\), 0\)\)/);
  assert.match(qNull.sql, /if\(\(NOT isNull\(_chdf_0\.`nts`\)\) AND \(countIf\(\(\(_chdf_0\.`qty` IS NOT NULL\)\)\) OVER \(PARTITION BY isNull\(_chdf_0\.`nts`\) ORDER BY ifNull\(reinterpretAsInt64\(_chdf_0\.`nts`\), toInt64\(0\)\) ASC NULLS LAST RANGE BETWEEN 9999 PRECEDING AND CURRENT ROW\) >= 2\)/);
  assert.deepEqual(mapFaults(qNull, onNull.toIR()), []);

  // Refusals: offset > 2,147,483,646 ticks (ClickHouse RANGE limit) and non-time/date `on`.
  assert.equal(code(() => tbl.select((r) => ({ s: r.px.sum().roll({ window: "3s", on: "ts9" }) })).sql()), "E-CAPABILITY");
  assert.equal(code(() => tbl.select((r) => ({ s: r.px.sum().roll({ window: "1h", on: "sym" as never }) })).sql()), "E-TYPE");

  // L8: hostile identifiers and values never splice.
  const hostile = tableRef("db`1", "tbl\\2", { "at`1": t.DateTime64(3, "UTC"), "by`1": t.String, "v`1": t.Int32 });
  const h = hostile
    .filter((r) => r["by`1"].ne("x'; DROP TABLE events; --"))
    .assign((r) => ({ "out`1": r["v`1"].sum().roll({ window: "5s", on: "at`1", by: "by`1" }) }));
  const qHostile = h.sql();
  assert.ok(!qHostile.sql.includes("DROP"), "value is never spliced");
  assert.ok(qHostile.sql.includes("`at\\`1`") && qHostile.sql.includes("`by\\`1`") && qHostile.sql.includes("`out\\`1`"));
  assert.deepEqual(mapFaults(qHostile, h.toIR()), []);
});

test("§5.2, L8 [fixture]: union() emits UNION ALL in first frame column order, materializes floats (#181), prunes columns, maps source spans, and quotes hostile identifiers (#234)", () => {
  const a = tableRef("market", "a", { sym: t.String, px: t.Float64, qty: t.Int32 });
  const b = tableRef("market", "b", { qty: t.Int32, px: t.Float64, sym: t.String });

  // Column order follows the first input (`sym, px, qty`), float column wrapped in materialize().
  const u = a.union(b);
  const qu = u.sql();
  assert.match(qu.sql, /UNION ALL/);
  assert.match(qu.sql, /materialize\(/);
  assert.match(qu.sql, /AS `sym`, .* AS `px`, .* AS `qty`/);
  assert.deepEqual(mapFaults(qu, u.toIR()), []);

  // Pass 2 column pruning narrows both union branches uniformly.
  const pruned = a.union(b).select("sym");
  const qp = pruned.sql();
  assert.ok(!qp.sql.includes("`px`") && !qp.sql.includes("`qty`"), `dead columns pruned from both branches: ${qp.sql}`);
  assert.ok(!qp.sql.includes("materialize("), "non-float pruned union omits materialize");
  assert.deepEqual(mapFaults(qp, pruned.toIR()), []);

  // 3-way union and nested union with ORDER BY / LIMIT inside branches.
  const three = a.sortBy("qty").limit(1).union(b.sortBy("qty").limit(1), a.filter((r) => r.qty.gt(0)));
  const q3 = three.sql();
  assert.equal((q3.sql.match(/UNION ALL/g) ?? []).length, 2);
  assert.deepEqual(mapFaults(q3, three.toIR()), []);

  // L8: hostile identifiers and values never splice into SQL.
  const ha = tableRef("db`1", "t\\a", { "k`1": t.String, "f`1": t.Float64 });
  const hb = tableRef("db`1", "t\\b", { "f`1": t.Float64, "k`1": t.String });
  const hu = ha.filter((r) => r["k`1"].ne("x'; DROP TABLE t; --")).union(hb).sortBy("k`1");
  const qh = hu.sql();
  assert.ok(!qh.sql.includes("DROP"));
  assert.ok(qh.sql.includes("`k\\`1`") && qh.sql.includes("`f\\`1`"));
  assert.deepEqual(mapFaults(qh, hu.toIR()), []);
});

test("S20, S10, L8 [fixture]: asofJoin() lowers to UNION ALL + argMaxIf/argMinIf window, pushes widened tolerance bounds, emits A-NONUNIQUE-ORDER on unproved tieBreak, maps source spans, and quotes hostile identifiers (#233)", () => {
  const tr = tableRef("market", "tr", { sym: t.String, ts: t.DateTime64(3, "UTC"), px: t.Float64 });
  const qt = tableRef("market", "qt", { sym: t.String, ts: t.DateTime64(3, "UTC"), seq: t.UInt64, bid: t.Float64, ask: t.Nullable(t.Float64) });

  // Backward exact with S10 tieBreak: emits argMax dedup + UNION ALL + argMaxIf OVER window + A-NONUNIQUE-ORDER advisory.
  const q1 = tr.asofJoin(qt, { on: "sym", time: ["ts", "ts"], tolerance: "2s", tieBreak: "seq" });
  const c1 = q1.sql();
  assert.match(c1.sql, /\bUNION ALL\b/);
  assert.match(c1.sql, /\bargMax\(tuple\(/);
  assert.match(c1.sql, /\bargMaxIf\(/);
  assert.match(c1.sql, /_chdf_s` ASC ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW/);
  assert.deepEqual(mapFaults(c1, q1.toIR()), []);
  assert.ok(q1.advise().some((n) => n.code === "A-NONUNIQUE-ORDER"), "unproved tieBreak emits A-NONUNIQUE-ORDER");

  // Forward strict with tieBreak: "unique" + validateMatch: emits argMinIf DESC, no S10 GROUP BY, and Enum8 status.
  const q2 = tr.asofJoin(qt, {
    on: "sym",
    time: ["ts", "ts"],
    how: "inner",
    direction: "forward",
    allowExact: false,
    tieBreak: "unique",
    validateMatch: { valid: (r) => r.ask.notNull(), as: "q_status" },
  });
  const c2 = q2.sql();
  assert.match(c2.sql, /\bargMinIf\(/);
  assert.match(c2.sql, /_chdf_s` DESC ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW/);
  assert.ok(!c2.sql.includes("argMax(tuple("), "tieBreak: unique skips right-side GROUP BY dedup");
  assert.match(c2.sql, /Enum8\('valid' = 1, 'invalid' = 2, 'unmatched' = 3\)/);
  assert.deepEqual(mapFaults(c2, q2.toIR()), []);
  // Assumed right uniqueness is recorded in the proof ledger.
  assert.ok(c2.ledger.entries.some((e) => e.source === "tieBreak" && e.verdict === "assumed"), `ledger records unique assumption: ${JSON.stringify(c2.ledger.entries)}`);

  // Widened scan bound pushdown when left filters ts and tolerance is set (`rewrites: true` vs `rewrites: false`).
  const bounded = tr
    .filter((r) => r.ts.ge("2026-01-01T00:00:10.000Z").and(r.ts.le("2026-01-01T00:00:20.000Z")))
    .asofJoin(qt, { on: "sym", time: ["ts", "ts"], tolerance: "2s", tieBreak: "unique" });
  const pushed = bounded.sql();
  const unpushed = bounded.sql({ rewrites: false });
  assert.ok(pushed.params.some((p) => p.type === "DateTime64(3, 'UTC')" && p.value === String(Date.parse("2026-01-01T00:00:08.000Z"))), `expected widened lower bound 00:00:08 pushed to right scan: ${JSON.stringify(pushed.params)}`);
  assert.ok(!unpushed.params.some((p) => p.value === String(Date.parse("2026-01-01T00:00:08.000Z"))), "rewrites: false disables scan bound pushdown");
  assert.deepEqual(mapFaults(pushed, bounded.toIR()), []);

  // Pass 2 pushes left-only post-join filters below asofJoin and prunes unused right columns when tieBreak: "unique".
  const pruned = tr
    .asofJoin(qt, { on: "sym", time: ["ts", "ts"], tieBreak: "unique" })
    .filter((r) => r.px.gt(10))
    .select("sym", "bid");
  const cPruned = pruned.sql();
  assert.ok(!cPruned.sql.includes("`ask`") && !cPruned.sql.includes("`seq`"), `unused right columns pruned under tieBreak: unique: ${cPruned.sql}`);
  assert.deepEqual(mapFaults(cPruned, pruned.toIR()), []);

  // L8: hostile identifiers and values never splice into SQL.
  const hl = tableRef("db`1", "l\\1", { "k`1": t.String, "t`1": t.DateTime64(3, "UTC"), "v`1": t.Int32 });
  const hr = tableRef("db`1", "r\\2", { "k`1": t.String, "t`1": t.DateTime64(3, "UTC"), "s`1": t.Int32, "p`1": t.String });
  const ha = hl
    .filter((r) => r["k`1"].ne("x'; DROP TABLE r; --"))
    .asofJoin(hr, {
      on: "k`1",
      time: ["t`1", "t`1"],
      tolerance: "5s",
      tieBreak: "s`1",
      validateMatch: { valid: (r) => r["p`1"].ne("'; DROP"), as: "st`1" },
      suffix: "_r`1",
    });
  const ch = ha.sql();
  assert.ok(!ch.sql.includes("DROP"), "value is never spliced");
  assert.ok(ch.sql.includes("`k\\`1`") && ch.sql.includes("`t\\`1`") && ch.sql.includes("`st\\`1`") && ch.sql.includes("`t\\`1_r\\`1`"));
  assert.deepEqual(mapFaults(ch, ha.toIR()), []);
});

test("T3, S18, L3 [fixture]: Pass 2 pushes partition-key, upper-time, and widened roll({ window }) lower-time predicates below windows while preserving outer filter and source map (#231, decision 0090)", () => {
  const tr = tableRef("market", "trades", {
    sym: t.String,
    ts: t.DateTime64(3, "UTC"),
    seq: t.UInt64,
    px: t.Float64,
    qty: t.UInt32,
  }).withRoles({ entityKeys: ["sym"], eventTime: "ts", tieBreakSeq: "seq", uniqueOrder: true });

  // 1. roll({ window }) with default by ("sym") and default on ("ts"): pushes sym = 'AAPL', ts >= T_lo - 5m, and ts <= T_hi below the window stage!
  const rolled = tr
    .assign((r) => ({ ma5: r.px.mean().roll({ window: "5m" }), ma2: r.qty.sum().roll({ window: "2m" }) }))
    .filter((r) => r.sym.eq("AAPL").and(r.ts.inRange("2026-01-10T00:10:00.000Z", "2026-01-10T01:00:00.000Z")));
  const pushed = rolled.sql();
  const unpushed = rolled.sql({ rewrites: false });
  // Pushed scan filter contains widened lower bound 00:05:00.000Z (max window = 5m), upper bound 01:00:00.000Z, and sym = 'AAPL'.
  const widenedMs = String(Date.parse("2026-01-10T00:05:00.000Z"));
  const innerWhere = (sqlText: string): string => {
    const m = /FROM `market`\.`trades` AS _chdf_0([\s\S]*?)\) AS _chdf_1/.exec(sqlText);
    return m ? m[1]! : "";
  };
  assert.ok(pushed.params.some((p) => p.value === widenedMs), `expected widened lower bound 00:05:00Z in pushed params: ${JSON.stringify(pushed.params)}`);
  assert.ok(!unpushed.params.some((p) => p.value === widenedMs), "rewrites: false skips widened scan pushdown");
  assert.match(innerWhere(pushed.sql), /WHERE \(_chdf_0\.`sym` = .* AND \(_chdf_0\.`ts` >= .* AND \(_chdf_0\.`ts` < /);
  assert.ok(!innerWhere(unpushed.sql).includes("WHERE"), `rewrites: false keeps inner scan unfiltered: ${unpushed.sql}`);
  assert.match(pushed.sql, /\) AS _chdf_1 WHERE /);
  assert.deepEqual(mapFaults(pushed, rolled.toIR()), []);

  // 2. cum() pushes partition key and upper bound (ts <= T_hi) but NEVER pushes lower bound (ts >= T_lo).
  const cummed = tr
    .assign((r) => ({ running: r.qty.sum().cum() }))
    .filter((r) => r.ts.between("2026-01-10T00:10:00.000Z", "2026-01-10T01:00:00.000Z"));
  const cCum = cummed.sql();
  const innerCum = innerWhere(cCum.sql);
  assert.ok(innerCum.includes("WHERE") && innerCum.includes("<="), `upper bound pushed below cum: ${cCum.sql}`);
  assert.ok(!innerCum.includes(">="), `lower bound must NOT push below cum: ${cCum.sql}`);
  assert.deepEqual(mapFaults(cCum, cummed.toIR()), []);

  // 3. over() (unpartitioned) pushes neither time nor non-partition filters below the window.
  const overed = tr
    .assign((r) => ({ total: r.qty.sum().over() }))
    .filter((r) => r.sym.eq("AAPL").and(r.ts.le("2026-01-10T01:00:00.000Z")));
  const cOver = overed.sql();
  assert.ok(!innerWhere(cOver.sql).includes("WHERE"), `nothing pushes below unpartitioned over(): ${cOver.sql}`);

  // 4. Descending order or forward shift(-1) never pushes time bounds below the window.
  const descWin = tr
    .assign((r) => ({ ahead: r.px.shift(-1) }))
    .filter((r) => r.ts.le("2026-01-10T01:00:00.000Z"));
  assert.ok(!innerWhere(descWin.sql().sql).includes("WHERE"), "forward shift blocks upper-time pushdown");

  // 5. Partition + widened time pushdown cascades into an underlying join.
  const qt = tableRef("market", "quotes", { sym: t.String, bid: t.Float64 });
  const joinedRoll = tr
    .join(qt, { on: "sym" })
    .assign((r) => ({ ma5: r.px.mean().roll({ window: "5m", on: "ts", by: "sym" }) }))
    .filter((r) => [r.sym.eq("AAPL"), r.ts.ge("2026-01-10T00:10:00.000Z")]);
  const cJoin = joinedRoll.sql();
  assert.ok(cJoin.params.some((p) => p.value === widenedMs), `widened bound cascades into join: ${JSON.stringify(cJoin.params)}`);
  assert.deepEqual(mapFaults(cJoin, joinedRoll.toIR()), []);
});

test("L13 [fixture]: let1/let2 inline short pure scalar operands without arrayMap and fall back past INLINE_MAX or on aggregates/windows (§10, #269, decision 0106)", () => {
  const tbl = tableRef("market", "nums", {
    a: t.Int64,
    b: t.Int64,
    f: t.Float64,
    da: t.Nullable(t.Decimal(38, 6)),
    db: t.Nullable(t.Decimal(38, 6)),
    ns: t.Nullable(t.String),
    ts: t.DateTime64(3, "UTC"),
  });

  // 1. Short pure scalar lowerings emit no arrayMap(...)[1].
  const fast = tbl.select((r) => ({
    q: r.a.floordiv(r.b),
    m: r.a.mod(r.b),
    d: r.da.add(r.db),
    fn: r.f.add(1).nanToNull(),
    ok: r.ns.isIn(["x", "y"]),
    bk: r.ts.dt.floor("5m"),
  }));
  const qFast = fast.sql();
  assert.ok(!qFast.sql.includes("arrayMap("), `short operands should inline without arrayMap: ${qFast.sql}`);
  assert.deepEqual(mapFaults(qFast, fast.toIR()), []);

  // 2. Large nested operand (> INLINE_MAX = 160 chars) falls back to arrayMap to keep SQL linear (L13).
  const deep = tbl.select((r) => {
    let e = r.a.floordiv(r.b);
    for (let i = 0; i < 7; i++) e = e.floordiv(r.b);
    return { z: e };
  });
  const qDeep = deep.sql();
  assert.ok(qDeep.sql.includes("arrayMap("), `deep expression should fall back to arrayMap: ${qDeep.sql}`);
  assert.deepEqual(mapFaults(qDeep, deep.toIR()), []);

  // 3. Aggregates and windows are never duplicated by let1/let2 (still wrapped in arrayMap).
  const groupedInLet = tbl.groupBy("a").agg((r) => ({
    fn: r.f.mean().nanToNull(),
  }));
  const multiInLet = tbl.agg((r) => ({
    n: count(),
    fn: r.f.mean().nanToNull(),
  }));
  for (const frame of [groupedInLet, multiInLet]) {
    const qAgg = frame.sql();
    assert.equal((qAgg.sql.match(/\bavgOrNull\(/g) ?? []).length, 1, `aggregate call must appear once: ${qAgg.sql}`);
    assert.ok(qAgg.sql.includes("arrayMap("), `aggregate inside let1 should use arrayMap: ${qAgg.sql}`);
    assert.deepEqual(mapFaults(qAgg, frame.toIR()), []);
  }
  // Compound-only keyless agg() isolates the reduction into an inner stage (#159), so let1 sees a column ref instead.
  const keylessLet = tbl.agg((r) => ({ fn: r.f.mean().nanToNull() }));
  const qKeyless = keylessLet.sql();
  assert.equal((qKeyless.sql.match(/\bavgOrNull\(/g) ?? []).length, 1, qKeyless.sql);
  assert.equal(qKeyless.sql.split("SELECT ").length - 1, 2, qKeyless.sql);
  assert.deepEqual(mapFaults(qKeyless, keylessLet.toIR()), []);
});

test("L8, L10, L15, S15, S25, S27 [fixture]: now(), dt.diff(), round(), and str.concat() SQL shapes, parameter binding, source maps, and refusals (decision 0107)", () => {
  const events = tableRef("market", "ev", {
    n: t.UInt32,
    px: t.Float64,
    dec: t.Decimal(18, 4),
    s: t.String,
    fs: t.FixedString(4),
    ns: t.Nullable(t.String),
    dt: t.DateTime("UTC"),
    dt2: t.DateTime("UTC"),
    ts: t.DateTime64(3, "UTC"),
    nts: t.Nullable(t.DateTime64(6, "UTC")),
    d: t.Date,
    d32: t.Date32,
  });

  // 1. now() compiles purely against sql({ now }) into {_chdf_now:DateTime64(9, 'UTC')} and matches last().
  const qNow = events.filter((r) => r.ts.ge(ago("1h")).and(r.ts.lt(now())));
  const qLast = events.last("1h", { on: "ts" });
  assert.equal(planHash(qNow.toIR()), planHash(qLast.toIR()), "now() shares canonical IR with last() upper bound");
  const cNow = qNow.sql({ now: "2026-11-25T12:00:00Z" });
  assert.match(cNow.sql, /\{_chdf_now:DateTime64\(9, 'UTC'\)\}/);
  assert.deepEqual(cNow.params.find((p) => p.name === "_chdf_now"), { name: "_chdf_now", type: "DateTime64(9, 'UTC')", value: "1795608000000000000" });
  assert.deepEqual(mapFaults(cNow, qNow.toIR()), []);

  // 2. round() and round(0) produce identical IR/planHash and emit roundBankers(x); non-zero decimals bind Int8.
  const r0a = events.select((r) => ({ v: r.px.round() }));
  const r0b = events.select((r) => ({ v: r.px.round(0) }));
  assert.equal(planHash(r0a.toIR()), planHash(r0b.toIR()));
  assert.match(r0a.sql().sql, /\broundBankers\(_chdf_0\.`px`\)/);
  const r2 = events.select((r) => ({ p: r.px.round(2), d: r.dec.round(-1) }));
  const cR2 = r2.sql();
  assert.match(cR2.sql, /roundBankers\(_chdf_0\.`px`, \{_chdf_p0:Int8\}\)/);
  assert.match(cR2.sql, /roundBankers\(_chdf_0\.`dec`, \{_chdf_p1:Int8\}\)/);
  assert.deepEqual(cR2.params, [
    { name: "_chdf_p0", type: "Int8", value: "2" },
    { name: "_chdf_p1", type: "Int8", value: "-1" },
  ]);
  assert.deepEqual(mapFaults(cR2, r2.toIR()), []);

  // 3. str.concat() wraps FixedString via substring(x, 1) and parameterizes hostile strings (L8).
  const hostile = "'; DROP TABLE market.ev; --";
  const qCat = events.select((r) => ({
    a: lit("#", t.String).str.concat(r.n.cast(t.String), hostile),
    b: r.fs.str.concat("-", r.ns),
  }));
  const cCat = qCat.sql();
  assert.ok(!cCat.sql.includes("DROP TABLE"), "hostile string must be parameterized (L8)");
  assert.match(cCat.sql, /\bconcat\(\{_chdf_p0:String\}, toString\(_chdf_0\.`n`\), \{_chdf_p1:String\}\)/);
  assert.match(cCat.sql, /\bconcat\(substring\(_chdf_0\.`fs`, 1\), \{_chdf_p2:String\}, _chdf_0\.`ns`\)/);
  assert.deepEqual(mapFaults(cCat, qCat.toIR()), []);

  // 4. dt.diff() shapes: Date->Date32, DateTime/DateTime->Int64, DateTime64->Int128+reinterpretAsInt64, S25 untyped param.
  const qDiff = events.select((r) => ({
    dtSec: r.dt.dt.diff(r.dt2, "s"),
    tsMs: r.ts.dt.diff(param("since"), "ms"),
    ntsH: r.nts.dt.diff(r.dt, "h"),
    nowH: now().dt.diff(r.ts, "h"),
    days: r.d32.dt.diff(r.d, "d"),
    weeks: r.d.dt.diff("2026-01-01", "w"),
  })).bind({ since: "2026-11-25T00:00:00.000Z" });
  const cDiff = qDiff.sql({ now: "2026-11-25T12:00:00Z" });
  assert.match(cDiff.sql, /toFloat64\(\(toInt64\(_chdf_0\.`dt`\) - toInt64\(_chdf_0\.`dt2`\)\)\)/);
  assert.match(cDiff.sql, /reinterpretAsInt64\(_chdf_0\.`ts`\)/);
  assert.match(cDiff.sql, /\{since:DateTime64\(3, 'UTC'\)\}/, "S25 untyped param inferred from receiver DateTime64(3, 'UTC')");
  assert.match(cDiff.sql, /toInt64\(toDate32\(_chdf_0\.`d32`\)\) - toInt64\(toDate32\(_chdf_0\.`d`\)\)/);
  assert.deepEqual(mapFaults(cDiff, qDiff.toIR()), []);

  // 5. Refusals (E-TYPE).
  assert.equal(code(() => events.select((r) => ({ bad: r.px.round(31) }))), "E-TYPE");
  assert.equal(code(() => events.select((r) => ({ bad: r.px.round(-31) }))), "E-TYPE");
  assert.equal(code(() => events.select((r) => ({ bad: r.px.round(1.5) }))), "E-TYPE");
  assert.equal(code(() => events.select((r) => ({ bad: r.px.round(Number.NaN) }))), "E-TYPE");
  assert.equal(code(() => events.select((r) => ({ bad: r.px.round(Number.POSITIVE_INFINITY) }))), "E-TYPE");
  assert.equal(code(() => (events as any).select((r: any) => ({ bad: r.s.str.concat() }))), "E-TYPE");
  assert.equal(code(() => (events as any).select((r: any) => ({ bad: r.s.str.concat(r.n) }))), "E-TYPE");
  assert.equal(code(() => (events as any).select((r: any) => ({ bad: r.d.dt.diff(r.d32, "h") }))), "E-TYPE");
  assert.equal(code(() => (events as any).select((r: any) => ({ bad: r.ts.dt.diff(r.d, "d") }))), "E-TYPE");
  assert.equal(code(() => (events as any).select((r: any) => ({ bad: r.d.dt.diff(r.ts, "d") }))), "E-TYPE");
  assert.equal(code(() => (events as any).select((r: any) => ({ bad: r.ts.dt.diff(now(), "century") }))), "E-TYPE");
  assert.equal(code(() => (events as any).select((r: any) => ({ bad: r.ts.dt.diff(now(), "s", { tz: "UTC" }) }))), "E-TYPE");
});

test("L8, L15 [fixture]: Enum comparisons emit String parameters, non-comparison Enum contexts keep Enum types, and equal literals share one deterministic slot (#56, decision 0110)", () => {
  const statusType = t.Enum("ready", "doing", "blocked", "done");
  const tasks = tableRef("app", "tasks", {
    id: t.UInt32,
    status: statusType,
    opt: t.Nullable(statusType),
    tags: t.Array(statusType),
    x: t.Float64,
  });

  // 1. Multiple Enum comparisons emit String parameters and deduplicate repeated values deterministically (L15).
  const counts = tasks.agg((r) => ({
    done1: count().where(r.status.is.done),
    doing: count().where(r.status.is.doing),
    done2: count().where(r.status.eq("done")),
    notDone: count().where(r.status.ne("done")),
    active: count().where(r.status.isIn(["ready", "doing"])),
    empty: count().where(r.status.isIn([])),
  }));
  const c1 = counts.sql();
  const c2 = counts.sql();
  assert.equal(c1.sql, c2.sql, "L15 deterministic SQL");
  assert.deepEqual(c1.params, c2.params, "L15 deterministic params");
  assert.doesNotMatch(c1.sql, /Enum8\(/, "Enum comparisons and IN lists should not repeat Enum8(...)");
  assert.deepEqual(c1.params, [
    { name: "_chdf_p0", type: "String", value: "done" },
    { name: "_chdf_p1", type: "String", value: "doing" },
    { name: "_chdf_p2", type: "String", value: "ready" },
    { name: "_chdf_p3", type: "Array(String)", value: [] },
  ]);

  // 2. Projections, fillNull, when, arr.contains, and user param() preserve the typed Enum parameter so result types never widen to String.
  const typed = tasks.filter((r) => [r.status.eq(param("s")), r.tags.arr.contains("done")]).select((r) => ({
    filled: r.opt.fillNull("ready"),
    litEnum: lit("doing", statusType),
  })).sql();
  assert.equal(typed.unbound[0]?.type, "Enum8('ready' = 1, 'doing' = 2, 'blocked' = 3, 'done' = 4)");
  assert.deepEqual(
    typed.params.map((p) => [p.type, p.value]),
    [
      ["Enum8('ready' = 1, 'doing' = 2, 'blocked' = 3, 'done' = 4)", "done"],
      ["Enum8('ready' = 1, 'doing' = 2, 'blocked' = 3, 'done' = 4)", "ready"],
      ["Enum8('ready' = 1, 'doing' = 2, 'blocked' = 3, 'done' = 4)", "doing"],
    ],
  );

  // 3. Stage-fusion rollback (#naming) unwinds #litSlots cleanly without leaking stale parameter slots.
  const rolled = tasks
    .select((r) => ({ id: r.id, x: r.x.add(10) }))
    .assign((r) => ({ x: lit(5, t.Float64), y: r.x.add(5) }))
    .sql();
  assert.ok(rolled.params.every((p) => rolled.sql.includes(`{${p.name}:`)), "no orphaned parameters after #naming rollback");
  assert.equal(rolled.params.filter((p) => p.type === "Float64" && p.value === "5").length, 1, "equal Float64 literals share one slot even after rollback");
});

test("S20, S10, L3 [fixture]: asofJoin() emits native ASOF LEFT/INNER JOIN fast path when right is unique and keys are non-nullable non-float, falls back safely otherwise, and pushes upper/lower time bounds without tolerance (#395)", () => {
  const tr = tableRef("market", "tr", { sym: t.String, ts: t.DateTime64(3, "UTC"), px: t.Float64 });
  const qt = tableRef("market", "qt", { sym: t.String, ts: t.DateTime64(3, "UTC"), seq: t.UInt64, bid: t.Float64, ask: t.Nullable(t.Float64) });

  // 1. Unique non-nullable non-float keys -> native ASOF LEFT JOIN / ASOF INNER JOIN (no UNION ALL / argMaxIf).
  const fastLeft = tr.asofJoin(qt, { on: "sym", time: ["ts", "ts"], tolerance: "2s", tieBreak: "unique" });
  const cFastLeft = fastLeft.sql();
  assert.match(cFastLeft.sql, /\bASOF LEFT JOIN\b/);
  assert.doesNotMatch(cFastLeft.sql, /\bUNION ALL\b/);
  assert.match(cFastLeft.sql, /_chdf_seen/);
  assert.deepEqual(mapFaults(cFastLeft, fastLeft.toIR()), []);

  const fastInner = tr.asofJoin(qt, { on: "sym", time: ["ts", "ts"], how: "inner", direction: "forward", allowExact: false, tolerance: "5s", tieBreak: "unique" });
  const cFastInner = fastInner.sql();
  assert.match(cFastInner.sql, /\bASOF INNER JOIN\b/);
  assert.match(cFastInner.sql, / < _chdf_3\.`_chdf_rk0`\)/);
  assert.doesNotMatch(cFastInner.sql, /\bUNION ALL\b/);
  assert.deepEqual(mapFaults(cFastInner, fastInner.toIR()), []);

  // Empty on: [] still uses native ASOF JOIN via a constant dummy equi-key.
  const fastNoOn = tr.asofJoin(qt, { time: ["ts", "ts"], tieBreak: "unique" });
  const cFastNoOn = fastNoOn.sql();
  assert.match(cFastNoOn.sql, /\bASOF LEFT JOIN\b/);
  assert.match(cFastNoOn.sql, /toUInt8\(1\) AS `_chdf_lk0`/);
  assert.deepEqual(mapFaults(cFastNoOn, fastNoOn.toIR()), []);

  // 2. Non-unique tieBreak, nullable key/time, float key, or validateMatch fall back safely to UNION ALL + argMaxIf/argMinIf.
  assert.match(tr.asofJoin(qt, { on: "sym", time: ["ts", "ts"], tieBreak: "seq" }).sql().sql, /\bUNION ALL\b/);
  const trNull = tableRef("market", "trn", { sym: t.Nullable(t.String), ts: t.DateTime64(3, "UTC"), fk: t.Float64 });
  const qtNull = tableRef("market", "qtn", { sym: t.Nullable(t.String), ts: t.DateTime64(3, "UTC"), fk: t.Float64, bid: t.Float64 });
  assert.match(trNull.asofJoin(qtNull, { on: "sym", time: ["ts", "ts"], tieBreak: "unique" }).sql().sql, /\bUNION ALL\b/);
  assert.match(trNull.asofJoin(qtNull, { on: "fk", time: ["ts", "ts"], tieBreak: "unique" }).sql().sql, /\bUNION ALL\b/);

  // 3. #pushAsofBounds pushes upper bound for backward and lower bound for forward even when tolerance is omitted.
  const hiMs = String(Date.parse("2026-01-10T00:00:00.000Z"));
  const loMs = String(Date.parse("2026-01-05T00:00:00.000Z"));
  const rightWhere = (sql: string): string => /FROM `market`\.`qt` AS _chdf_1([\s\S]*?)\) AS _chdf_3/.exec(sql)?.[1] ?? "";
  const backNoTol = tr
    .filter((r) => r.ts.ge("2026-01-05T00:00:00.000Z").and(r.ts.le("2026-01-10T00:00:00.000Z")))
    .asofJoin(qt, { on: "sym", time: ["ts", "ts"], direction: "backward", tieBreak: "unique" });
  const cBack = backNoTol.sql();
  const cBackOff = backNoTol.sql({ rewrites: false });
  assert.match(rightWhere(cBack.sql), /WHERE \(_chdf_1\.`ts` <= /);
  assert.doesNotMatch(rightWhere(cBack.sql), />=/);
  assert.equal(rightWhere(cBackOff.sql), "");
  assert.ok(cBack.params.some((p) => p.value === hiMs));
  assert.deepEqual(mapFaults(cBack, backNoTol.toIR()), []);

  const fwdNoTol = tr
    .filter((r) => r.ts.ge("2026-01-05T00:00:00.000Z").and(r.ts.le("2026-01-10T00:00:00.000Z")))
    .asofJoin(qt, { on: "sym", time: ["ts", "ts"], direction: "forward", tieBreak: "unique" });
  const cFwd = fwdNoTol.sql();
  assert.match(rightWhere(cFwd.sql), /WHERE \(_chdf_1\.`ts` >= /);
  assert.doesNotMatch(rightWhere(cFwd.sql), /<=/);
  assert.ok(cFwd.params.some((p) => p.value === loMs));
  assert.deepEqual(mapFaults(cFwd, fwdNoTol.toIR()), []);
});

test("§5.4, §5.5, §5.2, S8, S20, L8, L15 [fixture]: lit(null, type), parametric aggFn.*.with(), scan.final() + A-FINAL-LARGE + causal collapse, and proved-unique native ASOF JOIN (decision 0136)", async () => {
  const { snapshotOf, table } = await import("./snapshots.ts");

  // 1. lit(null, type): emits CAST(NULL AS Nullable(T)) with zero parameter slots; rejects non-scalar targets (S8).
  const nullQ = trades.select((r) => ({
    sym: r.symbol,
    ni: lit(null, t.Int64),
    nni: lit(null, t.Nullable(t.Int64)),
    nd: lit(null, t.Decimal(18, 4)),
    ne: lit(null, t.Enum("BUY", "SELL")),
  }));
  const cNull = nullQ.sql();
  assert.equal(cNull.params.length, 0);
  assert.ok(cNull.sql.includes("CAST(NULL AS Nullable(Int64))"), cNull.sql);
  assert.ok(cNull.sql.includes("CAST(NULL AS Nullable(Decimal(18, 4)))"), cNull.sql);
  assert.ok(cNull.sql.includes("CAST(NULL AS Nullable(Enum8('BUY' = 1, 'SELL' = 2)))"), cNull.sql);
  assert.deepEqual(mapFaults(cNull, nullQ.toIR()), []);
  assert.equal(code(() => lit(null as never, t.Array(t.Int64))), "E-TYPE");
  assert.equal(code(() => lit(null as never, t.Map(t.String, t.Int64))), "E-TYPE");

  // 2. Parametric aggFn.*.with(...): emits fn(p1, ...)(a1, ...), parameterizes values (L8), rejects empty/non-constant params.
  const aggSnap = {
    ...snapshotOf([
      table("market", "trades", [
        ["symbol", "String"],
        ["venue", "String"],
        ["price", "Decimal(18, 4)"],
        ["qty", "UInt32"],
        ["ts", "DateTime64(3, 'UTC')"],
        ["side", "Enum8('BUY' = 1, 'SELL' = 2)"],
      ]),
      { ...table("market", "big_rmt", [["k", "String"], ["v", "Int64"]]), engine: "ReplacingMergeTree", rows: "500000" },
    ]),
    functions: {
      scalar: [],
      aggregate: ["quantiles", "sequenceMatch", "topK"] as never,
      combinators: ["If", "OrNull"],
    },
  };
  const cat = catalog(aggSnap);
  const catTrades = cat.db.market!.trades!;
  const pAgg = catTrades.groupBy("symbol").agg((r) => ({
    top: aggFn.topK.with(3)(r.venue!),
    qs: aggFn.quantiles.with(0.5, 0.9)(r.price!),
    seq: aggFn.sequenceMatch.with("(?1)(?2)")(r.ts!, r.side!.eq("BUY"), r.side!.eq("SELL")),
  }));
  const cAgg = pAgg.sql();
  assert.match(cAgg.sql, /topK\(\{_chdf_p\d+:Int64\}\)\(_chdf_0\.`venue`\)/);
  assert.match(cAgg.sql, /quantiles\(\{_chdf_p\d+:Float64\}, \{_chdf_p\d+:Float64\}\)\(_chdf_0\.`price`\)/);
  assert.match(cAgg.sql, /sequenceMatch\(\{_chdf_p\d+:String\}\)\(_chdf_0\.`ts`,/);
  assert.deepEqual(mapFaults(cAgg, pAgg.toIR()), []);
  assert.equal(code(() => aggFn.topK.with()(trades.c.venue)), "E-TYPE");
  assert.equal(code(() => aggFn.topK.with(trades.c.qty)(trades.c.venue)), "E-TYPE");
  assert.equal(code(() => aggFn.topK.with(trades.c.qty.sum() as never)(trades.c.venue)), "E-COMBO");

  // 3. scan.final(): emits FROM db.tbl AS alias FINAL, rejects non-scan receiver, emits A-FINAL-LARGE on large tables, and fails checkCausal with knownAt.
  const finQ = trades.final().filter((r) => r.qty.gt(0));
  const cFin = finQ.sql();
  assert.match(cFin.sql, /FROM `market`\.`trades` AS _chdf_0 FINAL WHERE /);
  assert.deepEqual(mapFaults(cFin, finQ.toIR()), []);
  assert.equal(code(() => trades.filter((r) => r.qty.gt(0)).final()), "E-TYPE");

  // Large catalog table triggers A-FINAL-LARGE advisory.
  const bigAdvice = cat.db.market!.big_rmt!.final().advise();
  assert.ok(bigAdvice.some((a) => a.code === "A-FINAL-LARGE"), JSON.stringify(bigAdvice));

  // Revision collapse: checkCausal reports violation when knownAt is declared on a finalized scan.
  const revCat = catalog(
    snapshotOf([
      {
        ...table("market", "revs", [
          ["id", "String"],
          ["ts", "DateTime64(3, 'UTC')"],
          ["known_at", "DateTime64(3, 'UTC')"],
          ["px", "Float64"],
        ]),
        roles: { inferred: {}, annotated: { entityKeys: ["id"], eventTime: "ts", knownAt: { column: "known_at" } } },
      },
    ]),
  );
  const cert = revCat.db.market!.revs!.final().checkCausal();
  assert.equal(cert.ok, false);
  assert.ok(cert.violations.some((v) => /FINAL/i.test(v.reason)), JSON.stringify(cert.violations));

  // 4. Proved-unique right side takes native ASOF JOIN automatically without tieBreak: "unique", while assumed uniqueness does NOT.
  const tr = tableRef("market", "tr2", { sym: t.String, ts: t.DateTime64(3, "UTC"), px: t.Float64 });
  const qt = tableRef("market", "qt2", { sym: t.String, ts: t.DateTime64(3, "UTC"), seq: t.UInt64, bid: t.Float64 });
  const qtProved = qt.groupBy(["sym", "ts"]).agg((r) => ({ bid: r.bid.max(), seq: r.seq.max() }));
  const cProved = tr.asofJoin(qtProved, { on: "sym", time: ["ts", "ts"], tieBreak: "seq" }).sql();
  assert.match(cProved.sql, /\bASOF LEFT JOIN\b/);
  assert.doesNotMatch(cProved.sql, /\bUNION ALL\b/);

  const qtAssumed = qt.expect(law.unique("sym", "ts"), { assume: true });
  const cAssumed = tr.asofJoin(qtAssumed, { on: "sym", time: ["ts", "ts"], tieBreak: "seq" }).sql();
  assert.match(cAssumed.sql, /\bUNION ALL\b/, "assumed uniqueness must not bypass tieBreak deduplication");
});

test("§5.1, §5.2, S11, S19, L8 [fixture]: Wave C3 SQL lowering, source maps, and L8/type rejections (decision 0139)", () => {
  const tbl = tableRef("market", "c3_sql", {
    sym: t.String,
    px: t.Decimal(18, 4),
    qty: t.Int32,
    tags: t.Array(t.String),
    nested: t.Array(t.Array(t.Int32)),
    doc: t.JSON,
    raw: t.String,
    pair: t.Tuple(t.String, t.Nullable(t.Int64)),
  });

  // 1. Array builtins + explode (inner vs outer)
  const qExplode = tbl.explode("tags", { as: "tag", outer: true }).select("sym", "tag");
  const cExplode = qExplode.sql();
  assert.match(cExplode.sql, /\bARRAY JOIN if\(empty\(/);
  assert.deepEqual(mapFaults(cExplode, qExplode.toIR()), []);
  assert.equal(code(() => tbl.explode("sym" as never)), "E-TYPE");

  const qArr = tbl.select((r) => ({
    ex: r.tags.arr.exists((s) => s.eq("a")),
    al: r.tags.arr.all((s) => s.str.len().gt(0)),
    di: r.tags.arr.distinct(),
    so: r.tags.arr.sort(),
    fl: r.nested.arr.flatten(),
  }));
  const cArr = qArr.sql();
  assert.match(cArr.sql, /arrayExists\(/);
  assert.match(cArr.sql, /arrayAll\(/);
  assert.match(cArr.sql, /arrayDistinct\(/);
  assert.match(cArr.sql, /arraySort\(/);
  assert.match(cArr.sql, /arrayFlatten\(/);
  assert.deepEqual(mapFaults(cArr, qArr.toIR()), []);
  assert.equal(code(() => tbl.c.tags.arr.flatten()), "E-TYPE");

  // 2. jsonPath L8 validation + native JSON vs String lowering + tupleAt bounds
  const qSemi = tbl.select((r) => ({
    a: r.doc.jsonPath("user.age", t.Int64),
    b: r.raw.jsonPath("user.name", t.String),
    p1: r.pair.tupleAt(1),
    p2: r.pair.tupleAt(2),
  }));
  const cSemi = qSemi.sql();
  assert.match(cSemi.sql, /accurateCastOrNull\(_chdf_0\.`doc`\.`user`\.`age`, 'Nullable\(Int64\)'\)/);
  assert.match(cSemi.sql, /JSONExtract\(_chdf_0\.`raw`, \{_chdf_p\d+:String\}, \{_chdf_p\d+:String\}, 'Nullable\(String\)'\)/);
  assert.match(cSemi.sql, /tupleElement\(_chdf_0\.`pair`, 1\)/);
  assert.match(cSemi.sql, /tupleElement\(_chdf_0\.`pair`, 2\)/);
  assert.deepEqual(mapFaults(cSemi, qSemi.toIR()), []);
  const qNullJson = tbl
    .expect(law.unique("px"), { assume: true })
    .agg((r) => ({ d: r.doc.argMax(r.px) }))
    .assign((r) => ({
      k: r.d.jsonPath("user.age", t.Int64),
      arr: r.d.jsonPath("tags", t.Array(t.String)),
    }))
    .drop("d");
  const cNullJson = qNullJson.sql();
  assert.match(cNullJson.sql, /if\(isNull\(_chdf_x\), CAST\(NULL AS Nullable\(Int64\)\), accurateCastOrNull\(assumeNotNull\(_chdf_x\)\.`user`\.`age`, 'Nullable\(Int64\)'\)\)/);
  assert.match(cNullJson.sql, /if\(isNull\(_chdf_x\), CAST\(\[\] AS Array\(String\)\), CAST\(assumeNotNull\(_chdf_x\)\.`tags` AS Array\(String\)\)\)/);
  assert.deepEqual(mapFaults(cNullJson, qNullJson.toIR()), []);
  assert.equal(code(() => tbl.c.doc.jsonPath("user.age; DROP TABLE x", t.Int64)), "E-TYPE");
  assert.equal(code(() => tbl.c.doc.jsonPath("", t.Int64)), "E-TYPE");
  assert.equal(code(() => tbl.c.doc.jsonPath("1bad.path", t.Int64)), "E-TYPE");
  assert.equal(code(() => (tbl.c.pair as never as { tupleAt(i: number): unknown }).tupleAt(0)), "E-TYPE");
  assert.equal(code(() => (tbl.c.pair as never as { tupleAt(i: number): unknown }).tupleAt(3)), "E-TYPE");

  // 3. Auto-staged windows in filter() and sortBy() (and S1 E-ORDER without uniqueKeys)
  assert.equal(code(() => tbl.filter((r) => rowNumber({ orderBy: [desc("px"), "sym"] }).over({ by: r.sym }).le(2)).sql()), "E-ORDER");
  const qWin = tbl
    .withRoles({ entityKeys: ["sym", "px"], uniqueKeys: true })
    .filter((r) => rowNumber({ orderBy: [desc("px"), "sym"] }).over({ by: r.sym }).le(2))
    .sortBy((r) => desc(r.qty.sum().over({ by: r.sym })));
  const cWin = qWin.sql();
  assert.match(cWin.sql, /row_number\(\) OVER \(/);
  assert.match(cWin.sql, /WHERE \(_chdf_1\.`_chdf_a\d+` = 1\)/);
  assert.match(cWin.sql, /ORDER BY _chdf_2\.`_chdf_b\d+` DESC NULLS LAST/);
  assert.deepEqual(mapFaults(cWin, qWin.toIR()), []);

  // 4. O-5 exact Decimal quantile + S19 collate L8 & type checks
  const qDec = tbl.groupBy("sym").agg((r) => ({ med: r.px.median(), q9: r.px.quantile(0.9).distinct() }));
  const cDec = qDec.sql();
  assert.match(cDec.sql, /quantileExactInclusiveOrNull\(\{_chdf_p\d+:Float64\}\)\(toFloat64\(/);
  assert.match(cDec.sql, /groupUniqArray\(/);
  assert.deepEqual(mapFaults(cDec, qDec.toIR()), []);

  const qCol = tbl.sortBy({ by: "sym", dir: "desc", nulls: "first", collate: "en" });
  const cCol = qCol.sql();
  assert.match(cCol.sql, /ORDER BY _chdf_0\.`sym` DESC NULLS FIRST COLLATE 'en'/);
  assert.deepEqual(mapFaults(cCol, qCol.toIR()), []);
  assert.equal(code(() => tbl.sortBy({ by: "sym", collate: "en'; DROP TABLE x" })), "E-TYPE");
  assert.equal(code(() => tbl.sortBy({ by: "qty", collate: "en" }).sql()), "E-TYPE");
  assert.equal(code(() => asc("sym", { collate: "bad-name" as never })), "E-TYPE");
});

test("S8, S19 [fixture]: H2 P1 Tuple/JSON composite join/resample/latestBy guards and S19 collate E-CAPABILITY in argMax/argMin lowerings (#437)", async () => {
  const { canonicalize, catalog, loadPlan } = await import("../src/index.ts");
  const left = tableRef("market", "h2_l", {
    id: t.UInt32,
    ts: t.DateTime64(3, "UTC"),
    sym: t.String,
    tup: t.Tuple(t.String, t.Int64),
    doc: t.JSON,
  }).withRoles({ entityKeys: ["id"], uniqueKeys: true });
  const rightTup = tableRef("market", "h2_rt", {
    id: t.UInt32,
    ts: t.DateTime64(3, "UTC"),
    sym: t.String,
    rtup: t.Tuple(t.String, t.Int64),
  }).withRoles({ entityKeys: ["id"], uniqueKeys: true });
  const rightJson = tableRef("market", "h2_rj", {
    id: t.UInt32,
    ts: t.DateTime64(3, "UTC"),
    sym: t.String,
    rdoc: t.JSON,
  }).withRoles({ entityKeys: ["id"], uniqueKeys: true });

  // S8 (ADR 0178, #533): leftJoin / fullJoin / left asofJoin carrying Tuple or JSON now lower via defaultValueOfTypeName(...).
  assert.match(left.select("id", "ts").leftJoin(rightTup.select("id", "rtup"), { on: "id" }).sql().sql, /defaultValueOfTypeName\(/);
  assert.match(left.select("id", "ts").leftJoin(rightJson.select("id", "rdoc"), { on: "id" }).sql().sql, /defaultValueOfTypeName\(/);
  assert.match(left.select("id", "ts").join(rightTup.select("id", "rtup"), { on: "id", how: "full" }).sql().sql, /defaultValueOfTypeName\(/);
  assert.match(left.select("id", "tup").join(rightTup.select("id", "sym"), { on: "id", how: "full" }).sql().sql, /defaultValueOfTypeName\(/);
  assert.match(left.select("id", "doc").join(rightJson.select("id", "sym"), { on: "id", how: "full" }).sql().sql, /defaultValueOfTypeName\(/);
  assert.match(left.select("id", "ts").asofJoin(rightTup.select("id", "ts", "rtup"), { on: "id", time: ["ts", "ts"], how: "left", tieBreak: "unique" }).sql().sql, /defaultValueOfTypeName\(/);
  assert.match(left.select("id", "ts").asofJoin(rightJson.select("id", "ts", "rdoc"), { on: "id", time: ["ts", "ts"], how: "left", tieBreak: "unique" }).sql().sql, /defaultValueOfTypeName\(/);

  // S8: resample with stalenessCap on Tuple/JSON measure must reject with E-CAPABILITY.
  assert.equal(
    code(() => left.resample("1h", { on: "ts", fill: { policy: "locf", stalenessCap: "2h" } }).agg((r) => ({ lastTup: r.tup.last({ orderBy: ["ts", "id"] }) })).sql()),
    "E-CAPABILITY",
  );
  assert.equal(
    code(() => left.resample("1h", { on: "ts", fill: { policy: "locf", stalenessCap: "2h" } }).agg((r) => ({ lastDoc: r.doc.last({ orderBy: ["ts", "id"] }) })).sql()),
    "E-CAPABILITY",
  );

  // L9/S8: latestBy and inner asofJoin carrying Tuple/JSON MUST wrap tupleElement(...) in assumeNotNull(...)
  // because ClickHouse 26.8+ under aggregate_functions_null_for_empty=1 returns Nullable(Tuple(..., JSON)),
  // causing tupleElement(Nullable(JSON), 'k') to fail with Code 43 unless unwrapped.
  const lbSql = left.latestBy({ key: "sym", orderBy: ["ts", "id"] }).sql().sql;
  assert.match(lbSql, /assumeNotNull\(tupleElement\([^)]+, 4\)\)/);
  assert.match(lbSql, /assumeNotNull\(tupleElement\([^)]+, 5\)\)/);
  const innerAsofSql = left
    .select("id", "ts")
    .asofJoin(rightTup, { on: "id", time: ["ts", "ts"], how: "inner", tieBreak: "sym" })
    .sql().sql;
  assert.match(innerAsofSql, /assumeNotNull\(tupleElement\(_chdf_\d+\.`_chdf_mr`\[1\], 4\)\)/);

  // S19: collate in latestBy, first, last, ewm, and asofJoin(tieBreak) must reject with E-CAPABILITY (never silently drop).
  assert.equal(code(() => left.latestBy({ key: "id", orderBy: [{ by: "sym", collate: "en" }, "id"] }).sql()), "E-CAPABILITY");
  assert.equal(code(() => left.groupBy("id").agg((r) => ({ x: r.sym.first({ orderBy: [{ by: "sym", collate: "en" }, "id"] }) })).sql()), "E-CAPABILITY");
  assert.equal(code(() => left.groupBy("id").agg((r) => ({ x: r.sym.last({ orderBy: [{ by: "sym", collate: "en" }, "id"] }) })).sql()), "E-CAPABILITY");
  assert.equal(code(() => left.groupBy("id").agg((r) => ({ x: r.id.ewm({ halflife: { rows: 2 }, orderBy: [{ by: "sym", collate: "en" }, "id"] }) })).sql()), "E-CAPABILITY");
  const asofBase = left.select("id", "ts").asofJoin(rightTup.select("id", "ts", "sym"), { on: "id", time: ["ts", "ts"], tieBreak: "sym" });
  const asofCollateIr = JSON.parse(canonicalize(asofBase.toIR()));
  asofCollateIr.root.tieBreak[0].collate = "en";
  const { snapshotOf, table } = await import("./snapshots.ts");
  const catAsof = catalog(
    snapshotOf([
      table("market", "h2_l", [["id", "UInt32"], ["ts", "DateTime64(3, 'UTC')"]]),
      table("market", "h2_rt", [["id", "UInt32"], ["ts", "DateTime64(3, 'UTC')"], ["sym", "String"]]),
    ]),
  );
  assert.equal(code(() => catAsof.frame(loadPlan(asofCollateIr, { mode: "safe" })).sql()), "E-CAPABILITY");
  // Non-String collate in tieBreak / latestBy still fails E-TYPE.
  assert.equal(code(() => left.latestBy({ key: "id", orderBy: [{ by: "id", collate: "en" }] }).sql()), "E-TYPE");
});

test("L10, L15 [property]: Frame.sql() memoizes per immutable frame across codec, rewrites, and normalized now without leaking clock or mutable state", () => {
  const tradesTbl = tableRef("market", "memo_trades", {
    sym: t.LowCardinality(t.String),
    ts: t.DateTime64(3, "UTC"),
    px: t.Float64,
    tags: t.Array(t.String),
  });

  const makeChain = () =>
    tradesTbl
      .filter((r) => r.px.gt(5))
      .expect(law.unique("sym", "ts"), { check: true })
      .filter((r) => [
        r.sym.isIn(["SPY", "QQQ"]),
        r.ts.ge(ago("1h")),
        r.ts.le(now()),
        r.sym.isIn(param.optional("filterSyms")),
        r.px.gt(param("minPx")),
      ])
      .bind({ filterSyms: ["SPY", "QQQ"], minPx: 10 });

  const f1 = makeChain();
  const f2 = makeChain(); // Distinct Fr instance (never hits f1's WeakMap cache)

  // 1. Repeated calls on same Fr return identical frozen reference and match fresh Fr compilation field-for-field.
  const q1a = f1.sql();
  const q1b = f1.sql({ codec: "row_binary", rewrites: true });
  const freshDefault = f2.sql();
  assert.equal(q1a, q1b, "omitted options and explicit defaults must share memo entry");
  assert.equal(q1a.sql, freshDefault.sql);
  assert.deepEqual(q1a.params, freshDefault.params);
  assert.deepEqual(q1a.unbound, freshDefault.unbound);
  assert.deepEqual(q1a.relative, freshDefault.relative);
  assert.equal(q1a.planHash, freshDefault.planHash);
  assert.deepEqual(q1a.map, freshDefault.map);
  assert.deepEqual(q1a.checks, freshDefault.checks);
  assert.deepEqual(q1a.ledger, freshDefault.ledger);
  assert.equal(q1a.asOf, undefined, "omitted now must keep relative times unresolved without reading clock");
  assert.ok(q1a.relative.length > 0);

  // 2. Equivalent now spellings normalize identically; distinct now values never return stale asOf or relative params.
  const t1A = f1.sql({ now: "2026-10-05T12:00:00Z" });
  const t1B = f1.sql({ now: "2026-10-05T12:00:00.000Z" });
  const t1C = f1.sql({ now: new Date("2026-10-05T12:00:00Z") as unknown as string });
  const t2 = f1.sql({ now: "2026-10-05T15:30:00Z" });
  const uncachedT2 = f2.sql({ now: "2026-10-05T15:30:00Z" });
  assert.equal(t1A, t1B);
  assert.equal(t1A, t1C);
  assert.notEqual(t1A, t2);
  assert.equal(t1A.asOf, "2026-10-05T12:00:00Z");
  assert.equal(t2.asOf, "2026-10-05T15:30:00Z");
  assert.deepEqual(t2.params, uncachedT2.params);
  assert.notDeepEqual(t1A.params, t2.params, "distinct now timestamps must resolve distinct relative params");
  // Omitted now remains unaffected after explicit now calls.
  assert.equal(f1.sql().asOf, undefined);
  assert.equal(f1.sql().relative.length, freshDefault.relative.length);

  // 3. Different codecs, rewrites, and derived frames never conflate cache slots.
  for (const codec of ["row_binary", "arrow_uncompressed", "arrow_lz4_worker", "arrow_zstd_worker"] as const) {
    for (const rewrites of [true, false]) {
      const a = f1.sql({ codec, rewrites, now: "2026-10-05T12:00:00Z" });
      const b = f2.sql({ codec, rewrites, now: "2026-10-05T12:00:00Z" });
      assert.equal(a.codec, codec);
      assert.equal(a.sql, b.sql);
      assert.equal(a.wireSql, b.wireSql);
      assert.deepEqual(a.params, b.params);
    }
  }
  const fBound = f1.bind({ minPx: 99 });
  assert.notDeepEqual(fBound.sql().params, f1.sql().params);
  const fCached = f1.cached("1h");
  assert.equal(fCached.sql({ now: "2026-10-05T12:34:56Z" }).asOf, "2026-10-05T12:00:00Z");

  // 4. Deep mutation safety: callers cannot mutate any array/object inside cached CompiledQuery.
  const qMut = f1.sql({ now: "2026-10-05T12:00:00Z" });
  assert.ok(Object.isFrozen(qMut));
  assert.ok(Object.isFrozen(qMut.params));
  assert.ok(qMut.params.every((p) => Object.isFrozen(p) && (!Array.isArray(p.value) || Object.isFrozen(p.value))));
  assert.throws(() => { (qMut.params[0] as { value: unknown }).value = "TAMPER"; }, TypeError);
  const arrParam = qMut.params.find((p) => Array.isArray(p.value));
  assert.ok(arrParam, "filterSyms / isIn array parameter present");
  assert.throws(() => { (arrParam!.value as unknown[]).push("TAMPER"); }, TypeError);
  assert.ok(qMut.checks[0]!.params.length > 0);
  assert.throws(() => { (qMut.checks[0]!.params[0] as { value: unknown }).value = "TAMPER"; }, TypeError);
  assert.equal(f1.sql({ now: "2026-10-05T12:00:00Z" }).params[0]!.value, qMut.params[0]!.value);

  // Also check unbound param entries are frozen cleanly.
  const fUnbound = tradesTbl.filter((r) => r.px.gt(param("need")));
  const qUnbound = fUnbound.sql();
  assert.ok(Object.isFrozen(qUnbound.unbound[0]));
  assert.throws(() => { (qUnbound.unbound[0] as { required: boolean }).required = false; }, TypeError);

  // 5. Bounded per-frame LRU (>8 distinct entries) evicts oldest and recomputes identical output cleanly.
  const stamps = Array.from({ length: 12 }, (_, i) => `2026-10-05T${String(i).padStart(2, "0")}:00:00Z`);
  const firstStamp0 = f1.sql({ now: stamps[0]! });
  for (const s of stamps.slice(1)) {
    const q = f1.sql({ now: s });
    assert.equal(q.asOf, s);
  }
  const evictedRecompiled = f1.sql({ now: stamps[0]! });
  assert.notEqual(evictedRecompiled, firstStamp0, "oldest entry must be evicted once >8 entries are cached");
  assert.equal(evictedRecompiled.asOf, stamps[0]!);
  assert.deepEqual(evictedRecompiled.params, f2.sql({ now: stamps[0]! }).params);

  // 6. Errors (validation and plan compile errors) are never suppressed by memoization.
  const badOrder = tradesTbl.assign((r) => ({ prev: r.px.shift(1, { by: "sym", orderBy: "ts" }) }));
  assert.equal(code(() => badOrder.sql()), "E-ORDER");
  assert.equal(code(() => badOrder.sql()), "E-ORDER");
  assert.equal(code(() => f1.sql({ rewrites: "no" as never })), "E-TYPE");
  assert.equal(code(() => f1.sql({ codec: "json_compact" })), "E-CAPABILITY");

  // 7. L10 purity: memoized hits never consult clock or randomness even with Date.now poisoned.
  const realNow = Date.now;
  Date.now = () => { throw new Error("sql() must not read Date.now"); };
  try {
    assert.equal(f1.sql().sql, freshDefault.sql);
    assert.equal(f1.sql({ now: stamps[11]! }).asOf, stamps[11]!);
  } finally {
    Date.now = realNow;
  }
});

test("L10, L15 [fixture]: connect() compileForExec caches auto-omitted optional param frames across repeated collect() calls", async () => {
  const { buildConnection } = await import("../src/connect.ts");
  const { createMockTransport } = await import("../src/transport.ts");
  const { snapshotOf } = await import("./snapshots.ts");
  const tbl = tableRef("app", "items", { id: t.UInt32, sym: t.String });
  const qOpt = tbl.filter((r) => [r.id.gt(0), r.sym.isIn(param.optional("syms"))]).select("id", "sym");
  const enc = new TextEncoder();
  const sp = (s: string) => { const b = enc.encode(s); return [b.length, ...b]; };
  const rb = new Uint8Array([2, ...sp("id"), ...sp("sym"), ...sp("UInt32"), ...sp("String"), 1, 0, 0, 0, ...sp("a")]);
  const seenSql: string[] = [];
  const tr = createMockTransport({
    execute: async (req) => {
      if ("sql" in req.query) seenSql.push(req.query.sql);
      return { codec: "row_binary", batches: (async function* () { yield rb; })() };
    },
  });
  const conn = buildConnection(snapshotOf([]), (await tr.probe()).capabilities, tr, { now: () => "2026-10-05T00:00:00Z" });
  const attached = conn.attach(qOpt);
  const t1 = await attached.collect();
  const t2 = await attached.collect();
  assert.equal(t1.numRows, 1);
  assert.equal(t2.numRows, 1);
  assert.equal(seenSql.length, 2);
  assert.equal(seenSql[0], seenSql[1]);
  assert.ok(!seenSql[0]!.includes("syms"), "optional unbound param was cleanly omitted on repeated collect()");
});

test("S20, L8, L12, L15 [fixture]: join({ recordedAt: 'later' }) and asofJoin({ recordedAt }) emit deterministic SQL, keep cutoff native fast path, lower pair mode cleanly, and enforce guards", () => {
  const l = tableRef("market", "dc_l", {
    sym: t.String,
    ts: t.DateTime64(3, "UTC"),
    rec: t.Nullable(t.DateTime64(3, "UTC")),
    at: t.Nullable(t.DateTime64(3, "UTC")),
    px: t.Float64,
  }).withRoles({ eventTime: "ts", knownAt: { column: "at" }, recordedAt: { column: "rec" } });
  const r = tableRef("market", "dc_r", {
    sym: t.String,
    ts: t.DateTime64(3, "UTC"),
    r_rec: t.Nullable(t.DateTime64(3, "UTC")),
    r_at: t.Nullable(t.DateTime64(3, "UTC")),
    seq: t.UInt64,
    bid: t.Float64,
  }).withRoles({ entityKeys: ["sym"], eventTime: "ts", tieBreakSeq: "seq", uniqueOrder: true, knownAt: { column: "r_at" }, recordedAt: { column: "r_rec" } });

  // 1. join / leftJoin({ recordedAt: "later" }), including same-column knownAt + recordedAt chaining & two-sided where stage.
  const sameColL = tableRef("market", "dc_l_same", { sym: t.String, ts: t.DateTime64(3, "UTC"), clk: t.Nullable(t.DateTime64(3, "UTC")), px: t.Float64 }).withRoles({ knownAt: { column: "clk" }, recordedAt: { column: "clk" } });
  const sameColR = tableRef("market", "dc_r_same", { sym: t.String, ts: t.DateTime64(3, "UTC"), r_rec: t.Nullable(t.DateTime64(3, "UTC")), r_at: t.Nullable(t.DateTime64(3, "UTC")), bid: t.Float64 }).withRoles({ knownAt: { column: "r_at" }, recordedAt: { column: "r_rec" } });
  const sameQ = sameColL.leftJoin(sameColR, { on: "sym", knownAt: "later", recordedAt: "later", where: (a, b) => b.bid.gt(a.px), suffix: "_r" }).select("sym", "clk").sql();
  assert.match(sameQ.sql, /greatest\(.*`_chdf_r2`\).*greatest\(.*`_chdf_r1`\)/s);

  const recJoin = l.leftJoin(r, { on: "sym", recordedAt: "later", suffix: "_r" }).select("sym", "rec", "bid").sql();
  assert.match(recJoin.sql, /greatest\(/);
  assert.match(recJoin.sql, /ALL LEFT JOIN .*FROM `market`.`dc_r`/s);

  const nnL = tableRef("market", "dc_nn_l", { sym: t.String, ts: t.DateTime("UTC") }).withRoles({ knownAt: { column: "ts" } });
  const nnR = tableRef("market", "dc_nn_r", { sym: t.String, r_ts: t.DateTime64(3, "UTC") }).withRoles({ knownAt: { column: "r_ts" } });
  const nnLater = nnL.leftJoin(nnR, { on: "sym", knownAt: "later" }).select("sym", "ts").sql();
  assert.match(nnLater.sql, /greatest\(toDateTime64\([^)]+\), assumeNotNull\(/);

  // 2. asofJoin({ recordedAt: { right, cutoff } }) keeps native ASOF JOIN fast path when tieBreak is "unique" / proved unique.
  const rUnique = tableRef("market", "dc_r_uq", {
    sym: t.String,
    ts: t.DateTime64(3, "UTC"),
    r_rec: t.DateTime64(3, "UTC"),
    bid: t.Float64,
  });
  const cutoffFrame = l.asofJoin(rUnique, {
    on: "sym",
    time: ["ts", "ts"],
    tieBreak: "unique",
    recordedAt: { right: "r_rec", cutoff: param("rec_cut"), allowExact: false },
    suffix: "_r",
  }).bind({ rec_cut: "2026-01-01T12:00:00Z" });
  const cutoffNative = cutoffFrame.sql();
  assert.match(cutoffNative.sql, /ASOF LEFT JOIN/);
  assert.match(cutoffNative.sql, /`r_rec` < \{rec_cut:DateTime64\(3, 'UTC'\)\}/);
  assert.deepEqual(mapFaults(cutoffNative, cutoffFrame.toIR()), []);

  // 3. asofJoin({ recordedAt: [left, right] }) lowers via ALL LEFT/INNER JOIN + row_number() OVER () + GROUP BY + argMaxIf/argMinIf
  const lStrict = tableRef("market", "dc_l_nn", { sym: t.String, ts: t.DateTime64(3, "UTC"), "rec`at": t.DateTime64(3, "UTC"), px: t.Float64 });
  const rStrict = tableRef("market", "dc_r_nn", { sym: t.String, ts: t.DateTime64(3, "UTC"), r_rec: t.DateTime64(3, "UTC"), seq: t.UInt64, bid: t.Float64 });
  const pairFrame = lStrict.asofJoin(rStrict, {
    on: "sym",
    time: ["ts", "ts"],
    tieBreak: "seq",
    recordedAt: { left: "rec`at", right: "r_rec", allowExact: false },
    suffix: "_r",
  });
  const pairSql = pairFrame.sql();
  assert.match(pairSql.sql, /row_number\(\) OVER \(\)/);
  assert.match(pairSql.sql, /ALL LEFT JOIN/);
  assert.match(pairSql.sql, /GROUP BY _chdf_\d+\.`_chdf_lk\d+`/);
  assert.match(pairSql.sql, /argMaxIf\(/);
  assert.match(pairSql.sql, /_chdf_\d+\.`rec\\`at`/);
  assert.deepEqual(mapFaults(pairSql, pairFrame.toIR()), []);

  // 4. Guards: missing recordedAt columns -> E-NAME; mismatched / non-time types -> E-TYPE; invalid cutoff -> E-TYPE.
  assert.equal(code(() => lStrict.asofJoin(rStrict, { on: "sym", time: ["ts", "ts"], tieBreak: "seq", recordedAt: ["missing" as never, "r_rec"] })), "E-NAME");
  assert.equal(code(() => lStrict.asofJoin(rStrict, { on: "sym", time: ["ts", "ts"], tieBreak: "seq", recordedAt: ["rec`at", "missing" as never] })), "E-NAME");
  assert.equal(code(() => lStrict.asofJoin(rStrict, { on: "sym", time: ["ts", "ts"], tieBreak: "seq", recordedAt: ["px", "r_rec"] as never })), "E-TYPE");
  assert.equal(code(() => lStrict.asofJoin(rStrict, { on: "sym", time: ["ts", "ts"], tieBreak: "seq", recordedAt: { right: "r_rec", cutoff: lit(123, t.Int64) as never } })), "E-TYPE");
  assert.equal(code(() => l.join(r, { on: "sym", how: "semi", recordedAt: "later" })), "E-ROLE");
});

test("L4, L15 [fixture]: wireSql recursively projects native JSON and opaque columns inside Array, Map, and Tuple while leaving plain plans unchanged (#652)", () => {
  // Plain scalar/composite plan without JSON or opaque keeps wireSql === sql.
  const plain = trades.select("symbol", "qty").sql();
  assert.equal(plain.wireSql, plain.sql);

  const tbl = tableRef("market", "json_wire_652", {
    id: t.UInt32,
    doc: t.JSON,
    docs: t.Array(t.JSON),
    docs2: t.Array(t.Array(t.JSON)),
    mp: t.Map(t.String, t.JSON),
    tup: t.Tuple(t.Int32, t.JSON),
    ntup: t.Tuple({ k: t.Int32, v: t.JSON }),
    pts: t.Array(t.opaque("Point")),
  });

  const compiled = tbl.sql();
  assert.notEqual(compiled.wireSql, compiled.sql);
  assert.match(compiled.wireSql, /_chdf_w\.`id` AS `id`/);
  assert.match(compiled.wireSql, /toString\(_chdf_w\.`doc`\) AS `doc`/);
  assert.match(compiled.wireSql, /arrayMap\(_chdf_x0 -> toString\(_chdf_x0\), _chdf_w\.`docs`\) AS `docs`/);
  assert.match(compiled.wireSql, /arrayMap\(_chdf_x0 -> arrayMap\(_chdf_x1 -> toString\(_chdf_x1\), _chdf_x0\), _chdf_w\.`docs2`\) AS `docs2`/);
  assert.match(compiled.wireSql, /mapApply\(\(_chdf_k0, _chdf_v0\) -> \(_chdf_k0, toString\(_chdf_v0\)\), _chdf_w\.`mp`\) AS `mp`/);
  assert.match(compiled.wireSql, /tuple\(tupleElement\(_chdf_w\.`tup`, 1\), toString\(tupleElement\(_chdf_w\.`tup`, 2\)\)\) AS `tup`/);
  assert.match(compiled.wireSql, /CAST\(tuple\(tupleElement\(_chdf_w\.`ntup`, 1\), toString\(tupleElement\(_chdf_w\.`ntup`, 2\)\)\), 'Tuple\(k Int32, v String\)'\) AS `ntup`/);
  assert.match(compiled.wireSql, /arrayMap\(_chdf_x0 -> toString\(_chdf_x0\), _chdf_w\.`pts`\) AS `pts`/);

  // Nullable(JSON) from argMaxOrNull also projects cleanly via toString.
  const aggCompiled = tbl.agg((r) => ({ latestDoc: r.doc.argMax(r.id) })).sql();
  assert.match(aggCompiled.wireSql, /toString\(_chdf_w\.`latestDoc`\) AS `latestDoc`/);

  // Determinism (L15): equal inputs produce byte-identical wireSql.
  assert.equal(tbl.sql().wireSql, compiled.wireSql);
});


test("S1, S2, S8, L8, L9, L15 [fixture]: (#657) schemaless #closeKeepingOrder, toNullable() on ANY shift/lag/lead/nthValue, schemaless unpivot() EXCEPT hygiene, and FixedString withTotals()", () => {
  const dyn = tableRef("default", "t");
  const dynUnique = dyn.expect(law.unique("ts"), { assume: true });

  // H-14: #closeKeepingOrder and #close preserve dynamic schema cleanly without E-INTERNAL or internal alias leaks
  const qSortLag = dynUnique.sortBy(desc("ts")).select({ ts: expr`ts`, x: expr`lag(v, 1, orderBy: ts)` });
  const sqlSortLag = qSortLag.sql();
  assert.match(sqlSortLag.sql, /SELECT \*, _chdf_0\.`ts` AS `_chdf_a0` FROM `default`\.`t` AS _chdf_0 ORDER BY _chdf_0\.`ts` DESC NULLS LAST/);
  assert.match(sqlSortLag.sql, /ORDER BY _chdf_1\.`_chdf_a0` DESC NULLS LAST$/);
  assert.deepEqual(mapFaults(sqlSortLag, qSortLag.toIR()), []);

  const qSortLimFilt = dyn.sortBy("ts").limit(5).filter(dyn.col("a").gt(lit(0, t.Int64)));
  const sqlSortLimFilt = qSortLimFilt.sql();
  assert.match(sqlSortLimFilt.sql, /^SELECT \* EXCEPT \(`_chdf_a0`\) FROM \(SELECT \*, _chdf_0\.`ts` AS `_chdf_a0` FROM `default`\.`t` AS _chdf_0 ORDER BY _chdf_0\.`ts` ASC NULLS LAST LIMIT 5\) AS _chdf_1 WHERE \(_chdf_1\.`a` > \{_chdf_p0:Int64\}\) ORDER BY _chdf_1\.`_chdf_a0` ASC NULLS LAST$/);
  assert.deepEqual(mapFaults(sqlSortLimFilt, qSortLimFilt.toIR()), []);
  // formatSql keeps `* EXCEPT (...)` inline instead of treating EXCEPT as a set-difference clause
  assert.match(formatSql(sqlSortLimFilt.sql), /^SELECT \* EXCEPT \(`_chdf_a0`\)\nFROM \(/);

  const qLimFilt = dyn.limit(5).filter(dyn.col("a").gt(lit(0, t.Int64)));
  const sqlLimFilt = qLimFilt.sql();
  assert.match(sqlLimFilt.sql, /^SELECT \* FROM \(SELECT \* FROM `default`\.`t` AS _chdf_0 LIMIT 5\) AS _chdf_1 WHERE \(_chdf_1\.`a` > \{_chdf_p0:Int64\}\)$/);
  assert.deepEqual(mapFaults(sqlLimFilt, qLimFilt.toIR()), []);

  const qNested = dyn.sortBy(desc("ts")).limit(5).filter(dyn.col("a").gt(lit(0, t.Int64))).limit(2).filter(dyn.col("v").gt(lit(0, t.Int64)));
  const sqlNested = qNested.sql();
  assert.match(sqlNested.sql, /^SELECT \* EXCEPT \(`_chdf_b0`\) FROM \(SELECT \* EXCEPT \(`_chdf_a0`\), _chdf_1\.`_chdf_a0` AS `_chdf_b0`/);
  assert.deepEqual(mapFaults(sqlNested, qNested.toIR()), []);

  const qQualify = dynUnique.sortBy("ts").qualify(dynUnique.col("v").lag(1, { orderBy: "ts" }).notNull());
  const sqlQualify = qQualify.sql();
  assert.match(sqlQualify.sql, /^SELECT \* EXCEPT \(`_chdf_b0`, `_chdf_b1`\)/);
  assert.deepEqual(mapFaults(sqlQualify, qQualify.toIR()), []);

  // H-15: ANY / unknown-nullability inputs wrap in toNullable() for shift/lag/lead and nthValue, without changing known Nullable columns
  const qShift = dynUnique.select({
    ts: dynUnique.col("ts"),
    s1: dynUnique.col("v").shift(1, { orderBy: "ts" }),
    l1: dynUnique.col("v").lag(1, { orderBy: "ts" }),
    ld1: dynUnique.col("v").lead(1, { orderBy: "ts" }),
    nth2: nthValue(dynUnique.col("v"), 2, { orderBy: "ts" }).over({}),
  });
  const sqlShift = qShift.sql();
  assert.match(sqlShift.sql, /lagInFrame\(toNullable\(_chdf_0\.`v`\), 1, NULL\)/);
  assert.match(sqlShift.sql, /leadInFrame\(toNullable\(_chdf_0\.`v`\), 1, NULL\)/);
  assert.match(sqlShift.sql, /nth_value\(toNullable\(_chdf_0\.`v`\), \{_chdf_p0:UInt64\}\)/);
  assert.deepEqual(mapFaults(sqlShift, qShift.toIR()), []);

  const typedWin = tableRef("default", "tw", { ts: t.Int32, v: t.Int64, nv: t.Nullable(t.Int64) }).expect(law.unique("ts"), { assume: true });
  const sqlTypedWin = typedWin.select((r) => ({
    l_nn: r.v.lag(1, { orderBy: "ts" }),
    l_n: r.nv.lag(1, { orderBy: "ts" }),
    nth_nn: nthValue(r.v, 2, { orderBy: "ts" }).over({}),
    nth_n: nthValue(r.nv, 2, { orderBy: "ts" }).over({}),
  })).sql();
  assert.match(sqlTypedWin.sql, /lagInFrame\(toNullable\(_chdf_0\.`v`\), 1, NULL\)/);
  assert.match(sqlTypedWin.sql, /lagInFrame\(_chdf_0\.`nv`, 1, NULL\)/);
  assert.match(sqlTypedWin.sql, /nth_value\(toNullable\(_chdf_0\.`v`\), \{_chdf_p0:UInt64\}\)/);
  assert.match(sqlTypedWin.sql, /nth_value\(_chdf_0\.`nv`, \{_chdf_p0:UInt64\}\)/);

  // H-16: schemaless unpivot() drops melted columns via * EXCEPT (...), avoids _chdf_0.* collision leaks, quotes hostile names (L8), and preserves dynamic chaining
  const sqlUnp = dyn.unpivot({ columns: ["q1", "q2"] }).sql();
  assert.match(sqlUnp.sql, /^SELECT \* EXCEPT \(`q1`, `q2`, `name`, `value`\), _chdf_u0 AS `name`, _chdf_u1 AS `value` FROM `default`\.`t` AS _chdf_0 ARRAY JOIN /);
  const sqlUnpCollide = dyn.unpivot({ columns: ["q1", "q2"], nameAs: "q1", valueAs: "value" }).sql();
  assert.match(sqlUnpCollide.sql, /^SELECT \* EXCEPT \(`q1`, `q2`, `value`\), _chdf_u0 AS `q1`, _chdf_u1 AS `value` FROM `default`\.`t` AS _chdf_0 ARRAY JOIN /);
  const sqlUnpHostile = dyn.unpivot({ columns: ["a`b", "c d"], nameAs: "n`m", valueAs: "v l" }).sql();
  assert.match(sqlUnpHostile.sql, /^SELECT \* EXCEPT \(`a\\`b`, `c d`, `n\\`m`, `v l`\), _chdf_u0 AS `n\\`m`, _chdf_u1 AS `v l` FROM /);
  const sqlUnpChain = dyn.unpivot({ columns: ["q1", "q2"] }).sortBy("id", "name").limit(3).filter(dyn.col("value").gt(lit(5, t.Int64))).sql();
  assert.match(sqlUnpChain.sql, /^SELECT \* EXCEPT \(`_chdf_a0`, `_chdf_a1`, `_chdf_a2`, `_chdf_a3`, `name`, `value`\), _chdf_1\.`_chdf_a0` AS `name`, _chdf_1\.`_chdf_a1` AS `value` FROM /);

  // M-12: withTotals() supports FixedString, Nullable(FixedString), and LowCardinality(FixedString) group keys while cross-width casts remain E-CAPABILITY
  const fs = tableRef("default", "fs", {
    code: t.FixedString(4),
    ncode: t.Nullable(t.FixedString(4)),
    lc_code: t.LowCardinality(t.FixedString(4)),
    wide: t.FixedString(8),
    s: t.String,
    v: t.Int64,
  });
  const qFsTot = fs.groupBy("code").agg((r) => ({ s: r.v.sum(), n: count() })).sortBy("code").withTotals();
  const sqlFsTot = qFsTot.sql();
  assert.match(sqlFsTot.sql, /toNullable\(_chdf_0\.`code`\)/);
  assert.match(sqlFsTot.sql, /CAST\(NULL AS Nullable\(FixedString\(4\)\)\)/);
  assert.equal(qFsTot.info().fields.find((c) => c.name === "code")?.typeText, "Nullable(FixedString(4))");
  assert.deepEqual(mapFaults(sqlFsTot, qFsTot.toIR()), []);

  const qNfsTot = fs.groupBy("ncode").withTotals().agg((r) => ({ s: r.v.sum() }));
  assert.equal(qNfsTot.info().fields.find((c) => c.name === "ncode")?.typeText, "Nullable(FixedString(4))");
  assert.match(qNfsTot.sql().sql, /CAST\(NULL AS Nullable\(FixedString\(4\)\)\)/);
  const qLcTot = fs.groupBy("lc_code").withTotals().agg((r) => ({ s: r.v.sum() }));
  assert.equal(qLcTot.info().fields.find((c) => c.name === "lc_code")?.typeText, "Nullable(FixedString(4))");
  assert.match(qLcTot.sql().sql, /toNullable\(_chdf_0\.`lc_code`\)/);

  assert.equal(code(() => fs.select((r) => ({ x: r.s.cast(t.FixedString(4)) })).sql()), "E-CAPABILITY");
  assert.equal(code(() => fs.select((r) => ({ x: r.wide.cast(t.FixedString(4)) })).sql()), "E-CAPABILITY");
  assert.equal(code(() => fs.select((r) => ({ x: r.wide.cast(t.Nullable(t.FixedString(4))) })).sql()), "E-CAPABILITY");
});

test("S3, S27, L8, L9, L15 [fixture]: (#658) Tuple(Nullable) eqNullSafe() element-wise lowering, law.notNull soundness, composite float isIn() OR-tree lowering, and when() bare composite SQL", () => {
  const tbl = tableRef("market", "sql_658", {
    id: t.Int32,
    nt: t.Tuple(t.Nullable(t.Int32), t.String),
    nt2: t.Tuple(t.Nullable(t.Int32), t.String),
    nested: t.Tuple(t.Tuple(t.Nullable(t.Int32), t.Float64), t.String),
    named: t.Tuple({ code: t.Nullable(t.Int32), tag: t.String }),
    af: t.Array(t.Float64),
    tf: t.Tuple(t.Float64, t.String),
    mf: t.Map(t.String, t.Float64),
  });

  // 1. H-13: eqNullSafe() on Tuple(Nullable) lowers element-wise with tupleElement + isNull/ifNull, returning non-null Bool and proving law.notNull
  const nsFrame = tbl.select((r) => ({
    ns_lit: r.nt.eqNullSafe([null, "a"]),
    ns_col: r.nt.eqNullSafe(r.nt2),
    ns_nested: r.nested.eqNullSafe([[null, -0], "a"]),
  })).expect(law.notNull("ns_lit", "ns_col", "ns_nested"));
  const nsSql = nsFrame.sql();
  assert.match(nsSql.sql, /tupleElement\(_chdf_0\.`nt`, 1\)/);
  assert.match(nsSql.sql, /isNull\(\(?tupleElement\(_chdf_0\.`nt`, 1\)\)?\)/);
  assert.match(nsSql.sql, /tupleElement\(_chdf_0\.`nt`, 2\)/);
  assert.deepEqual(mapFaults(nsSql, nsFrame.toIR()), []);

  // Nullable(Tuple(Nullable(...))) from any() wraps outer isNull + assumeNotNull
  const aggNs = tbl.agg((r) => ({
    a_lit: r.nt.any().eqNullSafe([null, "a"]),
    a_both: r.nt.any().eqNullSafe(r.nt2.any()),
  })).expect(law.notNull("a_lit", "a_both"));
  const aggSql = aggNs.sql();
  assert.match(aggSql.sql, /assumeNotNull\(/);
  assert.match(aggSql.sql, /tupleElement\(assumeNotNull\(/);
  assert.deepEqual(mapFaults(aggSql, aggNs.toIR()), []);

  // eq(), ne(), isIn(), notIn() on Tuple(Nullable) stay Nullable(Bool) and must NOT falsely prove law.notNull
  const nullCmp = tbl.select((r) => ({
    eq_v: r.nt.eq([null, "a"]),
    ne_v: r.nt.ne([null, "a"]),
    in_v: r.nt.isIn([[null, "a"], [1, "a"]]),
    notin_v: r.nt.notIn([[null, "a"]]),
  }));
  for (const col of ["eq_v", "ne_v", "in_v", "notin_v"] as const) {
    assert.equal(code(() => nullCmp.expect(law.notNull(col)).sql()), "E-LAW", `law.notNull(${col}) must refuse`);
  }
  // Tuple(Nullable) isIn() expands to binary OR of `=` (invariant to transform_null_in, L9)
  assert.doesNotMatch(nullCmp.sql().sql, /`nt` IN \(/);
  assert.match(nullCmp.sql().sql, /\(_chdf_0\.`nt` = tuple\(/);

  // 2. H-17: Composite float isIn() expands to parenthesized binary OR of `=` (no raw-byte IN mismatch across CH 26.8/26.12)
  const floatIn = tbl.select((r) => ({
    af_in: r.af.isIn([[-0], [1], [2]]),
    tf_in: r.tf.isIn([[-0, "a"], [1, "b"]]),
    mf_in: r.mf.isIn([{ k: -0 }, { k: 1 }]),
    af_param: r.af.isIn(param("p_af")),
    nt_param: r.nt.isIn(param("p_nt")),
  })).bind({ p_af: [[0]] as never, p_nt: [[null, "a"]] as never });
  const floatInSql = floatIn.sql();
  assert.doesNotMatch(floatInSql.sql, /\bIN\b/);
  assert.match(floatInSql.sql, /\(\(\(_chdf_0\.`af` = \{_chdf_p\d+:Array\(Float64\)\}\) OR \(_chdf_0\.`af` = \{_chdf_p\d+:Array\(Float64\)\}\)\) OR \(_chdf_0\.`af` = \{_chdf_p\d+:Array\(Float64\)\}\)\)/);
  assert.match(floatInSql.sql, /arrayExists\(_chdf_e -> \(_chdf_0\.`af` = _chdf_e\), \{p_af:Array\(Array\(Float64\)\)\}\)/);
  assert.match(floatInSql.sql, /if\(arrayExists\(_chdf_e -> ifNull\(\(_chdf_0\.`nt` = _chdf_e\), 0\), \{p_nt:Array\(Tuple\(Nullable\(Int32\), String\)\)\}\)/);
  assert.deepEqual(mapFaults(floatInSql, floatIn.toIR()), []);

  // 3. M-09: when() bare Tuple / named Tuple / Map literals compile with L8 parameterized constructors
  const whenComp = tbl.select((r) => ({
    w_nt: when(r.id.eq(1), r.named, { code: null, tag: "'; DROP TABLE x; --" }),
    w_mf: when(r.id.eq(1), r.mf, new Map([["a'b", 2.5]])),
  }));
  const whenSql = whenComp.sql();
  assert.match(whenSql.sql, /multiIf\(/);
  assert.doesNotMatch(whenSql.sql, /DROP TABLE/);
  assert.deepEqual(mapFaults(whenSql, whenComp.toIR()), []);
});

test("S10, L11 [fixture]: (decision 0225, #673) latestBy() defaults omitted nulls to lowest winner priority (nullsFirst in sort order) so non-NULL beats NULL in both asc and desc", () => {
  const ev = tableRef("m", "ev", {
    k: t.String,
    ts: t.Nullable(t.DateTime64(3, "UTC")),
    seq: t.UInt64,
    v: t.Int32,
  }).withRoles({ entityKeys: ["k"], eventTime: "ts", tieBreakSeq: "seq" });

  // 1. Default asc orderBy -> nulls: "first" -> argMax(..., tuple(isNotNull(ts), ts, ...))
  const ascDefault = ev.latestBy({ key: "k", orderBy: "ts" });
  const ascSql = ascDefault.sql();
  assert.match(ascSql.sql, /argMax\(tuple\([^)]+\), tuple\(isNotNull\(_chdf_0\.`ts`\), _chdf_0\.`ts`[,)]/);
  assert.match(toSource(ascDefault.toIR()), /latestBy\(key: \[k\], orderBy: \[ts\.asc\(\)\.nullsFirst\(\)\]\)/);
  assert.deepEqual(mapFaults(ascSql, ascDefault.toIR()), []);

  // 2. Default desc orderBy -> nulls: "first" -> argMin(..., tuple(isNull(ts), ts, ...)) (still prefers non-NULL!)
  const descDefault = ev.latestBy({ key: "k", orderBy: desc("ts") });
  const descSql = descDefault.sql();
  assert.match(descSql.sql, /argMin\(tuple\([^)]+\), tuple\(isNull\(_chdf_0\.`ts`\), _chdf_0\.`ts`[,)]/);
  assert.match(toSource(descDefault.toIR()), /latestBy\(key: \[k\], orderBy: \[ts\.desc\(\)\.nullsFirst\(\)\]\)/);
  assert.deepEqual(mapFaults(descSql, descDefault.toIR()), []);

  // 3. Explicit { nulls: "last" } opt-in still lets NULL win over non-NULL when requested (canonical source omits default .nullsLast()).
  const explicitLast = ev.latestBy({ key: "k", orderBy: { by: "ts", nulls: "last" } });
  const lastSql = explicitLast.sql();
  assert.match(lastSql.sql, /argMax\(tuple\([^)]+\), tuple\(isNull\(_chdf_0\.`ts`\), _chdf_0\.`ts`[,)]/);
  assert.match(toSource(explicitLast.toIR()), /latestBy\(key: \[k\], orderBy: \[ts\.asc\(\)\]\)/);

  // 4. Role-defaulted latestBy() uses nullsFirst on [eventTime, tieBreakSeq].
  const roleDefault = ev.latestBy();
  assert.match(roleDefault.sql().sql, /argMax\(tuple\([^)]+\), tuple\(isNotNull\(_chdf_0\.`ts`\), _chdf_0\.`ts`, _chdf_0\.`seq`[,)]/);
  assert.match(toSource(roleDefault.toIR()), /ts\.asc\(\)\.nullsFirst\(\)/);

  // 5. Canonical source and plan round-trip preserve exact planHash and SQL.
  const parsed = parseSource(toSource(ascDefault.toIR()), { mode: "safe" });
  assert.equal(planHash(parsed), planHash(ascDefault.toIR()));
  const loaded = loadPlan(JSON.stringify(ascDefault.toIR()), { mode: "safe" });
  assert.equal(planHash(loaded), planHash(ascDefault.toIR()));
});

test("L8, L9, L13, L15, S26, S27 [fixture]: (#672, decision 0224) cross-type isIn([lit(...)]), nullable inSubquery notEmpty guard, insertInto({ params }), schemaless withTotals, expect-unwrapped final/sample, and Tuple CAST/Int128-Decimal lowering", () => {
  const tbl = tableRef("m", "sql_672", {
    id: t.Int32,
    ni: t.Nullable(t.Int32),
    nf: t.Nullable(t.Float64),
    dec: t.Decimal(10, 2),
    fs: t.FixedString(4),
    ip4: t.IPv4,
    e: t.Enum8("a", "b"),
    ntup: t.Tuple({ a: t.Int32, b: t.String }),
    tup_i128: t.Tuple(t.Int128, t.String),
    sym: t.String,
  });

  // 1. Cross-type S27 LitExpr items in isIn() lower safely via pairEq OR chains (no raw CH Type/Enum/FixedString errors)
  const crossIn = tbl.select((r) => ({
    same_int: r.id.isIn([lit(1, t.Int32), lit(2, t.Int32)]),
    dec_mixed: r.dec.isIn([lit(2, t.Int32), lit("1.50", t.Decimal(10, 2))]),
    fs_str: r.fs.isIn([lit("ab", t.String), lit("cdef", t.FixedString(4))]),
    ip_mixed: r.ip4.isIn([lit("::ffff:1.2.3.4", t.IPv6), lit("5.6.7.8", t.IPv4)]),
    enum_diff: r.e.isIn([lit("a", t.Enum8("z", "a"))]),
  }));
  const crossSql = crossIn.sql();
  assert.match(crossSql.sql, /`id` IN \(\{_chdf_p\d+:Int32\}, \{_chdf_p\d+:Int32\}\)/);
  assert.match(crossSql.sql, /toDecimal256/);
  assert.match(crossSql.sql, /trimRight\(toString\(/);
  assert.match(crossSql.sql, /toIPv6\(/);
  assert.match(crossSql.sql, /toString\(_chdf_0\.`e`\)/);
  assert.deepEqual(mapFaults(crossSql, crossIn.toIR()), []);

  // 2. Nullable isIn(subquery) in 3VL SELECT hoists the non-NULL subquery once into a stage-level CTE `_chdf_isN` with Set-backed IN and LIMIT 1 emptiness check (L9, L13, ADR 0235)
  const sub = tbl.filter((r) => r.id.lt(0)).select("id");
  const subFlt = tbl.filter((r) => r.id.lt(0)).select("nf");
  const subQ = tbl.select((r) => ({
    ni_sub: r.ni.isIn(sub),
    nf_sub: r.nf.isIn(subFlt),
    id_sub: r.id.isIn(sub),
  }));
  const subSql = subQ.sql();
  assert.doesNotMatch(subSql.sql, /groupUniqArray\(/);
  assert.match(subSql.sql, /^WITH _chdf_is\d+ AS \(SELECT .* AS `_chdf_iv` FROM /);
  assert.match(subSql.sql, /isNotNull\(\(SELECT toUInt8\(1\) FROM _chdf_is\d+ LIMIT 1\)\)/);
  assert.match(subSql.sql, /toUInt8\(\(assumeNotNull\(_chdf_0\.`ni`\) IN _chdf_is\d+\)\)/);
  assert.match(subSql.sql, /if\(isNaN\(assumeNotNull\(_chdf_0\.`nf`\)\), toUInt8\(0\),/);
  // Non-nullable operand stays simple `(x IN (SELECT ...))`
  assert.match(subSql.sql, /\(_chdf_0\.`id` IN \(SELECT _chdf_\d+\.`id` AS `_chdf_[ab]\d+` FROM/);
  assert.deepEqual(mapFaults(subSql, subQ.toIR()), []);

  // 3. insertInto({ params }) parameterizes values cleanly (L8) and matches .bind().insertInto()
  const tgt = tableRef("m", "tgt_sql_672", { id: t.Int32, sym: t.String });
  const insQ = tbl.filter((r) => r.sym.eq(param("s"))).select("id", "sym");
  const insCompiled = insQ.insertInto(tgt, { params: { s: "'; DROP TABLE x; --" } });
  assert.match(insCompiled.sql, /^INSERT INTO `m`\.`tgt_sql_672` \(`id`, `sym`\) SELECT /);
  assert.doesNotMatch(insCompiled.sql, /DROP TABLE/);
  assert.equal(insCompiled.params.find((p) => p.name === "s")?.value, "'; DROP TABLE x; --");
  const prefixLen = insCompiled.sql.indexOf("SELECT ");
  assert.ok(prefixLen > 0 && insCompiled.map.every((e) => e.range[0] >= prefixLen && e.range[1] <= insCompiled.sql.length));

  // 4. Schemaless tableRef().groupBy().agg().withTotals() emits NULL AS alias in grand total branch (no untyped empty CAST)
  const raw = tableRef("m", "raw_sql_672");
  const rawWt = raw.groupBy("k").agg({ n: count() }).withTotals();
  const rawWtSql = rawWt.sql();
  assert.match(rawWtSql.sql, /UNION ALL/);
  assert.match(rawWtSql.sql, /\bNULL AS `_chdf_u0`/);
  assert.doesNotMatch(rawWtSql.sql, /CAST\(NULL AS Nullable\(\)\)/);
  assert.deepEqual(mapFaults(rawWtSql, rawWt.toIR()), []);

  // 5. expect()-unwrapped final() and sample() emit FINAL / SAMPLE on the table scan
  const fExpect = tbl.expect(law.notNull("id")).final();
  const sExpect = tbl.expect(law.notNull("id")).sample(0.1, { offset: 0.2 });
  assert.match(fExpect.sql().sql, /FROM `m`\.`sql_672` AS _chdf_0 FINAL/);
  assert.match(sExpect.sql().sql, /FROM `m`\.`sql_672` AS _chdf_0 SAMPLE 0\.1 OFFSET 0\.2/);
  assert.deepEqual(mapFaults(fExpect.sql(), fExpect.toIR()), []);
  assert.deepEqual(mapFaults(sExpect.sql(), sExpect.toIR()), []);

  // 6. Tuple widening & named/unnamed reconciliation in when() and unionByName(), including Int128 -> Decimal(76, 2) element reconstruction
  const tupQ = tbl.select((r) => ({
    w_mixed: when(r.id.eq(1), r.ntup, lit([9n, null], t.Tuple(t.Int64, t.Nullable(t.String)))),
    w_i128: when(r.id.eq(1), r.tup_i128, lit(["12.34", "d"], t.Tuple(t.Decimal(76, 2), t.String))),
  }));
  const tupSql = tupQ.sql();
  assert.match(tupSql.sql, /CAST\(_chdf_0\.`ntup` AS Tuple\(Int64, Nullable\(String\)\)\)/);
  // Int128 -> Decimal(76, 2) reconstructs element-wise via tupleElement + toDecimal256 (avoids CH Code 70)
  assert.match(tupSql.sql, /tuple\(toDecimal256\(tupleElement\(/);
  assert.deepEqual(mapFaults(tupSql, tupQ.toIR()), []);

  const uLeft = tbl.select((r) => ({ pair: r.ntup }));
  const uRight = tbl.select(() => ({ pair: lit([1n, null], t.Tuple(t.Int64, t.Nullable(t.String))) }));
  const uSql = uLeft.unionByName(uRight).sql();
  assert.match(uSql.sql, /CAST\(_chdf_\d+\.`[^`]+` AS Tuple\(Int64, Nullable\(String\)\)\)/);
  assert.deepEqual(mapFaults(uSql, uLeft.unionByName(uRight).toIR()), []);
});

test("S8, L8, L9 [fixture]: unionColType() keeps Tuple/JSON nullability commutative and #castFullKey() avoids CAST(... AS Nullable(Tuple(...))) (#702, decision 0229)", async () => {
  const { resolveUnionSchema, unionColType } = await import("../src/types.ts");
  type Rt = import("../src/types.ts").RType;
  const rtOf = (spec: unknown): Rt => (spec as { readonly rt: Rt }).rt;
  const pos32 = rtOf(t.Tuple(t.Int32, t.String));
  const pos64 = rtOf(t.Tuple(t.Int64, t.String));
  const nPos32 = Object.freeze({ ...pos32, nullable: true });
  const nPos64 = Object.freeze({ ...pos64, nullable: true });
  const named32 = rtOf(t.Tuple({ a: t.Int32, b: t.String }));
  const nNamed32 = Object.freeze({ ...named32, nullable: true });
  const named64 = rtOf(t.Tuple({ a: t.Int64, b: t.String }));
  const jsonRt = rtOf(t.JSON);
  const nJson = Object.freeze({ ...jsonRt, nullable: true });
  const arr32 = rtOf(t.Array(t.Int32));
  const nArr = Object.freeze({ ...arr32, nullable: true });
  const map32 = rtOf(t.Map(t.String, t.Int32));
  const nMap = Object.freeze({ ...map32, nullable: true });

  // Identical Tuple/JSON + Nullable(...) are commutative and keep RType.text unwrapped.
  for (const [label, a, b, expectedText] of [
    ["pos tuple", pos32, nPos32, "Tuple(Int32, String)"],
    ["named tuple", named32, nNamed32, "Tuple(a Int32, b String)"],
    ["json", jsonRt, nJson, "JSON"],
  ] as const) {
    const ab = unionColType(a, b);
    const ba = unionColType(b, a);
    assert.ok(typeof ab !== "string" && typeof ba !== "string", label);
    assert.equal(ab.nullable, true, `${label} (non-null, null)`);
    assert.equal(ba.nullable, true, `${label} (null, non-null)`);
    assert.equal(ab.text, expectedText, `${label} text unwrapped`);
    assert.equal(ba.text, expectedText, `${label} text unwrapped`);
  }

  // Widened Tuple + Nullable(Tuple) preserve nullable: true in both orders with unwrapped text.
  for (const [a, b, expectedText] of [
    [pos32, nPos64, "Tuple(Int64, String)"],
    [nPos32, pos64, "Tuple(Int64, String)"],
    [nNamed32, named64, "Tuple(a Int64, b String)"],
    [named64, nNamed32, "Tuple(a Int64, b String)"],
  ] as const) {
    const m = unionColType(a, b);
    assert.ok(typeof m !== "string");
    assert.equal(m.nullable, true);
    assert.equal(m.text, expectedText);
  }

  // Array and Map remain non-nullable even if one side carries nullable: true.
  const arrM = unionColType(nArr, arr32);
  assert.ok(typeof arrM !== "string" && arrM.nullable === false);
  const mapM = unionColType(nMap, map32);
  assert.ok(typeof mapM !== "string" && mapM.nullable === false);

  // resolveUnionSchema preserves nullable: true even alongside a missing branch.
  const resolved = resolveUnionSchema(
    [[{ name: "p", rt: pos32 }], [{ name: "p", rt: nPos64 }], []],
    true,
  );
  assert.equal(resolved[0]?.rt.nullable, true);
  assert.equal(resolved[0]?.rt.text, "Tuple(Int64, String)");

  // SQL lowering avoids CAST(... AS Nullable(Tuple(...))) so ClickHouse 26.8 default (enable_nullable_tuple_type=0) succeeds.
  const src = tableRef("m", "u702", { id: t.Int32, keep: t.Bool, p: t.Tuple(t.Int32, t.String), np: t.Tuple(t.Int64, t.String), j: t.JSON });
  const brNull = src.groupBy("id").agg((r) => ({ p: r.p.any().where(r.keep), j: r.j.any().where(r.keep) }));
  const brNonNull = src.select((r) => ({ id: r.id, p: r.np, j: r.j }));
  for (const [label, q] of [
    ["null first", brNull.unionByName(brNonNull)],
    ["non-null first", brNonNull.unionByName(brNull)],
  ] as const) {
    const compiled = q.sql();
    assert.doesNotMatch(compiled.sql, /CAST\([^)]+ AS Nullable\(Tuple\(/, label);
    assert.match(compiled.sql, /if\(isNull\(/, label);
    assert.match(compiled.sql, /toNullable\(/, label);
    assert.deepEqual(mapFaults(compiled, q.toIR()), [], label);
    const fields = Object.fromEntries(q.info().fields.map((f) => [f.name, f]));
    assert.equal(fields["p"]?.nullable, true, `${label} p nullable`);
    assert.equal(fields["j"]?.nullable, true, `${label} j nullable`);
  }

  // Nested Tuple(Nullable(Tuple(...)), ...) cast (via catalog() + specOf()) also avoids explicit Nullable(Tuple(...)) inside CAST.
  const { snapshotOf, table } = await import("./snapshots.ts");
  const nestedCat = catalog(snapshotOf([
    table("m", "u702_nested_a", [["id", "Int32"], ["wrap", "Tuple(Nullable(Tuple(Int32, String)), Int32)"]]),
  ]));
  const nestedA = (nestedCat as any).db.m.u702_nested_a;
  const nestedB = tableRef("m", "u702_nested_b", { id: t.Int32, wrap: t.Tuple(t.Tuple(t.Int64, t.String), t.Int64) });
  const nestedCompiled = nestedB.unionByName(nestedA).sql();
  assert.doesNotMatch(nestedCompiled.sql, /CAST\([^)]+ AS Tuple\(Nullable\(Tuple\(/);
  assert.deepEqual(mapFaults(nestedCompiled, nestedB.unionByName(nestedA).toIR()), []);
});

test("S25, S26, L8, L10, L15 [property]: plan-template sqlCache matches fresh unmemoized compile() byte-for-byte across random bindings, options, checks, and errors (#711)", async () => {
  const { rng } = await import("./generate.ts");
  const random = rng(20261231);

  const tbl = tableRef("market", "tpl_cache_711", {
    symbol: t.LowCardinality(t.String),
    tag: t.String,
    side: t.Enum("BUY", "SELL"),
    ts: t.DateTime64(3, "UTC"),
    price: t.Decimal(18, 2),
    qty: t.UInt32,
    score: t.Float64,
  });
  const sources = new Map([[sourceKey("market", "tpl_cache_711"), (tbl as unknown as { cols: readonly Col[] }).cols]]);

  const template = tbl
    .filter((r) => [
      r.side.is.BUY,
      r.ts.inRange(param("from"), param("to")),
      r.price.ge(param("minPrice")),
      r.qty.le(param("maxQty")),
      r.score.ge(param("minScore")),
      r.symbol.isIn(param.optional("symbols")),
      r.tag.eq(param.optional("tag")),
    ])
    .filter((r) => r.ts.ge(ago("1h")))
    .groupBy("symbol")
    .agg((r) => ({ n: count(), vol: r.qty.sum() }));

  const ir = template.toIR();
  const assertSameCompiled = (actual: Compiled | ReturnType<typeof compile>, fresh: ReturnType<typeof compile>, label: string): void => {
    assert.equal(actual.planHash, fresh.planHash, `${label} planHash`);
    assert.equal(actual.irVersion, fresh.irVersion, `${label} irVersion`);
    assert.equal(actual.compilerVersion, fresh.compilerVersion, `${label} compilerVersion`);
    assert.equal(actual.sql, fresh.sql, `${label} sql`);
    assert.equal(actual.wireSql, fresh.wireSql, `${label} wireSql`);
    assert.equal(actual.codec, fresh.codec, `${label} codec`);
    assert.deepEqual(actual.params, fresh.params, `${label} params`);
    assert.deepEqual(actual.unbound, fresh.unbound, `${label} unbound`);
    assert.deepEqual(actual.settings, fresh.settings, `${label} settings`);
    assert.deepEqual(actual.opaque, fresh.opaque, `${label} opaque`);
    assert.deepEqual(actual.map, fresh.map, `${label} map`);
    assert.equal(actual.asOf, fresh.asOf, `${label} asOf`);
    assert.deepEqual(actual.relative, fresh.relative, `${label} relative`);
    assert.deepEqual(actual.checks, fresh.checks, `${label} checks`);
    assert.deepEqual(actual.ledger, fresh.ledger, `${label} ledger`);
    assert.deepEqual(Object.keys(actual), Object.keys(fresh), `${label} keys`);
    assert.equal(Object.isFrozen(actual), true, `${label} frozen`);
    assert.equal(Object.isFrozen(actual.params), true, `${label} params frozen`);
    assert.equal(Object.isFrozen(actual.unbound), true, `${label} unbound frozen`);
  };

  const hostile = ["SPY", "a'b", "\\N", "'; DROP TABLE x; --", "café 😀\0\n\t", ""];
  const codecs = ["row_binary", "arrow_uncompressed"] as const;
  const nows = [undefined, "2026-10-15T12:34:56.789Z"] as const;

  for (let i = 0; i < 80; i++) {
    const p: Record<string, unknown> = {
      from: `2026-10-0${1 + (i % 9)}T00:00:00Z`,
      to: `2026-10-1${i % 9}T00:00:00Z`,
      minPrice: `${Math.floor(random() * 500)}.${String(Math.floor(random() * 100)).padStart(2, "0")}`,
      maxQty: i % 3 === 0 ? BigInt(100 + i) : 100 + i,
      minScore: i % 5 === 0 ? -0 : random() * 10,
    };
    const symState = Math.floor(random() * 3);
    const symArr = symState === 2
      ? Array.from({ length: Math.floor(random() * 4) }, () => hostile[Math.floor(random() * hostile.length)]!)
      : undefined;
    if (symState === 1) p["symbols"] = undefined;
    else if (symState === 2) p["symbols"] = symArr;

    const tagState = Math.floor(random() * 3);
    if (tagState === 1) p["tag"] = undefined;
    else if (tagState === 2) p["tag"] = hostile[Math.floor(random() * hostile.length)]!;

    const codec = codecs[i % codecs.length]!;
    const rewrites = i % 4 !== 0;
    const nowIso = nows[i % nows.length];
    const nowNs = nowIso === undefined ? undefined : BigInt(Date.parse(nowIso)) * 1_000_000n;
    const opts = { codec, rewrites, ...(nowIso === undefined ? {} : { now: nowIso }) };

    const viaBind = i % 2 === 0 ? template.bind(p as never).sql(opts) : template.sql({ ...opts, params: p as never });
    if (symArr) symArr.push("MUTATED_AFTER_COMPILE");
    const freshBindings = new Map<string, unknown>(Object.entries(p));
    if (symArr) freshBindings.set("symbols", symArr.slice(0, -1));
    const fresh = compile(ir.root as never, sources, freshBindings, undefined, {
      codec,
      rewrites,
      ...(nowNs === undefined ? {} : { now: nowNs }),
    });
    assertSameCompiled(viaBind, fresh, `iter ${i}`);
  }

  // Required param omitted vs bound to undefined vs bound to value, plus cached() quantize key isolation.
  const baseP = { from: "2026-10-05T00:00:00Z", to: "2026-10-06T00:00:00Z", minPrice: "1.50", maxQty: 10, minScore: 0 };
  const uncachedQ = template.bind(baseP).sql({ now: "2026-10-06T01:07:30Z" });
  const cachedQ = template.cached("5m").bind(baseP).sql({ now: "2026-10-06T01:07:30Z" });
  assert.notEqual(uncachedQ.asOf, cachedQ.asOf);
  assert.notEqual(uncachedQ.planHash, cachedQ.planHash);
  assert.equal(cachedQ.asOf, "2026-10-06T01:05:00Z");

  // Override previously bound optional value back to undefined (omitted) and absent (flagged).
  const boundOpt = template.bind({ ...baseP, symbols: ["AAPL"], tag: "desk" });
  assert.equal(boundOpt.sql().sql.includes("IN {symbols:Array(String)}"), true);
  assert.equal(boundOpt.bind({ symbols: undefined }).sql().sql.includes("IN {symbols:Array(String)}"), false);
  const flaggedOpt = template.bind(baseP).sql();
  assertSameCompiled(
    flaggedOpt,
    compile(ir.root as never, sources, new Map(Object.entries(baseP))),
    "flagged optional",
  );

  // Error parity on cache hits (E-PARAM unknown + suggestion, E-TYPE null, E-TYPE non-array many, E-VALUE range, E-VALUE NaN).
  const errorCases: [string, Record<string, unknown>][] = [
    ["unknown param", { ...baseP, symblos: ["SPY"] }],
    ["null required", { ...baseP, minPrice: null }],
    ["null optional", { ...baseP, symbols: null }],
    ["non-array many", { ...baseP, symbols: "SPY" }],
    ["negative uint", { ...baseP, maxQty: -1 }],
    ["NaN float", { ...baseP, minScore: Number.NaN }],
    ["bad timestamp", { ...baseP, from: "not-a-timestamp" }],
    ["bad decimal", { ...baseP, minPrice: "abc" }],
  ];
  // Warm template first so all error checks exercise the cache-hit path.
  template.bind({ ...baseP, symbols: ["SPY"], tag: "a" }).sql();
  for (const [label, badParams] of errorCases) {
    let cachedErr: ChdfError | undefined;
    let freshErr: ChdfError | undefined;
    try { template.bind(badParams as never).sql(); } catch (e) { cachedErr = e as ChdfError; }
    try { compile(ir.root as never, sources, new Map(Object.entries(badParams))); } catch (e) { freshErr = e as ChdfError; }
    assert.ok(cachedErr instanceof ChdfError && freshErr instanceof ChdfError, `${label} must throw ChdfError`);
    assert.equal(cachedErr.code, freshErr.code, `${label} code`);
    assert.equal(cachedErr.message, freshErr.message, `${label} message`);
    assert.equal(cachedErr.suggestion, freshErr.suggestion, `${label} suggestion`);
    assert.equal(cachedErr.verb, freshErr.verb, `${label} verb`);
    assert.deepEqual(cachedErr.path, freshErr.path, `${label} path`);
  }

  // Runtime check queries (unique, notNull, between, in, matches) keep exact check params across .bind() hits.
  const checked = tbl
    .filter((r) => [r.qty.ge(param("lo")), r.tag.eq(param.optional("tag"))])
    .expect(
      [
        law.unique("symbol", "ts"),
        law.notNull("qty"),
        law.between("qty", { min: 1, max: 1000 }),
        law.in("side", ["BUY", "SELL"]),
        law.matches("tag", "^[a-z]+$"),
      ],
      { check: true },
    );
  const checkedIr = checked.toIR();
  for (const p of [{ lo: 5, tag: "alpha" }, { lo: 42, tag: "beta" }, { lo: 99, tag: undefined }, { lo: 7 }]) {
    assertSameCompiled(
      checked.bind(p).sql(),
      compile(checkedIr.root as never, sources, new Map(Object.entries(p))),
      `checked ${JSON.stringify(p)}`,
    );
  }

  // Defense-in-depth: even if internal trusted IR carries a reserved _chdf_chk0 param colliding with law.matches check,
  // compileTemplate declines to cache it (template === undefined) so check SQL stays exact for both bound and unbound states.
  const { compileTemplate } = await import("../src/bind.ts");
  const collidingNode = {
    kind: "expect",
    source: {
      kind: "filter",
      source: { kind: "scan", database: "market", table: "tpl_cache_711", final: false },
      predicates: [{ kind: "bin", op: "GTE", lhs: { kind: "col", name: "qty" }, rhs: { kind: "param", name: "_chdf_chk0" } }],
    },
    laws: [{ law: { kind: "matches", column: "tag", pattern: "^[a-z]+$" }, atLeast: "checked" }],
  };
  const cBoundRes = compileTemplate(collidingNode as never, sources, new Map([["_chdf_chk0", 10]]));
  const cUnboundRes = compileTemplate(collidingNode as never, sources, new Map());
  assert.equal(cBoundRes.template, undefined, "colliding _chdf_chk0 param must not be cached");
  assert.equal(cUnboundRes.template, undefined, "colliding _chdf_chk0 param must not be cached");
  assert.notEqual(cBoundRes.compiled.checks[0]!.sql, cUnboundRes.compiled.checks[0]!.sql);

  // Bounded LRU eviction: 6 optional params -> 64+ distinct keys (> TEMPLATE_CACHE_LIMIT=32) all stay exact.
  const manyOpt = tbl.filter((r) => [
    r.tag.eq(param.optional("p0")),
    r.tag.eq(param.optional("p1")),
    r.tag.eq(param.optional("p2")),
    r.tag.eq(param.optional("p3")),
    r.tag.eq(param.optional("p4")),
    r.tag.eq(param.optional("p5")),
  ]);
  const manyOptIr = manyOpt.toIR();
  for (let mask = 0; mask < 64; mask++) {
    const mp: Record<string, unknown> = {};
    for (let b = 0; b < 6; b++) {
      if ((mask >> b) & 1) mp[`p${b}`] = `v${b}_${mask}`;
      else mp[`p${b}`] = undefined;
    }
    assertSameCompiled(
      manyOpt.bind(mp as never).sql(),
      compile(manyOptIr.root as never, sources, new Map(Object.entries(mp))),
      `mask ${mask}`,
    );
  }
});

test("S15/buckets, S16, S27, L8, L9, L13 [fixture]: (#712, ADR 0235) indexed 2VL Nullable isIn(subquery), single-emit 3VL CTE, monotonic toStartOfInterval resample, and WITH FILL with Enum Tuple CTE fallback", () => {
  const tbl = tableRef("market", "wave_c3_712", {
    nk: t.Nullable(t.Int32),
    nf: t.Nullable(t.Float64),
    k: t.Int32,
    ts: t.DateTime64(3, "UTC"),
    ts6: t.DateTime64(6, "UTC"),
    ts9: t.DateTime64(9, "UTC"),
    ts0: t.DateTime64(0, "UTC"),
    ts_s: t.DateTime("UTC"),
    ts_ny: t.DateTime64(3, "America/New_York"),
    d: t.Date,
    d32: t.Date32,
    e: t.Enum8("a", "b"),
    te: t.Tuple(t.Enum8("a", "b"), t.Int32),
  });
  const sub = tbl.filter((r) => r.k.gt(0)).select("nk");

  // 1. Strictly positive 2VL filter positions emit (isNotNull(nk) AND (nk IN (...))) with NO CTE and NO arrayMap
  const posFilter = tbl.filter((r) => r.nk.isIn(sub)).select("k");
  const posSql = posFilter.sql();
  assert.doesNotMatch(posSql.sql, /\bWITH\b|arrayMap|groupUniqArray/);
  assert.match(posSql.sql, /WHERE \(isNotNull\(_chdf_0\.`nk`\) AND \(_chdf_0\.`nk` IN \(SELECT assumeNotNull\(_chdf_1\.`nk`\)/);
  assert.deepEqual(mapFaults(posSql, posFilter.toIR()), []);

  // Positive AND / OR inside WHERE also uses 2VL indexed lowering
  const orFilter = tbl.filter((r) => r.nk.isIn(sub).or(r.k.eq(1))).select("k");
  assert.doesNotMatch(orFilter.sql().sql, /\bWITH\b|arrayMap|groupUniqArray/);
  assert.match(orFilter.sql().sql, /\(isNotNull\(_chdf_0\.`nk`\) AND \(_chdf_0\.`nk` IN \(/);
  assert.deepEqual(mapFaults(orFilter.sql(), orFilter.toIR()), []);

  // Negated WHERE NOT / notIn() / OR-under-NOT MUST stay on 3VL CTE lowering so NULL.isIn(empty).not() remains true
  for (const negFilter of [
    tbl.filter((r) => r.nk.notIn(sub)).select("k"),
    tbl.filter((r) => r.nk.isIn(sub).or(r.k.eq(1)).not()).select("k"),
  ]) {
    const negSql = negFilter.sql();
    assert.match(negSql.sql, /^WITH _chdf_is\d+ AS \(/);
    assert.match(negSql.sql, /isNotNull\(\(SELECT toUInt8\(1\) FROM _chdf_is\d+ LIMIT 1\)\)/);
    assert.doesNotMatch(negSql.sql, /groupUniqArray/);
    assert.deepEqual(mapFaults(negSql, negFilter.toIR()), []);
  }

  // Optional presence-flagged parameter: positive keeps 2VL, negated switches to 3VL
  const flaggedPos = tbl.filter((r) => [r.k.eq(param.optional("p")), r.nk.isIn(sub)]).select("k").sql();
  assert.doesNotMatch(flaggedPos.sql, /\bWITH\b|groupUniqArray/);
  const flaggedNeg = tbl.filter((r) => r.k.eq(param.optional("p")).and(r.nk.isIn(sub)).not()).select("k").sql();
  assert.match(flaggedNeg.sql, /^WITH _chdf_is\d+ AS \(/);

  // Nested 3VL inSubquery emits each subquery exactly once via stage CTEs (L13 linear size)
  const sub2 = tbl.filter((r) => r.nk.isIn(sub)).select("nk");
  const nested = tbl.select((r) => ({ hit: r.nk.isIn(sub2) }));
  const nestedSql = nested.sql();
  assert.equal((nestedSql.sql.match(/`market`\.`wave_c3_712`/g) ?? []).length, 3);
  assert.deepEqual(mapFaults(nestedSql, nested.toIR()), []);

  // 2. Monotonic toStartOfInterval buckets for UTC DateTime / DateTime64(3|6|9) and Date, exact fallback elsewhere
  for (const [label, q, expected] of [
    ["DT64(3) 5m left", tbl.resample("5m", { on: "ts" }).agg(() => ({ n: count() })), /toStartOfInterval\(_chdf_0\.`ts`, toIntervalMillisecond\(/],
    ["DT64(3) 1d right", tbl.resample("1d", { on: "ts", label: "right" }).agg(() => ({ n: count() })), /plus\(toStartOfInterval\(_chdf_0\.`ts`, toIntervalMillisecond\(/],
    ["DT64(6) 500us", tbl.resample("500us", { on: "ts6" }).agg(() => ({ n: count() })), /toStartOfInterval\(_chdf_0\.`ts6`, toIntervalMicrosecond\(/],
    ["DT64(9) 100ns", tbl.resample("100ns", { on: "ts9" }).agg(() => ({ n: count() })), /toStartOfInterval\(_chdf_0\.`ts9`, toIntervalNanosecond\(/],
    ["DT UTC 1w", tbl.resample("1w", { on: "ts_s" }).agg(() => ({ n: count() })), /toStartOfInterval\(_chdf_0\.`ts_s`, toIntervalSecond\(/],
    ["Date 1mo NY", tbl.resample("1mo", { on: "d", tz: "America/New_York" }).agg(() => ({ n: count() })), /toDateTime64\(toStartOfInterval\(_chdf_0\.`d`, toIntervalMonth\(/],
  ] as const) {
    const compiled = q.sql();
    assert.match(compiled.sql, expected, label);
    assert.doesNotMatch(compiled.sql, /reinterpretAsInt64/, label);
    assert.deepEqual(mapFaults(compiled, q.toIR()), [], label);
  }
  for (const [label, q] of [
    ["DT64(0) UTC", tbl.resample("1h", { on: "ts0" }).agg(() => ({ n: count() }))],
    ["DT64(3) NY", tbl.resample("1h", { on: "ts_ny" }).agg(() => ({ n: count() }))],
    ["Date 1w UTC", tbl.resample("1w", { on: "d" }).agg(() => ({ n: count() }))],
    ["Date32 1w UTC", tbl.resample("1w", { on: "d32" }).agg(() => ({ n: count() }))],
  ] as const) {
    const compiled = q.sql();
    assert.doesNotMatch(compiled.sql, /toStartOfInterval/, label);
    assert.deepEqual(mapFaults(compiled, q.toIR()), [], label);
  }

  // 3. Single-scan WITH FILL wraps top-level non-nullable Enum8 with toNullable/assumeNotNull; Tuple containing non-nullable Enum falls back to CTE
  const enumFill = tbl.resample("1h", { on: "ts", fill: "locf" }).agg((r) => ({ e: r.e.any().coalesce(lit("a", t.Enum8("a", "b"))) }));
  const enumFillSql = enumFill.sql();
  assert.doesNotMatch(enumFillSql.sql, /\bWITH _chdf_r\d+ AS \(/);
  assert.match(enumFillSql.sql, /toNullable\(_chdf_a\d+\._chdf_[ab]\d+\)/);
  assert.match(enumFillSql.sql, /WITH FILL STEP 1/);
  assert.deepEqual(mapFaults(enumFillSql, enumFill.toIR()), []);

  const tupEnumFill = tbl.resample("1h", { on: "ts", fill: "locf" }).agg((r) => ({ te: r.te.any().coalesce(lit(["a", 0] as const, t.Tuple(t.Enum8("a", "b"), t.Int32))) }));
  const tupEnumFillSql = tupEnumFill.sql();
  assert.match(tupEnumFillSql.sql, /WITH _chdf_r\d+ AS \(/);
  assert.match(tupEnumFillSql.sql, /toStartOfInterval\(/);
  assert.deepEqual(mapFaults(tupEnumFillSql, tupEnumFill.toIR()), []);
});

