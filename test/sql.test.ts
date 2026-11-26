// Golden SQL, and the errors a plan raises before any SQL is written.

import assert from "node:assert/strict";
import { test } from "node:test";
import { ChdfError, count, lit, param, t, tableRef, wireParams } from "../src/index.ts";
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
    .filter((r) => [r.d.eq(1.5), r.s.eq(1.5), r.d.eq(NaN), r.d.eq(-0), r.d.eq(5e-324), r.d.eq(-Infinity), r.s.eq(16777217), r.d.isIn(param("ds")), r.s.isIn(param("ss")), r.d.isIn(param("none"))])
    .bind({ ds: [1, 2, 0.1], ss: [0.1, 3.4028234663852886e38], none: [] })
    .agg((r) => ({ p: r.d.quantile(0.95) }))
    .sql();
  // The slot has the type the parameter reports, for a literal, a list and the level of a quantile alike (L8).
  assert.equal(
    q.sql,
    "SELECT quantileExactInclusiveOrNull({_chdf_p7:Float64})(_chdf_0.`d`) AS `p` FROM `x`.`y` AS _chdf_0 WHERE " +
      [
        ...(["d", "s", "d", "d", "d", "d", "s"] as const).map((column, n) => `(_chdf_0.\`${column}\` = {_chdf_p${n}:Float${column === "d" ? 64 : 32}})`),
        "(_chdf_0.`d` IN {ds:Array(Float64)})",
        "(_chdf_0.`s` IN {ss:Array(Float32)})",
        "(_chdf_0.`d` IN {none:Array(Float64)})",
      ].join(" AND "),
  );
  assert.ok(!/reinterpret|unhex/.test(q.sql), "no float goes as bytes: the baseline reads float text exactly (decisions/0023)");
  // What a compiled query says of a parameter is unchanged: its type, and its value in canonical text (§3.1).
  assert.deepEqual(q.params.map((p) => [p.name, p.type, p.value]), [
    ["_chdf_p0", "Float64", "1.5"],
    ["_chdf_p1", "Float32", "1.5"],
    ["_chdf_p2", "Float64", "NaN"],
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
  // The supported servers read each of these exactly, `NaN`, `-Infinity` and `-0` included (test/engine.test.ts).
  assert.deepEqual(wireParams(q), {
    _chdf_p0: "1.5",
    _chdf_p1: "1.5",
    _chdf_p2: "NaN",
    _chdf_p3: "-0",
    _chdf_p4: "5e-324",
    _chdf_p5: "-Infinity",
    _chdf_p6: "16777216",
    ds: "[1,2,0.1]",
    ss: "[0.1,3.4028235e+38]",
    none: "[]",
    _chdf_p7: "0.95",
  });
  // A list of floats has no place for NULL, and a bound one has already been refused (S26). The wire does not send one as something else.
  assert.equal(code(() => floats.filter((r) => r.d.isIn(param("ds"))).bind({ ds: [1, null] as never }).sql()), "E-TYPE");
  assert.equal(code(() => wireParams({ params: [{ name: "ds", type: "Array(Float64)", value: ["1", null] }] } as never)), "E-CAPABILITY");
  // Every other number travels the same way.
  const ints = tableRef("x", "z", { n: t.UInt64, m: t.Decimal(18, 4) });
  const plain = ints.filter((r) => [r.n.isIn(param("ns")), r.m.eq("1.5")]).bind({ ns: [1n, 18446744073709551615n] }).sql();
  assert.match(plain.sql, /IN \{ns:Array\(UInt64\)\}\) AND \(_chdf_0\.`m` = \{_chdf_p0:Decimal\(18, 4\)\}\)$/);
  assert.deepEqual(wireParams(plain), { ns: "[1,18446744073709551615]", _chdf_p0: "1.5000" });
});

test("S15 [fixture]: an instant is exact ticks, and travels as epoch seconds", () => {
  const q = trades.filter((r) => r.ts.inRange("2026-10-05T14:30:00.250Z", new Date("2026-10-05T16:31:00+02:00"))).sql();
  assert.deepEqual(q.params.map((p) => p.value), ["1791210600250", "1791210660000"]);
  assert.deepEqual(wireParams(q), { _chdf_p0: "1791210600.250", _chdf_p1: "1791210660.000" });
  assert.equal(code(() => trades.filter((r) => r.ts.gt("2026-10-05 14:30:00"))), "E-TYPE");
  assert.equal(code(() => trades.filter((r) => r.ts.gt("2026-02-30T00:00:00Z"))), "E-TYPE");
  assert.equal(code(() => trades.filter((r) => r.ts.gt("2026-10-05T14:30:00.0001Z"))), "E-TYPE");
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
  // A verb the contracts specify and nothing builds refuses where it is called.
  assert.equal(code(() => trades.last("1h", { on: "ts" })), "E-CAPABILITY");
  assert.equal(code(() => trades.c.price.sum().roll({ rows: 3 })), "E-CAPABILITY");
  // One that is built and has no lowering yet builds its plan, and refuses where it would have to become SQL.
  assert.equal(trades.join(trades, { on: "symbol", how: "semi" }).toIR().root.kind, "join");
  assert.equal(code(() => trades.join(trades, { on: "symbol", how: "semi" }).sql()), "E-CAPABILITY");
  assert.equal(code(() => trades.agg((r) => ({ s: r.price.std() })).sql()), "E-CAPABILITY");
  assert.equal(code(() => trades.c.symbol.str), "E-CAPABILITY");
  assert.equal(code(() => trades.head(5)), "E-OFFLINE");
  assert.equal(code(() => trades.groupBy("symbol").agg((r) => ({ x: r.qty.sum().add(r.qty as never) }))), "E-COMBO");
});
