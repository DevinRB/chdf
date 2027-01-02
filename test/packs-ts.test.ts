// P2: build.* constructors and `ts` time-series helpers in `chdf` (§3.2, §5.6, §14; #237, decision 0097).

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  build,
  canonicalize,
  ChdfError,
  expr,
  law,
  loadPlan,
  param,
  parseSource,
  planHash,
  t,
  tableRef,
  toLocal,
  toSource,
  ts,
  type ColType,
  type Frame,
  type LocalFrame,
  type TDecimal,
  type TFloat,
  type TInt,
  type TStr,
  type TTime,
} from "../src/index.ts";
import { fromRows } from "../src/io.ts";
import { ohlcv, rollingStats, returns, zscore, vwap, lagFeatures, ewma } from "../src/packs/ts.ts";
import { engine } from "./fixture.ts";

type Exact<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
const assertType = <_T extends true>(): void => {};
let sharedDb: ReturnType<typeof engine> | undefined;
const getDb = (): ReturnType<typeof engine> => (sharedDb ??= engine());

function code(fn: () => unknown): string {
  try {
    fn();
    return "no error";
  } catch (e) {
    assert.ok(e instanceof ChdfError, `expected ChdfError, got ${String(e)}`);
    return e.code;
  }
}

test("§5.6 [fixture]: build.planOf, build.exprOf, build.frame, build.row, and build.agg construct valid core nodes and preserve frame state (#237)", () => {
  const trades = tableRef("m", "trades", {
    sym: t.String,
    ts: t.DateTime64(3, "UTC"),
    px: t.Float64,
    qty: t.UInt32,
  })
    .filter((r) => r.sym.eq(param("s", t.String)))
    .bind({ s: "AAPL" });

  // planOf & exprOf return the underlying frozen IR nodes.
  const pNode = build.planOf(trades);
  assert.equal(pNode.kind, "filter");
  const eNode = build.exprOf(trades.c.px.mul(trades.c.qty));
  assert.equal(eNode.kind, "bin");
  const aNode = build.exprOf(trades.c.qty.sum());
  assert.equal(aNode.kind, "agg");

  // build.frame wraps a PlanNode inheriting sources, bindings, roles, and compiles cleanly.
  const limited = build.frame<{
    readonly sym: ColType<TStr, false>;
    readonly ts: ColType<TTime, false>;
    readonly px: ColType<TFloat, false>;
    readonly qty: ColType<TInt<32, false>, false>;
  }>({ kind: "limit", source: pNode, n: 10, offset: 0 }, trades);
  assert.equal(limited.toIR().root.kind, "limit");
  assert.equal(limited.sql().params.some((p) => p.name === "s" && p.value === "AAPL"), true);
  assert.equal(planHash(limited.toIR()), planHash(trades.limit(10).toIR()));

  // build.row and build.agg wrap validated ExprNodes into typed Expr / Agg values.
  const doubled = trades.select((r) => ({
    sym: r.sym,
    notional: build.row(build.exprOf(r.px.mul(r.qty)), t.Float64),
  }));
  assert.equal(doubled.sql().sql.includes("(`px` * `qty`)") || doubled.sql().sql.includes("_chdf_0.`px` * _chdf_0.`qty`"), true);

  const summed = trades.groupBy("sym").agg((r) => ({
    total: build.agg(build.exprOf(r.qty.sum()), t.UInt64),
  }));
  assert.equal(summed.sql().sql.includes("sum("), true);

  // Refusals: bad arguments -> E-TYPE, deferred expr -> E-TYPE, malformed IR node -> E-IR.
  assert.equal(code(() => build.planOf({} as never)), "E-TYPE");
  assert.equal(code(() => build.exprOf(expr`px + 1` as never)), "E-TYPE");
  assert.equal(code(() => build.frame(pNode, {} as never)), "E-TYPE");
  assert.equal(code(() => build.frame({ kind: "bogus" } as never, trades)), "E-IR");
  assert.equal(code(() => build.row({ kind: "bogus" } as never, t.Float64)), "E-IR");
  assert.equal(code(() => build.row(eNode, {} as never)), "E-TYPE");
  assert.equal(code(() => build.agg({ kind: "bogus" } as never, t.UInt64)), "E-IR");
});

test("§5.6, §14 [fixture]: chdf/packs/ts functions derive exact static schemas, expand to core nodes, round-trip without the pack, and agree with ClickHouse (#237)", () => {
  // Static type checks (§5.6, §14): Decimal stays Decimal, UInt32 volume widens to UInt64, CountCol is non-null UInt64.
  const decTrades = tableRef("m", "dec_trades", {
    sym: t.String,
    ts: t.DateTime64(3, "UTC"),
    seq: t.UInt64,
    price: t.Decimal(18, 4),
    qty: t.UInt32,
  }).withRoles({ entityKeys: ["sym"], eventTime: "ts", tieBreakSeq: "seq", uniqueOrder: true });

  const bars = decTrades.pipe(ts.ohlcv({ on: "ts", every: "5m", price: "price", size: "qty", by: "sym" }));
  type BarSchema = typeof bars extends Frame<infer S> ? S : never;
  assertType<Exact<BarSchema["ts"], ColType<TTime, false>>>();
  assertType<Exact<BarSchema["sym"], ColType<TStr, false>>>();
  assertType<Exact<BarSchema["open"], ColType<TDecimal, true>>>();
  assertType<Exact<BarSchema["high"], ColType<TDecimal, true>>>();
  assertType<Exact<BarSchema["low"], ColType<TDecimal, true>>>();
  assertType<Exact<BarSchema["close"], ColType<TDecimal, true>>>();
  assertType<Exact<BarSchema["volume"], ColType<TInt<64, false>, false>>>();
  assertType<Exact<BarSchema["vwap"], ColType<TDecimal, true>>>();
  assertType<Exact<BarSchema["count"], ColType<TInt<64, false>, false>>>();

  // Plans contain only core nodes and round-trip through JSON & canonical source without the pack.
  const raw = canonicalize(bars.toIR());
  assert.equal(canonicalize(loadPlan(raw, { mode: "safe" })), raw);
  assert.equal(canonicalize(parseSource(toSource(bars.toIR()), { mode: "safe" })), raw);
  assert.equal(Object.isFrozen(ts), true);
  assert.deepEqual(Object.keys(ts).sort(), ["ewma", "lagFeatures", "ohlcv", "returns", "rollingStats", "vwap", "zscore"]);
  assert.equal(ts.ohlcv, ohlcv);
  assert.equal(ts.rollingStats, rollingStats);
  assert.equal(ts.returns, returns);
  assert.equal(ts.zscore, zscore);
  assert.equal(ts.vwap, vwap);
  assert.equal(ts.lagFeatures, lagFeatures);

  // Live ClickHouse execution + DESCRIBE schema verification across all 6 pack functions!
  const db = getDb();
  db.exec("CREATE DATABASE IF NOT EXISTS packs_ts");
  db.exec("DROP TABLE IF EXISTS packs_ts.ticks");
  db.exec("CREATE TABLE packs_ts.ticks (sym String, ts DateTime64(3, 'UTC'), seq UInt64, price Float64, qty UInt32) ENGINE = Memory");
  db.exec(`INSERT INTO packs_ts.ticks VALUES
    ('A', '2026-01-10 00:00:10.000', 1, 100.0, 10),
    ('A', '2026-01-10 00:02:00.000', 2, 110.0, 30),
    ('A', '2026-01-10 00:04:50.000', 3, 105.0, 10),
    ('A', '2026-01-10 00:06:00.000', 4, 120.0, 20),
    ('A', '2026-01-10 00:08:00.000', 5, 126.0, 20)
  `);
  const ticks = tableRef("packs_ts", "ticks", {
    sym: t.String,
    ts: t.DateTime64(3, "UTC"),
    seq: t.UInt64,
    price: t.Float64,
    qty: t.UInt32,
  }).withRoles({ entityKeys: ["sym"], eventTime: "ts", tieBreakSeq: "seq", uniqueOrder: true });

  // 1. ts.ohlcv (with size -> volume + vwap + count)
  const qOhlcv = ticks.pipe(ts.ohlcv({ on: "ts", every: "5m", price: "price", size: "qty", by: "sym" })).sortBy("ts");
  assert.deepEqual(db.run(qOhlcv), [
    { ts: "2026-01-10 00:00:00.000", sym: "A", open: "100", high: "110", low: "100", close: "105", volume: "50", vwap: "107", count: "3" },
    { ts: "2026-01-10 00:05:00.000", sym: "A", open: "120", high: "126", low: "120", close: "126", volume: "40", vwap: "123", count: "2" },
  ]);
  // Verify DESCRIBE types match compiled schema.
  const descOhlcv = db.query(`DESCRIBE (${qOhlcv.sql().sql})`, Object.fromEntries(qOhlcv.sql().params.map((p) => [p.name, p.value])));
  const typeByCol = Object.fromEntries(descOhlcv.map((r) => [r["name"], r["type"]]));
  assert.equal(typeByCol["volume"], "UInt64");
  assert.equal(typeByCol["count"], "UInt64");
  assert.equal(typeByCol["open"], "Nullable(Float64)");
  assert.equal(typeByCol["vwap"], "Nullable(Float64)");

  // 2. ts.ohlcv without size (omits volume and vwap)
  const qOhlc = ticks.pipe(ts.ohlcv({ on: "ts", every: "5m", price: "price", orderBy: ["ts", "seq", "sym"] })).sortBy("ts");
  assert.deepEqual(Object.keys(db.run(qOhlc)[0]!), ["ts", "open", "high", "low", "close", "count"]);

  // 3. ts.rollingStats + ts.returns + ts.zscore + ts.vwap + ts.lagFeatures composed in one fluent pipe!
  const features = ticks
    .pipe(ts.rollingStats({ value: "price", rows: 2, minPeriods: 2 }))
    .pipe(ts.returns({ value: "price", periods: 1 }))
    .pipe(ts.zscore({ value: "price", rows: 3, minPeriods: 2 }))
    .pipe(ts.vwap({ price: "price", size: "qty" }))
    .pipe(ts.lagFeatures({ value: "price", lags: [1, 2] }))
    .select("seq", "price_mean", "price_min", "price_max", "price_ret", "vwap", "price_lag1", "price_lag2", "price_zscore")
    .sortBy("seq");

  const rows = db.run(features);
  assert.equal(rows.length, 5);
  assert.equal(rows[0]!["price_mean"], null); // minPeriods: 2
  assert.equal(rows[0]!["price_ret"], null);
  assert.equal(rows[0]!["price_lag1"], null);
  assert.equal(Number(rows[0]!["vwap"]), 100);
  assert.equal(Number(rows[1]!["price_mean"]), 105);
  assert.equal(Number(rows[1]!["price_ret"]), 0.1);
  assert.equal(Number(rows[1]!["price_lag1"]), 100);
  assert.equal(rows[1]!["price_lag2"], null);
  assert.equal(Number(rows[1]!["vwap"]), 107.5); // (100*10 + 110*30) / 40
  assert.equal(Number(rows[2]!["price_lag2"]), 100);
  assert.equal(Number(rows[2]!["vwap"]), 107);
  assert.ok(Number.isFinite(Number(rows[2]!["price_zscore"])));
});

test("§5.6 [fixture]: ts helpers validate Frame arguments (#412), returns kind, non-string prefix, and window/rows mutual exclusivity", () => {
  type TickSchema = {
    readonly ts: ColType<TTime, false>;
    readonly price: ColType<TFloat, false>;
    readonly qty: ColType<TInt<32, false>, false>;
  };
  const badFrames: unknown[] = [undefined, null, 123, "ticks", {}, []];
  const frameFns: readonly ((frame: unknown) => unknown)[] = [
    ts.ohlcv<TickSchema, "ts", "price">({ on: "ts", every: "5m", price: "price" }) as never,
    ts.rollingStats<TickSchema, "price">({ value: "price", rows: 2 }) as never,
    ts.returns<TickSchema, "price">({ value: "price" }) as never,
    ts.zscore<TickSchema, "price">({ value: "price", rows: 2 }) as never,
    ts.vwap<TickSchema, "price", "qty">({ price: "price", size: "qty" }) as never,
    ts.lagFeatures<TickSchema, "price", [1]>({ value: "price", lags: [1] }) as never,
    ts.ewma<TickSchema, "price">({ value: "price", rows: 2 }) as never,
  ];
  for (const fn of frameFns) {
    for (const bad of badFrames) {
      assert.equal(code(() => fn(bad)), "E-TYPE");
    }
  }

  // ts.returns validates kind ("simple" | "diff" | "log")
  assert.equal(code(() => ts.returns<TickSchema, "price">({ value: "price", kind: "invalid" as never })), "E-TYPE");
  assert.equal(code(() => ts.returns<TickSchema, "price">({ value: "price", kind: 123 as never })), "E-TYPE");

  // Non-string prefix rejected in rollingStats and lagFeatures
  for (const badPrefix of [123, null, true, {}]) {
    assert.equal(code(() => ts.rollingStats<TickSchema, "price">({ value: "price", rows: 2, prefix: badPrefix as never })), "E-TYPE");
    assert.equal(code(() => ts.lagFeatures<TickSchema, "price", [1]>({ value: "price", lags: [1], prefix: badPrefix as never })), "E-TYPE");
  }

  // Passing both window and rows simultaneously rejected in rollingStats, zscore, and vwap
  assert.equal(code(() => ts.rollingStats({ value: "price", window: "5m", rows: 2 } as never)), "E-TYPE");
  assert.equal(code(() => ts.rollingStats({ value: "price" } as never)), "E-TYPE");
  assert.equal(code(() => ts.zscore({ value: "price", window: "5m", rows: 2 } as never)), "E-TYPE");
  assert.equal(code(() => ts.zscore({ value: "price" } as never)), "E-TYPE");
  assert.equal(code(() => ts.vwap({ price: "price", size: "qty", window: "5m", rows: 2 } as never)), "E-TYPE");
});

test("§5.6, L9, L12 [fixture]: (decision 0190, #573) ts.ohlcv defaults on from eventTime role and ts helpers accept uniform on alias", () => {
  const db = getDb();
  db.exec(`DROP TABLE IF EXISTS ts573_ticks`);
  db.exec(`CREATE TABLE ts573_ticks (ts DateTime('UTC'), sym String, price Float64, qty UInt32) ENGINE = Memory`);
  db.exec(`INSERT INTO ts573_ticks VALUES
    ('2026-01-01 10:00:00', 'A', 100, 10),
    ('2026-01-01 10:02:00', 'A', 110, 20),
    ('2026-01-01 10:00:00', 'B', 200,  5),
    ('2026-01-01 10:02:00', 'B', 210, 15)`);

  try {
    const ticks = tableRef("default", "ts573_ticks", {
      ts: t.DateTime("UTC"),
      sym: t.String,
      price: t.Float64,
      qty: t.UInt32,
    }).withRoles({ entityKeys: ["sym"], eventTime: "ts", uniqueOrder: true });

    // 1. ts.ohlcv omits `on` (defaults to eventTime, matching Frame.resample); explicit `by: "sym"` groups per symbol while omitted `by` aggregates globally
    const roleBars = ticks.pipe(ts.ohlcv({ every: "5m", price: "price", size: "qty", by: "sym" }));
    const explicitBars = ticks.pipe(ts.ohlcv({ on: "ts", every: "5m", price: "price", size: "qty", by: "sym" }));
    assert.equal(planHash(roleBars.toIR()), planHash(explicitBars.toIR()));
    assert.equal(db.run(roleBars).length, 2);
    const ungroupedBars = ticks.pipe(ts.ohlcv({ every: "5m", price: "price", orderBy: ["ts", "sym"] }));
    assert.equal(db.run(ungroupedBars).length, 1);

    // 2. Uniform `on` alias matches `orderBy` across rollingStats, returns, zscore, vwap, and lagFeatures (and omitted by/orderBy defaults from roles)
    assert.equal(
      planHash(ticks.pipe(ts.rollingStats({ value: "price", rows: 2, on: "ts", by: "sym" })).toIR()),
      planHash(ticks.pipe(ts.rollingStats({ value: "price", rows: 2, orderBy: "ts", by: "sym" })).toIR()),
    );
    assert.equal(
      planHash(ticks.pipe(ts.returns({ value: "price", on: "ts", by: "sym" })).toIR()),
      planHash(ticks.pipe(ts.returns({ value: "price", orderBy: "ts", by: "sym" })).toIR()),
    );
    assert.equal(
      planHash(ticks.pipe(ts.zscore({ value: "price", rows: 2, on: "ts", by: "sym" })).toIR()),
      planHash(ticks.pipe(ts.zscore({ value: "price", rows: 2, orderBy: "ts", by: "sym" })).toIR()),
    );
    assert.equal(
      planHash(ticks.pipe(ts.vwap({ price: "price", size: "qty", rows: 2, on: "ts", by: "sym" })).toIR()),
      planHash(ticks.pipe(ts.vwap({ price: "price", size: "qty", rows: 2, orderBy: "ts", by: "sym" })).toIR()),
    );
    assert.equal(
      planHash(ticks.pipe(ts.lagFeatures({ value: "price", lags: [1], on: "ts", by: "sym" })).toIR()),
      planHash(ticks.pipe(ts.lagFeatures({ value: "price", lags: [1], orderBy: "ts", by: "sym" })).toIR()),
    );

    // 3. Passing both `on` and `orderBy` throws E-TYPE
    assert.equal(code(() => ts.rollingStats({ value: "price", rows: 2, on: "ts", orderBy: "ts" } as never)), "E-TYPE");
    assert.equal(code(() => ts.returns({ value: "price", on: "ts", orderBy: "ts" } as never)), "E-TYPE");
    assert.equal(code(() => ts.zscore({ value: "price", rows: 2, on: "ts", orderBy: "ts" } as never)), "E-TYPE");
    assert.equal(code(() => ts.vwap({ price: "price", size: "qty", rows: 2, on: "ts", orderBy: "ts" } as never)), "E-TYPE");
    assert.equal(code(() => ts.lagFeatures({ value: "price", lags: [1], on: "ts", orderBy: "ts" } as never)), "E-TYPE");
  } finally {
    db.exec(`DROP TABLE IF EXISTS ts573_ticks`);
  }
});

test("§5.6, S1, L7 [fixture]: ts.ohlcv defaults orderBy to on (or [on, tieBreakSeq]) on frames without eventTime role (#626, decision 0217)", () => {
  const db = getDb();
  db.exec(`DROP TABLE IF EXISTS ts626_unique`);
  db.exec(`DROP TABLE IF EXISTS ts626_ties`);
  db.exec(`CREATE TABLE ts626_unique (ts DateTime64(3, 'UTC'), price Float64, qty UInt32) ENGINE = Memory`);
  db.exec(`INSERT INTO ts626_unique VALUES
    ('2026-01-01 10:00:01.000', 100.0, 10),
    ('2026-01-01 10:00:30.000', 110.0, 20),
    ('2026-01-01 10:00:55.000', 105.0, 5),
    ('2026-01-01 10:01:10.000', 120.0, 15)`);
  db.exec(`CREATE TABLE ts626_ties (ts DateTime64(3, 'UTC'), seq UInt64, price Float64) ENGINE = Memory`);
  db.exec(`INSERT INTO ts626_ties VALUES
    ('2026-01-01 10:00:01.000', 1, 100.0),
    ('2026-01-01 10:00:01.000', 2, 108.0),
    ('2026-01-01 10:00:50.000', 3, 102.0)`);

  try {
    // 1. Frame with unique timestamps and NO eventTime role: ts.ohlcv({ on, every, price }) defaults orderBy to `on` and runs cleanly
    const plain = tableRef("default", "ts626_unique", {
      ts: t.DateTime64(3, "UTC"),
      price: t.Float64,
      qty: t.UInt32,
    });
    const uniqueTs = plain.expect(law.unique("ts"), { check: true });
    const autoBars = uniqueTs.pipe(ts.ohlcv({ on: "ts", every: "1m", price: "price" })).sortBy("ts");
    const explicitBars = uniqueTs.pipe(ts.ohlcv({ on: "ts", every: "1m", price: "price", orderBy: "ts" })).sortBy("ts");
    assert.equal(planHash(autoBars.toIR()), planHash(explicitBars.toIR()));
    assert.deepEqual(db.run(autoBars), [
      { ts: "2026-01-01 10:00:00.000", open: "100", high: "110", low: "100", close: "105", count: "3" },
      { ts: "2026-01-01 10:01:00.000", open: "120", high: "120", low: "120", close: "120", count: "1" },
    ]);

    // 2. Without uniqueness proof on `ts`, S1/L7 still rejects ties with E-ORDER mentioning orderBy "ts" (NOT "needs an order")
    assert.throws(
      () => plain.pipe(ts.ohlcv({ on: "ts", every: "1m", price: "price" })).sql(),
      (e: unknown) => e instanceof ChdfError && e.code === "E-ORDER" && /orderBy "ts" does not cover any unique key set/.test(e.message),
    );

    // 3. When tieBreakSeq role IS declared (with eventTime), ts.ohlcv defaults orderBy to [on, tieBreakSeq]
    const tiesPlain = tableRef("default", "ts626_ties", {
      ts: t.DateTime64(3, "UTC"),
      seq: t.UInt64,
      price: t.Float64,
    });
    const withTieBreak = tiesPlain.expect(law.unique("ts", "seq"), { check: true }).withRoles({ eventTime: "ts", tieBreakSeq: "seq" });
    const tieBars = withTieBreak.pipe(ts.ohlcv({ on: "ts", every: "1m", price: "price" })).sortBy("ts");
    const explicitTieBars = withTieBreak.pipe(ts.ohlcv({ on: "ts", every: "1m", price: "price", orderBy: ["ts", "seq"] })).sortBy("ts");
    assert.equal(planHash(tieBars.toIR()), planHash(explicitTieBars.toIR()));
    assert.deepEqual(db.run(tieBars), [
      { ts: "2026-01-01 10:00:00.000", open: "100", high: "108", low: "100", close: "102", count: "3" },
    ]);

    // 4. Explicit orderBy overrides default even when tieBreakSeq is declared
    const customOrder = tiesPlain
      .expect(law.unique("seq"), { check: true })
      .withRoles({ eventTime: "ts", tieBreakSeq: "seq" })
      .pipe(ts.ohlcv({ on: "ts", every: "1m", price: "price", orderBy: "seq" }));
    assert.notEqual(planHash(customOrder.toIR()), planHash(tieBars.toIR()));
    assert.deepEqual(db.run(customOrder), [
      { ts: "2026-01-01 10:00:00.000", open: "100", high: "108", low: "100", close: "102", count: "3" },
    ]);
  } finally {
    db.exec(`DROP TABLE IF EXISTS ts626_unique`);
    db.exec(`DROP TABLE IF EXISTS ts626_ties`);
  }
});

test("§5.6, L1, L10 [fixture]: dual-mode ts.* transforms match pipe SQL, preserve Frame/LocalFrame types, and reject invalid arguments (#628, decision 0220)", () => {
  const f = tableRef("m", "ts628_ticks", {
    sym: t.String,
    ts: t.DateTime64(3, "UTC"),
    price: t.Float64,
    qty: t.UInt32,
  })
    .expect(law.unique("sym", "ts"), { check: true })
    .withRoles({ eventTime: "ts", entityKeys: ["sym"], uniqueOrder: true });

  const loc = toLocal(
    fromRows(
      [
        { sym: "AAPL", ts: "2026-01-01T10:00:00.000Z", price: 100, qty: 10 },
        { sym: "AAPL", ts: "2026-01-01T10:01:00.000Z", price: 105, qty: 20 },
        { sym: "AAPL", ts: "2026-01-01T10:02:00.000Z", price: 110, qty: 15 },
      ],
      { columns: { sym: t.String, ts: t.DateTime64(3, "UTC"), price: t.Float64, qty: t.UInt32 } },
    ),
  ).withRoles({ eventTime: "ts", entityKeys: ["sym"], uniqueOrder: true });

  const ohlcvOpts = { on: "ts", every: "1m", price: "price", size: "qty", by: "sym" } as const;
  const rollOpts = { value: "price", rows: 2, on: "ts", by: "sym" } as const;
  const retOpts = { value: "price", on: "ts", by: "sym", kind: "simple" } as const;
  const zOpts = { value: "price", rows: 2, on: "ts", by: "sym" } as const;
  const vwapOpts = { price: "price", size: "qty", rows: 2, on: "ts", by: "sym" } as const;
  const lagOpts = { value: "price", lags: [1, 2], on: "ts", by: "sym" } as const;

  const pairs = [
    [ohlcv(f, ohlcvOpts), f.pipe(ohlcv(ohlcvOpts))],
    [ts.ohlcv(f, ohlcvOpts), f.pipe(ts.ohlcv(ohlcvOpts))],
    [rollingStats(f, rollOpts), f.pipe(rollingStats(rollOpts))],
    [returns(f, retOpts), f.pipe(returns(retOpts))],
    [zscore(f, zOpts), f.pipe(zscore(zOpts))],
    [vwap(f, vwapOpts), f.pipe(vwap(vwapOpts))],
    [lagFeatures(f, lagOpts), f.pipe(lagFeatures(lagOpts))],
  ] as const;

  for (const [direct, piped] of pairs) {
    assert.deepEqual(direct.sql(), piped.sql());
    assert.equal(planHash(direct.toIR()), planHash(piped.toIR()));
  }

  // Static & runtime LocalFrame preservation and execution parity
  const locOhlcv = ohlcv(loc, ohlcvOpts);
  const locOhlcvPipe = loc.pipe(ohlcv(ohlcvOpts));
  const locRoll = rollingStats(loc, rollOpts);
  const locRet = returns(loc, retOpts);
  const locRetPipe = loc.pipe(returns(retOpts));
  const locZ = zscore(loc, zOpts);
  const locVwap = vwap(loc, vwapOpts);
  const locLag = lagFeatures(loc, lagOpts);
  assertType<Exact<typeof locOhlcv, typeof locOhlcvPipe>>();
  assertType<Exact<typeof locRet, typeof locRetPipe>>();
  assertType<Exact<typeof locOhlcv extends LocalFrame<infer S> ? S : never, typeof locOhlcvPipe extends LocalFrame<infer S> ? S : never>>();
  assert.deepEqual(locOhlcv.sortBy("ts").collect().toObjects(), locOhlcvPipe.sortBy("ts").collect().toObjects());
  assert.deepEqual(locRoll.collect().toObjects(), loc.pipe(rollingStats(rollOpts)).collect().toObjects());
  assert.deepEqual(locRet.collect().toObjects(), locRetPipe.collect().toObjects());
  assert.deepEqual(locZ.collect().toObjects(), loc.pipe(zscore(zOpts)).collect().toObjects());
  assert.deepEqual(locVwap.collect().toObjects(), loc.pipe(vwap(vwapOpts)).collect().toObjects());
  assert.deepEqual(locLag.collect().toObjects(), loc.pipe(lagFeatures(lagOpts)).collect().toObjects());

  // Invalid arguments reject with E-TYPE in direct mode
  for (const fn of [ohlcv, rollingStats, returns, zscore, vwap, lagFeatures] as const) {
    assert.equal(code(() => (fn as (...a: unknown[]) => unknown)(f)), "E-TYPE");
    assert.equal(code(() => (fn as (...a: unknown[]) => unknown)(f, undefined)), "E-TYPE");
    assert.equal(code(() => (fn as (...a: unknown[]) => unknown)(f, null)), "E-TYPE");
    assert.equal(code(() => (fn as (...a: unknown[]) => unknown)(42, {})), "E-TYPE");
    assert.equal(code(() => (fn as (...a: unknown[]) => unknown)(f, { bogus: 1 })), "E-TYPE");
    assert.equal(code(() => (fn as (...a: unknown[]) => unknown)(f, {}, "extra")), "E-TYPE");
  }
});

test("§5.6, S3, S4, L9 [fixture]: (#669, decision 0223) ts.zscore emits NULL (never NaN) on constant rolling windows across ClickHouse and LocalFrame (M-28)", () => {
  const db = getDb();
  db.exec(`DROP TABLE IF EXISTS ts669_const`);
  db.exec(`CREATE TABLE ts669_const (ts DateTime64(3, 'UTC'), seq UInt64, price Float64) ENGINE = Memory`);
  db.exec(`INSERT INTO ts669_const VALUES
    ('2026-01-01 00:00:00.000', 1, 100.1),
    ('2026-01-01 00:01:00.000', 2, 100.1),
    ('2026-01-01 00:02:00.000', 3, 100.1),
    ('2026-01-01 00:03:00.000', 4, 110.1),
    ('2026-01-01 00:04:00.000', 5, 110.1),
    ('2026-01-01 00:05:00.000', 6, 110.1)
  `);

  try {
    const tbl = tableRef("default", "ts669_const", {
      ts: t.DateTime64(3, "UTC"),
      seq: t.UInt64,
      price: t.Float64,
    }).withRoles({ eventTime: "ts", tieBreakSeq: "seq", uniqueOrder: true });

    const loc = toLocal(
      fromRows(
        [
          { ts: "2026-01-01T00:00:00.000Z", seq: 1n, price: 100.1 },
          { ts: "2026-01-01T00:01:00.000Z", seq: 2n, price: 100.1 },
          { ts: "2026-01-01T00:02:00.000Z", seq: 3n, price: 100.1 },
          { ts: "2026-01-01T00:03:00.000Z", seq: 4n, price: 110.1 },
          { ts: "2026-01-01T00:04:00.000Z", seq: 5n, price: 110.1 },
          { ts: "2026-01-01T00:05:00.000Z", seq: 6n, price: 110.1 },
        ],
        { columns: { ts: t.DateTime64(3, "UTC"), seq: t.UInt64, price: t.Float64 } },
      ),
    ).withRoles({ eventTime: "ts", tieBreakSeq: "seq", uniqueOrder: true });

    const cases = [
      ["rows:3", tbl.pipe(ts.zscore({ value: "price", rows: 3, minPeriods: 2 })).sortBy("seq"), zscore(loc, { value: "price", rows: 3, minPeriods: 2 }).sortBy("seq"), [0, 1, 2, 5]],
      ["window:2m(both)", tbl.pipe(ts.zscore({ value: "price", window: "2m", closed: "both", minPeriods: 2 })).sortBy("seq"), zscore(loc, { value: "price", window: "2m", closed: "both", minPeriods: 2 }).sortBy("seq"), [0, 1, 2, 5]],
      ["window:2m(right)", tbl.pipe(ts.zscore({ value: "price", window: "2m", minPeriods: 2 })).sortBy("seq"), zscore(loc, { value: "price", window: "2m", minPeriods: 2 }).sortBy("seq"), [0, 1, 2, 4, 5]],
    ] as const;

    for (const [label, q, qLoc, nullIdxs] of cases) {
      assert.equal(canonicalize(loadPlan(canonicalize(q.toIR()), { mode: "safe" })), canonicalize(q.toIR()));
      const chRows = db.run(q);
      const locRows = qLoc.collect().toObjects();
      assert.equal(chRows.length, 6);
      assert.equal(locRows.length, 6);
      for (let i = 0; i < 6; i++) {
        if ((nullIdxs as readonly number[]).includes(i)) {
          assert.equal(chRows[i]!["price_zscore"], null, `${label} row ${i + 1}: expected NULL on CH, not NaN`);
          assert.equal(locRows[i]!.price_zscore, null, `${label} row ${i + 1}: expected NULL on LocalFrame, not NaN`);
        } else {
          const chVal = chRows[i]!["price_zscore"];
          const locVal = locRows[i]!.price_zscore;
          assert.ok(chVal !== null && chVal !== undefined && Number.isFinite(Number(chVal)), `${label} row ${i + 1}: expected finite CH z-score, got ${String(chVal)}`);
          assert.ok(typeof locVal === "number" && Number.isFinite(locVal), `${label} row ${i + 1}: expected finite LocalFrame z-score, got ${String(locVal)}`);
          assert.ok(Math.abs(Number(chVal) - locVal) < 1e-12, `${label} row ${i + 1}: CH vs LocalFrame mismatch`);
        }
      }
    }
  } finally {
    db.exec(`DROP TABLE IF EXISTS ts669_const`);
  }
});

test("§5.6, L1, L10 [fixture]: (#676) ts.* helpers validate columns upfront with requireCol (E-NAME suggestions & E-TYPE numeric checks) and reject invalid by/periods", () => {
  const f = tableRef("m", "ts676_ticks", {
    sym: t.String,
    ts: t.DateTime64(3, "UTC"),
    price: t.Float64,
    qty: t.UInt32,
  }).withRoles({ eventTime: "ts", entityKeys: ["sym"], uniqueOrder: true });

  // 1. Missing columns fail eagerly at call time (before .sql()) with E-NAME + closest-match suggestion
  const missingCases: readonly [string, () => unknown, string][] = [
    ["ohlcv(price)", () => ohlcv(f, { on: "ts", every: "5m", price: "pric" as never }), "price"],
    ["ohlcv(size)", () => ohlcv(f, { on: "ts", every: "5m", price: "price", size: "qt" as never }), "qty"],
    ["ohlcv(on)", () => ohlcv(f, { on: "t" as never, every: "5m", price: "price" }), "ts"],
    ["ohlcv(by)", () => ohlcv(f, { on: "ts", every: "5m", price: "price", by: "sm" as never }), "sym"],
    ["rollingStats(value)", () => rollingStats(f, { value: "pric" as never, rows: 2 }), "price"],
    ["rollingStats(by)", () => rollingStats(f, { value: "price", rows: 2, by: "sm" as never }), "sym"],
    ["rollingStats(on)", () => rollingStats(f, { value: "price", rows: 2, on: "tss" as never }), "ts"],
    ["returns(value)", () => returns(f, { value: "pric" as never }), "price"],
    ["returns(orderBy)", () => returns(f, { value: "price", orderBy: "tss" as never }), "ts"],
    ["zscore(value)", () => zscore(f, { value: "pric" as never, rows: 2 }), "price"],
    ["vwap(price)", () => vwap(f, { price: "pric" as never, size: "qty" }), "price"],
    ["vwap(size)", () => vwap(f, { price: "price", size: "qt" as never }), "qty"],
    ["lagFeatures(value)", () => lagFeatures(f, { value: "pric" as never, lags: [1] }), "price"],
    ["lagFeatures(by)", () => lagFeatures(f, { value: "price", lags: [1], by: "sm" as never }), "sym"],
  ];
  for (const [label, fn, expectedNear] of missingCases) {
    assert.throws(
      fn,
      (e: unknown) =>
        e instanceof ChdfError &&
        e.code === "E-NAME" &&
        e.message.includes("Available columns:") &&
        e.suggestion.includes(expectedNear),
      `${label}: expected upfront E-NAME with suggestion ${expectedNear}`,
    );
  }

  // 2. Non-numeric columns on numeric inputs fail eagerly with E-TYPE naming the column and dtype
  const nonNumCases: readonly [string, () => unknown][] = [
    ["ohlcv(price=sym)", () => ohlcv(f, { on: "ts", every: "5m", price: "sym" as never })],
    ["ohlcv(size=sym)", () => ohlcv(f, { on: "ts", every: "5m", price: "price", size: "sym" as never })],
    ["rollingStats(value=sym)", () => rollingStats(f, { value: "sym" as never, rows: 2 })],
    ["returns(value=sym)", () => returns(f, { value: "sym" as never })],
    ["zscore(value=sym)", () => zscore(f, { value: "sym" as never, rows: 2 })],
    ["vwap(price=sym)", () => vwap(f, { price: "sym" as never, size: "qty" })],
    ["vwap(size=sym)", () => vwap(f, { price: "price", size: "sym" as never })],
  ];
  for (const [label, fn] of nonNumCases) {
    assert.throws(
      fn,
      (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE" && /numeric column/i.test(e.message) && /String/.test(e.message),
      `${label}: expected upfront E-TYPE numeric column check`,
    );
  }

  // 3. lagFeatures still accepts non-numeric columns (e.g. String) cleanly
  const strLag = lagFeatures(f, { value: "sym", lags: [1], on: "ts" });
  assert.match(strLag.sql().sql, /lagInFrame/i);

  // 4. Invalid option values fail eagerly with E-TYPE
  assert.equal(code(() => returns({ value: "price", periods: 1.5 } as never)), "E-TYPE");
  assert.equal(code(() => returns({ value: "price", periods: "1" } as never)), "E-TYPE");
  assert.equal(code(() => rollingStats({ value: "price", rows: 2, by: 123 } as never)), "E-TYPE");
  assert.equal(code(() => zscore({ value: "price", rows: 2, on: 123 } as never)), "E-TYPE");
  assert.equal(code(() => vwap({ price: "price", size: "qty", by: [123] } as never)), "E-TYPE");
  assert.equal(code(() => lagFeatures({ value: "price", lags: [1], on: "" } as never)), "E-TYPE");

  // 5. Untyped frames retain runtime column validation via requireCol while compiling cleanly
  const untyped = f.untyped();
  assert.match(rollingStats(untyped, { value: "price", rows: 2, orderBy: "ts" }).sql().sql, /avgOrNull\(/i);
  assert.throws(
    () => rollingStats(untyped, { value: "pric", rows: 2, orderBy: "ts" }),
    (e: unknown) => e instanceof ChdfError && e.code === "E-NAME" && e.suggestion.includes("price"),
  );
  // Schemaless frames skip requireCol (no false Available columns error) and defer to core assign()
  const schemaless = tableRef("m", "ts676_dyn");
  assert.throws(
    () => rollingStats(schemaless, { value: "price", rows: 2, orderBy: "ts" }),
    (e: unknown) => e instanceof ChdfError && e.code === "E-NAME" && e.message.includes("no known schema"),
  );
});

test("§5.6, S1, S3, L9, L12 [fixture]: (#791, ADR 0261) ts.returns log mode, validation guards, ohlcv tieBreakSeq inference, roles on all 7 helpers, and ts.ewma parity", () => {
  const db = getDb();
  db.exec(`CREATE DATABASE IF NOT EXISTS packs_ts`);
  db.exec(`DROP TABLE IF EXISTS packs_ts.ts791_px`);
  db.exec(`CREATE TABLE packs_ts.ts791_px (ts DateTime64(3, 'UTC'), seq UInt64, price Float64, qty UInt32) ENGINE = Memory`);
  db.exec(`INSERT INTO packs_ts.ts791_px VALUES
    ('2026-01-01 10:00:00.000', 1, 100.0, 10),
    ('2026-01-01 10:00:00.000', 2, 110.0, 20),
    ('2026-01-01 10:01:00.000', 3,   0.0, 15),
    ('2026-01-01 10:02:00.000', 4, 121.0,  5)`);

  try {
    const tbl = tableRef("packs_ts", "ts791_px", {
      ts: t.DateTime64(3, "UTC"),
      seq: t.UInt64,
      price: t.Float64,
      qty: t.UInt32,
    }).withRoles({ eventTime: "ts", tieBreakSeq: "seq", uniqueOrder: true });

    const loc = toLocal(
      fromRows(
        [
          { ts: "2026-01-01T10:00:00.000Z", seq: 1n, price: 100.0, qty: 10 },
          { ts: "2026-01-01T10:00:00.000Z", seq: 2n, price: 110.0, qty: 20 },
          { ts: "2026-01-01T10:01:00.000Z", seq: 3n, price: 0.0, qty: 15 },
          { ts: "2026-01-01T10:02:00.000Z", seq: 4n, price: 121.0, qty: 5 },
        ],
        { columns: { ts: t.DateTime64(3, "UTC"), seq: t.UInt64, price: t.Float64, qty: t.UInt32 } },
      ),
    ).withRoles({ eventTime: "ts", tieBreakSeq: "seq", uniqueOrder: true });

    // 1. ts.returns({ kind: "log" }) computes ln(cur/prev) and emits NULL when cur <= 0 or prev <= 0
    const logCh = db.run(tbl.pipe(returns({ value: "price", kind: "log" })).sortBy("seq"));
    const logLoc = returns(loc, { value: "price", kind: "log" }).sortBy("seq").collect().toObjects();
    assert.equal(logCh[0]!["price_ret"], null);
    // ClickHouse server vectorized SIMD log() has ~1e-9 relative error (decision 0127).
    assert.ok(Math.abs(Number(logCh[1]!["price_ret"]) - Math.log(1.1)) < 1e-8);
    assert.equal(logCh[2]!["price_ret"], null, "cur <= 0 yields NULL log return");
    assert.equal(logCh[3]!["price_ret"], null, "prev <= 0 yields NULL log return");
    assert.equal(logLoc[0]!["price_ret"], null);
    assert.ok(Math.abs(Number(logLoc[1]!["price_ret"]) - Math.log(1.1)) < 1e-12);
    assert.equal(logLoc[2]!["price_ret"], null);
    assert.equal(logLoc[3]!["price_ret"], null);

    // 2. Validation guards: periods <= 0, duplicate lags, window + orderBy
    assert.equal(code(() => returns({ value: "price", periods: 0 } as never)), "E-TYPE");
    assert.equal(code(() => returns({ value: "price", periods: -1 } as never)), "E-TYPE");
    assert.equal(code(() => lagFeatures({ value: "price", lags: [1, 1] })), "E-TYPE");
    assert.equal(code(() => rollingStats({ value: "price", window: "5m", orderBy: "ts" } as never)), "E-TYPE");
    assert.equal(code(() => zscore({ value: "price", window: "5m", orderBy: "ts" } as never)), "E-TYPE");
    assert.equal(code(() => vwap({ price: "price", size: "qty", window: "5m", orderBy: "ts" } as never)), "E-TYPE");

    // 3. ohlcv picks up tieBreakSeq when `on` is omitted and inferred from eventTime
    const inferredOhlcv = tbl.pipe(ohlcv({ every: "1m", price: "price", size: "qty" }));
    const explicitOhlcv = tbl.pipe(ohlcv({ on: "ts", every: "1m", price: "price", size: "qty", orderBy: ["ts", "seq"] }));
    assert.equal(planHash(inferredOhlcv.toIR()), planHash(explicitOhlcv.toIR()));
    const bars = db.run(inferredOhlcv.sortBy("ts"));
    assert.equal(Number(bars[0]!["open"]), 100);
    assert.equal(Number(bars[0]!["close"]), 110);

    // 4. withRoles() annotations attached on all 7 ts.* helpers
    assert.ok((inferredOhlcv.roles().roles.measures ?? []).length > 0, "ohlcv must attach roles");
    assert.ok((tbl.pipe(rollingStats({ value: "price", rows: 2 })).roles().roles.measures ?? []).length > 0, "rollingStats must attach roles");
    assert.ok((tbl.pipe(returns({ value: "price", kind: "log" })).roles().roles.measures ?? []).length > 0, "returns must attach roles");
    assert.ok((tbl.pipe(zscore({ value: "price", rows: 2 })).roles().roles.measures ?? []).length > 0, "zscore must attach roles");
    assert.ok((tbl.pipe(vwap({ price: "price", size: "qty", rows: 2 })).roles().roles.measures ?? []).length > 0, "vwap must attach roles");
    assert.ok((tbl.pipe(lagFeatures({ value: "price", lags: [1] })).roles().roles.measures ?? []).length > 0, "lagFeatures must attach roles");
    assert.ok((tbl.pipe(ewma({ value: "price", rows: 2 })).roles().roles.measures ?? []).length > 0, "ewma must attach roles");

    // 5. ts.ewma (rows & halflife, direct & pipe, CH vs LocalFrame parity, safe-mode IR round-trip)
    const ewRowsDirect = ewma(tbl, { value: "price", rows: 3 }).sortBy("seq");
    const ewRowsPipe = tbl.pipe(ts.ewma({ value: "price", rows: 3 })).sortBy("seq");
    assert.equal(planHash(ewRowsDirect.toIR()), planHash(ewRowsPipe.toIR()));
    assert.equal(planHash(loadPlan(canonicalize(ewRowsDirect.toIR()), { mode: "safe", allowFunctions: [] })), planHash(ewRowsDirect.toIR()));
    const ewCh = db.run(ewRowsDirect);
    const ewLoc = ewma(loc, { value: "price", rows: 3 }).sortBy("seq").collect().toObjects();
    assert.equal(ewCh.length, 4);
    assert.equal(ewLoc.length, 4);
    for (let i = 0; i < 4; i++) {
      // < 1e-8 relative tolerance on price ~100..121 for server SIMD exp() (decision 0127).
      assert.ok(Math.abs(Number(ewCh[i]!["price_ewma"]) - Number(ewLoc[i]!["price_ewma"])) < 1e-6);
    }

    const ewHlCh = db.run(tbl.pipe(ewma({ value: "price", halflife: "1m" })).sortBy("seq"));
    const ewHlLoc = loc.pipe(ewma({ value: "price", halflife: "1m" })).sortBy("seq").collect().toObjects();
    for (let i = 0; i < 4; i++) {
      assert.ok(Math.abs(Number(ewHlCh[i]!["price_ewma"]) - Number(ewHlLoc[i]!["price_ewma"])) < 1e-6);
    }
    assert.equal(code(() => ewma({ value: "price" } as never)), "E-TYPE");
    assert.equal(code(() => ewma({ value: "price", rows: 2, halflife: "1m" } as never)), "E-TYPE");
  } finally {
    db.exec(`DROP TABLE IF EXISTS packs_ts.ts791_px`);
  }
});
