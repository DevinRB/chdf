// P2: build.* constructors and `ts` time-series helpers in `chdf` (§3.2, §5.6, §14; #237, decision 0097).

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  build,
  canonicalize,
  ChdfError,
  expr,
  loadPlan,
  param,
  parseSource,
  planHash,
  t,
  tableRef,
  toSource,
  ts,
  type ColType,
  type Frame,
  type TDecimal,
  type TFloat,
  type TInt,
  type TStr,
  type TTime,
} from "../src/index.ts";
import { ohlcv, rollingStats, returns, zscore, vwap, lagFeatures } from "../src/packs/ts.ts";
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
  assert.deepEqual(Object.keys(ts).sort(), ["lagFeatures", "ohlcv", "returns", "rollingStats", "vwap", "zscore"]);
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
  ];
  for (const fn of frameFns) {
    for (const bad of badFrames) {
      assert.equal(code(() => fn(bad)), "E-TYPE");
    }
  }

  // ts.returns validates kind ("simple" | "diff")
  assert.equal(code(() => ts.returns<TickSchema, "price">({ value: "price", kind: "log" as never })), "E-TYPE");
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

