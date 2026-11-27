// Golden SQL, and the errors a plan raises before any SQL is written.

import assert from "node:assert/strict";
import { test } from "node:test";
import { ChdfError, count, lit, param, t, tableRef, wireParams } from "../src/index.ts";
import { slotType } from "../src/sql.ts";
import { trades } from "./fixture.ts";

const code = (fn: () => unknown): string => {
  try {
    fn();
  } catch (error) {
    if (error instanceof ChdfError) return error.code;
    throw error;
  }
  return "no error";
};

test("golden: filter, group, reduce", () => {
  const q = trades
    .filter((r) => [r.symbol.eq("SPY"), r.side.is.BUY])
    .groupBy("symbol")
    .agg((r) => ({ n: count(), volume: r.qty.sum(), mean_px: r.price.mean() }))
    .sql();
  assert.equal(
    q.sql,
    "SELECT _chdf_0.`symbol` AS `symbol`, count() AS `n`, ifNull(sum(_chdf_0.`qty`), 0) AS `volume`, avgOrNull(_chdf_0.`price`) AS `mean_px` " +
      "FROM `market`.`trades` AS _chdf_0 " +
      "WHERE (_chdf_0.`symbol` = {_chdf_p0:String}) AND (_chdf_0.`side` = {_chdf_p1:Enum8('BUY' = 1, 'SELL' = 2)}) " +
      "GROUP BY _chdf_0.`symbol`",
  );
  assert.deepEqual(q.params, [
    { name: "_chdf_p0", type: "String", value: "SPY" },
    { name: "_chdf_p1", type: "Enum8('BUY' = 1, 'SELL' = 2)", value: "BUY" },
  ]);
});

test("golden: sort is explicit about NULLs, last by default in both directions (S2)", () => {
  const q = trades.select("symbol", "fee").sortBy({ by: "fee", dir: "desc" }, "symbol").limit(3, { offset: 1 }).sql();
  assert.match(q.sql, /ORDER BY _chdf_1\.`fee` DESC NULLS LAST, _chdf_1\.`symbol` ASC NULLS LAST LIMIT 3 OFFSET 1$/);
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

test("L8 [fixture]: a float is bound in a slot of its own type and travels as its canonical text (decisions/0023)", () => {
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
        // d can be NULL, and the empty list holds nothing, NULL included (S27).
        "(notEmpty({ds:Array(Float64)}) AND (_chdf_0.`d` IN {ds:Array(Float64)}))",
        "(_chdf_0.`s` IN {ss:Array(Float32)})",
        "(notEmpty({none:Array(Float64)}) AND (_chdf_0.`d` IN {none:Array(Float64)}))",
      ].join(" AND "),
  );
  assert.ok(!/reinterpret|unhex/.test(q.sql), "no float goes as bytes: the baseline reads float text exactly (decisions/0023)");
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

test("S15 [fixture]: an instant is exact ticks, and travels as text in UTC, in a slot typed in UTC", () => {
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
    "(_chdf_0.`plain` >= {_chdf_p0:DateTime('UTC')}) AND (_chdf_0.`tokyo` < {_chdf_p1:DateTime('UTC')}) AND (_chdf_0.`fine` = {_chdf_p2:DateTime64(3, 'UTC')}) AND (_chdf_0.`ny` IN ({_chdf_p3:DateTime64(6, 'UTC')})) AND (_chdf_0.`day` = {_chdf_p4:Date})" +
      " AND (_chdf_0.`tokyo` >= {from:DateTime('UTC')}) AND (_chdf_0.`fine` IN {these:Array(DateTime64(3, 'UTC'))}) AND ({_chdf_set_to:UInt8} = 0 OR (_chdf_0.`ny` <= {to:DateTime64(6, 'UTC')}))",
  );
  assert.deepEqual(beside.params.map((p) => p.type), ["DateTime('UTC')", "DateTime('UTC')", "DateTime64(3, 'UTC')", "DateTime64(6, 'UTC')", "Date"]);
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
  assert.throws(() => zoned.filter((r) => [r.plain.ge(param("p")), r.fine.lt(param("p"))]).sql(), /E-TYPE: The parameter "p" stands beside both DateTime and DateTime64\(3\) \(S25\)/);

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

test("S23, S25 [fixture]: literals are strict and a closed domain is closed", () => {
  assert.equal(code(() => trades.filter((r) => r.qty.gt(1.5))), "E-TYPE");
  assert.equal(code(() => trades.filter((r) => r.qty.gt(-1))), "E-TYPE");
  assert.equal(code(() => trades.filter((r) => r.qty.gt(2 ** 40))), "E-TYPE");
  assert.equal(code(() => trades.filter((r) => r.side.isIn(["BUY", "HOLD" as "SELL"]))), "E-VALUE");
  assert.equal(code(() => trades.filter((r) => r.side.eq(param("side"))).bind({ side: "HOLD" }).sql()), "E-VALUE");
  assert.equal(trades.filter((r) => r.qty.gt(7n)).sql().params[0]?.value, "7");
});

test("S25 [fixture]: an untyped parameter takes the type of the column beside it", () => {
  const q = trades.filter((r) => [r.side.eq(param("side")), r.symbol.isIn(param("symbols")), r.fee.ge(param("fee"))]).sql();
  assert.deepEqual(q.unbound, [
    { name: "side", type: "Enum8('BUY' = 1, 'SELL' = 2)", required: true, many: false },
    { name: "symbols", type: "Array(String)", required: true, many: true },
    { name: "fee", type: "Float64", required: true, many: false },
  ]);
  assert.equal(code(() => trades.filter((r) => [r.side.eq(param("x")), r.qty.gt(param("x"))]).sql()), "E-TYPE");
});

test("S26 [fixture]: an omitted parameter removes the criterion that mentions it", () => {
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

test("S26 [fixture]: a parameter that cannot be omitted, or does nothing, is E-PARAM", () => {
  const filtered = trades.filter((r) => r.side.eq(param.optional("side")));
  assert.equal(code(() => filtered.bind({ sied: "BUY" }).sql()), "E-PARAM");
  assert.equal(code(() => trades.assign((r) => ({ x: r.price.mul(param.optional("k", t.Float64)) })).bind({ k: undefined }).sql()), "E-PARAM");
  assert.equal(code(() => trades.filter((r) => [r.side.eq(param("s")), r.side.ne(param.optional("s"))]).bind({ s: "BUY" }).sql()), "E-PARAM");
  assert.equal(code(() => filtered.bind({ side: null }).sql()), "E-TYPE");
});

test("S14 [fixture]: neg, abs, widen and pow lower to one function each, and what has no type is refused before any SQL", () => {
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

test("S14, S24 [fixture]: a wide integer is converted before a float and under pow, and a UInt64 or UInt128 before it is negated (decisions/0026)", () => {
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

test("names: unknown, duplicate and reserved", () => {
  assert.equal(code(() => trades.select("symbl" as "symbol")), "E-NAME");
  assert.equal(code(() => trades.groupBy("symbol").agg((r) => ({ symbol: r.qty.sum() }))), "E-DUPCOL");
  assert.equal(code(() => trades.rename({ qty: "price" })), "E-DUPCOL");
  assert.equal(code(() => trades.assign((r) => ({ _chdf_x: r.qty }))), "E-NAME");
  assert.equal(code(() => param("_chdf_p0")), "E-NAME");
  // A reference is a name: used in a frame that lacks the column, it fails at plan compile.
  const other = tableRef("x", "y", { zzz: t.UInt8 });
  assert.equal(code(() => trades.filter(other.c.zzz.gt(1) as never).sql()), "E-NAME");
});

test("what is specified and not built says so, and a terminal with no connection is E-OFFLINE", () => {
  // A verb the contracts specify and nothing builds refuses where it is called: `last` waits for the event-time role without `on`.
  assert.equal(code(() => (trades as unknown as { last(back: string): unknown }).last("1h")), "E-CAPABILITY");
  assert.equal(code(() => trades.checkCausal()), "E-CAPABILITY");
  // One that is built and has no lowering yet builds its plan, and refuses where it would have to become SQL.
  assert.equal(trades.join(trades, { on: "symbol", how: "semi" }).toIR().root.kind, "join");
  assert.equal(code(() => trades.join(trades, { on: "symbol", how: "semi" }).sql()), "E-CAPABILITY");
  assert.equal(code(() => trades.agg((r) => ({ s: r.price.std() })).sql()), "E-CAPABILITY");
  assert.equal(code(() => trades.select((r) => ({ s: r.symbol.str.len() })).sql()), "E-CAPABILITY");
  assert.equal(code(() => trades.select((r) => ({ s: r.price.sum().roll({ rows: 3 }) })).sql()), "E-CAPABILITY");
  assert.equal(code(() => trades.last("1h", { on: "ts" }).sql()), "E-CAPABILITY");
  assert.equal(code(() => trades.head(5)), "E-OFFLINE");
  assert.equal(code(() => trades.groupBy("symbol").agg((r) => ({ x: r.qty.sum().add(r.qty as never) }))), "E-COMBO");
});
