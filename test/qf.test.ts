// Tests for `@chdf/chdf/packs/qf` (§3.2, §5.6; #49, decision 0113).
// Runs against embedded ClickHouse by default, and against live ClickHouse servers when
// `CHDF_ENGINE_URL` is set (26.8 baseline and latest).

import assert from "node:assert/strict";
import { before, test } from "node:test";
import { Engine } from "../dogfood/engine.ts";
import { ChdfError, canonicalize, connect, fn, law, lit, loadPlan, planHash, rollup, t, tableRef, toLocal, ts, type LocalFrame, type Table } from "../src/index.ts";
import { fromRows } from "../src/io.ts";
import {
  bondMetrics,
  bondPrice,
  bondYtm,
  brinsonAttribution,
  bsGreeks,
  bsPrice,
  cagr,
  calmar,
  carryRolldown,
  cdsBasis,
  cleanVol,
  creditTriangle,
  curveButterfly,
  cvar,
  diff,
  drawdown,
  dts,
  eventVol,
  executionVsMid,
  forwardRate,
  forwardVol,
  grad,
  impliedDailyMove,
  impliedVol,
  informationRatio,
  kellyFraction,
  kurtosis,
  maxDrawdownDuration,
  mertonCredit,
  mertonInvert,
  normCdf,
  normPdf,
  normalizedSkew,
  optionPnlDecomp,
  parkinsonVol,
  periodReturns,
  portfolioExposure,
  portfolioReturns,
  qf,
  realizedVol,
  rollingBeta,
  rollingSharpe,
  rollingSortino,
  sharpe,
  skewness,
  solveRoot,
  sortino,
  straddleApprox,
  stressGrid,
  varHistorical,
  volDrag,
  volRegime,
  volTargetWeights,
  vrp,
  weightedVega,
  withBsGreeks,
  yieldButterfly,
  zSpread,
} from "../src/packs/qf.ts";

const DB = "qf_pack_test";
let db: Engine;

function num(v: string | null | undefined, label = ""): number {
  const n = Number(v);
  assert.ok(v !== null && v !== undefined && Number.isFinite(n), `${label}: expected finite number, got ${String(v)}`);
  return n;
}

function closeTo(actual: string | null | undefined, expected: number, tol = 1e-9, label = ""): void {
  const n = num(actual, label);
  const err = Math.abs(n - expected);
  const limit = tol * Math.max(1, Math.abs(expected));
  assert.ok(err <= limit, `${label}: expected ${expected} ± ${limit}, got ${n} (|err| = ${err})`);
}

function boolVal(v: string | null | undefined): boolean {
  return v === "true" || v === "1";
}

before(() => {
  db = new Engine();
  db.create(DB);

  db.exec(`CREATE TABLE ${DB}.scalars (id UInt8, x Float64, y Float64) ENGINE = Memory`);
  db.exec(`INSERT INTO ${DB}.scalars VALUES (1, 1.25, 2.5), (2, 0.7, 1.8), (3, 2.0, 0.5)`);

  db.exec(`CREATE TABLE ${DB}.options (
    id UInt8,
    kind String,
    spot Float64,
    strike Float64,
    rate Float64,
    dividend Float64,
    vol Float64,
    time Float64
  ) ENGINE = Memory`);
  db.exec(`INSERT INTO ${DB}.options VALUES
    (1, 'call', 100.0, 100.0, 0.05, 0.00, 0.20, 1.00),
    (2, 'put',  100.0, 100.0, 0.05, 0.00, 0.20, 1.00),
    (3, 'call', 110.0,  95.0, 0.04, 0.02, 0.35, 0.50),
    (4, 'put',   92.0, 105.0, 0.03, 0.01, 0.45, 0.75),
    (5, 'call', 100.0, 120.0, 0.05, 0.00, 0.12, 0.25),
    (6, 'put',  100.0,  85.0, 0.02, 0.03, 0.60, 2.00)`);

  db.exec(`CREATE TABLE ${DB}.trades (
    sym String,
    ts DateTime64(3, 'UTC'),
    side String,
    px Float64
  ) ENGINE = Memory`);
  db.exec(`INSERT INTO ${DB}.trades VALUES
    ('AAPL', '2026-10-05 14:30:01.000', 'BUY',  100.15),
    ('AAPL', '2026-10-05 14:30:03.000', 'SELL',  99.90),
    ('MSFT', '2026-10-05 14:30:02.000', 'BUY',  200.10)`);

  db.exec(`CREATE TABLE ${DB}.quotes (
    sym String,
    ts DateTime64(3, 'UTC'),
    bid Float64,
    ask Float64
  ) ENGINE = Memory`);
  db.exec(`INSERT INTO ${DB}.quotes VALUES
    ('AAPL', '2026-10-05 14:30:00.500',  99.90, 100.10),
    ('AAPL', '2026-10-05 14:30:02.500', 100.00, 100.20),
    ('MSFT', '2026-10-05 14:30:01.000', 199.80, 200.20)`);

  db.exec(`CREATE TABLE ${DB}.nav (
    sym String,
    ts DateTime64(3, 'UTC'),
    nav Float64
  ) ENGINE = Memory`);
  db.exec(`INSERT INTO ${DB}.nav VALUES
    ('A', '2026-10-01 00:00:00.000', 100.0),
    ('A', '2026-10-02 00:00:00.000', 110.0),
    ('A', '2026-10-03 00:00:00.000',  99.0),
    ('A', '2026-10-04 00:00:00.000', 120.0),
    ('A', '2026-10-05 00:00:00.000', 114.0)`);

  db.exec(`CREATE TABLE ${DB}.returns (
    sym String,
    day UInt8,
    ret Float64
  ) ENGINE = Memory`);
  db.exec(`INSERT INTO ${DB}.returns VALUES
    ('A', 1,  0.01),
    ('A', 2,  0.03),
    ('A', 3, -0.01),
    ('A', 4,  0.02),
    ('B', 1, -0.02),
    ('B', 2,  0.01),
    ('B', 3,  0.00),
    ('B', 4,  0.01)`);

  db.exec(`CREATE TABLE ${DB}.regime_bars (
    sym String,
    day UInt16,
    close Float64
  ) ENGINE = Memory`);
  const regimeRows: string[] = [];
  // TREND: 26 bars (day 0..25), constant +1% log return each day
  let pxTrend = 100.0;
  regimeRows.push(`('TREND', 0, ${pxTrend})`);
  for (let d = 1; d <= 25; d++) {
    pxTrend *= Math.exp(0.01);
    regimeRows.push(`('TREND', ${d}, ${pxTrend})`);
  }
  // CHOP: 26 bars, alternating +1% / -1% log return each day
  let pxChop = 100.0;
  regimeRows.push(`('CHOP', 0, ${pxChop})`);
  for (let d = 1; d <= 25; d++) {
    pxChop *= Math.exp(d % 2 === 1 ? 0.01 : -0.01);
    regimeRows.push(`('CHOP', ${d}, ${pxChop})`);
  }
  // SPIKE (jump-dominated series): 19 days of 0.60% log return + 1 jump day of 3.6277% log return
  let pxSpike = 100.0;
  regimeRows.push(`('SPIKE', 0, ${pxSpike})`);
  for (let d = 1; d <= 20; d++) {
    const r = d === 10 ? 0.036277 : 0.006;
    pxSpike *= Math.exp(r);
    regimeRows.push(`('SPIKE', ${d}, ${pxSpike})`);
  }
  db.exec(`INSERT INTO ${DB}.regime_bars VALUES ${regimeRows.join(", ")}`);

  db.exec(`CREATE TABLE ${DB}.ohlc_bars (
    sym String,
    day UInt8,
    high Float64,
    low Float64
  ) ENGINE = Memory`);
  db.exec(`INSERT INTO ${DB}.ohlc_bars VALUES
    ('SPY', 1, 102.0,  99.0),
    ('SPY', 2, 103.5, 100.5),
    ('SPY', 3, 101.0,  98.0),
    ('SPY', 4, 104.0, 100.0),
    ('SPY', 5, 105.0, 102.0)`);

  db.exec(`CREATE TABLE ${DB}.bonds (
    id UInt8,
    coupon Float64,
    yld Float64,
    maturity Float64,
    face Float64,
    freq Float64,
    zero_rate Float64
  ) ENGINE = Memory`);
  db.exec(`INSERT INTO ${DB}.bonds VALUES
    (1, 0.05,  0.05,  10.0,  100.0, 2.0,  0.035),
    (2, 0.03,  0.06,   5.0,  100.0, 2.0,  0.040),
    (3, 0.08,  0.04,   7.0, 1000.0, 1.0,  0.030),
    (4, 0.00,  0.05,  10.0,  100.0, 2.0,  0.045),
    (5, 0.05,  0.00,   5.0,  100.0, 2.0,  0.000),
    (6, 0.02, -0.005,  3.0,  100.0, 2.0, -0.010)`);

  db.exec(`CREATE TABLE ${DB}.panel_prices (
    asset String,
    day UInt16,
    close Float64,
    budget Float64
  ) ENGINE = Memory`);
  // LOW_VOL alternates +/-1% simple returns; HIGH_VOL alternates +/-3% simple returns (exact 3:1 vol ratio).
  const panelRows: string[] = [];
  let pLow = 100.0;
  let pHigh = 100.0;
  panelRows.push(`('LOW_VOL', 0, ${pLow}, 1.0)`, `('HIGH_VOL', 0, ${pHigh}, 3.0)`);
  for (let d = 1; d <= 5; d++) {
    const sign = d % 2 === 1 ? 1 : -1;
    pLow *= 1 + sign * 0.01;
    pHigh *= 1 + sign * 0.03;
    panelRows.push(`('LOW_VOL', ${d}, ${pLow}, 1.0)`, `('HIGH_VOL', ${d}, ${pHigh}, 3.0)`);
  }
  db.exec(`INSERT INTO ${DB}.panel_prices VALUES ${panelRows.join(", ")}`);

  db.exec(`CREATE TABLE ${DB}.factor_returns (
    sym String,
    day UInt16,
    ret Float64,
    mkt Float64,
    dd Float64
  ) ENGINE = Memory`);
  db.exec(`INSERT INTO ${DB}.factor_returns VALUES
    ('A', 1,  0.016,  0.010,  0.00),
    ('A', 2, -0.029, -0.020, -0.04),
    ('A', 3,  0.046,  0.030, -0.01),
    ('A', 4, -0.014, -0.010, -0.05),
    ('A', 5,  0.031,  0.020, -0.02),
    ('B', 1,  0.010,  0.005,  0.00),
    ('B', 2,  0.020,  0.010,  0.00),
    ('B', 3,  0.015,  0.010,  0.00),
    ('B', 4,  0.025,  0.015,  0.00),
    ('B', 5,  0.030,  0.020,  0.00)`);
});

const scalars = tableRef(DB, "scalars", {
  id: t.UInt8,
  x: t.Float64,
  y: t.Float64,
});

const options = tableRef(DB, "options", {
  id: t.UInt8,
  kind: t.String,
  spot: t.Float64,
  strike: t.Float64,
  rate: t.Float64,
  dividend: t.Float64,
  vol: t.Float64,
  time: t.Float64,
});

const trades = tableRef(DB, "trades", {
  sym: t.String,
  ts: t.DateTime64(3, "UTC"),
  side: t.String,
  px: t.Float64,
});

const quotes = tableRef(DB, "quotes", {
  sym: t.String,
  ts: t.DateTime64(3, "UTC"),
  bid: t.Float64,
  ask: t.Float64,
});

const nav = tableRef(DB, "nav", {
  sym: t.String,
  ts: t.DateTime64(3, "UTC"),
  nav: t.Float64,
});

const returnsTbl = tableRef(DB, "returns", {
  sym: t.String,
  day: t.UInt8,
  ret: t.Float64,
});

const regimeBars = tableRef(DB, "regime_bars", {
  sym: t.String,
  day: t.UInt16,
  close: t.Float64,
});

const ohlcBars = tableRef(DB, "ohlc_bars", {
  sym: t.String,
  day: t.UInt8,
  high: t.Float64,
  low: t.Float64,
});

const bondsTbl = tableRef(DB, "bonds", {
  id: t.UInt8,
  coupon: t.Float64,
  yld: t.Float64,
  maturity: t.Float64,
  face: t.Float64,
  freq: t.Float64,
  zero_rate: t.Float64,
});

const panelPrices = tableRef(DB, "panel_prices", {
  asset: t.String,
  day: t.UInt16,
  close: t.Float64,
  budget: t.Float64,
});

const factorReturns = tableRef(DB, "factor_returns", {
  sym: t.String,
  day: t.UInt16,
  ret: t.Float64,
  mkt: t.Float64,
  dd: t.Float64,
});

test("§5.6 [fixture]: qf.diff and qf.grad match exact derivatives on ClickHouse with constant folding", () => {
  const frame = scalars
    .assign((r) => {
      const poly = r.x.pow(3).mul(3).sub(r.x.pow(2).mul(2)).add(r.x.mul(5)).sub(7);
      const quot = r.x.mul(r.y).div(r.x.add(r.y));
      const smooth = fn["exp"]!(r.x.mul(0.5))
        .as(t.Float64)
        .add(fn["log"]!(r.x).as(t.Float64))
        .add(fn["sqrt"]!(r.x).as(t.Float64))
        .add(fn["sin"]!(r.x).as(t.Float64))
        .add(fn["cos"]!(r.x).as(t.Float64));
      const g = grad(r.x.pow(r.y), ["x", "y"] as const);
      return {
        d_poly: diff(poly, "x"),
        d_quot_x: diff(quot, r.x),
        d_smooth: diff(smooth, "x"),
        d_pow_x: g.x,
        d_pow_y: g.y,
        d_const: diff(lit(42, t.Float64), "x"),
        d_other: diff(r.y, "x"),
      };
    })
    .sortBy("id");

  const rows = db.run(frame);
  assert.equal(rows.length, 3);
  for (const row of rows) {
    const x = num(row.x, "x");
    const y = num(row.y, "y");
    closeTo(row.d_poly, 9 * x * x - 4 * x + 5, 1e-10, "d_poly");
    closeTo(row.d_quot_x, (y * y) / ((x + y) * (x + y)), 1e-10, "d_quot_x");
    closeTo(
      row.d_smooth,
      0.5 * Math.exp(0.5 * x) + 1 / x + 1 / (2 * Math.sqrt(x)) + Math.cos(x) - Math.sin(x),
      1e-8,
      "d_smooth",
    );
    closeTo(row.d_pow_x, y * x ** (y - 1), 1e-8, "d_pow_x");
    closeTo(row.d_pow_y, x ** y * Math.log(x), 1e-8, "d_pow_y");
    assert.equal(num(row.d_const), 0);
    assert.equal(num(row.d_other), 0);
  }

  // Unsupported function raises E-TYPE
  assert.throws(
    () => scalars.assign((r) => ({ bad: diff(fn["floor"]!(r.x).as(t.Float64), "x") })),
    /E-TYPE|derivative rule/,
  );
  assert.equal(qf.diff, diff);
  assert.equal(qf.grad, grad);
});

test("§5.6 [fixture]: normPdf, normCdf, bsPrice, and bsGreeks satisfy put-call parity and match symbolic diff() to <1e-8", () => {
  const frame = options
    .assign((r) => {
      const opts = {
        spot: r.spot,
        strike: r.strike,
        rate: r.rate,
        dividend: r.dividend,
        vol: r.vol,
        time: r.time,
        kind: r.kind,
      };
      const g = bsGreeks(opts);
      const px = bsPrice(opts);
      const callPx = bsPrice({ ...opts, kind: "call" });
      const putPx = bsPrice({ ...opts, kind: "put" });
      return {
        px,
        call_px: callPx,
        put_px: putPx,
        delta: g.delta,
        gamma: g.gamma,
        vega: g.vega,
        theta: g.theta,
        rho: g.rho,
        vanna: g.vanna,
        volga: g.volga,
        charm: g.charm,
        speed: g.speed,
        sym_delta: diff(px, "spot"),
        sym_gamma: diff(g.delta, "spot"),
        sym_vega: diff(px, "vol"),
        sym_theta: diff(px, "time").neg(),
        sym_rho: diff(px, "rate"),
        sym_vanna_dv: diff(g.delta, "vol"),
        sym_vanna_ds: diff(g.vega, "spot"),
        sym_volga: diff(g.vega, "vol"),
        sym_charm: diff(g.delta, "time").neg(),
        sym_speed: diff(g.gamma, "spot"),
        pdf0: normPdf(0),
        cdf0: normCdf(0),
      };
    })
    .sortBy("id");

  const rows = db.run(frame);
  assert.equal(rows.length, 6);
  // Standard reference value: ATM call S=100, K=100, r=0.05, q=0, sigma=0.2, T=1 -> ~10.450583572185565
  closeTo(rows[0]!.px, 10.450583572185565, 1e-8, "ATM call price");
  closeTo(rows[0]!.pdf0, 1 / Math.sqrt(2 * Math.PI), 1e-10, "normPdf(0)");
  closeTo(rows[0]!.cdf0, 0.5, 1e-10, "normCdf(0)");

  for (const row of rows) {
    const spot = num(row.spot);
    const strike = num(row.strike);
    const rate = num(row.rate);
    const dividend = num(row.dividend);
    const time = num(row.time);
    const parity = spot * Math.exp(-dividend * time) - strike * Math.exp(-rate * time);
    closeTo(String(num(row.call_px) - num(row.put_px)), parity, 1e-8, `id=${row.id} put-call parity`);
    closeTo(row.sym_delta, num(row.delta), 1e-7, `id=${row.id} delta vs diff`);
    closeTo(row.sym_gamma, num(row.gamma), 1e-7, `id=${row.id} gamma vs diff`);
    closeTo(row.sym_vega, num(row.vega), 1e-7, `id=${row.id} vega vs diff`);
    closeTo(row.sym_theta, num(row.theta), 1e-7, `id=${row.id} theta vs diff`);
    closeTo(row.sym_rho, num(row.rho), 1e-7, `id=${row.id} rho vs diff`);
    closeTo(row.sym_vanna_dv, num(row.vanna), 1e-7, `id=${row.id} vanna vs d(delta)/d(vol)`);
    closeTo(row.sym_vanna_ds, num(row.vanna), 1e-7, `id=${row.id} vanna vs d(vega)/d(spot)`);
    closeTo(row.sym_volga, num(row.volga), 1e-7, `id=${row.id} volga vs d(vega)/d(vol)`);
    closeTo(row.sym_charm, num(row.charm), 1e-7, `id=${row.id} charm vs -d(delta)/d(time)`);
    closeTo(row.sym_speed, num(row.speed), 1e-7, `id=${row.id} speed vs d(gamma)/d(spot)`);
  }
});

test("L13 [fixture]: solveRoot (§5.6) auto-differentiates with linear O(N) AST and impliedVol round-trips Black-Scholes", () => {
  // 1. Auto-differentiated cube root: solve x^3 = y
  const cubeRoot = scalars
    .pipe(
      solveRoot({
        as: "cbrt",
        f: (_r, x) => x.pow(3),
        target: (r) => r.y,
        initial: 1.0,
        min: 1e-6,
        max: 100.0,
        iterations: 10,
        tolerance: 1e-10,
      }),
    )
    .sortBy("id");

  const cbrtRows = db.run(cubeRoot);
  for (const row of cbrtRows) {
    const y = num(row.y);
    closeTo(row.cbrt, Math.cbrt(y), 1e-10, `cbrt(${y})`);
    assert.ok(Math.abs(num(row.cbrt_residual)) <= 1e-10);
    assert.equal(boolVal(row.cbrt_converged), true);
  }

  // 2. Non-convergent clamped root reports converged = false & honest residual
  const impossible = scalars
    .pipe(
      solveRoot({
        f: (_r, x) => x.mul(x).add(10),
        initial: 1.0,
        min: 0.0,
        max: 5.0,
        iterations: 4,
        tolerance: 1e-8,
      }),
    )
    .sortBy("id");

  const impRows = db.run(impossible);
  assert.equal(impRows.length, 3);
  for (const row of impRows) {
    assert.equal(boolVal(row.converged), false);
    assert.ok(num(row.residual) >= 10 - 1e-9);
  }

  // 3. Linear AST growth check (L13): doubling iterations must not blow up SQL size exponentially
  const sql4 = scalars.pipe(solveRoot({ f: (r, x) => x.pow(3).sub(r.y), initial: 1, iterations: 4 })).sql().sql;
  const sql8 = scalars.pipe(solveRoot({ f: (r, x) => x.pow(3).sub(r.y), initial: 1, iterations: 8 })).sql().sql;
  assert.ok(sql8.length < sql4.length * 2.5, `expected linear SQL growth: len(4)=${sql4.length}, len(8)=${sql8.length}`);

  // 4. Black-Scholes impliedVol round-trip across calls, puts, dividends, and moneyness
  const ivFrame = options
    .assign((r) => ({
      mkt_px: bsPrice({
        spot: r.spot,
        strike: r.strike,
        rate: r.rate,
        dividend: r.dividend,
        vol: r.vol,
        time: r.time,
        kind: r.kind,
      }),
    }))
    .pipe(
      impliedVol({
        price: "mkt_px",
        spot: "spot",
        strike: "strike",
        rate: "rate",
        dividend: "dividend",
        time: "time",
        kind: "kind",
        iterations: 12,
        tolerance: 1e-9,
      }),
    )
    .sortBy("id");

  const ivRows = db.run(ivFrame);
  assert.equal(ivRows.length, 6);
  for (const row of ivRows) {
    closeTo(row.iv, num(row.vol), 1e-8, `id=${row.id} impliedVol round-trip`);
    assert.ok(Math.abs(num(row.iv_residual)) <= 1e-9, `id=${row.id} residual=${row.iv_residual}`);
    assert.equal(boolVal(row.iv_converged), true, `id=${row.id} converged`);
  }
});

test("L11, S1 [fixture]: executionVsMid, drawdown, realizedVol, and sharpe match exact values and preserve causality", () => {
  // 1. executionVsMid (causal backward ASOF join + signed slippage)
  const tradesUnique = trades.expect(law.unique("sym", "ts"), { assume: true });
  const quotesUnique = quotes.expect(law.unique("sym", "ts"), { assume: true });
  const execFrame = executionVsMid(tradesUnique, quotesUnique, {
    on: "sym",
    time: ["ts", "ts"],
    side: "side",
    price: "px",
    bid: "bid",
    ask: "ask",
    tieBreak: "unique",
  }).sortBy("sym", "ts");

  assert.equal(execFrame.checkCausal().ok, true, "executionVsMid must be causal");
  const execRows = db.run(execFrame);
  assert.equal(execRows.length, 3);
  // AAPL BUY 100.15 vs quote (99.90, 100.10) -> mid 100.00, spread 0.20, slippage +0.15 (+15 bps)
  closeTo(execRows[0]!.mid, 100.0, 1e-9, "AAPL buy mid");
  closeTo(execRows[0]!.spread, 0.2, 1e-9, "AAPL buy spread");
  closeTo(execRows[0]!.slippage, 0.15, 1e-9, "AAPL buy slippage");
  closeTo(execRows[0]!.slippage_bps, 15.0, 1e-9, "AAPL buy slippage_bps");
  // AAPL SELL 99.90 vs quote (100.00, 100.20) -> mid 100.10, signed slippage = -(99.90 - 100.10) = +0.20 (unfavorable)
  closeTo(execRows[1]!.mid, 100.1, 1e-9, "AAPL sell mid");
  closeTo(execRows[1]!.slippage, 0.2, 1e-9, "AAPL sell slippage");
  closeTo(execRows[1]!.slippage_bps, (0.2 / 100.1) * 10_000, 1e-8, "AAPL sell slippage_bps");
  // MSFT BUY 200.10 vs quote (199.80, 200.20) -> mid 200.00, slippage +0.10 (+5 bps)
  closeTo(execRows[2]!.mid, 200.0, 1e-9, "MSFT buy mid");
  closeTo(execRows[2]!.slippage, 0.1, 1e-9, "MSFT buy slippage");
  closeTo(execRows[2]!.slippage_bps, 5.0, 1e-9, "MSFT buy slippage_bps");

  // 2. drawdown (causal running peak & drawdown)
  const navUnique = nav.expect(law.unique("sym", "ts"), { assume: true });
  const ddFrame = navUnique.pipe(drawdown({ value: "nav", on: "ts", by: "sym", prefix: "eq_" })).sortBy("ts");
  assert.equal(ddFrame.checkCausal().ok, true, "drawdown must be causal");
  const ddRows = db.run(ddFrame);
  assert.equal(ddRows.length, 5);
  closeTo(ddRows[0]!.eq_peak, 100);
  closeTo(ddRows[0]!.eq_drawdown, 0);
  closeTo(ddRows[2]!.eq_peak, 110);
  closeTo(ddRows[2]!.eq_drawdown, -11);
  closeTo(ddRows[2]!.eq_drawdown_pct, -0.1, 1e-10);
  closeTo(ddRows[4]!.eq_peak, 120);
  closeTo(ddRows[4]!.eq_drawdown, -6);
  closeTo(ddRows[4]!.eq_drawdown_pct, -0.05, 1e-10);

  // 3a. realizedVol (default log-return: 100% pure core IR via .ln(), zero opaque nodes -> checkCausal().ok === true!)
  const rvFrame = navUnique.pipe(realizedVol({ price: "nav", on: "ts", by: "sym", rows: 4, minPeriods: 2 })).sortBy("ts");
  const rvCert = rvFrame.checkCausal();
  assert.equal(rvCert.ok, true, `realizedVol(log) must be fully certified causal: ${JSON.stringify(rvCert)}`);
  assert.equal(rvCert.opaque.length, 0, "realizedVol(log) must have zero opaque nodes");
  assert.equal(rvFrame.expect(law.causal()).ledger().laws.find((l) => l.law.kind === "causal")!.verdict, "proved");
  const rvRows = db.run(rvFrame);
  assert.equal(rvRows.length, 5);
  assert.equal(rvRows[0]!.realized_vol, null, "row 0 has 0 returns -> NULL");
  assert.equal(rvRows[1]!.realized_vol, null, "row 1 has only 1 return (< minPeriods=2) -> NULL");
  const prices = [100, 110, 99, 120, 114];
  const logRets = prices.slice(1).map((p, i) => Math.log(p / prices[i]!));
  const simpleRets = prices.slice(1).map((p, i) => (p - prices[i]!) / prices[i]!);
  const sampleStd = (xs: number[]) => {
    const m = xs.reduce((a, b) => a + b, 0) / xs.length;
    return Math.sqrt(xs.reduce((a, b) => a + (b - m) ** 2, 0) / (xs.length - 1));
  };
  closeTo(rvRows[2]!.realized_vol, sampleStd(logRets.slice(0, 2)) * Math.sqrt(252), 1e-8, "realizedVol(log) row 2");
  closeTo(rvRows[4]!.realized_vol, sampleStd(logRets.slice(0, 4)) * Math.sqrt(252), 1e-8, "realizedVol(log) row 4");

  // 3b. realizedVol(method: "simple"): 100% pure arithmetic, zero opaque nodes -> checkCausal().ok === true
  const rvSimpleFrame = navUnique
    .pipe(realizedVol({ price: "nav", on: "ts", by: "sym", rows: 4, minPeriods: 2, method: "simple" }))
    .sortBy("ts");
  assert.equal(rvSimpleFrame.checkCausal().ok, true, "realizedVol(simple) must be fully certified causal");
  const rvSimpleRows = db.run(rvSimpleFrame);
  closeTo(rvSimpleRows[4]!.realized_vol, sampleStd(simpleRets.slice(0, 4)) * Math.sqrt(252), 1e-10, "realizedVol(simple) row 4");

  // 4. sharpe aggregate reduction
  const srFrame = returnsTbl
    .groupBy("sym")
    .agg((r) => ({ sr: sharpe({ returns: r.ret, riskFree: 0.001, annualize: 252 }) }))
    .sortBy("sym");
  const srRows = db.run(srFrame);
  assert.equal(srRows.length, 2);
  const aRets = [0.01, 0.03, -0.01, 0.02];
  const aMean = aRets.reduce((a, b) => a + b, 0) / aRets.length;
  const expectedA = ((aMean - 0.001) / sampleStd(aRets)) * Math.sqrt(252);
  closeTo(srRows[0]!.sr, expectedA, 1e-10, "sharpe(A)");
  assert.equal(srRows[1]!.sym, "B");
  assert.ok(num(srRows[1]!.sr) < 0, "sharpe(B) negative when mean 0 < rf 0.001");
});

test("L1, L10, L11 [fixture]: packs/qf expands strictly to pure core IR and round-trips through loadPlan({ mode: 'safe' }) with empty allowFunctions (decision 0127)", () => {
  const navUnique = nav.expect(law.unique("sym", "ts"), { assume: true });
  const ddPlan = navUnique.pipe(drawdown({ value: "nav", on: "ts", by: "sym" })).toIR();
  assert.equal(planHash(loadPlan(canonicalize(ddPlan), { mode: "safe" })), planHash(ddPlan));

  const rvPlan = navUnique.pipe(realizedVol({ price: "nav", on: "ts", by: "sym", rows: 4, minPeriods: 2 })).toIR();
  assert.equal(planHash(loadPlan(canonicalize(rvPlan), { mode: "safe" })), planHash(rvPlan));

  const greeksFrame = options.assign((r) => {
    const g = bsGreeks({ spot: r.spot, strike: r.strike, rate: r.rate, vol: r.vol, time: r.time, kind: r.kind });
    return { px: g.price, delta: g.delta, gamma: g.gamma, vega: g.vega, theta: g.theta, rho: g.rho };
  });
  assert.equal(greeksFrame.checkCausal().ok, true, "bsGreeks must pass checkCausal() with zero opaque nodes");
  assert.equal(greeksFrame.checkCausal().opaque.length, 0);
  assert.equal(greeksFrame.expect(law.causal()).ledger().laws[0]!.verdict, "proved");
  const greeksPlan = greeksFrame.toIR();
  assert.equal(planHash(loadPlan(canonicalize(greeksPlan), { mode: "safe" })), planHash(greeksPlan));

  const ivPlan = options
    .assign((r) => ({
      mkt: bsPrice({ spot: r.spot, strike: r.strike, rate: r.rate, vol: r.vol, time: r.time, kind: r.kind }),
    }))
    .pipe(impliedVol({ price: "mkt", spot: "spot", strike: "strike", rate: "rate", time: "time", kind: "kind", iterations: 4 }))
    .toIR();
  assert.equal(planHash(loadPlan(canonicalize(ivPlan), { mode: "safe" })), planHash(ivPlan));

  const zPlan = bondsTbl
    .assign((r) => ({
      px: bondPrice({ couponRate: r.coupon, yield: r.yld, maturity: r.maturity, face: r.face, frequency: r.freq }),
    }))
    .pipe(zSpread({ price: "px", cashFlows: [{ time: 1, cashFlow: 5, zeroRate: "zero_rate" }, { time: 2, cashFlow: 105, zeroRate: "zero_rate" }], compounding: "continuous", iterations: 4 }))
    .toIR();
  assert.equal(planHash(loadPlan(canonicalize(zPlan), { mode: "safe" })), planHash(zPlan));
});

test("§5.6 [fixture]: forwardVol, eventVol, cleanVol, and weightedVega match term-structure & event-variance math", () => {
  const frame = scalars
    .filter((r) => r.id.eq(1))
    .assign(() => {
      // Forward vol: 20d @ 40%, 30d @ 42% -> 10d fwd vol = sqrt((0.42^2*30 - 0.40^2*20)/10) = 45.7383865%
      const fwdBtc = forwardVol({ nearVol: 0.4, nearTime: 20 / 365, farVol: 0.42, farTime: 30 / 365 });
      const fwdZero = forwardVol({ nearVol: 0.5, nearTime: 0.25, farVol: 0.25, farTime: 1.0 });
      const fwdInv = forwardVol({ nearVol: 0.5, nearTime: 20 / 365, farVol: 0.3, farTime: 30 / 365 });

      // Earnings event extraction: 40d @ 36%, base 24%, 1 event day
      const ev252 = eventVol({ termVol: 0.36, baseVol: 0.24, termDays: 40, eventDays: 1, annualize: 252 });
      const ev256 = eventVol({ termVol: 0.36, baseVol: 0.24, termDays: 40, eventDays: 1, annualize: 256 });
      const cleanFromStraddle = cleanVol({
        termVol: 0.36,
        eventMovePct: ev252.eventStraddlePct,
        termDays: 40,
        eventDays: 1,
        annualize: 252,
      });
      const cleanFromStd = cleanVol({
        termVol: 0.36,
        eventMovePct: ev252.eventMoveStd,
        termDays: 40,
        eventDays: 1,
        annualize: 252,
        moveIsStd: true,
      });
      const cleanImpossible = cleanVol({ termVol: 0.2, eventMovePct: 0.3, termDays: 10, eventDays: 1, annualize: 252 });

      // Weighted vega normalized to 30d fulcrum
      const wv30 = weightedVega({ vega: 10, time: 30 / 365, fulcrumDays: 30, annualize: 365 });
      const wv120 = weightedVega({ vega: 10, time: 120 / 365, fulcrumDays: 30, annualize: 365 });
      const wvZero = weightedVega({ vega: 10, time: 0 });

      return {
        fwd_btc: fwdBtc,
        fwd_zero: fwdZero,
        fwd_inv: fwdInv,
        ev_vol: ev252.eventVol,
        ev_std_252: ev252.eventMoveStd,
        ev_straddle_252: ev252.eventStraddlePct,
        ev_share: ev252.eventVarShare,
        ev_std_256: ev256.eventMoveStd,
        clean_straddle: cleanFromStraddle,
        clean_std: cleanFromStd,
        clean_imp: cleanImpossible,
        wv30,
        wv120,
        wv_zero: wvZero,
      };
    });

  const rows = db.run(frame);
  assert.equal(rows.length, 1);
  const row = rows[0]!;
  closeTo(row.fwd_btc, Math.sqrt((0.42 * 0.42 * 30 - 0.4 * 0.4 * 20) / 10), 1e-10, "BTC forward vol");
  closeTo(row.fwd_zero, 0, 1e-10, "zero forward variance");
  assert.equal(row.fwd_inv, null, "calendar arb returns NULL");

  const expectedEvVol = Math.sqrt(40 * 0.36 * 0.36 - 39 * 0.24 * 0.24);
  closeTo(row.ev_vol, expectedEvVol, 1e-10, "NVDA eventVol (~171.4%)");
  closeTo(row.ev_std_252, expectedEvVol / Math.sqrt(252), 1e-10, "NVDA eventMoveStd (252)");
  closeTo(row.ev_straddle_252, (expectedEvVol / Math.sqrt(252)) * Math.sqrt(2 / Math.PI), 1e-10, "NVDA eventStraddlePct (~8.6%)");
  closeTo(row.ev_share, (expectedEvVol * expectedEvVol) / (40 * 0.36 * 0.36), 1e-10, "NVDA eventVarShare (~56.7%)");
  closeTo(row.ev_std_256, expectedEvVol / 16, 1e-10, "NVDA eventMoveStd Rule-of-16 (~10.71%)");
  closeTo(row.clean_straddle, 0.24, 1e-10, "cleanVol round-trip from straddle move");
  closeTo(row.clean_std, 0.24, 1e-10, "cleanVol round-trip from 1-SD move");
  assert.equal(row.clean_imp, null, "impossible event move returns NULL");

  closeTo(row.wv30, 10, 1e-10, "weightedVega at 30d fulcrum");
  closeTo(row.wv120, 5, 1e-10, "weightedVega at 120d = 0.5x");
  assert.equal(row.wv_zero, null, "weightedVega at T=0 returns NULL");
});

test("§5.6 [fixture]: straddleApprox, impliedDailyMove, normalizedSkew, vrp, optionPnlDecomp, volDrag, and kellyFraction match exact formulas", () => {
  const frame = scalars
    .filter((r) => r.id.eq(1))
    .assign(() => {
      // ATM straddle approximation vs exact BS call+put at r=q=0
      const strApprox = straddleApprox({ spot: 100, vol: 0.2, time: 1 });
      const strExact = bsPrice({ spot: 100, strike: 100, rate: 0, vol: 0.2, time: 1, kind: "call" }).add(
        bsPrice({ spot: 100, strike: 100, rate: 0, vol: 0.2, time: 1, kind: "put" }),
      );
      const dm = impliedDailyMove({ vol: 0.16, annualize: 256 });
      const sk = normalizedSkew({ wingVol: 0.26, atmVol: 0.2, spot: 100, strike: 90, time: 0.25 });
      const v = vrp({ impliedVol: 0.25, realizedVol: 0.2 });

      // Rule-of-16 daily breakeven: 1% move at 16% IV (dt = 1/256) => variancePnl = 0
      const pnlBe = optionPnlDecomp({
        spot: 100,
        dSpot: 1,
        vol: 0.16,
        dVol: 0.01,
        dt: 1 / 256,
        delta: 0.5,
        gamma: 0.04,
        vega: 20,
        theta: -12,
        vanna: 0.1,
        volga: 5,
        actualPnl: 0.72,
      });
      const pnlScaled = optionPnlDecomp({
        spot: 100,
        dSpot: 2,
        vol: 0.16,
        dVol: 0,
        dt: 1 / 256,
        delta: 0,
        gamma: 0.05,
        vega: 10,
        theta: -5,
        contracts: 10,
        multiplier: 100,
      });

      const vd = volDrag({ meanReturn: 0.1, vol: 0.14 });
      const kFull = kellyFraction({ expectedReturn: 0.12, riskFree: 0.04, vol: 0.2 });
      const kHalf = kellyFraction({ expectedReturn: 0.12, riskFree: 0.04, vol: 0.2, fraction: 0.5 });
      const kCapped = kellyFraction({ expectedReturn: 0.12, riskFree: 0.04, vol: 0.2, maxLeverage: 1.5 });

      return {
        str_approx: strApprox,
        str_exact: strExact,
        dm_std: dm.dailyStd,
        dm_straddle: dm.dailyStraddlePct,
        sk_norm: sk.normalizedSkew,
        sk_spread: sk.volSpread,
        sk_moneyness: sk.stdMoneyness!,
        vrp_spread: v.volSpread,
        vrp_ratio: v.volRatio,
        vrp_var: v.varSpread,
        pnl_delta: pnlBe.deltaPnl,
        pnl_gamma: pnlBe.gammaPnl,
        pnl_theta: pnlBe.thetaPnl,
        pnl_vega: pnlBe.vegaPnl,
        pnl_rv: pnlBe.realizedVolPnl,
        pnl_var: pnlBe.variancePnl,
        pnl_vanna: pnlBe.vannaPnl!,
        pnl_volga: pnlBe.volgaPnl!,
        pnl_vol: pnlBe.volPnl,
        pnl_total: pnlBe.totalPnl,
        pnl_unexp: pnlBe.unexplainedPnl!,
        pnl_scaled_var: pnlScaled.variancePnl,
        vd_drag: vd.drag,
        vd_geo: vd.geometricReturn,
        k_full: kFull.fullKelly,
        k_full_g: kFull.expectedGrowth,
        k_half_f: kHalf.fraction,
        k_half_g: kHalf.expectedGrowth,
        k_cap_f: kCapped.fraction,
      };
    });

  const rows = db.run(frame);
  assert.equal(rows.length, 1);
  const row = rows[0]!;

  closeTo(row.str_approx, Math.sqrt(2 / Math.PI) * 20, 1e-10, "straddleApprox");
  assert.ok(Math.abs(num(row.str_approx) - num(row.str_exact)) / num(row.str_exact) < 0.005, "straddleApprox within 0.5% of exact BS");
  closeTo(row.dm_std, 0.01, 1e-10, "Rule-of-16 dailyStd");
  closeTo(row.dm_straddle, 0.01 * Math.sqrt(2 / Math.PI), 1e-10, "Rule-of-16 dailyStraddlePct");
  closeTo(row.sk_norm, 0.3, 1e-10, "normalizedSkew");
  closeTo(row.sk_spread, 0.06, 1e-10, "volSpread");
  closeTo(row.sk_moneyness, Math.log(0.9) / (0.2 * 0.5), 1e-8, "stdMoneyness");
  closeTo(row.vrp_spread, 0.05, 1e-10, "vrp volSpread");
  closeTo(row.vrp_ratio, 1.25, 1e-10, "vrp volRatio");
  closeTo(row.vrp_var, 0.0225, 1e-10, "vrp varSpread");

  closeTo(row.pnl_delta, 0.5, 1e-10, "deltaPnl");
  closeTo(row.pnl_gamma, 0.02, 1e-10, "gammaPnl");
  closeTo(row.pnl_theta, -12 / 256, 1e-10, "thetaPnl");
  closeTo(row.pnl_vega, 0.2, 1e-10, "vegaPnl");
  closeTo(row.pnl_rv, 0.02 - 12 / 256, 1e-10, "realizedVolPnl");
  closeTo(row.pnl_var, 0, 1e-10, "variancePnl = 0 at exact 1% Rule-of-16 breakeven");
  closeTo(row.pnl_vanna, 0.001, 1e-10, "vannaPnl");
  closeTo(row.pnl_volga, 0.00025, 1e-10, "volgaPnl");
  const expectedTotal = 0.5 + 0.02 - 12 / 256 + 0.2 + 0.001 + 0.00025;
  closeTo(row.pnl_vol, expectedTotal - 0.5, 1e-10, "volPnl");
  closeTo(row.pnl_total, expectedTotal, 1e-10, "totalPnl");
  closeTo(row.pnl_unexp, 0.72 - expectedTotal, 1e-10, "unexplainedPnl");
  // Scaled: 0.5 * 0.05 * (4 - 1) * 10 * 100 = 75
  closeTo(row.pnl_scaled_var, 75, 1e-10, "scaled variancePnl");

  closeTo(row.vd_drag, 0.0098, 1e-10, "volDrag (14% vol -> 0.98%)");
  closeTo(row.vd_geo, 0.0902, 1e-10, "geometricReturn");
  closeTo(row.k_full, 2.0, 1e-10, "fullKelly");
  closeTo(row.k_full_g, 0.12, 1e-10, "fullKelly expectedGrowth");
  closeTo(row.k_half_f, 1.0, 1e-10, "half-Kelly fraction");
  closeTo(row.k_half_g, 0.1, 1e-10, "half-Kelly captures 75% of excess growth");
  closeTo(row.k_cap_f, 1.5, 1e-10, "capped Kelly leverage");

  // Partial stdMoneyness arguments throw E-TYPE
  assert.throws(
    () => normalizedSkew({ wingVol: 0.25, atmVol: 0.2, spot: 100 }),
    /E-TYPE|all three/,
  );
  assert.equal(qf.forwardVol, forwardVol);
  assert.equal(qf.eventVol, eventVol);
  assert.equal(qf.cleanVol, cleanVol);
  assert.equal(qf.weightedVega, weightedVega);
  assert.equal(qf.straddleApprox, straddleApprox);
  assert.equal(qf.impliedDailyMove, impliedDailyMove);
  assert.equal(qf.normalizedSkew, normalizedSkew);
  assert.equal(qf.vrp, vrp);
  assert.equal(qf.optionPnlDecomp, optionPnlDecomp);
  assert.equal(qf.volDrag, volDrag);
  assert.equal(qf.kellyFraction, kellyFraction);
});

test("L11, S1 [fixture]: volRegime, parkinsonVol, and realizedVol(zeroMean) match TR/VR/VCR & Parkinson math causally", () => {
  const rbUnique = regimeBars.expect(law.unique("sym", "day"), { assume: true });
  // 1. volRegime (step = 5, rows = 20)
  const regimeFrame = rbUnique
    .pipe(volRegime({ price: "close", by: "sym", orderBy: "day", rows: 20, step: 5, minPeriods: 20, annualize: 252 }))
    .pipe(realizedVol({ price: "close", by: "sym", orderBy: "day", rows: 20, minPeriods: 20, annualize: 252, zeroMean: true, as: "rv_zm" }))
    .filter((r) => r.sym!.eq("TREND").and(r.day!.eq(25)).or(r.sym!.eq("SPIKE").and(r.day!.eq(20))))
    .sortBy("sym", "day");

  const regimeCert = regimeFrame.checkCausal();
  assert.equal(regimeCert.ok, true, `volRegime + realizedVol(zeroMean) must be fully certified causal: ${JSON.stringify(regimeCert)}`);
  assert.equal(regimeCert.opaque.length, 0, "volRegime must have zero opaque nodes");
  assert.equal(regimeFrame.expect(law.causal()).ledger().laws.find((l) => l.law.kind === "causal")!.verdict, "proved");
  const rRows = db.run(regimeFrame);
  assert.equal(rRows.length, 2);
  // SPIKE (jump-dominated series): 19d @ 0.60% + 1d @ 3.6277% => VCR = 0.036277^2 / (19*0.006^2 + 0.036277^2) = 65.8%
  const spikeRow = rRows[0]!;
  assert.equal(spikeRow.sym, "SPIKE");
  const expectedSpikeVcr = (0.036277 * 0.036277) / (19 * 0.006 * 0.006 + 0.036277 * 0.036277);
  closeTo(spikeRow.vcr, expectedSpikeVcr, 1e-7, "SPIKE jump-dominated VCR (~65.8%)");
  closeTo(spikeRow.rv_daily, num(spikeRow.rv_zm), 1e-8, "volRegime rv_daily matches realizedVol(zeroMean)");

  // TREND: constant +1%/day => rv_daily = 0.01*sqrt(252), TR = sqrt(5), VR = 5, VCR = 1/20 = 0.05
  const trendRow = rRows[1]!;
  assert.equal(trendRow.sym, "TREND");
  closeTo(trendRow.rv_daily, 0.01 * Math.sqrt(252), 1e-8, "TREND rv_daily");
  closeTo(trendRow.trend_ratio, Math.sqrt(5), 1e-8, "TREND TR = sqrt(5)");
  closeTo(trendRow.variance_ratio, 5, 1e-7, "TREND VR = 5");
  closeTo(trendRow.vcr, 0.05, 1e-8, "TREND uniform VCR = 5%");

  // 2. CHOP (step = 2): alternating +1% / -1% => 2-day return = 0 => TR = 0, VR = 0
  const chopFrame = rbUnique
    .filter((r) => r.sym.eq("CHOP"))
    .pipe(volRegime({ price: "close", by: "sym", orderBy: "day", rows: 20, step: 2, minPeriods: 20, annualize: 252, prefix: "m_" }))
    .filter((r) => r.day!.eq(25));
  const chopRows = db.run(chopFrame);
  assert.equal(chopRows.length, 1);
  closeTo(chopRows[0]!.m_trend_ratio, 0, 1e-8, "CHOP TR = 0");
  closeTo(chopRows[0]!.m_variance_ratio, 0, 1e-8, "CHOP VR = 0");

  // 3. parkinsonVol: causal high-low range estimator
  const ohlcUnique = ohlcBars.expect(law.unique("sym", "day"), { assume: true });
  const pkFrame = ohlcUnique
    .pipe(parkinsonVol({ high: "high", low: "low", by: "sym", orderBy: "day", rows: 5, minPeriods: 5, annualize: 252 }))
    .sortBy("day");
  const pkCert = pkFrame.checkCausal();
  assert.equal(pkCert.ok, true, `parkinsonVol must be fully certified causal: ${JSON.stringify(pkCert)}`);
  assert.equal(pkCert.opaque.length, 0, "parkinsonVol must have zero opaque nodes");
  assert.equal(pkFrame.expect(law.causal()).ledger().laws.find((l) => l.law.kind === "causal")!.verdict, "proved");
  const pkRows = db.run(pkFrame);
  assert.equal(pkRows.length, 5);
  assert.equal(pkRows[0]!.parkinson_vol, null, "before minPeriods -> NULL");
  const hlPairs: [number, number][] = [
    [102.0, 99.0],
    [103.5, 100.5],
    [101.0, 98.0],
    [104.0, 100.0],
    [105.0, 102.0],
  ];
  const meanHlSq = hlPairs.reduce((acc, [h, l]) => acc + Math.log(h / l) ** 2, 0) / hlPairs.length;
  const expectedPk = Math.sqrt((252 / (4 * Math.LN2)) * meanHlSq);
  closeTo(pkRows[4]!.parkinson_vol, expectedPk, 1e-8, "parkinsonVol row 5");
  assert.equal(qf.volRegime, volRegime);
  assert.equal(qf.parkinsonVol, parkinsonVol);
});

test("§5.6 [fixture]: bondPrice, bondMetrics, forwardRate, curveButterfly, and carryRolldown match closed-form math and qf.diff() to <1e-8", () => {
  const frame = bondsTbl
    .assign((r) => {
      const opts = {
        couponRate: r.coupon,
        yield: r.yld,
        maturity: r.maturity,
        face: r.face,
        frequency: r.freq,
      };
      const px = bondPrice(opts);
      const bm = bondMetrics(opts);
      const dP = diff(px, "yld");
      const d2P = diff(dP, "yld");
      return {
        px,
        bm_px: bm.price,
        mac_dur: bm.macaulayDuration,
        mod_dur: bm.modifiedDuration,
        dv01: bm.dv01,
        conv: bm.convexity,
        sym_mod_dur: dP.neg().div(px),
        sym_dv01: dP.neg().mul(1e-4),
        sym_conv: d2P.div(px),
      };
    })
    .sortBy("id");

  const rows = db.run(frame);
  assert.equal(rows.length, 6);

  // Exact JS reference for bond price/metrics by explicit period cash-flow sum
  for (const row of rows) {
    const id = Number(row.id);
    const c = num(row.coupon);
    const y = num(row.yld);
    const T = num(row.maturity);
    const F = num(row.face);
    const m = num(row.freq);
    const N = Math.round(m * T);
    const r = y / m;
    const C = (c * F) / m;
    let refP = 0;
    let refDP = 0;
    let refD2P = 0;
    for (let k = 1; k <= N; k++) {
      const cf = k === N ? C + F : C;
      const v = 1 + r;
      refP += cf * v ** -k;
      refDP += -(k / m) * cf * v ** -(k + 1);
      refD2P += ((k * (k + 1)) / (m * m)) * cf * v ** -(k + 2);
    }
    const refModDur = -refDP / refP;
    const refMacDur = refModDur * (1 + r);
    const refDv01 = -refDP * 1e-4;
    const refConv = refD2P / refP;

    closeTo(row.px, refP, 1e-10, `bond ${id} price`);
    closeTo(row.bm_px, refP, 1e-10, `bond ${id} bm.price`);
    closeTo(row.mod_dur, refModDur, 1e-10, `bond ${id} modifiedDuration`);
    closeTo(row.mac_dur, refMacDur, 1e-10, `bond ${id} macaulayDuration`);
    closeTo(row.dv01, refDv01, 1e-10, `bond ${id} dv01`);
    closeTo(row.conv, refConv, 1e-9, `bond ${id} convexity`);

    // On all non-zero-yield rows, verify analytical bondMetrics matches symbolic qf.diff() to <1e-8
    if (Math.abs(y) >= 1e-10) {
      closeTo(row.sym_mod_dur, refModDur, 1e-8, `bond ${id} modDur vs qf.diff`);
      closeTo(row.sym_dv01, refDv01, 1e-8, `bond ${id} dv01 vs qf.diff`);
      closeTo(row.sym_conv, refConv, 1e-8, `bond ${id} convexity vs qf.diff`);
    }
  }
  // Row 5 (y = 0, c = 5%, T = 5, F = 100): smooth limit P(0) = 125, ModDur = MacDur = 4.55, Convexity = 24.2
  closeTo(rows[4]!.px, 125.0, 1e-12, "zero-yield limit price");
  closeTo(rows[4]!.mod_dur, 4.55, 1e-10, "zero-yield limit modDur");
  closeTo(rows[4]!.mac_dur, 4.55, 1e-10, "zero-yield limit macDur");
  closeTo(rows[4]!.dv01, 0.056875, 1e-10, "zero-yield limit dv01");
  closeTo(rows[4]!.conv, 24.2, 1e-10, "zero-yield limit convexity");

  // Curve, carry/rolldown, and invalid-input NULL guards
  const curveFrame = scalars
    .filter((r) => r.id.eq(1))
    .assign(() => {
      const badMat = bondPrice({ couponRate: 0.05, yield: 0.04, maturity: 0 });
      const badYld = bondPrice({ couponRate: 0.05, yield: -2.0, maturity: 5, frequency: 2 });
      const fwdCont = forwardRate({ nearRate: 0.04, farRate: 0.05, nearTime: 2, farTime: 5 });
      const fwdAnn = forwardRate({ nearRate: 0.04, farRate: 0.05, nearTime: 2, farTime: 5, compounding: "annual" });
      const fwdBad = forwardRate({ nearRate: 0.04, farRate: 0.05, nearTime: 5, farTime: 5 });
      const flyEq = curveButterfly({ short: 0.042, belly: 0.045, long: 0.047 });
      const flyW = curveButterfly({ short: 0.042, belly: 0.045, long: 0.047, shortWeight: 0.8, longWeight: 1.2 });
      const cr = carryRolldown({ yield: 0.048, financingRate: 0.040, modifiedDuration: 6.5, rolledYield: 0.045, dt: 0.5 });
      return {
        bad_mat: badMat,
        bad_yld: badYld,
        fwd_cont: fwdCont,
        fwd_ann: fwdAnn,
        fwd_bad: fwdBad,
        slope: flyEq.slope,
        fly_eq: flyEq.butterfly,
        fly_w: flyW.butterfly,
        carry: cr.carry,
        rolldown: cr.rolldown,
        total: cr.total,
      };
    });
  const cRow = db.run(curveFrame)[0]!;
  assert.equal(cRow.bad_mat, null, "maturity <= 0 -> NULL");
  assert.equal(cRow.bad_yld, null, "1 + y/m <= 0 -> NULL");
  closeTo(cRow.fwd_cont, (0.05 * 5 - 0.04 * 2) / 3, 1e-12, "continuous forwardRate");
  closeTo(cRow.fwd_ann, (1.05 ** 5 / 1.04 ** 2) ** (1 / 3) - 1, 1e-10, "annual forwardRate");
  assert.equal(cRow.fwd_bad, null, "farTime <= nearTime -> NULL");
  closeTo(cRow.slope, 0.005, 1e-12, "curve slope");
  closeTo(cRow.fly_eq, 2 * 0.045 - (0.042 + 0.047), 1e-12, "equal-weight butterfly");
  closeTo(cRow.fly_w, 2 * 0.045 - (0.8 * 0.042 + 1.2 * 0.047), 1e-12, "weighted butterfly");
  closeTo(cRow.carry, 0.004, 1e-12, "carry");
  closeTo(cRow.rolldown, 6.5 * 0.003, 1e-12, "rolldown");
  closeTo(cRow.total, 0.004 + 6.5 * 0.003, 1e-12, "carry + rolldown total");

  assert.equal(qf.bondPrice, bondPrice);
  assert.equal(qf.bondMetrics, bondMetrics);
  assert.equal(qf.forwardRate, forwardRate);
  assert.equal(qf.curveButterfly, curveButterfly);
  assert.equal(qf.carryRolldown, carryRolldown);
});

test("L13 [fixture]: bondYtm and zSpread round-trip bond and cash-flow schedule prices to <1e-9 with linear O(N) AST", () => {
  // 1. bondYtm and fixed-coupon zSpread round-trip across all 6 bonds
  const ytmFrame = bondsTbl
    .assign((r) => ({
      mkt_px: bondPrice({
        couponRate: r.coupon,
        yield: r.yld,
        maturity: r.maturity,
        face: r.face,
        frequency: r.freq,
      }),
    }))
    .pipe(
      bondYtm({
        price: "mkt_px",
        couponRate: "coupon",
        maturity: "maturity",
        face: "face",
        frequency: "freq",
        iterations: 8,
        tolerance: 1e-10,
      }),
    )
    .pipe(
      zSpread({
        price: "mkt_px",
        couponRate: "coupon",
        maturity: "maturity",
        face: "face",
        frequency: "freq",
        zeroRate: "zero_rate",
        iterations: 8,
        tolerance: 1e-10,
      }),
    )
    .sortBy("id");

  const rows = db.run(ytmFrame);
  assert.equal(rows.length, 6);
  for (const row of rows) {
    const id = row.id;
    const expectedYld = num(row.yld);
    const expectedZ = expectedYld - num(row.zero_rate);
    closeTo(row.ytm, expectedYld, 1e-9, `bond ${id} ytm round-trip`);
    assert.ok(Math.abs(num(row.ytm_residual)) <= 1e-9, `bond ${id} ytm_residual=${row.ytm_residual}`);
    assert.equal(boolVal(row.ytm_converged), true, `bond ${id} ytm_converged`);

    closeTo(row.z_spread, expectedZ, 1e-9, `bond ${id} z_spread round-trip`);
    assert.ok(Math.abs(num(row.z_spread_residual)) <= 1e-9, `bond ${id} z_spread_residual=${row.z_spread_residual}`);
    assert.equal(boolVal(row.z_spread_converged), true, `bond ${id} z_spread_converged`);
  }

  // 2. zSpread explicit cash-flow schedule (both continuous and periodic compounding)
  const trueZ = 0.0175;
  const cfSchedule = [
    { time: 0.5, cashFlow: 3.0, zeroRate: 0.030 },
    { time: 1.0, cashFlow: 3.0, zeroRate: 0.034 },
    { time: 1.5, cashFlow: 3.0, zeroRate: 0.038 },
    { time: 2.0, cashFlow: 103.0, zeroRate: 0.042 },
  ] as const;
  const contPx = cfSchedule.reduce((acc, cf) => acc + cf.cashFlow * Math.exp(-(cf.zeroRate + trueZ) * cf.time), 0);
  const perPx = cfSchedule.reduce((acc, cf) => acc + cf.cashFlow * (1 + (cf.zeroRate + trueZ) / 2) ** (-2 * cf.time), 0);

  const schedFrame = scalars
    .filter((r) => r.id.eq(1))
    .assign(() => ({
      cont_px: lit(contPx, t.Float64),
      per_px: lit(perPx, t.Float64),
    }))
    .pipe(
      zSpread({
        as: "z_cont",
        price: "cont_px",
        cashFlows: cfSchedule,
        compounding: "continuous",
        iterations: 8,
        tolerance: 1e-10,
      }),
    )
    .pipe(
      zSpread({
        as: "z_per",
        price: "per_px",
        cashFlows: cfSchedule,
        compounding: "periodic",
        frequency: 2,
        iterations: 8,
        tolerance: 1e-10,
      }),
    );

  const sRow = db.run(schedFrame)[0]!;
  closeTo(sRow.z_cont, trueZ, 1e-9, "zSpread continuous schedule");
  assert.equal(boolVal(sRow.z_cont_converged), true);
  assert.ok(Math.abs(num(sRow.z_cont_residual)) <= 1e-9);
  closeTo(sRow.z_per, trueZ, 1e-9, "zSpread periodic schedule");
  assert.equal(boolVal(sRow.z_per_converged), true);
  assert.ok(Math.abs(num(sRow.z_per_residual)) <= 1e-9);

  // 3. Linear O(N) SQL growth (L13)
  const ytmSql4 = bondsTbl.pipe(bondYtm({ price: 98, couponRate: "coupon", maturity: "maturity", iterations: 4 })).sql().sql;
  const ytmSql8 = bondsTbl.pipe(bondYtm({ price: 98, couponRate: "coupon", maturity: "maturity", iterations: 8 })).sql().sql;
  assert.ok(ytmSql8.length < ytmSql4.length * 2.5, `bondYtm SQL should grow linearly: len(4)=${ytmSql4.length}, len(8)=${ytmSql8.length}`);

  const zSql4 = scalars.pipe(zSpread({ price: contPx, cashFlows: cfSchedule, iterations: 4 })).sql().sql;
  const zSql8 = scalars.pipe(zSpread({ price: contPx, cashFlows: cfSchedule, iterations: 8 })).sql().sql;
  assert.ok(zSql8.length < zSql4.length * 2.5, `zSpread SQL should grow linearly: len(4)=${zSql4.length}, len(8)=${zSql8.length}`);

  assert.equal(qf.bondYtm, bondYtm);
  assert.equal(qf.zSpread, zSpread);
});

test("§5.6 [fixture]: creditTriangle, cdsBasis, dts, and mertonCredit match credit risk identities on ClickHouse", () => {
  const frame = scalars
    .filter((r) => r.id.eq(1))
    .assign(() => {
      const ct = creditTriangle({ spread: 0.015, recovery: 0.4, horizon: 5 });
      const ctBadRec = creditTriangle({ spread: 0.015, recovery: 1.0, horizon: 5 });
      const ctBadSpr = creditTriangle({ spread: -0.01, recovery: 0.4, horizon: 1 });
      const basis = cdsBasis({ cdsSpread: 0.014, bondSpread: 0.0165 });
      const dtsVal = dts({ spreadDuration: 5.5, spread: 0.018 });
      const merton = mertonCredit({
        assetValue: 150,
        debt: 100,
        rate: 0.04,
        assetVol: 0.25,
        time: 2,
        drift: 0.08,
      });
      const mertonBad = mertonCredit({
        assetValue: 150,
        debt: 100,
        rate: 0.04,
        assetVol: 0,
        time: 2,
      });
      return {
        lgd: ct.lgd,
        hazard: ct.hazardRate,
        surv: ct.survivalProb,
        dp: ct.defaultProb,
        bad_rec: ctBadRec.hazardRate,
        bad_spr: ctBadSpr.defaultProb,
        basis,
        dts: dtsVal,
        eq: merton.equityValue,
        debt: merton.debtValue,
        d1: merton.d1,
        d2: merton.d2,
        dd: merton.distanceToDefault,
        rn_pd: merton.riskNeutralPd,
        phys_pd: merton.physicalPd,
        imp_spread: merton.impliedSpread,
        neg_d2_cdf: normCdf(merton.d2.neg()),
        neg_dd_cdf: normCdf(merton.distanceToDefault.neg()),
        merton_bad: mertonBad.equityValue,
      };
    });

  const row = db.run(frame)[0]!;
  closeTo(row.lgd, 0.6, 1e-12, "creditTriangle lgd");
  closeTo(row.hazard, 0.025, 1e-12, "creditTriangle hazardRate");
  closeTo(row.surv, Math.exp(-0.025 * 5), 1e-10, "creditTriangle survivalProb");
  closeTo(row.dp, 1 - Math.exp(-0.025 * 5), 1e-10, "creditTriangle defaultProb");
  assert.equal(row.bad_rec, null, "recovery >= 1 -> NULL");
  assert.equal(row.bad_spr, null, "spread < 0 -> NULL");
  closeTo(row.basis, -0.0025, 1e-12, "cdsBasis");
  closeTo(row.dts, 5.5 * 0.018, 1e-12, "dts");

  // Merton (1974) identities:
  // equity + debt = assetValue (150), riskNeutralPd = N(-d2), physicalPd = N(-DD), impliedSpread = -ln(debt/D)/T - r
  const V = 150;
  const D = 100;
  const r = 0.04;
  const sigma = 0.25;
  const T = 2;
  const mu = 0.08;
  const expD1 = (Math.log(V / D) + (r + 0.5 * sigma * sigma) * T) / (sigma * Math.sqrt(T));
  const expD2 = expD1 - sigma * Math.sqrt(T);
  const expDD = (Math.log(V / D) + (mu - 0.5 * sigma * sigma) * T) / (sigma * Math.sqrt(T));

  closeTo(row.d1, expD1, 1e-8, "merton d1");
  closeTo(row.d2, expD2, 1e-8, "merton d2");
  closeTo(row.dd, expDD, 1e-8, "merton distanceToDefault");
  closeTo(String(num(row.eq) + num(row.debt)), V, 1e-10, "merton equity + debt = assetValue");
  closeTo(row.rn_pd, num(row.neg_d2_cdf), 1e-10, "merton riskNeutralPd = N(-d2)");
  closeTo(row.phys_pd, num(row.neg_dd_cdf), 1e-10, "merton physicalPd = N(-DD)");
  assert.ok(num(row.phys_pd) < num(row.rn_pd), "positive drift > r lowers physical PD below risk-neutral PD");
  const expectedSpread = -Math.log(num(row.debt) / D) / T - r;
  closeTo(row.imp_spread, expectedSpread, 1e-8, "merton impliedSpread");
  assert.ok(num(row.imp_spread) > 0, "risky debt has positive implied credit spread");
  assert.equal(row.merton_bad, null, "merton assetVol <= 0 -> NULL");

  assert.equal(qf.creditTriangle, creditTriangle);
  assert.equal(qf.cdsBasis, cdsBasis);
  assert.equal(qf.dts, dts);
  assert.equal(qf.mertonCredit, mertonCredit);
});

test("L11, S1 [fixture]: volTargetWeights, rollingBeta, sortino, calmar, and informationRatio match exact values and preserve causality", () => {
  // 1. volTargetWeights: uniform & budgeted, simple (pure causal ok=true) and targetVol + maxLeverage
  const panelUnique = panelPrices.expect(law.unique("asset", "day"), { assume: true });
  const vtFrame = panelUnique
    .pipe(
      volTargetWeights({
        price: "close",
        by: "asset",
        orderBy: "day",
        rows: 4,
        minPeriods: 4,
        annualize: 252,
        method: "simple",
        zeroMean: true,
        targetVol: 0.15,
      }),
    )
    .sortBy("day", "asset");

  const vtCert = vtFrame.checkCausal();
  assert.equal(vtCert.violations.length, 0, `volTargetWeights must have zero causal violations: ${JSON.stringify(vtCert.violations)}`);
  assert.equal(vtCert.ok, true, "volTargetWeights(method: simple) must be fully certified causal with zero opaque nodes");
  assert.equal(vtFrame.expect(law.causal()).ledger().laws.find((l) => l.law.kind === "causal")!.verdict, "proved");
  assert.equal(
    vtFrame.advise().some((a) => a.code === "A-CTE-RESCAN"),
    false,
    "volTargetWeights must use single-scan over() with zero A-CTE-RESCAN advisories",
  );

  // Default method ("log"): also 100% pure core IR, causal, zero opaque, zero A-CTE-RESCAN!
  const vtLogFrame = panelUnique
    .pipe(volTargetWeights({ price: "close", by: "asset", orderBy: "day", rows: 4, minPeriods: 4, targetVol: 0.15 }))
    .sortBy("day", "asset");
  const vtLogCert = vtLogFrame.checkCausal();
  assert.equal(vtLogCert.ok, true, `volTargetWeights(default log) must be causal: ${JSON.stringify(vtLogCert)}`);
  assert.equal(vtLogCert.opaque.length, 0);
  assert.equal(vtLogFrame.expect(law.causal()).ledger().laws.find((l) => l.law.kind === "causal")!.verdict, "proved");
  assert.equal(vtLogFrame.advise().some((a) => a.code === "A-CTE-RESCAN"), false);

  // ts.ohlcv() -> qf.volTargetWeights(): left-labelled resampled bars compose causally with single-scan .over()!
  const ohlcvToVt = trades
    .withRoles({ eventTime: "ts" })
    .expect(law.unique("sym", "ts"), { assume: true })
    .pipe(ts.ohlcv({ on: "ts", every: "1m", by: ["sym"], price: "px", orderBy: "ts", tz: "UTC" }))
    .pipe(volTargetWeights({ price: "close", by: "sym", orderBy: "ts", rows: 3, minPeriods: 2 }))
    .sortBy("ts", "sym");
  const ohlcvVtCert = ohlcvToVt.checkCausal();
  assert.equal(ohlcvVtCert.ok, true, `ts.ohlcv() -> volTargetWeights() must be causal: ${JSON.stringify(ohlcvVtCert)}`);
  assert.equal(ohlcvVtCert.opaque.length, 0);
  assert.equal(ohlcvToVt.expect(law.causal()).ledger().laws.find((l) => l.law.kind === "causal")!.verdict, "proved");
  assert.equal(ohlcvToVt.advise().some((a) => a.code === "A-CTE-RESCAN"), false);
  assert.ok(db.run(ohlcvToVt).length > 0);

  const vtRows = db.run(vtFrame);
  // Day 4 and day 5 have 4 full returns (LOW_VOL = 0.01*sqrt(252), HIGH_VOL = 0.03*sqrt(252))
  const day4Rows = vtRows.filter((r) => Number(r.day) === 4);
  assert.equal(day4Rows.length, 2);
  const highRow = day4Rows.find((r) => r.asset === "HIGH_VOL")!;
  const lowRow = day4Rows.find((r) => r.asset === "LOW_VOL")!;
  const vLow = 0.01 * Math.sqrt(252);
  const vHigh = 0.03 * Math.sqrt(252);
  closeTo(lowRow.vol, vLow, 1e-10, "LOW_VOL realized vol");
  closeTo(highRow.vol, vHigh, 1e-10, "HIGH_VOL realized vol");
  // Inverse-vol weights: LOW_VOL gets 3/4 = 0.75, HIGH_VOL gets 1/4 = 0.25
  closeTo(lowRow.weight, 0.75, 1e-10, "LOW_VOL weight = 0.75");
  closeTo(highRow.weight, 0.25, 1e-10, "HIGH_VOL weight = 0.25");
  closeTo(String(num(lowRow.weight) + num(highRow.weight)), 1.0, 1e-10, "weights sum to 1");
  // Diagonal portfolio vol: sqrt((0.75*vLow)^2 + (0.25*vHigh)^2) = sqrt(2) * 0.75 * vLow
  const expectedPortVol = Math.sqrt((0.75 * vLow) ** 2 + (0.25 * vHigh) ** 2);
  closeTo(lowRow.port_vol, expectedPortVol, 1e-10, "port_vol");
  closeTo(lowRow.leverage, 0.15 / expectedPortVol, 1e-10, "uncapped leverage");
  const scaledPortVol = Math.sqrt((num(lowRow.scaled_weight) * vLow) ** 2 + (num(highRow.scaled_weight) * vHigh) ** 2);
  closeTo(String(scaledPortVol), 0.15, 1e-10, "scaled weights hit exact targetVol");

  // With budget column (LOW_VOL budget=1, HIGH_VOL budget=3) => equal raw weights 1/vLow = 3/vHigh => 0.5 / 0.5, plus maxLeverage cap
  const vtBudgetFrame = panelUnique
    .pipe(
      volTargetWeights({
        price: "close",
        by: "asset",
        orderBy: "day",
        rows: 4,
        minPeriods: 4,
        annualize: 252,
        method: "simple",
        zeroMean: true,
        budget: "budget",
        targetVol: 0.50,
        maxLeverage: 1.5,
        prefix: "rp_",
      }),
    )
    .filter((r) => r.day!.eq(5))
    .sortBy("asset");
  assert.equal(vtBudgetFrame.checkCausal().ok, true, "budgeted volTargetWeights must be fully certified causal");
  const vtBudgetRows = db.run(vtBudgetFrame);
  assert.equal(vtBudgetRows.length, 2);
  closeTo(vtBudgetRows[0]!.rp_weight, 0.5, 1e-10, "budgeted HIGH_VOL weight = 0.5");
  closeTo(vtBudgetRows[1]!.rp_weight, 0.5, 1e-10, "budgeted LOW_VOL weight = 0.5");
  closeTo(vtBudgetRows[0]!.rp_leverage, 1.5, 1e-10, "maxLeverage caps leverage at 1.5");
  closeTo(vtBudgetRows[0]!.rp_scaled_weight, 0.75, 1e-10, "capped scaled_weight = 0.75");

  // 2. rollingBeta: pure causal OLS over trailing rows
  const frUnique = factorReturns.expect(law.unique("sym", "day"), { assume: true });
  const rbFrame = frUnique
    .pipe(rollingBeta({ assetReturn: "ret", factorReturn: "mkt", by: "sym", orderBy: "day", rows: 5, minPeriods: 3, prefix: "ols_" }))
    .sortBy("sym", "day");
  const rbCert = rbFrame.checkCausal();
  assert.equal(rbCert.violations.length, 0, "rollingBeta must have zero causal violations");
  assert.equal(rbCert.ok, true, "rollingBeta must be 100% pure core IR with zero opaque nodes");

  const rbRows = db.run(rbFrame);
  const aRows = rbRows.filter((r) => r.sym === "A");
  assert.equal(aRows[0]!.ols_beta, null, "day 1 < minPeriods=3 -> NULL");
  assert.equal(aRows[1]!.ols_beta, null, "day 2 < minPeriods=3 -> NULL");
  // Asset A has exact ret = 0.001 + 1.5 * mkt across all 5 days!
  for (const idx of [2, 3, 4]) {
    closeTo(aRows[idx]!.ols_beta, 1.5, 1e-10, `A day ${idx + 1} beta = 1.5`);
    closeTo(aRows[idx]!.ols_alpha, 0.001, 1e-10, `A day ${idx + 1} alpha = 0.001`);
    closeTo(aRows[idx]!.ols_residual, 0.001, 1e-10, `A day ${idx + 1} residual = ret - beta*mkt = 0.001`);
  }

  // 3. sortino, calmar, informationRatio aggregates
  const ratioFrame = factorReturns
    .groupBy("sym")
    .agg((r) => ({
      sr_sortino: sortino({ returns: r.ret, riskFree: 0.001, mar: 0.0, annualize: 252 }),
      sr_calmar: calmar({ returns: r.ret, drawdown: r.dd, annualize: 252 }),
      sr_calmar_arith: calmar({ returns: r.ret, drawdown: r.dd, annualize: 252, method: "arithmetic" }),
      sr_ir: informationRatio({ returns: r.ret, benchmark: r.mkt, annualize: 252 }),
    }))
    .sortBy("sym");
  const ratioRows = db.run(ratioFrame);
  assert.equal(ratioRows.length, 2);

  // Exact JS reference for Asset A
  const aRets = [0.016, -0.029, 0.046, -0.014, 0.031];
  const aMkt = [0.010, -0.020, 0.030, -0.010, 0.020];
  const aMean = aRets.reduce((s, x) => s + x, 0) / aRets.length;
  const aCagr = Math.exp((aRets.reduce((s, x) => s + Math.log(1 + x), 0) / aRets.length) * 252) - 1;
  const aDownDev = Math.sqrt(aRets.reduce((s, x) => s + Math.min(0, x) ** 2, 0) / aRets.length);
  const expectedSortinoA = ((aMean - 0.001) / aDownDev) * Math.sqrt(252);
  const expectedCalmarA = aCagr / 0.05;
  const expectedCalmarArithA = (aMean * 252) / 0.05;
  const activeA = aRets.map((r, i) => r - aMkt[i]!);
  const actMeanA = activeA.reduce((s, x) => s + x, 0) / activeA.length;
  const actStdA = Math.sqrt(activeA.reduce((s, x) => s + (x - actMeanA) ** 2, 0) / (activeA.length - 1));
  const expectedIrA = (actMeanA / actStdA) * Math.sqrt(252);

  closeTo(ratioRows[0]!.sr_sortino, expectedSortinoA, 1e-10, "sortino(A)");
  closeTo(ratioRows[0]!.sr_calmar, expectedCalmarA, 1e-6, "calmar(A, cagr default)");
  closeTo(ratioRows[0]!.sr_calmar_arith, expectedCalmarArithA, 1e-10, "calmar(A, arithmetic)");
  closeTo(ratioRows[0]!.sr_ir, expectedIrA, 1e-10, "informationRatio(A)");

  // Asset B has strictly positive returns and zero drawdowns -> sortino = NULL, calmar = NULL, IR finite > 0
  assert.equal(ratioRows[1]!.sym, "B");
  assert.equal(ratioRows[1]!.sr_sortino, null, "sortino returns NULL when downside deviation is 0");
  assert.equal(ratioRows[1]!.sr_calmar, null, "calmar returns NULL when min(drawdown) >= 0");
  assert.equal(ratioRows[1]!.sr_calmar_arith, null, "calmar (arithmetic) returns NULL when min(drawdown) >= 0");
  assert.ok(num(ratioRows[1]!.sr_ir) > 0, "informationRatio(B) positive");

  assert.equal(qf.volTargetWeights, volTargetWeights);
  assert.equal(qf.rollingBeta, rollingBeta);
  assert.equal(qf.sortino, sortino);
  assert.equal(qf.calmar, calmar);
  assert.equal(qf.informationRatio, informationRatio);
});

test("L1, L10, L11 [fixture]: Phase 1 fixed-income, credit, risk-parity, and qf.diff() over core math built-ins round-trip in safe mode with empty allowFunctions (decision 0127)", () => {
  const ytmPlan = bondsTbl
    .assign((r) => ({
      px: bondPrice({ couponRate: r.coupon, yield: r.yld, maturity: r.maturity, face: r.face, frequency: r.freq }),
    }))
    .pipe(bondYtm({ price: "px", couponRate: "coupon", maturity: "maturity", face: "face", frequency: "freq", iterations: 4 }))
    .toIR();
  const ytmLoaded = loadPlan(canonicalize(ytmPlan), { mode: "safe" });
  assert.equal(planHash(ytmLoaded), planHash(ytmPlan));

  const mertonFrame = scalars.assign((r) => ({
    pd: mertonCredit({ assetValue: r.x.mul(100), debt: 80, rate: 0.04, assetVol: 0.25, time: 1 }).riskNeutralPd,
  }));
  assert.equal(mertonFrame.checkCausal().ok, true);
  assert.equal(mertonFrame.checkCausal().opaque.length, 0);
  const mertonPlan = mertonFrame.toIR();
  const mertonLoaded = loadPlan(canonicalize(mertonPlan), { mode: "safe" });
  assert.equal(planHash(mertonLoaded), planHash(mertonPlan));

  const panelUnique = panelPrices.expect(law.unique("asset", "day"), { assume: true });
  const vtPlan = panelUnique
    .pipe(volTargetWeights({ price: "close", by: "asset", orderBy: "day", rows: 4, minPeriods: 2, targetVol: 0.12 }))
    .toIR();
  const vtLoaded = loadPlan(canonicalize(vtPlan), { mode: "safe" });
  assert.equal(planHash(vtLoaded), planHash(vtPlan));

  const frUnique = factorReturns.expect(law.unique("sym", "day"), { assume: true });
  const rbPlan = frUnique
    .pipe(rollingBeta({ assetReturn: "ret", factorReturn: "mkt", by: "sym", orderBy: "day", rows: 4, minPeriods: 2 }))
    .toIR();
  const rbLoaded = loadPlan(canonicalize(rbPlan), { mode: "safe" });
  assert.equal(planHash(rbLoaded), planHash(rbPlan));

  // qf.diff() differentiates core scalar math built-ins (ln, exp, sqrt, erf, erfc) accurately with zero opaque nodes.
  const diffMathFrame = scalars
    .filter((r) => r.id.eq(1))
    .select((r) => ({
      d_ln: diff(r.x.ln(), "x"),
      d_exp: diff(r.x.exp(), "x"),
      d_sqrt: diff(r.x.sqrt(), "x"),
      d_erf: diff(r.x.erf(), "x"),
      d_erfc: diff(r.x.erfc(), "x"),
    }));
  assert.equal(diffMathFrame.checkCausal().ok, true);
  assert.equal(diffMathFrame.checkCausal().opaque.length, 0);
  assert.equal(planHash(loadPlan(canonicalize(diffMathFrame.toIR()), { mode: "safe" })), planHash(diffMathFrame.toIR()));
  const dRows = db.run(diffMathFrame);
  assert.equal(dRows.length, 1);
  // Row 1 in scalars has x = 1.25
  const x0 = 1.25;
  closeTo(dRows[0]!.d_ln, 1 / x0, 1e-10, "d/dx ln(x)");
  closeTo(dRows[0]!.d_exp, Math.exp(x0), 1e-9, "d/dx exp(x)");
  closeTo(dRows[0]!.d_sqrt, 0.5 / Math.sqrt(x0), 1e-10, "d/dx sqrt(x)");
  const twoOverSqrtPi = 2 / Math.sqrt(Math.PI);
  closeTo(dRows[0]!.d_erf, twoOverSqrtPi * Math.exp(-x0 * x0), 1e-10, "d/dx erf(x)");
  closeTo(dRows[0]!.d_erfc, -twoOverSqrtPi * Math.exp(-x0 * x0), 1e-10, "d/dx erfc(x)");
});

test("L5, L12, S13 [fixture]: qf pack enforces E-NAME on missing columns, E-TYPE on non-numeric columns, E-ROLE on reductions, and preserves Decimal exactness on drawdown & executionVsMid (#389)", () => {
  const isErr = (code: string, match?: RegExp) => (err: unknown): boolean =>
    err instanceof ChdfError && err.code === code && (match ? match.test(`${err.message} ${err.suggestion}`) : true);

  // 1. Missing columns -> E-NAME with closest-match suggestion (never E-TYPE "must be a numeric expression").
  const bondsWithPx = bondsTbl.assign((r) => ({ price: r.face }));
  assert.throws(
    () => bondsWithPx.pipe(bondYtm({ price: "prise", couponRate: "coupon", maturity: "maturity" })),
    isErr("E-NAME", /Did you mean "price"\?/),
  );
  assert.throws(
    () => options.pipe(impliedVol({ price: "prise", spot: "spot", strike: "strike", rate: "rate", time: "time" })),
    isErr("E-NAME", /Available columns:/),
  );
  assert.throws(
    () => bondsWithPx.pipe(zSpread({ price: "prise", couponRate: "coupon", maturity: "maturity", zeroRate: "zero_rate" })),
    isErr("E-NAME", /Did you mean "price"\?/),
  );
  assert.throws(
    () => bondsWithPx.pipe(zSpread({ price: "price", cashFlows: [{ time: "maturty", cashFlow: 100, zeroRate: "zero_rate" }] })),
    isErr("E-NAME", /Did you mean "maturity"\?/),
  );
  assert.throws(
    () => executionVsMid(trades, quotes, { price: "p_x" }),
    isErr("E-NAME", /Did you mean "px"\?/),
  );
  assert.throws(
    () => nav.pipe(drawdown({ value: "naav" as never, on: "ts", by: "sym" })),
    isErr("E-NAME", /Did you mean "nav"\?/),
  );
  assert.throws(
    () => regimeBars.pipe(realizedVol({ price: "clsoe" as never, by: "sym", orderBy: "day" })),
    isErr("E-NAME", /Did you mean "close"\?/),
  );
  assert.throws(
    () => regimeBars.pipe(volRegime({ price: "clsoe" as never, by: "sym", orderBy: "day" })),
    isErr("E-NAME", /Did you mean "close"\?/),
  );
  assert.throws(
    () => ohlcBars.pipe(parkinsonVol({ high: "hiigh" as never, low: "low", by: "sym", orderBy: "day" })),
    isErr("E-NAME", /Did you mean "high"\?/),
  );
  assert.throws(
    () => panelPrices.pipe(volTargetWeights({ price: "clsoe" as never, by: "asset", orderBy: "day" })),
    isErr("E-NAME", /Did you mean "close"\?/),
  );
  assert.throws(
    () => factorReturns.pipe(rollingBeta({ assetReturn: "rret" as never, factorReturn: "mkt", by: "sym", orderBy: "day" })),
    isErr("E-NAME", /Did you mean "ret"\?/),
  );

  // 2. Non-numeric columns (String/DateTime64) -> E-TYPE offline (never silently compiles toFloat64(string_col)).
  assert.throws(
    () => regimeBars.pipe(realizedVol({ price: "sym" as never, by: "sym", orderBy: "day" })),
    isErr("E-TYPE", /numeric column.*String/),
  );
  assert.throws(
    () => regimeBars.pipe(volRegime({ price: "sym" as never, by: "sym", orderBy: "day" })),
    isErr("E-TYPE", /numeric column.*String/),
  );
  assert.throws(
    () => ohlcBars.pipe(parkinsonVol({ high: "sym" as never, low: "low", by: "sym", orderBy: "day" })),
    isErr("E-TYPE", /numeric column.*String/),
  );
  assert.throws(
    () => panelPrices.pipe(volTargetWeights({ price: "asset" as never, by: "asset", orderBy: "day" })),
    isErr("E-TYPE", /numeric column.*String/),
  );
  assert.throws(
    () => factorReturns.pipe(rollingBeta({ assetReturn: "sym" as never, factorReturn: "mkt", by: "sym", orderBy: "day" })),
    isErr("E-TYPE", /numeric column.*String/),
  );
  assert.throws(
    () => nav.pipe(drawdown({ value: "sym" as never, on: "ts", by: "sym" })),
    isErr("E-TYPE", /numeric column.*String/),
  );
  assert.throws(
    () => executionVsMid(trades, quotes, { price: "side" }),
    isErr("E-TYPE", /numeric column.*String/),
  );
  assert.throws(
    () => options.pipe(impliedVol({ price: "kind", spot: "spot", strike: "strike", rate: "rate", time: "time" })),
    isErr("E-TYPE", /numeric column.*String/),
  );
  const bondsWithStr = bondsTbl.assign(() => ({ label: lit("bad", t.String) }));
  assert.throws(
    () => bondsWithStr.pipe(bondYtm({ price: "label", couponRate: "coupon", maturity: "maturity" })),
    isErr("E-TYPE", /numeric column.*String/),
  );
  assert.throws(
    () => bondsWithStr.pipe(zSpread({ price: "label", couponRate: "coupon", maturity: "maturity", zeroRate: "zero_rate" })),
    isErr("E-TYPE", /numeric column.*String/),
  );
  assert.throws(
    () => options.assign((r) => ({ p: bsPrice({ spot: r.kind as never, strike: 100, rate: 0.05, vol: 0.2, time: 1 }) })),
    isErr("E-TYPE", /numeric expression.*String/),
  );
  assert.throws(
    () => returnsTbl.groupBy("sym").agg((r) => ({ s: sharpe({ returns: r.sym as never }) })),
    isErr("E-TYPE", /numeric expression.*String/),
  );

  // 3. qf aggregate reductions (sharpe/sortino/calmar/informationRatio) enforce E-ROLE through internal Float64 casts.
  const roleReturns = factorReturns.withRoles({
    measures: [
      ["ret", { kind: "nonAdditive", reason: "price level" }],
      ["dd", { kind: "additive", currencyColumn: "sym" }],
    ],
  });
  assert.throws(() => roleReturns.agg((r) => ({ s: sharpe({ returns: r.ret }) })), isErr("E-ROLE"));
  assert.throws(() => roleReturns.agg((r) => ({ s: sortino({ returns: r.ret }) })), isErr("E-ROLE"));
  assert.throws(() => roleReturns.agg((r) => ({ s: calmar({ returns: r.ret, drawdown: r.dd }) })), isErr("E-ROLE"));
  const ccyReturns = factorReturns.withRoles({
    measures: [
      ["ret", { kind: "additive", currencyColumn: "sym" }],
      ["mkt", { kind: "additive", currencyColumn: "sym" }],
    ],
  });
  assert.throws(() => ccyReturns.agg((r) => ({ s: informationRatio({ returns: r.ret, benchmark: r.mkt }) })), isErr("E-ROLE"));
  assert.doesNotThrow(() => ccyReturns.groupBy("sym").agg((r) => ({ s: informationRatio({ returns: r.ret, benchmark: r.mkt }) })));

  // 4. Decimal(18, 2) exactness on ClickHouse for drawdown (peak, drawdown) and executionVsMid (mid, spread, slippage).
  db.exec(`CREATE TABLE ${DB}.nav_dec (
    sym String,
    ts DateTime64(3, 'UTC'),
    nav Decimal(18, 2)
  ) ENGINE = Memory`);
  db.exec(`INSERT INTO ${DB}.nav_dec VALUES
    ('A', '2026-10-01 00:00:00.000', 90071992547409.10),
    ('A', '2026-10-02 00:00:00.000', 90071992547409.25),
    ('A', '2026-10-03 00:00:00.000', 90071992547409.12)`);

  const navDec = tableRef(DB, "nav_dec", {
    sym: t.String,
    ts: t.DateTime64(3, "UTC"),
    nav: t.Decimal(18, 2),
  }).expect(law.unique("sym", "ts"), { assume: true });
  const ddDec = navDec.pipe(drawdown({ value: "nav", on: "ts", by: "sym" })).sortBy("ts");
  assert.equal(ddDec.info().fields.find((f) => f.name === "peak")?.typeText, "Nullable(Decimal(18, 2))");
  assert.equal(ddDec.info().fields.find((f) => f.name === "drawdown")?.typeText, "Nullable(Decimal(38, 2))");
  const ddDecRows = db.run(ddDec);
  assert.equal(ddDecRows[2]!["peak"], "90071992547409.25");
  assert.equal(ddDecRows[2]!["drawdown"], "-0.13");
  closeTo(ddDecRows[2]!["drawdown_pct"], -0.13 / 90071992547409.25, 1e-12, "decimal drawdown_pct");

  db.exec(`CREATE TABLE ${DB}.trades_dec (
    sym String,
    ts DateTime64(3, 'UTC'),
    side String,
    px Decimal(18, 2)
  ) ENGINE = Memory`);
  db.exec(`INSERT INTO ${DB}.trades_dec VALUES
    ('AAPL', '2026-10-05 14:30:01.000', 'BUY',  100.03),
    ('AAPL', '2026-10-05 14:30:03.000', 'SELL', 100.00),
    ('BIG',  '2026-10-05 14:30:02.000', 'BUY',  90071992547409.03)`);

  db.exec(`CREATE TABLE ${DB}.quotes_dec (
    sym String,
    ts DateTime64(3, 'UTC'),
    bid Decimal(18, 2),
    ask Decimal(18, 2)
  ) ENGINE = Memory`);
  db.exec(`INSERT INTO ${DB}.quotes_dec VALUES
    ('AAPL', '2026-10-05 14:30:00.500', 100.01, 100.02),
    ('BIG',  '2026-10-05 14:30:01.000', 90071992547409.01, 90071992547409.02)`);

  const tradesDec = tableRef(DB, "trades_dec", {
    sym: t.String,
    ts: t.DateTime64(3, "UTC"),
    side: t.String,
    px: t.Decimal(18, 2),
  }).expect(law.unique("sym", "ts"), { assume: true });
  const quotesDec = tableRef(DB, "quotes_dec", {
    sym: t.String,
    ts: t.DateTime64(3, "UTC"),
    bid: t.Decimal(18, 2),
    ask: t.Decimal(18, 2),
  }).expect(law.unique("sym", "ts"), { assume: true });

  const execDec = executionVsMid(tradesDec, quotesDec, { side: "side" }).sortBy("sym", "ts");
  assert.equal(execDec.info().fields.find((f) => f.name === "mid")?.typeText, "Nullable(Decimal(38, 3))");
  assert.equal(execDec.info().fields.find((f) => f.name === "spread")?.typeText, "Nullable(Decimal(38, 2))");
  assert.equal(execDec.info().fields.find((f) => f.name === "slippage")?.typeText, "Nullable(Decimal(38, 3))");
  const execDecRows = db.run(execDec);
  assert.equal(execDecRows.length, 3);
  // AAPL BUY at 100.03 vs bid=100.01, ask=100.02 -> mid=100.015 (exact half-cent!), spread=0.01, slippage=+0.015
  assert.equal(execDecRows[0]!["mid"], "100.015");
  assert.equal(execDecRows[0]!["spread"], "0.01");
  assert.equal(execDecRows[0]!["slippage"], "0.015");
  closeTo(execDecRows[0]!["slippage_bps"], (0.015 / 100.015) * 10_000, 1e-8, "AAPL BUY slippage_bps");
  // AAPL SELL at 100.00 vs mid=100.015 -> signed slippage = -(100.00 - 100.015) = +0.015 (sold below mid = positive cost)
  assert.equal(execDecRows[1]!["slippage"], "0.015");
  // BIG BUY at 90071992547409.03 vs 90071992547409.01/02 -> exact Decimal(38, 3) with zero Float64 precision loss!
  assert.equal(execDecRows[2]!["mid"], "90071992547409.015");
  assert.equal(execDecRows[2]!["spread"], "0.01");
  assert.equal(execDecRows[2]!["slippage"], "0.015");
});

test("L1, L11, L13 [fixture]: 60-cash-flow 30Y zSpread(8 & 16, continuous & periodic) stays <25 KB SQL / <2000 IR nodes, round-trips safe loadPlan, and recovers exact z-spread on ClickHouse (#390, decision 0128)", () => {
  const countIrNodes = (obj: unknown): number => {
    let n = 0;
    const stack: unknown[] = [obj];
    while (stack.length > 0) {
      const cur = stack.pop();
      if (!cur || typeof cur !== "object") continue;
      if (Array.isArray(cur)) {
        for (const x of cur) stack.push(x);
        continue;
      }
      if ("kind" in cur) n++;
      for (const v of Object.values(cur)) stack.push(v);
    }
    return n;
  };

  // Standard 30Y semi-annual 5% coupon bond: 60 cash flows on an upward-sloping zero curve.
  const flows60 = Array.from({ length: 60 }, (_, i) => ({
    time: (i + 1) * 0.5,
    cashFlow: i === 59 ? 102.5 : 2.5,
    zeroRate: 0.03 + 0.0004 * i,
  }));
  const zTrueCont = 0.0175;
  const zTruePer = 0.0215;
  const pxCont = flows60.reduce((s, f) => s + f.cashFlow * Math.exp(-(f.zeroRate + zTrueCont) * f.time), 0);
  const pxPer = flows60.reduce((s, f) => s + f.cashFlow * Math.pow(1 + (f.zeroRate + zTruePer) / 2, -2 * f.time), 0);

  db.exec(`CREATE TABLE ${DB}.bond30y_c (id UInt8, px Float64) ENGINE = Memory`);
  db.exec(`INSERT INTO ${DB}.bond30y_c VALUES (1, ${pxCont})`);
  db.exec(`CREATE TABLE ${DB}.bond30y_p (id UInt8, px Float64) ENGINE = Memory`);
  db.exec(`INSERT INTO ${DB}.bond30y_p VALUES (1, ${pxPer})`);

  const bond30c = tableRef(DB, "bond30y_c", { id: t.UInt8, px: t.Float64 });
  const bond30p = tableRef(DB, "bond30y_p", { id: t.UInt8, px: t.Float64 });

  for (const iterations of [8, 16] as const) {
    // Continuous compounding
    const qCont = bond30c.pipe(zSpread({ price: "px", cashFlows: flows60, compounding: "continuous", iterations }));
    const sqlCont = qCont.sql().sql;
    const irCont = qCont.toIR();
    const nodesCont = countIrNodes(irCont);
    assert.ok(sqlCont.length < 25_000, `30Y continuous zSpread(${iterations}) SQL must be < 25 KB, got ${sqlCont.length} B`);
    assert.ok(nodesCont < 2_000, `30Y continuous zSpread(${iterations}) IR nodes must be < 2,000, got ${nodesCont}`);
    assert.equal((sqlCont.match(/\bexp\(/g) ?? []).length, iterations + 1, "continuous zSpread must evaluate exp() once per iteration + final residual");
    assert.equal(planHash(loadPlan(canonicalize(irCont), { mode: "safe" })), planHash(irCont));
    assert.equal(qCont.checkCausal().ok, true);
    const rowsCont = db.run(qCont);
    assert.equal(boolVal(rowsCont[0]!["z_spread_converged"]), true);
    closeTo(rowsCont[0]!["z_spread"], zTrueCont, 1e-9, `30Y continuous zSpread(${iterations})`);
    assert.ok(Math.abs(num(rowsCont[0]!["z_spread_residual"])) < 1e-8);

    // Periodic compounding
    const qPer = bond30p.pipe(zSpread({ price: "px", cashFlows: flows60, compounding: "periodic", frequency: 2, iterations }));
    const sqlPer = qPer.sql().sql;
    const irPer = qPer.toIR();
    const nodesPer = countIrNodes(irPer);
    assert.ok(sqlPer.length < 25_000, `30Y periodic zSpread(${iterations}) SQL must be < 25 KB, got ${sqlPer.length} B`);
    assert.ok(nodesPer < 2_000, `30Y periodic zSpread(${iterations}) IR nodes must be < 2,000, got ${nodesPer}`);
    assert.equal((sqlPer.match(/\bpow\(/g) ?? []).length, iterations + 1, "periodic zSpread must evaluate pow() once per iteration + final residual");
    assert.equal(planHash(loadPlan(canonicalize(irPer), { mode: "safe" })), planHash(irPer));
    assert.equal(qPer.checkCausal().ok, true);
    const rowsPer = db.run(qPer);
    assert.equal(boolVal(rowsPer[0]!["z_spread_converged"]), true);
    closeTo(rowsPer[0]!["z_spread"], zTruePer, 1e-9, `30Y periodic zSpread(${iterations})`);
    assert.ok(Math.abs(num(rowsPer[0]!["z_spread_residual"])) < 1e-8);
  }

  // Dynamic column-referenced cashFlows schedule also works cleanly via arr.map + arr.at + arr.sum.
  db.exec(`CREATE TABLE ${DB}.bond_dyn_cf (id UInt8, px Float64, cpn Float64, zr Float64) ENGINE = Memory`);
  const dynFlows = [
    { time: 0.5, cashFlow: "cpn", zeroRate: "zr" },
    { time: 1.0, cashFlow: "cpn", zeroRate: "zr" },
    { time: 1.5, cashFlow: "cpn", zeroRate: "zr" },
    { time: 2.0, cashFlow: 103.0, zeroRate: "zr" },
  ] as const;
  const cpnVal = 3.0;
  const zrVal = 0.035;
  const zDynTrue = 0.0125;
  const dynPx =
    cpnVal * Math.exp(-(zrVal + zDynTrue) * 0.5) +
    cpnVal * Math.exp(-(zrVal + zDynTrue) * 1.0) +
    cpnVal * Math.exp(-(zrVal + zDynTrue) * 1.5) +
    103.0 * Math.exp(-(zrVal + zDynTrue) * 2.0);
  db.exec(`INSERT INTO ${DB}.bond_dyn_cf VALUES (1, ${dynPx}, ${cpnVal}, ${zrVal})`);
  const dynTbl = tableRef(DB, "bond_dyn_cf", { id: t.UInt8, px: t.Float64, cpn: t.Float64, zr: t.Float64 });
  const qDyn = dynTbl.pipe(zSpread({ price: "px", cashFlows: dynFlows, compounding: "continuous", iterations: 8 }));
  assert.equal(planHash(loadPlan(canonicalize(qDyn.toIR()), { mode: "safe" })), planHash(qDyn.toIR()));
  const dynRows = db.run(qDyn);
  assert.equal(boolVal(dynRows[0]!["z_spread_converged"]), true);
  closeTo(dynRows[0]!["z_spread"], zDynTrue, 1e-9, "dynamic column cashFlows zSpread");
});

test("L13 [fixture]: §5.6 bondYtm(8 & 16) cuts pow() calls from 42 to 9 and SQL >50%, and withBsGreeks matches bsGreeks to <1e-12 with <=8 transcendentals (#390)", () => {
  db.exec(`CREATE TABLE ${DB}.bonds_opt (id UInt8, px Float64, c Float64, T Float64) ENGINE = Memory`);
  const yTrue = 0.0625;
  const cRate = 0.05;
  const mat = 10;
  const n = 20;
  const rPer = yTrue / 2;
  const pxVal = (cRate * 100 / 2) * ((1 - Math.pow(1 + rPer, -n)) / rPer) + 100 * Math.pow(1 + rPer, -n);
  db.exec(`INSERT INTO ${DB}.bonds_opt VALUES (1, ${pxVal}, ${cRate}, ${mat}), (2, 100.0, 0.05, 10.0)`);
  const bondsOpt = tableRef(DB, "bonds_opt", { id: t.UInt8, px: t.Float64, c: t.Float64, T: t.Float64 });

  // bondYtm(8): 9 pow() calls (down from 42, -79%) and < 26 KB SQL (down from 52.6 KB, >50% reduction)
  const qYtm8 = bondsOpt.pipe(bondYtm({ price: "px", couponRate: "c", maturity: "T", iterations: 8 })).sortBy("id");
  const sql8 = qYtm8.sql().sql;
  assert.equal((sql8.match(/\bpow\(/g) ?? []).length, 9, "bondYtm(8) must emit exactly 9 pow() calls (1 per iter + final residual)");
  assert.ok(sql8.length < 26_500, `bondYtm(8) SQL must be < 26.5 KB (>50% reduction from 52.6 KB), got ${sql8.length} B`);
  const rows8 = db.run(qYtm8);
  closeTo(rows8[0]!["ytm"], yTrue, 1e-9, "bondYtm(8) discount bond");
  closeTo(rows8[1]!["ytm"], 0.05, 1e-9, "bondYtm(8) par bond");

  // bondYtm(16): 17 pow() calls (down from 82)
  const qYtm16 = bondsOpt.pipe(bondYtm({ price: "px", couponRate: "c", maturity: "T", iterations: 16 })).sortBy("id");
  const sql16 = qYtm16.sql().sql;
  assert.equal((sql16.match(/\bpow\(/g) ?? []).length, 17, "bondYtm(16) must emit exactly 17 pow() calls");
  const rows16 = db.run(qYtm16);
  closeTo(rows16[0]!["ytm"], yTrue, 1e-9, "bondYtm(16) discount bond");

  // withBsGreeks matches bsGreeks to < 1e-12 on all 10 Greeks while cutting transcendentals from >80 down to 7.
  const countTrans = (sql: string): number => (sql.match(/\b(exp|erfc|erf|log|sqrt)\(/g) ?? []).length;
  const inlineCall = options.assign((r) => ({
    ...bsGreeks({ spot: r.spot, strike: r.strike, rate: r.rate, dividend: r.dividend, vol: r.vol, time: r.time, kind: r.kind }),
  })).sortBy("id");
  const stagedCall = options
    .pipe(withBsGreeks({ spot: "spot", strike: "strike", rate: "rate", dividend: "dividend", vol: "vol", time: "time", kind: "kind" }))
    .sortBy("id");
  const stagedPrefixed = options
    .pipe(withBsGreeks({ spot: "spot", strike: "strike", rate: "rate", dividend: "dividend", vol: "vol", time: "time", kind: "kind", prefix: "bs_" }))
    .sortBy("id");

  const inlineTrans = countTrans(inlineCall.sql().sql);
  const stagedTrans = countTrans(stagedCall.sql().sql);
  assert.ok(inlineTrans > 80, `inline bsGreeks baseline has >80 transcendentals, got ${inlineTrans}`);
  assert.ok(stagedTrans <= 8, `withBsGreeks must emit <= 8 transcendentals per row, got ${stagedTrans}`);
  assert.equal(planHash(loadPlan(canonicalize(stagedCall.toIR()), { mode: "safe" })), planHash(stagedCall.toIR()));
  assert.equal(stagedCall.checkCausal().ok, true);
  assert.equal(qf.withBsGreeks, withBsGreeks);

  const inlineRows = db.run(inlineCall);
  const stagedRows = db.run(stagedCall);
  const prefixedRows = db.run(stagedPrefixed);
  const greekKeys = ["price", "delta", "gamma", "vega", "theta", "rho", "vanna", "volga", "charm", "speed"] as const;
  assert.equal(inlineRows.length, stagedRows.length);
  for (let i = 0; i < inlineRows.length; i++) {
    for (const k of greekKeys) {
      closeTo(stagedRows[i]![k], num(inlineRows[i]![k]), 1e-12, `withBsGreeks row ${i} ${k}`);
      closeTo(prefixedRows[i]![`bs_${k}`], num(inlineRows[i]![k]), 1e-12, `withBsGreeks(prefix) row ${i} bs_${k}`);
    }
  }
});

test("§5.6 [fixture]: nullOnNonConverged emits NULL instead of clamped boundary values when solvers fail to converge (#390)", () => {
  // Unsolvable prices:
  //   row 1 = valid solvable bond (px = 100, c = 0.05, T = 10 -> ytm = 0.05, z_spread = 0.02)
  //   row 2 = unsolvable bond (px = 5000 >> 150 max par+coupons -> hits lower clamp -0.99, converged = false)
  //   row 3 = invalid domain bond (T = -1 -> residual = NULL, converged = false)
  db.exec(`CREATE TABLE ${DB}.nonconv_bonds (id UInt8, px Float64, c Float64, T Float64, z0 Float64) ENGINE = Memory`);
  db.exec(`INSERT INTO ${DB}.nonconv_bonds VALUES
    (1, 100.0,  0.05, 10.0, 0.03),
    (2, 5000.0, 0.05, 10.0, 0.03),
    (3, 100.0,  0.05, -1.0, 0.03)`);
  const ncBonds = tableRef(DB, "nonconv_bonds", { id: t.UInt8, px: t.Float64, c: t.Float64, T: t.Float64, z0: t.Float64 });

  // 1. bondYtm default (nullOnNonConverged: true) vs explicit nullOnNonConverged: false
  const ytmNullRows = db.run(ncBonds.pipe(bondYtm({ price: "px", couponRate: "c", maturity: "T", iterations: 6 })).sortBy("id"));
  assert.equal(boolVal(ytmNullRows[0]!["ytm_converged"]), true);
  closeTo(ytmNullRows[0]!["ytm"], 0.05, 1e-9, "bondYtm solvable row");
  assert.equal(boolVal(ytmNullRows[1]!["ytm_converged"]), false);
  assert.equal(ytmNullRows[1]!["ytm"], null, "bondYtm default nullOnNonConverged=true must return NULL on unsolvable price");
  assert.ok(Math.abs(num(ytmNullRows[1]!["ytm_residual"])) > 1, "residual is preserved even when ytm is NULL");
  assert.equal(boolVal(ytmNullRows[2]!["ytm_converged"]), false);
  assert.equal(ytmNullRows[2]!["ytm"], null, "bondYtm invalid domain must return NULL");
  assert.equal(ytmNullRows[2]!["ytm_residual"], null);

  const ytmClampRows = db.run(
    ncBonds.pipe(bondYtm({ price: "px", couponRate: "c", maturity: "T", iterations: 6, nullOnNonConverged: false })).sortBy("id"),
  );
  assert.equal(boolVal(ytmClampRows[1]!["ytm_converged"]), false);
  assert.ok(ytmClampRows[1]!["ytm"] !== null && Number.isFinite(Number(ytmClampRows[1]!["ytm"])), "nullOnNonConverged=false returns clamped value");

  // Naive portfolio mean(ytm) is blocked by nonAdditive measure role (#537); after explicit retraction it is NOT poisoned by row 2's clamped boundary!
  const ytmFrame = ncBonds.pipe(bondYtm({ price: "px", couponRate: "c", maturity: "T", iterations: 6 }));
  assert.throws(
    () => ytmFrame.agg((r) => ({ mean_ytm: (r["ytm"] as unknown as { mean(): unknown }).mean() as never })),
    /E-ROLE/,
  );
  const avgYtmRows = db.run(
    ytmFrame
      .withRoles({ measures: [["ytm", { kind: "none" }]] })
      .agg((r) => ({ mean_ytm: (r["ytm"] as unknown as { mean(): unknown }).mean() as never })),
  );
  closeTo(avgYtmRows[0]!["mean_ytm"], 0.05, 1e-9, "portfolio mean(ytm) ignores non-converged NULL rows");

  // 2. zSpread (fixed-coupon and cashFlows continuous & periodic): default nullOnNonConverged: true vs false
  const zBondRows = db.run(
    ncBonds.pipe(zSpread({ price: "px", couponRate: "c", maturity: "T", zeroRate: "z0", iterations: 6 })).sortBy("id"),
  );
  assert.equal(boolVal(zBondRows[0]!["z_spread_converged"]), true);
  closeTo(zBondRows[0]!["z_spread"], 0.02, 1e-9, "zSpread(bond) solvable row");
  assert.equal(boolVal(zBondRows[1]!["z_spread_converged"]), false);
  assert.equal(zBondRows[1]!["z_spread"], null, "zSpread(bond) default nullOnNonConverged=true returns NULL on unsolvable price");

  const smallFlows = [
    { time: 1, cashFlow: 5, zeroRate: 0.03 },
    { time: 2, cashFlow: 105, zeroRate: 0.03 },
  ] as const;
  for (const compounding of ["continuous", "periodic"] as const) {
    const zCfNull = db.run(
      ncBonds.pipe(zSpread({ price: "px", cashFlows: smallFlows, compounding, iterations: 6 })).sortBy("id"),
    );
    assert.equal(boolVal(zCfNull[1]!["z_spread_converged"]), false);
    assert.equal(zCfNull[1]!["z_spread"], null, `zSpread(cashFlows, ${compounding}) default nullOnNonConverged=true returns NULL`);
    assert.ok(Math.abs(num(zCfNull[1]!["z_spread_residual"])) > 1);

    const zCfClamp = db.run(
      ncBonds.pipe(zSpread({ price: "px", cashFlows: smallFlows, compounding, iterations: 6, nullOnNonConverged: false })).sortBy("id"),
    );
    assert.equal(boolVal(zCfClamp[1]!["z_spread_converged"]), false);
    closeTo(zCfClamp[1]!["z_spread"], -0.5, 1e-9, `zSpread(cashFlows, ${compounding}, nullOnNonConverged=false) returns clamped lower bound`);
  }

  // 3. impliedVol: default nullOnNonConverged: true vs false
  db.exec(`CREATE TABLE ${DB}.nonconv_opts (id UInt8, px Float64, S Float64, K Float64, r Float64, T Float64) ENGINE = Memory`);
  db.exec(`INSERT INTO ${DB}.nonconv_opts VALUES (1, 10.450583572185565, 100, 100, 0.05, 1.0), (2, 150.0, 100, 100, 0.05, 1.0)`);
  const ncOpts = tableRef(DB, "nonconv_opts", { id: t.UInt8, px: t.Float64, S: t.Float64, K: t.Float64, r: t.Float64, T: t.Float64 });
  const ivNullRows = db.run(ncOpts.pipe(impliedVol({ price: "px", spot: "S", strike: "K", rate: "r", time: "T", iterations: 6 })).sortBy("id"));
  assert.equal(boolVal(ivNullRows[0]!["iv_converged"]), true);
  closeTo(ivNullRows[0]!["iv"], 0.2, 1e-6, "impliedVol solvable row");
  assert.equal(boolVal(ivNullRows[1]!["iv_converged"]), false);
  assert.equal(ivNullRows[1]!["iv"], null, "impliedVol default nullOnNonConverged=true returns NULL on above-spot price");
  assert.ok(Math.abs(num(ivNullRows[1]!["iv_residual"])) > 1);

  const ivClampRows = db.run(
    ncOpts.pipe(impliedVol({ price: "px", spot: "S", strike: "K", rate: "r", time: "T", iterations: 6, nullOnNonConverged: false })).sortBy("id"),
  );
  assert.equal(boolVal(ivClampRows[1]!["iv_converged"]), false);
  assert.ok(ivClampRows[1]!["iv"] !== null && Number.isFinite(Number(ivClampRows[1]!["iv"])));

  // 4. solveRoot: defaults nullOnNonConverged to false (backward compat), returns NULL when nullOnNonConverged: true
  const srDefault = db.run(
    scalars.pipe(solveRoot({ as: "r", f: (_r, x) => x.mul(x).add(10), initial: 1, min: -5, max: 5, iterations: 4 })).sortBy("id"),
  );
  assert.equal(boolVal(srDefault[0]!["r_converged"]), false);
  assert.ok(srDefault[0]!["r"] !== null && Number.isFinite(Number(srDefault[0]!["r"])), "solveRoot default nullOnNonConverged=false returns clamped value");

  const srNull = db.run(
    scalars.pipe(solveRoot({ as: "r", f: (_r, x) => x.mul(x).add(10), initial: 1, min: -5, max: 5, iterations: 4, nullOnNonConverged: true })).sortBy("id"),
  );
  assert.equal(boolVal(srNull[0]!["r_converged"]), false);
  assert.equal(srNull[0]!["r"], null, "solveRoot({ nullOnNonConverged: true }) returns NULL on non-converged rows");
  assert.ok(Math.abs(num(srNull[0]!["r_residual"])) >= 10);
});

test("L11, S1, S3 [fixture]: qf rolling transforms ignore NaN without window poisoning, executionVsMid/drawdown emit NULL instead of 0, and realizedVol defaults minPeriods >= 2 (#391)", () => {
  // 1. rollingBeta: NaN on day 3 must NOT poison days 4..6
  db.exec(`CREATE TABLE ${DB}.beta_nan (sym String, day UInt8, ret Float64, mkt Float64) ENGINE = Memory`);
  db.exec(`INSERT INTO ${DB}.beta_nan VALUES
    ('A', 1,  0.016,  0.010),
    ('A', 2, -0.029, -0.020),
    ('A', 3,  nan,    0.030),
    ('A', 4, -0.014, -0.010),
    ('A', 5,  0.031,  0.020),
    ('A', 6,  0.001,  0.000)`);
  const betaNan = tableRef(DB, "beta_nan", { sym: t.String, day: t.UInt8, ret: t.Float64, mkt: t.Float64 })
    .expect(law.unique("sym", "day"), { assume: true });
  const rbNanPlan = betaNan
    .pipe(rollingBeta({ assetReturn: "ret", factorReturn: "mkt", by: "sym", orderBy: "day", rows: 4, minPeriods: 2 }))
    .sortBy("day");
  assert.equal(rbNanPlan.checkCausal().ok, true, "rollingBeta with nanToNull must remain certified causal");
  assert.equal(planHash(loadPlan(canonicalize(rbNanPlan.toIR()), { mode: "safe" })), planHash(rbNanPlan.toIR()));
  const rbNanRows = db.run(rbNanPlan);
  assert.equal(rbNanRows[2]!["residual"], null, "NaN row residual must be NULL");
  closeTo(rbNanRows[2]!["beta"], 1.5, 1e-10, "day 3 beta ignores day 3 NaN and uses valid days 1..2");
  closeTo(rbNanRows[3]!["beta"], 1.5, 1e-10, "day 4 beta not poisoned by day 3 NaN");
  closeTo(rbNanRows[3]!["alpha"], 0.001, 1e-10, "day 4 alpha not poisoned by day 3 NaN");
  closeTo(rbNanRows[4]!["beta"], 1.5, 1e-10, "day 5 beta not poisoned by day 3 NaN");
  closeTo(rbNanRows[5]!["beta"], 1.5, 1e-10, "day 6 beta not poisoned by day 3 NaN");

  // 2. realizedVol (log/simple, zeroMean true/false) & volRegime: NaN price must NOT poison subsequent bars
  db.exec(`CREATE TABLE ${DB}.px_nan (sym String, day UInt8, close Float64) ENGINE = Memory`);
  db.exec(`INSERT INTO ${DB}.px_nan VALUES
    ('A', 1, 100.0),
    ('A', 2, 110.0),
    ('A', 3, 121.0),
    ('A', 4, nan),
    ('A', 5, 100.0),
    ('A', 6, 105.0),
    ('A', 7, 110.25),
    ('A', 8, 115.7625)`);
  const pxNan = tableRef(DB, "px_nan", { sym: t.String, day: t.UInt8, close: t.Float64 })
    .expect(law.unique("sym", "day"), { assume: true });
  const rvNanPlan = pxNan
    .pipe(realizedVol({ price: "close", by: "sym", orderBy: "day", rows: 5, method: "log", as: "rv_log" }))
    .pipe(realizedVol({ price: "close", by: "sym", orderBy: "day", rows: 5, method: "simple", as: "rv_simple" }))
    .pipe(realizedVol({ price: "close", by: "sym", orderBy: "day", rows: 5, zeroMean: true, as: "rv_zm" }))
    .pipe(volRegime({ price: "close", by: "sym", orderBy: "day", rows: 5, step: 2, minPeriods: 2 }))
    .sortBy("day");
  assert.equal(rvNanPlan.checkCausal().ok, true, "realizedVol + volRegime with nanToNull must remain certified causal");
  assert.equal(planHash(loadPlan(canonicalize(rvNanPlan.toIR()), { mode: "safe" })), planHash(rvNanPlan.toIR()));
  const rvNanRows = db.run(rvNanPlan);
  // Default minPeriods >= 2: day 2 has only 1 return (110/100) -> rv_zm MUST be NULL (not 158.7%!)
  assert.equal(rvNanRows[0]!["rv_zm"], null, "day 1 (0 returns) -> NULL");
  assert.equal(rvNanRows[1]!["rv_zm"], null, "day 2 (1 return, omitted minPeriods) -> NULL, not single-return vol");
  // Day 3 has 2 valid returns -> finite rv_zm
  closeTo(rvNanRows[2]!["rv_zm"], Math.log(1.1) * Math.sqrt(252), 1e-8, "day 3 (2 returns) finite zeroMean vol");
  // Days 6..8 (window still overlaps day 4 NaN) must be finite, never NaN!
  for (const idx of [5, 6, 7]) {
    assert.ok(Number.isFinite(num(rvNanRows[idx]!["rv_log"], `day ${idx + 1} rv_log`)));
    assert.ok(Number.isFinite(num(rvNanRows[idx]!["rv_simple"], `day ${idx + 1} rv_simple`)));
    assert.ok(Number.isFinite(num(rvNanRows[idx]!["rv_zm"], `day ${idx + 1} rv_zm`)));
    assert.ok(Number.isFinite(num(rvNanRows[idx]!["rv_daily"], `day ${idx + 1} rv_daily`)));
  }

  // 3. parkinsonVol: NaN high/low must NOT poison subsequent bars
  db.exec(`CREATE TABLE ${DB}.ohlc_nan (sym String, day UInt8, high Float64, low Float64) ENGINE = Memory`);
  db.exec(`INSERT INTO ${DB}.ohlc_nan VALUES
    ('S', 1, 102.0, 99.0),
    ('S', 2, nan,   98.0),
    ('S', 3, 104.0, 100.0),
    ('S', 4, 105.0, 102.0)`);
  const ohlcNan = tableRef(DB, "ohlc_nan", { sym: t.String, day: t.UInt8, high: t.Float64, low: t.Float64 })
    .expect(law.unique("sym", "day"), { assume: true });
  const pkNanPlan = ohlcNan
    .pipe(parkinsonVol({ high: "high", low: "low", by: "sym", orderBy: "day", rows: 4, minPeriods: 2 }))
    .sortBy("day");
  assert.equal(pkNanPlan.checkCausal().ok, true);
  const pkNanRows = db.run(pkNanPlan);
  assert.ok(Number.isFinite(num(pkNanRows[2]!["parkinson_vol"], "day 3 parkinsonVol ignores day 2 NaN")));
  assert.ok(Number.isFinite(num(pkNanRows[3]!["parkinson_vol"], "day 4 parkinsonVol ignores day 2 NaN")));

  // 4. executionVsMid: unmatched trades (mid IS NULL) and mid <= 0 must emit slippage_bps === NULL (NOT 0.0!)
  db.exec(`CREATE TABLE ${DB}.trades_unmatched (sym String, ts DateTime64(3, 'UTC'), side String, px Float64) ENGINE = Memory`);
  db.exec(`INSERT INTO ${DB}.trades_unmatched VALUES
    ('AAPL', '2026-10-05 14:30:00.100', 'BUY', 100.05),
    ('AAPL', '2026-10-05 14:30:01.000', 'BUY', 100.15),
    ('NONE', '2026-10-05 14:30:02.000', 'SELL', 50.00)`);
  const trUnmatched = tableRef(DB, "trades_unmatched", {
    sym: t.String,
    ts: t.DateTime64(3, "UTC"),
    side: t.String,
    px: t.Float64,
  }).expect(law.unique("sym", "ts"), { assume: true });
  const quotesUnique = quotes.expect(law.unique("sym", "ts"), { assume: true });
  const execUnmatched = db.run(
    executionVsMid(trUnmatched, quotesUnique, { on: "sym", time: ["ts", "ts"], side: "side" }).sortBy("sym", "ts"),
  );
  assert.equal(execUnmatched.length, 3);
  // AAPL 14:30:00.100 is BEFORE first AAPL quote (14:30:00.500) -> unmatched -> NULL
  assert.equal(execUnmatched[0]!["mid"], null);
  assert.equal(execUnmatched[0]!["slippage"], null);
  assert.equal(execUnmatched[0]!["slippage_bps"], null, "unmatched trade must emit slippage_bps === NULL, not 0");
  // AAPL 14:30:01.000 matches quote (99.90, 100.10) -> +15 bps
  closeTo(execUnmatched[1]!["slippage_bps"], 15.0, 1e-9, "matched trade slippage_bps");
  // NONE has no quotes at all -> unmatched -> NULL
  assert.equal(execUnmatched[2]!["slippage_bps"], null, "unmatched symbol must emit slippage_bps === NULL, not 0");

  // 5. drawdown: leading NULLs, mid-series NULL/NaN, and non-positive peak must emit drawdown_pct === NULL (NOT 0.0!)
  db.exec(`CREATE TABLE ${DB}.nav_nulls (sym String, day UInt8, nav Nullable(Float64)) ENGINE = Memory`);
  db.exec(`INSERT INTO ${DB}.nav_nulls VALUES
    ('A', 1, NULL),
    ('A', 2, 100.0),
    ('A', 3, NULL),
    ('A', 4, nan),
    ('A', 5, 90.0),
    ('B', 1, -10.0)`);
  const navNulls = tableRef(DB, "nav_nulls", { sym: t.String, day: t.UInt8, nav: t.Nullable(t.Float64) })
    .expect(law.unique("sym", "day"), { assume: true });
  const ddNullPlan = navNulls.pipe(drawdown({ value: "nav", by: "sym", orderBy: "day" })).sortBy("sym", "day");
  assert.equal(ddNullPlan.checkCausal().ok, true);
  const ddNullRows = db.run(ddNullPlan);
  const aDd = ddNullRows.filter((r) => r.sym === "A");
  assert.equal(aDd[0]!["peak"], null, "leading NULL peak is NULL");
  assert.equal(aDd[0]!["drawdown"], null, "leading NULL drawdown is NULL");
  assert.equal(aDd[0]!["drawdown_pct"], null, "leading NULL drawdown_pct must be NULL, not 0");
  closeTo(aDd[1]!["drawdown_pct"], 0.0, 1e-12, "valid peak row drawdown_pct = 0");
  assert.equal(aDd[2]!["drawdown_pct"], null, "mid-series NULL drawdown_pct is NULL");
  assert.equal(aDd[3]!["drawdown_pct"], null, "NaN nav drawdown_pct is NULL");
  closeTo(aDd[4]!["peak"], 100.0, 1e-12, "running peak preserved past NULL/NaN");
  closeTo(aDd[4]!["drawdown_pct"], -0.1, 1e-12, "valid drawdown after NULL/NaN");
  const bDd = ddNullRows.filter((r) => r.sym === "B");
  assert.equal(bDd[0]!["drawdown_pct"], null, "non-positive peak drawdown_pct must be NULL, not 0");
});

test("§5.6 [fixture]: qf preserves static output schemas, accepts all concrete TInt widths, and rejects unknown options with E-TYPE suggestions (#392)", () => {
  type AssertNotDynamic<F> = F extends { readonly c: infer R } ? (string extends keyof R ? never : true) : never;

  const trades = tableRef(DB, "typed_trades", {
    sym: t.String,
    ts: t.DateTime64(3, "UTC"),
    px: t.Float64,
    high: t.Float64,
    low: t.Float64,
    ret: t.Float64,
    fac: t.Float64,
    i8: t.Int8,
    u16: t.UInt16,
    i32: t.Int32,
    i64: t.Int64,
    f32: t.Float32,
    dec: t.Decimal(18, 2),
  }).expect(law.unique("sym", "ts"), { assume: true });
  const quotes = tableRef(DB, "typed_quotes", {
    sym: t.String,
    ts: t.DateTime64(3, "UTC"),
    bid: t.Float64,
    ask: t.Float64,
  }).expect(law.unique("sym", "ts"), { assume: true });

  // Concrete TInt<W, S>, Float32, Decimal(18, 2) expressions accepted with zero casts.
  const wideExprPlan = trades.assign((r) => ({
    bs_i32: bsPrice({ spot: r.i32, strike: r.u16, rate: 0.05, vol: r.f32, time: 1 }),
    bond_dec: bondPrice({ couponRate: 0.05, yield: 0.04, maturity: r.i8, face: r.dec, frequency: r.u16 }),
    fwd_i64: forwardRate({ nearRate: 0.03, farRate: 0.04, nearTime: r.i8, farTime: r.i64 }),
    ct_f32: creditTriangle({ spread: r.f32, horizon: r.i32 }).hazardRate,
    d_i32: diff(r.i32.mul(r.i32), "i32"),
  }));
  assert.ok(wideExprPlan.sql().sql.includes("bs_i32"));

  // Every qf Frame/FrameFn preserves exact static schema (no DynamicSchema, no `!` needed downstream).
  const fExec = executionVsMid(trades, quotes, { on: "sym", time: ["ts", "ts"], price: "px", bid: "bid", ask: "ask" });
  const _okExec: AssertNotDynamic<typeof fExec> = true;
  const fExecDown = fExec.assign((r) => ({ check: r.slippage_bps.add(r.mid).add(r.px) }));
  assert.ok(fExecDown.sql().sql.includes("slippage_bps"));

  const fDd = trades.pipe(drawdown({ value: "px", by: "sym", orderBy: "ts", prefix: "eq_" }));
  const _okDd: AssertNotDynamic<typeof fDd> = true;
  const fDdDown = fDd.assign((r) => ({ c: r.eq_peak.add(r.eq_drawdown).add(r.eq_drawdown_pct).add(r.px) }));
  assert.ok(fDdDown.sql().sql.includes("eq_drawdown_pct"));

  const fRv = trades.pipe(realizedVol({ price: "px", by: "sym", on: "ts", rows: 5, as: "rv5" }));
  const _okRv: AssertNotDynamic<typeof fRv> = true;
  const fRvDown = fRv.assign((r) => ({ c: r.rv5.mul(100).add(r.px) }));
  assert.ok(fRvDown.sql().sql.includes("rv5"));

  const fVr = trades.pipe(volRegime({ price: "px", by: "sym", on: "ts", rows: 10, step: 2 }));
  const _okVr: AssertNotDynamic<typeof fVr> = true;
  const fVrDown = fVr.assign((r) => ({ c: r.rv_daily.add(r.rv_slow).add(r.trend_ratio).add(r.variance_ratio).add(r.vcr) }));
  assert.ok(fVrDown.sql().sql.includes("trend_ratio"));

  const fPk = trades.pipe(parkinsonVol({ high: "high", low: "low", by: "sym", on: "ts", rows: 5 }));
  const _okPk: AssertNotDynamic<typeof fPk> = true;
  const fPkDown = fPk.assign((r) => ({ c: r.parkinson_vol.add(r.high) }));
  assert.ok(fPkDown.sql().sql.includes("parkinson_vol"));

  const fBs = trades.pipe(withBsGreeks({ spot: "px", strike: 100, rate: 0.05, vol: 0.2, time: 1, prefix: "opt_" }));
  const _okBs: AssertNotDynamic<typeof fBs> = true;
  const fBsDown = fBs.assign((r) => ({ c: r.opt_price.add(r.opt_delta).add(r.opt_vega).add(r.opt_speed) }));
  assert.ok(fBsDown.sql().sql.includes("opt_vega"));

  const fRootDef = trades.pipe(solveRoot({ f: (r, x) => x.sub(r.px), initial: 1, iterations: 2 }));
  const _okRootDef: AssertNotDynamic<typeof fRootDef> = true;
  const fRootDefDown = fRootDef.filter((r) => r.converged).assign((r) => ({ c: r.value.add(r.residual) }));
  assert.ok(fRootDefDown.sql().sql.includes("converged"));

  const fRootAs = trades.pipe(solveRoot({ as: "sol", f: (r, x) => x.sub(r.px), initial: 1, iterations: 2 }));
  const _okRootAs: AssertNotDynamic<typeof fRootAs> = true;
  const fRootAsDown = fRootAs.filter((r) => r.sol_converged).assign((r) => ({ c: r.sol.add(r.sol_residual) }));
  assert.ok(fRootAsDown.sql().sql.includes("sol_converged"));

  const fIv = trades.pipe(impliedVol({ price: "px", spot: 100, strike: 100, rate: 0.05, time: 1, iterations: 2 }));
  const _okIv: AssertNotDynamic<typeof fIv> = true;
  const fIvDown = fIv.filter((r) => r.iv_converged).assign((r) => ({ c: r.iv.add(r.iv_residual) }));
  assert.ok(fIvDown.sql().sql.includes("iv_converged"));

  const fYtm = trades.pipe(bondYtm({ price: "px", couponRate: 0.05, maturity: 5, iterations: 2 }));
  const _okYtm: AssertNotDynamic<typeof fYtm> = true;
  const fYtmDown = fYtm.filter((r) => r.ytm_converged).assign((r) => ({ c: r.ytm.add(r.ytm_residual) }));
  assert.ok(fYtmDown.sql().sql.includes("ytm_converged"));

  const fZs = trades.pipe(zSpread({ price: "px", couponRate: 0.05, maturity: 5, zeroRate: 0.03, iterations: 2 }));
  const _okZs: AssertNotDynamic<typeof fZs> = true;
  const fZsDown = fZs.filter((r) => r.z_spread_converged).assign((r) => ({ c: r.z_spread.add(r.z_spread_residual) }));
  assert.ok(fZsDown.sql().sql.includes("z_spread_converged"));

  const fVtScaled = trades.pipe(volTargetWeights({ price: "px", by: "sym", on: "ts", rows: 5, targetVol: 0.12 }));
  const _okVtScaled: AssertNotDynamic<typeof fVtScaled> = true;
  const fVtScaledDown = fVtScaled.assign((r) => ({ c: r.weight.add(r.port_vol).add(r.leverage).add(r.scaled_weight) }));
  assert.ok(fVtScaledDown.sql().sql.includes("scaled_weight"));

  const fVtPlain = trades.pipe(volTargetWeights({ price: "px", by: "sym", on: "ts", rows: 5 }));
  const _okVtPlain: AssertNotDynamic<typeof fVtPlain> = true;
  const fVtPlainDown = fVtPlain.assign((r) => ({ c: r.vol.add(r.raw_weight).add(r.weight) }));
  assert.ok(fVtPlainDown.sql().sql.includes("raw_weight"));

  const fBeta = trades.pipe(rollingBeta({ assetReturn: "ret", factorReturn: "fac", by: "sym", on: "ts", rows: 5 }));
  const _okBeta: AssertNotDynamic<typeof fBeta> = true;
  const fBetaDown = fBeta.assign((r) => ({ c: r.beta.add(r.alpha).add(r.residual) }));
  assert.ok(fBetaDown.sql().sql.includes("residual"));

  void [_okExec, _okDd, _okRv, _okVr, _okPk, _okBs, _okRootDef, _okRootAs, _okIv, _okYtm, _okZs, _okVtScaled, _okVtPlain, _okBeta];

  // Runtime takes() option-key allowlists: typos throw E-TYPE with "Did you mean?" suggestions.
  const expectUnknownOpt = (fnCall: () => unknown, badKey: string, expectedGuess: string) => {
    assert.throws(fnCall, (err: unknown) => {
      assert.ok(err instanceof ChdfError, `expected ChdfError, got ${String(err)}`);
      assert.equal(err.code, "E-TYPE");
      assert.ok(err.message.includes(badKey), `message should mention ${badKey}: ${err.message}`);
      assert.ok((err.suggestion ?? "").includes(expectedGuess), `suggestion should mention ${expectedGuess}: ${err.suggestion}`);
      return true;
    });
  };

  expectUnknownOpt(() => volTargetWeights({ price: "px", by: "sym", on: "ts", target_vol: 0.1 } as never), "target_vol", "targetVol");
  expectUnknownOpt(() => bondPrice({ coupon: 0.05, yield: 0.04, maturity: 5 } as never), "coupon", "couponRate");
  expectUnknownOpt(() => realizedVol({ price: "px", min_periods: 3 } as never), "min_periods", "minPeriods");
  expectUnknownOpt(() => bsPrice({ spot: 100, strike: 100, rate: 0.05, vol: 0.2, time: 1, div: 0.01 } as never), "div", "dividend");
  expectUnknownOpt(() => bsGreeks({ spot: 100, strike: 100, rate: 0.05, vol: 0.2, time: 1, strik: 100 } as never), "strik", "strike");
  expectUnknownOpt(() => withBsGreeks({ spot: "px", strike: 100, rate: 0.05, vol: 0.2, time: 1, pref: "bs_" } as never), "pref", "prefix");
  expectUnknownOpt(() => solveRoot({ f: (_r: unknown, x: unknown) => x, initial: 1, iters: 4 } as never), "iters", "iterations");
  expectUnknownOpt(() => impliedVol({ price: "px", spot: 100, strike: 100, rate: 0.05, time: 1, tol: 1e-6 } as never), "tol", "tolerance");
  expectUnknownOpt(() => executionVsMid(trades, quotes, { suff: "_q" } as never), "suff", "suffix");
  expectUnknownOpt(() => drawdown({ value: "px", order_by: "ts" } as never), "order_by", "orderBy");
  expectUnknownOpt(() => sharpe({ returns: 0.01, risk_free: 0 } as never), "risk_free", "riskFree");
  expectUnknownOpt(() => forwardVol({ nearVol: 0.2, farVol: 0.2, nearTime: 0.1, farTime: 0.2, near_vol: 0.2 } as never), "near_vol", "nearVol");
  expectUnknownOpt(() => eventVol({ termVol: 0.3, baseVol: 0.2, termDays: 20, event_days: 1 } as never), "event_days", "eventDays");
  expectUnknownOpt(() => cleanVol({ termVol: 0.3, eventMovePct: 0.05, termDays: 20, move_is_std: true } as never), "move_is_std", "moveIsStd");
  expectUnknownOpt(() => weightedVega({ vega: 1, time: 1, fulcrum: 30 } as never), "fulcrum", "fulcrumDays");
  expectUnknownOpt(() => straddleApprox({ spot: 100, vol: 0.2, time: 1, volatility: 0.2 } as never), "volatility", "vol");
  expectUnknownOpt(() => impliedDailyMove({ vol: 0.2, annual: 252 } as never), "annual", "annualize");
  expectUnknownOpt(() => normalizedSkew({ wingVol: 0.25, atmVol: 0.2, wing_vol: 0.25 } as never), "wing_vol", "wingVol");
  expectUnknownOpt(() => vrp({ impliedVol: 0.25, realizedVol: 0.2, realized_vol: 0.2 } as never), "realized_vol", "realizedVol");
  expectUnknownOpt(() => optionPnlDecomp({ spot: 100, dSpot: 1, vol: 0.2, dVol: 0.01, dt: 0.01, delta: 0.5, gamma: 0.02, vega: 10, theta: -5, actual_pnl: 1 } as never), "actual_pnl", "actualPnl");
  expectUnknownOpt(() => volRegime({ price: "px", min_periods: 3 } as never), "min_periods", "minPeriods");
  expectUnknownOpt(() => parkinsonVol({ high: "high", low: "low", annual: 252 } as never), "annual", "annualize");
  expectUnknownOpt(() => volDrag({ meanReturn: 0.1, vol: 0.2, mean_return: 0.1 } as never), "mean_return", "meanReturn");
  expectUnknownOpt(() => kellyFraction({ expectedReturn: 0.1, vol: 0.2, max_leverage: 2 } as never), "max_leverage", "maxLeverage");
  expectUnknownOpt(() => bondMetrics({ couponRate: 0.05, yield: 0.04, maturity: 5, freq: 2 } as never), "freq", "frequency");
  expectUnknownOpt(() => bondYtm({ price: "px", couponRate: 0.05, maturity: 5, coupon: 0.05 } as never), "coupon", "couponRate");
  expectUnknownOpt(() => forwardRate({ nearRate: 0.04, farRate: 0.05, nearTime: 1, farTime: 2, compound: "annual" } as never), "compound", "compounding");
  expectUnknownOpt(() => curveButterfly({ short: 0.04, belly: 0.045, long: 0.05, short_weight: 1 } as never), "short_weight", "shortWeight");
  expectUnknownOpt(() => carryRolldown({ yield: 0.05, financingRate: 0.04, modifiedDuration: 4, rolledYield: 0.045, dt: 0.5, finRate: 0.04 } as never), "finRate", "financingRate");
  expectUnknownOpt(() => creditTriangle({ spread: 0.01, recov: 0.4 } as never), "recov", "recovery");
  expectUnknownOpt(() => cdsBasis({ cdsSpread: 0.01, bondSpread: 0.02, cds_spread: 0.01 } as never), "cds_spread", "cdsSpread");
  expectUnknownOpt(() => dts({ spreadDuration: 5, spread: 0.01, spread_duration: 5 } as never), "spread_duration", "spreadDuration");
  expectUnknownOpt(() => zSpread({ price: "px", couponRate: 0.05, maturity: 5, zeroRate: 0.03, zero_rate: 0.03 } as never), "zero_rate", "zeroRate");
  expectUnknownOpt(() => zSpread({ price: "px", cashFlows: [{ time: 1, cashFlow: 105, zero_rate: 0.04 } as never] }), "zero_rate", "zeroRate");
  expectUnknownOpt(() => mertonCredit({ assetValue: 150, debt: 100, rate: 0.04, assetVol: 0.25, time: 1, asset_vol: 0.25 } as never), "asset_vol", "assetVol");
  expectUnknownOpt(() => rollingBeta({ assetReturn: "ret", factorReturn: "fac", factor_return: "fac" } as never), "factor_return", "factorReturn");
  expectUnknownOpt(() => sortino({ returns: 0.01, risk_free: 0 } as never), "risk_free", "riskFree");
  expectUnknownOpt(() => calmar({ returns: 0.01, drawdown: -0.1, annual: 252 } as never), "annual", "annualize");
  expectUnknownOpt(() => informationRatio({ returns: 0.01, benchmark: 0.005, bench: 0.005 } as never), "bench", "benchmark");
});

test("§5.6, L1, L11, S1 [fixture]: Decision 0130 (#394) BS domain NULL guards & desk Greeks, Merton low-leverage debtValue, periodic zSpread base guard, volTargetWeights returns/lagWeights, yieldButterfly, forwardRate aliases, and creditTriangle.riskNeutralPd", () => {
  // 1. bsPrice, bsGreeks, withBsGreeks: domain NULL guards + "desk" convention parity
  db.exec(`CREATE TABLE ${DB}.bs_domain_394 (
    id UInt8, spot Float64, strike Float64, rate Float64, vol Float64, time Float64, kind String
  ) ENGINE = Memory`);
  db.exec(`INSERT INTO ${DB}.bs_domain_394 VALUES
    (1, 100.0, 100.0, 0.05, 0.20, 1.0, 'call'),
    (2, 100.0, 105.0, 0.05, 0.25, 0.5, 'put'),
    (3, 0.0,   100.0, 0.05, 0.20, 1.0, 'call'),
    (4, 100.0, -10.0, 0.05, 0.20, 1.0, 'call'),
    (5, 100.0, 100.0, 0.05, 0.0,  1.0, 'call'),
    (6, 100.0, 100.0, 0.05, 0.20, 0.0, 'put')`);
  const bsDom = tableRef(DB, "bs_domain_394", {
    id: t.UInt8,
    spot: t.Float64,
    strike: t.Float64,
    rate: t.Float64,
    vol: t.Float64,
    time: t.Float64,
    kind: t.String,
  });

  const bsPlan = bsDom
    .assign((r) => {
      const m = bsGreeks({ spot: r.spot, strike: r.strike, rate: r.rate, vol: r.vol, time: r.time, kind: r.kind, convention: "math" });
      const d = bsGreeks({ spot: r.spot, strike: r.strike, rate: r.rate, vol: r.vol, time: r.time, kind: r.kind, convention: "desk" });
      return {
        px: bsPrice({ spot: r.spot, strike: r.strike, rate: r.rate, vol: r.vol, time: r.time, kind: r.kind }),
        m_vega: m.vega,
        m_theta: m.theta,
        m_rho: m.rho,
        m_vanna: m.vanna,
        m_volga: m.volga,
        m_charm: m.charm,
        d_vega: d.vega,
        d_theta: d.theta,
        d_rho: d.rho,
        d_vanna: d.vanna,
        d_volga: d.volga,
        d_charm: d.charm,
      };
    })
    .pipe(withBsGreeks({ spot: "spot", strike: "strike", rate: "rate", vol: "vol", time: "time", kind: "kind", convention: "desk", prefix: "st_" }))
    .sortBy("id");
  assert.equal(planHash(loadPlan(canonicalize(bsPlan.toIR()), { mode: "safe" })), planHash(bsPlan.toIR()));
  const bsRows = db.run(bsPlan);
  for (const idx of [0, 1]) {
    const row = bsRows[idx]!;
    closeTo(row["d_vega"], num(row["m_vega"]) * 0.01, 1e-12, `row ${idx + 1} desk vega`);
    closeTo(row["d_theta"], num(row["m_theta"]) / 365, 1e-12, `row ${idx + 1} desk theta`);
    closeTo(row["d_rho"], num(row["m_rho"]) * 0.01, 1e-12, `row ${idx + 1} desk rho`);
    closeTo(row["d_vanna"], num(row["m_vanna"]) * 0.01, 1e-12, `row ${idx + 1} desk vanna`);
    closeTo(row["d_volga"], num(row["m_volga"]) * 0.0001, 1e-12, `row ${idx + 1} desk volga`);
    closeTo(row["d_charm"], num(row["m_charm"]) / 365, 1e-12, `row ${idx + 1} desk charm`);
    // Staged withBsGreeks({ convention: "desk" }) matches inline bsGreeks({ convention: "desk" }) to <1e-12
    closeTo(row["st_price"], num(row["px"]), 1e-12, `row ${idx + 1} staged price`);
    closeTo(row["st_vega"], num(row["d_vega"]), 1e-12, `row ${idx + 1} staged desk vega`);
    closeTo(row["st_theta"], num(row["d_theta"]), 1e-12, `row ${idx + 1} staged desk theta`);
    closeTo(row["st_rho"], num(row["d_rho"]), 1e-12, `row ${idx + 1} staged desk rho`);
    closeTo(row["st_vanna"], num(row["d_vanna"]), 1e-12, `row ${idx + 1} staged desk vanna`);
    closeTo(row["st_volga"], num(row["d_volga"]), 1e-12, `row ${idx + 1} staged desk volga`);
    closeTo(row["st_charm"], num(row["d_charm"]), 1e-12, `row ${idx + 1} staged desk charm`);
  }
  for (const idx of [2, 3, 4, 5]) {
    const row = bsRows[idx]!;
    for (const k of ["px", "m_vega", "d_vega", "st_price", "st_delta", "st_vega", "st_volga", "st_speed"]) {
      assert.equal(row[k], null, `invalid domain row ${idx + 1} ${k} must be NULL`);
    }
  }

  // 2. mertonCredit: low-leverage firm avoids catastrophic cancellation in debtValue
  db.exec(`CREATE TABLE ${DB}.merton_lowlev_394 (id UInt8, v Float64, d Float64, r Float64, sig Float64, t Float64) ENGINE = Memory`);
  db.exec(`INSERT INTO ${DB}.merton_lowlev_394 VALUES
    (1, 1e16, 100.0, 0.04, 0.20, 1.0),
    (2, 150.0, 100.0, 0.04, 0.25, 1.0)`);
  const mLow = tableRef(DB, "merton_lowlev_394", { id: t.UInt8, v: t.Float64, d: t.Float64, r: t.Float64, sig: t.Float64, t: t.Float64 });
  const mRows = db.run(
    mLow
      .assign((r) => {
        const mc = mertonCredit({ assetValue: r.v, debt: r.d, rate: r.r, assetVol: r.sig, time: r.t });
        return {
          eq: mc.equityValue,
          debt: mc.debtValue,
          spread: mc.impliedSpread,
          rn_pd: mc.riskNeutralPd,
        };
      })
      .sortBy("id"),
  );
  // Low-leverage V=1e16, D=100: direct formula gives exact risk-free PV D*exp(-r*T) instead of catastrophic 0
  // ClickHouse server vectorized SIMD log()/exp() has ~1e-9 relative error (decision 0127), so use 1e-8 tolerance.
  closeTo(mRows[0]!["debt"], 100 * Math.exp(-0.04), 1e-8, "low-leverage Merton debtValue equals D*exp(-r*T)");
  assert.ok(num(mRows[0]!["debt"]) > 0, "low-leverage Merton debtValue > 0");
  assert.ok(num(mRows[0]!["spread"]) >= -1e-8 && num(mRows[0]!["spread"]) < 1e-8, "low-leverage Merton impliedSpread ~ 0");
  closeTo(String(num(mRows[1]!["eq"]) + num(mRows[1]!["debt"])), 150.0, 1e-11, "moderate-leverage Merton E + D = V");

  // 3. zSpread periodic schedule negative-base guard (no NaN, clean non-convergence)
  db.exec(`CREATE TABLE ${DB}.zspread_negbase_394 (id UInt8, px Float64, r Float64) ENGINE = Memory`);
  db.exec(`INSERT INTO ${DB}.zspread_negbase_394 VALUES (1, 100.0, -15.0)`);
  const zsNeg = tableRef(DB, "zspread_negbase_394", { id: t.UInt8, px: t.Float64, r: t.Float64 });
  const zsConstRows = db.run(
    zsNeg.pipe(
      zSpread({
        price: "px",
        compounding: "periodic",
        frequency: 2,
        cashFlows: [
          { time: 0.5, cashFlow: 5, zeroRate: -15.0 },
          { time: 1.0, cashFlow: 105, zeroRate: -15.0 },
        ],
        iterations: 4,
      }),
    ),
  );
  assert.equal(zsConstRows[0]!["z_spread"], null, "constant periodic zSpread with impossible negative base returns NULL");
  assert.equal(zsConstRows[0]!["z_spread_converged"], "false", "constant periodic zSpread does not converge");

  const zsDynRows = db.run(
    zsNeg.pipe(
      zSpread({
        price: "px",
        compounding: "periodic",
        frequency: 2,
        cashFlows: [
          { time: 0.5, cashFlow: 5, zeroRate: "r" },
          { time: 1.0, cashFlow: 105, zeroRate: "r" },
        ],
        iterations: 4,
      }),
    ),
  );
  assert.equal(zsDynRows[0]!["z_spread"], null, "dynamic periodic zSpread with impossible negative base returns NULL");
  assert.equal(zsDynRows[0]!["z_spread_converged"], "false", "dynamic periodic zSpread does not converge");

  // 4. volTargetWeights: returns mode parity + lagWeights causality
  db.exec(`CREATE TABLE ${DB}.vt_394 (sym String, day UInt8, px Float64, ret Nullable(Float64)) ENGINE = Memory`);
  db.exec(`INSERT INTO ${DB}.vt_394 VALUES
    ('EQ', 1, 100.0, NULL),      ('BD', 1, 100.0, NULL),
    ('EQ', 2, 104.0, 0.04),      ('BD', 2, 100.5, 0.005),
    ('EQ', 3, 101.92, -0.02),    ('BD', 3, 101.304, 0.008),
    ('EQ', 4, 107.016, 0.05),    ('BD', 4, 101.101392, -0.002),
    ('EQ', 5, 103.80552, -0.03), ('BD', 5, 101.505797568, 0.004)`);
  const vtTbl = tableRef(DB, "vt_394", { sym: t.String, day: t.UInt8, px: t.Float64, ret: t.Nullable(t.Float64) })
    .expect(law.unique("sym", "day"), { assume: true });
  const vtFromPx = vtTbl
    .pipe(volTargetWeights({ price: "px", method: "simple", by: "sym", orderBy: "day", rows: 3, minPeriods: 2, targetVol: 0.10 }))
    .sortBy("sym", "day");
  const vtFromRet = vtTbl
    .pipe(volTargetWeights({ returns: "ret", by: "sym", orderBy: "day", rows: 3, minPeriods: 2, targetVol: 0.10 }))
    .sortBy("sym", "day");
  const vtLagged = vtTbl
    .pipe(volTargetWeights({ returns: "ret", by: "sym", orderBy: "day", rows: 3, minPeriods: 2, targetVol: 0.10, lagWeights: 1 }))
    .sortBy("sym", "day");
  assert.equal(vtFromRet.checkCausal().ok, true, "volTargetWeights({ returns }) must be causal");
  assert.equal(vtLagged.checkCausal().ok, true, "volTargetWeights({ lagWeights: 1 }) must be causal");
  assert.equal(planHash(loadPlan(canonicalize(vtLagged.toIR()), { mode: "safe" })), planHash(vtLagged.toIR()));
  const pxW = db.run(vtFromPx);
  const retW = db.run(vtFromRet);
  const lagW = db.run(vtLagged);
  for (let i = 0; i < pxW.length; i++) {
    if (pxW[i]!["weight"] === null) {
      assert.equal(retW[i]!["weight"], null);
    } else {
      closeTo(retW[i]!["weight"], num(pxW[i]!["weight"]), 1e-10, `returns vs price weight row ${i}`);
      closeTo(retW[i]!["scaled_weight"], num(pxW[i]!["scaled_weight"]), 1e-10, `returns vs price scaled_weight row ${i}`);
    }
  }
  const eqRet = retW.filter((r) => r.sym === "EQ");
  const eqLag = lagW.filter((r) => r.sym === "EQ");
  assert.equal(eqLag[2]!["weight"], null, "lagWeights=1 shifts first valid day 3 weight to day 4");
  closeTo(eqLag[3]!["weight"], num(eqRet[2]!["weight"]), 1e-12, "lagWeights=1 day 4 weight == unlagged day 3");
  closeTo(eqLag[4]!["scaled_weight"], num(eqRet[3]!["scaled_weight"]), 1e-12, "lagWeights=1 day 5 scaled_weight == unlagged day 4");
  assert.throws(() => volTargetWeights({ price: "px", returns: "ret", by: "sym", orderBy: "day" } as never), /E-TYPE|either/);
  assert.throws(() => volTargetWeights({ returns: "ret", method: "log", by: "sym", orderBy: "day" } as never), /method/);
  assert.throws(() => volTargetWeights({ returns: "ret", by: "sym", orderBy: "day", lagWeights: -1 } as never), /lagWeights/);

  // 5. yieldButterfly / curveButterfly, forwardRate aliases, creditTriangle.riskNeutralPd
  assert.equal(yieldButterfly, curveButterfly);
  assert.equal(qf.yieldButterfly, yieldButterfly);
  const harmRows = db.run(
    bsDom
      .filter((r) => r.id.eq(1))
      .assign(() => {
        const bfBelly = yieldButterfly({ short: 0.04, belly: 0.045, long: 0.048 });
        const bfWings = yieldButterfly({ short: 0.04, belly: 0.045, long: 0.048, convention: "wings" });
        const ct = creditTriangle({ spread: 0.012, recovery: 0.4, horizon: 5 });
        return {
          bf_belly: bfBelly.butterfly,
          bf_wings: bfWings.butterfly,
          fwd_cont: forwardRate({ nearRate: 0.04, farRate: 0.05, nearTime: 2, farTime: 5, compounding: "continuous" }),
          fwd_lin: forwardRate({ nearRate: 0.04, farRate: 0.05, nearTime: 2, farTime: 5, compounding: "linear" }),
          fwd_ann: forwardRate({ nearRate: 0.04, farRate: 0.05, nearTime: 2, farTime: 5, compounding: "annual" }),
          fwd_cmp: forwardRate({ nearRate: 0.04, farRate: 0.05, nearTime: 2, farTime: 5, compounding: "compound" }),
          fwd_bad_base: forwardRate({ nearRate: -1.5, farRate: 0.05, nearTime: 2, farTime: 5, compounding: "annual" }),
          ct_rn: ct.riskNeutralPd,
          ct_def: ct.defaultProb,
        };
      }),
  );
  const h = harmRows[0]!;
  closeTo(h["bf_belly"], 2 * 0.045 - (0.04 + 0.048), 1e-12, "yieldButterfly belly convention");
  closeTo(h["bf_wings"], -num(h["bf_belly"]), 1e-12, "yieldButterfly wings convention is exact negation");
  closeTo(h["fwd_lin"], num(h["fwd_cont"]), 1e-12, "forwardRate linear === continuous");
  closeTo(h["fwd_cmp"], num(h["fwd_ann"]), 1e-12, "forwardRate compound === annual");
  assert.equal(h["fwd_bad_base"], null, "forwardRate non-positive annual base -> NULL");
  closeTo(h["ct_rn"], num(h["ct_def"]), 1e-15, "creditTriangle riskNeutralPd === defaultProb");
});

test("§8.3, §13, L11 [fixture]: Decision 0131 (#396) qf.volTargetWeights (targetVol) and qf.zSpread (bond mode) surface A-MODEL-ASSUMPTION in ledger() and advise() and round-trip canonical IR", () => {
  const pxTbl = tableRef(DB, "px_396", {
    sym: t.String,
    day: t.Date,
    px: t.Float64,
  }).withRoles({ entityKeys: ["sym"], eventTime: "day", uniqueOrder: true });

  const vtScaled = pxTbl.pipe(volTargetWeights({ price: "px", by: "sym", on: "day", rows: 5, targetVol: 0.1 }));
  const vtEntries = vtScaled.ledger().entries.filter((e) => e.source === "model");
  assert.equal(vtEntries.length, 1);
  assert.equal(vtEntries[0]!.verdict, "assumed");
  assert.match(vtEntries[0]!.what, /qf\.volTargetWeights: diagonal \(zero-correlation\) portfolio volatility proxy/);
  const vtAdv = vtScaled.advise().filter((a) => a.code === "A-MODEL-ASSUMPTION");
  assert.equal(vtAdv.length, 1);
  assert.equal(vtAdv[0]!.message, vtEntries[0]!.what);
  assert.equal(planHash(loadPlan(canonicalize(vtScaled.toIR()), { mode: "safe" })), planHash(vtScaled.toIR()));

  // Without targetVol: no diagonal-vol portfolio assumption recorded.
  const vtPlain = pxTbl.pipe(volTargetWeights({ price: "px", by: "sym", on: "day", rows: 5 }));
  assert.equal(vtPlain.ledger().entries.filter((e) => e.source === "model").length, 0);
  assert.equal(vtPlain.advise().filter((a) => a.code === "A-MODEL-ASSUMPTION").length, 0);

  // zSpread bond mode records flat zeroRate G-spread approximation; cashFlows mode does not.
  const bondTbl = tableRef(DB, "bonds_396", {
    id: t.UInt32,
    px: t.Float64,
    c: t.Float64,
    T: t.Float64,
    z0: t.Float64,
  });
  const zsBond = bondTbl.pipe(zSpread({ price: "px", couponRate: "c", maturity: "T", zeroRate: "z0", iterations: 4 }));
  const zsEntries = zsBond.ledger().entries.filter((e) => e.source === "model");
  assert.equal(zsEntries.length, 1);
  assert.equal(zsEntries[0]!.verdict, "assumed");
  assert.match(zsEntries[0]!.what, /qf\.zSpread\(bond\): flat zeroRate scalar/);
  assert.ok(zsBond.advise().some((a) => a.code === "A-MODEL-ASSUMPTION" && a.message.includes("G-spread")));
  assert.equal(planHash(loadPlan(canonicalize(zsBond.toIR()), { mode: "safe" })), planHash(zsBond.toIR()));

  const zsCurve = bondTbl.pipe(
    zSpread({
      price: "px",
      cashFlows: [
        { time: 1, cashFlow: 5, zeroRate: 0.03 },
        { time: 2, cashFlow: 105, zeroRate: 0.035 },
      ],
      iterations: 4,
    }),
  );
  assert.equal(zsCurve.ledger().entries.filter((e) => e.source === "model").length, 0);
  assert.equal(zsCurve.advise().filter((a) => a.code === "A-MODEL-ASSUMPTION").length, 0);
});

test("S1, S17, L11 [fixture]: Decision 0132 (#397) qf tail risk & distribution helpers (varHistorical, cvar, skewness, kurtosis, cagr, maxDrawdownDuration) on ClickHouse", () => {
  assert.equal(qf.varHistorical, varHistorical);
  assert.equal(qf.cvar, cvar);
  assert.equal(qf.skewness, skewness);
  assert.equal(qf.kurtosis, kurtosis);
  assert.equal(qf.cagr, cagr);
  assert.equal(qf.maxDrawdownDuration, maxDrawdownDuration);

  db.exec(`CREATE TABLE ${DB}.tail_397 (grp String, r Nullable(Float64)) ENGINE = Memory`);
  db.exec(`INSERT INTO ${DB}.tail_397 VALUES
    ('sym', -0.10), ('sym', -0.10), ('sym', 0.10), ('sym', 0.10),
    ('skew', 0.01), ('skew', 0.02), ('skew', 0.02), ('skew', 0.10),
    ('tail', -0.20), ('tail', -0.10), ('tail', -0.05), ('tail', 0.01), ('tail', 0.02), ('tail', 0.03), ('tail', 0.04), ('tail', 0.05),
    ('const', 0.05), ('const', 0.05), ('const', 0.05), ('const', 0.05),
    ('small2', 0.01), ('small2', 0.02),
    ('small3', 0.01), ('small3', 0.02), ('small3', 0.05),
    ('wipeout', 0.10), ('wipeout', -1.00), ('wipeout', 0.05),
    ('allnull', NULL)`);

  const tbl = tableRef(DB, "tail_397", { grp: t.String, r: t.Nullable(t.Float64) });
  const aggPlan = tbl
    .groupBy("grp")
    .agg((r) => ({
      var95_loss: varHistorical({ returns: r.r, confidence: 0.95 }),
      var75_ret: varHistorical({ returns: r.r, confidence: 0.75, sign: "return" }),
      sk: skewness({ returns: r.r }),
      kurt_ex: kurtosis({ returns: r.r }),
      kurt_raw: kurtosis({ returns: r.r, excess: false }),
      cagr12: cagr({ returns: r.r, annualize: 12 }),
    }))
    .sortBy("grp");
  assert.equal(planHash(loadPlan(canonicalize(aggPlan.toIR()), { mode: "safe" })), planHash(aggPlan.toIR()));
  const aggRows = db.run(aggPlan);
  const byGrp = Object.fromEntries(aggRows.map((r) => [String(r["grp"]), r]));

  // Symmetric Bernoulli {-0.1, -0.1, +0.1, +0.1}: skew = 0, raw kurt = 1, excess kurt = -2
  closeTo(byGrp["sym"]!["sk"], 0.0, 1e-12, "symmetric skewness == 0");
  closeTo(byGrp["sym"]!["kurt_raw"], 1.0, 1e-12, "symmetric raw kurtosis == 1");
  closeTo(byGrp["sym"]!["kurt_ex"], -2.0, 1e-12, "symmetric excess kurtosis == -2");
  // ClickHouse server vectorized SIMD log()/exp() has ~1e-9 relative error (decision 0127), amplified by annualize=12.
  closeTo(byGrp["sym"]!["cagr12"], Math.exp((Math.log(0.9) + Math.log(1.1)) * 6) - 1, 1e-8, "sym geometric CAGR");

  // Right-skewed [0.01, 0.02, 0.02, 0.10]
  const xs = [0.01, 0.02, 0.02, 0.1];
  const mu = xs.reduce((a, b) => a + b, 0) / xs.length;
  const m2 = xs.reduce((a, b) => a + (b - mu) ** 2, 0) / xs.length;
  const m3 = xs.reduce((a, b) => a + (b - mu) ** 3, 0) / xs.length;
  const m4 = xs.reduce((a, b) => a + (b - mu) ** 4, 0) / xs.length;
  closeTo(byGrp["skew"]!["sk"], m3 / m2 ** 1.5, 1e-10, "moment skewness matches exact formula");
  closeTo(byGrp["skew"]!["kurt_ex"], m4 / m2 ** 2 - 3, 1e-10, "excess kurtosis matches exact formula");
  closeTo(byGrp["skew"]!["kurt_raw"], m4 / m2 ** 2, 1e-10, "raw kurtosis matches exact formula");

  // NULL guards: const (zero std), small2 (<3), small3 (<4 for kurt), wipeout (1+r<=0), allnull
  assert.equal(byGrp["const"]!["sk"], null, "zero-variance skewness -> NULL");
  assert.equal(byGrp["const"]!["kurt_ex"], null, "zero-variance kurtosis -> NULL");
  assert.equal(byGrp["small2"]!["sk"], null, "n=2 skewness -> NULL");
  assert.equal(byGrp["small2"]!["kurt_ex"], null, "n=2 kurtosis -> NULL");
  assert.ok(byGrp["small3"]!["sk"] !== null, "n=3 skewness defined");
  assert.equal(byGrp["small3"]!["kurt_ex"], null, "n=3 kurtosis -> NULL");
  assert.equal(byGrp["wipeout"]!["cagr12"], null, "cagr with -100% wipeout -> NULL");
  assert.equal(byGrp["allnull"]!["var95_loss"], null, "allnull var -> NULL");
  assert.equal(byGrp["allnull"]!["sk"], null, "allnull skew -> NULL");
  assert.equal(byGrp["allnull"]!["cagr12"], null, "allnull cagr -> NULL");

  // Historical VaR loss vs return sign on 'tail'
  closeTo(byGrp["tail"]!["var75_ret"], -num(db.run(tbl.filter((r) => r.grp.eq("tail")).agg((r) => ({ v: varHistorical({ returns: r.r, confidence: 0.75, sign: "loss" }) })))[0]!["v"]), 1e-12, "varHistorical loss sign == -return sign");

  // CVaR grouped & global & fixed threshold
  const cvarGrouped = tbl
    .filter((r) => r.grp.isIn(["tail", "sym", "allnull"]))
    .pipe(cvar({ returns: "r", confidence: 0.75, by: "grp", prefix: "es_" }))
    .sortBy("grp");
  assert.equal(planHash(loadPlan(canonicalize(cvarGrouped.toIR()), { mode: "safe" })), planHash(cvarGrouped.toIR()));
  const cvarRows = db.run(cvarGrouped);
  const cvarByGrp = Object.fromEntries(cvarRows.map((r) => [String(r["grp"]), r]));
  // tail has 8 sorted values [-0.20, -0.10, -0.05, 0.01, 0.02, 0.03, 0.04, 0.05]; 25th pctile falls between -0.10 and -0.05 -> tail_obs = 2 (-0.20, -0.10), cvar = 0.15!
  assert.equal(Number(cvarByGrp["tail"]!["es_tail_obs"]), 2);
  closeTo(cvarByGrp["tail"]!["es_cvar"], 0.15, 1e-12, "grouped CVaR equals exact tail mean loss");
  assert.ok(num(cvarByGrp["tail"]!["es_cvar"]) >= num(cvarByGrp["tail"]!["es_var"]), "CVaR >= VaR");
  assert.equal(cvarByGrp["allnull"]!["es_cvar"], null, "allnull CVaR -> NULL");
  assert.equal(Number(cvarByGrp["allnull"]!["es_tail_obs"]), 0);

  // CVaR global with fixed threshold & return sign
  const cvarGlobal = tbl
    .filter((r) => r.grp.eq("tail"))
    .pipe(cvar({ returns: "r", threshold: -0.05, sign: "return" }));
  const gRow = db.run(cvarGlobal)[0]!;
  assert.equal(Number(gRow["tail_obs"]), 3);
  closeTo(gRow["var"], -0.05, 1e-12, "fixed threshold var in return sign");
  closeTo(gRow["cvar"], (-0.2 - 0.1 - 0.05) / 3, 1e-12, "fixed threshold cvar in return sign");

  // maxDrawdownDuration: causal running underwater bars & max underwater bars
  db.exec(`CREATE TABLE ${DB}.mdd_397 (asset String, d Date, nav Float64) ENGINE = Memory`);
  db.exec(`INSERT INTO ${DB}.mdd_397 VALUES
    ('A', '2025-01-01', 100.0),
    ('A', '2025-01-02', 110.0),
    ('A', '2025-01-03', 105.0),
    ('A', '2025-01-04', 102.0),
    ('A', '2025-01-05', 110.0),
    ('A', '2025-01-06', 108.0),
    ('A', '2025-01-07', 120.0)`);
  const mddTbl = tableRef(DB, "mdd_397", { asset: t.String, d: t.Date, nav: t.Float64 }).withRoles({
    eventTime: "d",
    entityKeys: ["asset"],
    uniqueOrder: true,
  });
  const mddPlan = mddTbl.pipe(maxDrawdownDuration({ value: "nav", by: "asset", orderBy: "d", prefix: "dd_" })).sortBy("d");
  assert.equal(mddPlan.checkCausal().ok, true, "maxDrawdownDuration must pass checkCausal()");
  assert.equal(planHash(loadPlan(canonicalize(mddPlan.toIR()), { mode: "safe" })), planHash(mddPlan.toIR()));
  const mddRows = db.run(mddPlan);
  assert.deepEqual(
    mddRows.map((r) => Number(r["dd_underwater_bars"])),
    [0, 0, 1, 2, 0, 1, 0],
  );
  assert.deepEqual(
    mddRows.map((r) => Number(r["dd_max_underwater_bars"])),
    [0, 0, 1, 2, 2, 2, 2],
  );

  // Validation guards
  assert.throws(() => varHistorical({ returns: 0.01, confidence: 1.0 }), /E-TYPE|confidence/);
  assert.throws(() => cvar({ returns: "r", sign: "bad" as never }), /sign/);
  assert.throws(() => cagr({ returns: 0.01, annualize: 0 }), /annualize/);
});

test("S1, S17, L11 [fixture]: Decision 0132 (#397) qf.portfolioReturns enforces lagged weights, turnover/cost drag, NAV, and diversification ratio causally on ClickHouse", () => {
  assert.equal(qf.portfolioReturns, portfolioReturns);

  db.exec(`CREATE TABLE ${DB}.port_panel_397 (
    asset String,
    date Date,
    ret Float64,
    w Float64
  ) ENGINE = Memory`);
  db.exec(`INSERT INTO ${DB}.port_panel_397 VALUES
    ('A', '2025-01-01',  0.02, 0.6), ('B', '2025-01-01', -0.02, 0.4),
    ('A', '2025-01-02',  0.03, 0.5), ('B', '2025-01-02', -0.01, 0.5),
    ('A', '2025-01-03', -0.02, 0.5), ('B', '2025-01-03',  0.04, 0.5),
    ('A', '2025-01-04',  0.04, 0.7), ('B', '2025-01-04', -0.03, 0.3),
    ('A', '2025-01-05', -0.01, 0.7), ('B', '2025-01-05',  0.02, 0.3)`);

  const panel = tableRef(DB, "port_panel_397", {
    asset: t.String,
    date: t.Date,
    ret: t.Float64,
    w: t.Float64,
  }).withRoles({ eventTime: "date", entityKeys: ["asset"], uniqueOrder: true });

  const port = panel.pipe(
    portfolioReturns({
      returns: "ret",
      weight: "w",
      asset: "asset",
      orderBy: "date",
      costBps: 10,
      volRows: 3,
      annualize: 252,
    }),
  );
  assert.equal(port.checkCausal().ok, true, "portfolioReturns must pass checkCausal()");
  assert.equal(planHash(loadPlan(canonicalize(port.toIR()), { mode: "safe" })), planHash(port.toIR()));

  // Downstream composition with drawdown & maxDrawdownDuration works with zero E-ORDER errors
  const withDd = port.pipe(drawdown({ value: "nav", orderBy: "date" })).pipe(maxDrawdownDuration({ value: "nav", orderBy: "date" }));
  assert.equal(withDd.checkCausal().ok, true);

  const rows = db.run(port.sortBy("date"));
  assert.equal(rows.length, 5);
  // Day 1 (lagWeights=1): no executed weight yet -> gross/net NULL, nav = 100
  assert.equal(rows[0]!["gross_return"], null);
  assert.equal(rows[0]!["net_return"], null);
  closeTo(rows[0]!["nav"], 100.0, 1e-12, "day 1 base NAV = 100");
  // Day 2: uses day 1 weights (A=0.6, B=0.4) on day 2 returns (A=0.03, B=-0.01) => 0.014, first executed bar turnover = 0
  closeTo(rows[1]!["gross_return"], 0.014, 1e-12, "day 2 lagged gross return");
  closeTo(rows[1]!["turnover"], 0.0, 1e-12, "day 2 first executed bar turnover == 0");
  closeTo(rows[1]!["cost"], 0.0, 1e-12, "day 2 cost == 0");
  closeTo(rows[1]!["net_return"], 0.014, 1e-12, "day 2 net return");
  closeTo(rows[1]!["nav"], 101.4, 1e-10, "day 2 compounded NAV");
  closeTo(rows[1]!["gross_leverage"], 1.0, 1e-12, "day 2 gross leverage");
  // Day 3: uses day 2 weights (A=0.5, B=0.5) => gross = 0.01, turnover = |0.5-0.6|+|0.5-0.4| = 0.20, cost = 0.20 * 10bps = 0.0002
  closeTo(rows[2]!["gross_return"], 0.01, 1e-12, "day 3 gross return");
  closeTo(rows[2]!["turnover"], 0.2, 1e-12, "day 3 turnover");
  closeTo(rows[2]!["cost"], 0.0002, 1e-12, "day 3 transaction cost");
  closeTo(rows[2]!["net_return"], 0.0098, 1e-12, "day 3 net return");
  closeTo(rows[2]!["nav"], 101.4 * 1.0098, 1e-10, "day 3 compounded NAV");
  // Anti-correlated assets A and B must show diversification_ratio > 1
  assert.ok(num(rows[2]!["realized_vol"]) > 0, "rolling realized_vol > 0");
  assert.ok(num(rows[2]!["diversification_ratio"]) > 1.0, "anti-correlated portfolio has diversification_ratio > 1");
  assert.ok(num(rows[4]!["diversification_ratio"]) > 1.0, "day 5 diversification_ratio > 1");

  // Validation guards
  assert.throws(() => panel.pipe(portfolioReturns({ returns: "ret", weight: "w", asset: "asset", orderBy: "date", lagWeights: -1 })), /lagWeights/);
  assert.throws(() => panel.pipe(portfolioReturns({ returns: "ret", weight: "w", asset: "asset", orderBy: "date", costBps: -5 })), /costBps/);
  assert.throws(() => panel.pipe(portfolioReturns({ returns: "ret", weight: "w", asset: "asset", orderBy: "date", volRows: 1 })), /volRows/);
});

test("L13, L11 [fixture]: Decision 0132 (#397) qf.mertonInvert recovers firm (V, sigma_V, DD, PD) to <1e-6 across IG/HY/distressed firms on ClickHouse", () => {
  assert.equal(qf.mertonInvert, mertonInvert);

  db.exec(`CREATE TABLE ${DB}.kmv_firms_397 (
    name String,
    V Float64,
    sigV Float64,
    D Float64,
    r Float64,
    T Float64,
    mu Float64
  ) ENGINE = Memory`);
  db.exec(`INSERT INTO ${DB}.kmv_firms_397 VALUES
    ('IG',     200.0, 0.20, 100.0, 0.04, 1.0, 0.08),
    ('HY',     130.0, 0.30, 100.0, 0.05, 1.0, 0.09),
    ('Dist',    95.0, 0.45, 100.0, 0.05, 1.0, 0.05),
    ('Deep',    75.0, 0.55, 100.0, 0.04, 2.0, 0.04),
    ('Long5Y', 150.0, 0.25, 100.0, 0.04, 5.0, 0.07)`);

  const firms = tableRef(DB, "kmv_firms_397", {
    name: t.String,
    V: t.Float64,
    sigV: t.Float64,
    D: t.Float64,
    r: t.Float64,
    T: t.Float64,
    mu: t.Float64,
  });

  const inverted = firms
    .assign((r) => {
      const m = mertonCredit({ assetValue: r.V, debt: r.D, rate: r.r, assetVol: r.sigV, time: r.T, drift: r.mu });
      return {
        E: m.equityValue,
        sigE: normCdf(m.d1).mul(r.sigV).mul(r.V).div(m.equityValue),
        ref_dd: m.distanceToDefault,
        ref_pd: m.riskNeutralPd,
      };
    })
    .pipe(
      mertonInvert({
        equityValue: "E",
        equityVol: "sigE",
        debt: "D",
        rate: "r",
        time: "T",
        drift: "mu",
        prefix: "kmv_",
      }),
    );

  assert.equal(planHash(loadPlan(canonicalize(inverted.toIR()), { mode: "safe" })), planHash(inverted.toIR()));
  const rows = db.run(inverted);
  assert.equal(rows.length, 5);
  for (const row of rows) {
    assert.equal(boolVal(row["kmv_converged"]), true, `${row["name"]} must converge`);
    closeTo(row["kmv_asset_value"], num(row["V"]), 1e-6, `${row["name"]} asset_value recovery`);
    closeTo(row["kmv_asset_vol"], num(row["sigV"]), 1e-6, `${row["name"]} asset_vol recovery`);
    closeTo(row["kmv_distance_to_default"], num(row["ref_dd"]), 1e-6, `${row["name"]} DD recovery`);
    closeTo(row["kmv_risk_neutral_pd"], num(row["ref_pd"]), 1e-6, `${row["name"]} PD recovery`);
  }

  // Invalid / NULL / NaN inputs -> converged = false and NULL outputs
  db.exec(`CREATE TABLE ${DB}.kmv_bad_397 (
    name String,
    E Nullable(Float64),
    sigE Nullable(Float64),
    D Float64,
    r Nullable(Float64),
    T Float64
  ) ENGINE = Memory`);
  db.exec(`INSERT INTO ${DB}.kmv_bad_397 VALUES
    ('negE',  -10.0, 0.3, 100.0, 0.04,  1.0),
    ('zeroS',  50.0, 0.0, 100.0, 0.04,  1.0),
    ('nullE',  NULL, 0.3, 100.0, 0.04,  1.0),
    ('nullR',  50.0, 0.3, 100.0, NULL,  1.0),
    ('nanS',   50.0, nan, 100.0, 0.04,  1.0),
    ('negT',   50.0, 0.3, 100.0, 0.04, -1.0)`);
  const badTbl = tableRef(DB, "kmv_bad_397", {
    name: t.String,
    E: t.Nullable(t.Float64),
    sigE: t.Nullable(t.Float64),
    D: t.Float64,
    r: t.Nullable(t.Float64),
    T: t.Float64,
  });
  const badRows = db.run(badTbl.pipe(mertonInvert({ equityValue: "E", equityVol: "sigE", debt: "D", rate: "r", time: "T" })));
  for (const row of badRows) {
    assert.equal(boolVal(row["converged"]), false, `${row["name"]} must not converge`);
    assert.equal(row["asset_value"], null, `${row["name"]} asset_value -> NULL`);
    assert.equal(row["asset_vol"], null, `${row["name"]} asset_vol -> NULL`);
    assert.equal(row["distance_to_default"], null, `${row["name"]} DD -> NULL`);
    assert.equal(row["risk_neutral_pd"], null, `${row["name"]} PD -> NULL`);
  }

  // Linear AST growth check (L13)
  const sql4 = badTbl.pipe(mertonInvert({ equityValue: "E", equityVol: "sigE", debt: "D", rate: "r", time: "T", iterations: 4 })).sql().sql.length;
  const sql8 = badTbl.pipe(mertonInvert({ equityValue: "E", equityVol: "sigE", debt: "D", rate: "r", time: "T", iterations: 8 })).sql().sql.length;
  assert.ok(sql8 < sql4 * 2.5, `mertonInvert SQL must grow linearly (4 iters=${sql4} B, 8 iters=${sql8} B)`);
});

test("L11 [fixture]: Decision 0132 (#397) qf.stressGrid computes multi-factor Taylor P&L decomposition and scenario rollups in one ClickHouse pass", () => {
  assert.equal(qf.stressGrid, stressGrid);

  db.exec(`CREATE TABLE ${DB}.sg_hold_397 (
    book String,
    mv Float64,
    dv01 Nullable(Float64),
    conv Nullable(Float64),
    sd Nullable(Float64),
    cs01 Nullable(Float64),
    delta Nullable(Float64),
    gamma Nullable(Float64),
    vega Nullable(Float64),
    fx Nullable(Float64)
  ) ENGINE = Memory`);
  db.exec(`INSERT INTO ${DB}.sg_hold_397 VALUES
    ('FI', 1000000.0, 500.0, 40.0, 4.5, 450.0, NULL, NULL,   NULL, 200000.0),
    ('EQ', 2000000.0,  NULL, NULL, NULL, NULL,  1.0,  0.5, 1500.0, 500000.0)`);

  db.exec(`CREATE TABLE ${DB}.sg_scen_397 (
    scenario String,
    r_bps Float64,
    s_bps Float64,
    eq Float64,
    vol Float64,
    fx Float64
  ) ENGINE = Memory`);
  db.exec(`INSERT INTO ${DB}.sg_scen_397 VALUES
    ('Crash',   -50.0, 150.0, -0.20, 12.0, -0.08),
    ('RatesUp', 100.0,  25.0, -0.05,  3.0,  0.02)`);

  const hold = tableRef(DB, "sg_hold_397", {
    book: t.String,
    mv: t.Float64,
    dv01: t.Nullable(t.Float64),
    conv: t.Nullable(t.Float64),
    sd: t.Nullable(t.Float64),
    cs01: t.Nullable(t.Float64),
    delta: t.Nullable(t.Float64),
    gamma: t.Nullable(t.Float64),
    vega: t.Nullable(t.Float64),
    fx: t.Nullable(t.Float64),
  });
  const scen = tableRef(DB, "sg_scen_397", {
    scenario: t.String,
    r_bps: t.Float64,
    s_bps: t.Float64,
    eq: t.Float64,
    vol: t.Float64,
    fx: t.Float64,
  });

  // 1. Grouped scenario ladder using spreadDuration
  const ladder = stressGrid(hold, scen, {
    marketValue: "mv",
    dv01: "dv01",
    convexity: "conv",
    spreadDuration: "sd",
    delta: "delta",
    gamma: "gamma",
    vega: "vega",
    fxExposure: "fx",
    rateShockBps: "r_bps",
    spreadShockBps: "s_bps",
    equityShockPct: "eq",
    volShockPts: "vol",
    fxShockPct: "fx",
    groupBy: ["scenario"],
  }).sortBy("scenario");
  assert.equal(planHash(loadPlan(canonicalize(ladder.toIR()), { mode: "safe" })), planHash(ladder.toIR()));
  const rows = db.run(ladder);
  assert.equal(rows.length, 2);
  // Crash: rate=+25500, credit=-67500, equity=-380000, vol=+18000, fx=-56000, total=-460000
  closeTo(rows[0]!["rate_pnl"], 25500, 1e-9, "Crash rate_pnl");
  closeTo(rows[0]!["credit_pnl"], -67500, 1e-9, "Crash credit_pnl");
  closeTo(rows[0]!["equity_pnl"], -380000, 1e-9, "Crash equity_pnl");
  closeTo(rows[0]!["vol_pnl"], 18000, 1e-9, "Crash vol_pnl");
  closeTo(rows[0]!["fx_pnl"], -56000, 1e-9, "Crash fx_pnl");
  closeTo(rows[0]!["total_pnl"], -460000, 1e-9, "Crash total_pnl");
  // RatesUp: rate=-48000, credit=-11250, equity=-98750, vol=+4500, fx=+14000, total=-139500
  closeTo(rows[1]!["rate_pnl"], -48000, 1e-9, "RatesUp rate_pnl");
  closeTo(rows[1]!["credit_pnl"], -11250, 1e-9, "RatesUp credit_pnl");
  closeTo(rows[1]!["equity_pnl"], -98750, 1e-9, "RatesUp equity_pnl");
  closeTo(rows[1]!["vol_pnl"], 4500, 1e-9, "RatesUp vol_pnl");
  closeTo(rows[1]!["fx_pnl"], 14000, 1e-9, "RatesUp fx_pnl");
  closeTo(rows[1]!["total_pnl"], -139500, 1e-9, "RatesUp total_pnl");

  // 2. Per-holding (ungrouped) grid with cs01 & notional alias
  const perHolding = stressGrid(hold, scen, {
    notional: "mv",
    cs01: "cs01",
    spreadShockBps: "s_bps",
    prefix: "s_",
  });
  const phRows = db.run(perHolding);
  assert.equal(phRows.length, 4, "2 holdings x 2 scenarios = 4 rows");
  const fiCrash = phRows.find((r) => r["book"] === "FI" && r["scenario"] === "Crash")!;
  closeTo(fiCrash["s_credit_pnl"], -450 * 150, 1e-9, "cs01 credit P&L");
  closeTo(fiCrash["s_total_pnl"], -450 * 150, 1e-9, "cs01 total P&L");

  // 3. Validation guards
  assert.throws(() => stressGrid(hold, scen, { marketValue: "mv", notional: "mv" }), /at most one/);
  assert.throws(() => stressGrid(hold, scen, { cs01: "cs01", spreadDuration: "sd", marketValue: "mv" }), /at most one/);
  assert.throws(() => stressGrid(hold, scen, { delta: "delta", equityShockPct: "eq" }), /marketValue/);
});

test("§5.6 [fixture]: packs/qf validates Frame arguments across direct functions and FrameFn closures (#412), bsGreeks missing opts, and non-string prefix", () => {
  const expectTypeErr = (fn: () => unknown, pattern?: RegExp): void => {
    assert.throws(fn, (err: unknown) => {
      assert.ok(err instanceof ChdfError, `expected ChdfError, got ${String(err)}`);
      assert.equal(err.code, "E-TYPE", `expected E-TYPE, got ${err.code}: ${err.message}`);
      if (pattern) assert.match(err.message, pattern);
      return true;
    });
  };

  const f = tableRef(DB, "qf_val_dummy", {
    sym: t.String,
    ts: t.DateTime64(3, "UTC"),
    px: t.Float64,
    bid: t.Float64,
    ask: t.Float64,
    scenario: t.String,
    mv: t.Float64,
  });
  const badFrames: unknown[] = [undefined, null, 123, "frame", {}, []];

  // 1. Direct Frame-taking functions reject non-Frame args with E-TYPE (decision 0190, decision 0228)
  for (const bad of badFrames) {
    expectTypeErr(() => executionVsMid(bad as never, f), /Frame/);
    if (bad !== undefined && !(typeof bad === "object" && bad !== null && !Array.isArray(bad))) {
      expectTypeErr(() => executionVsMid(f, bad as never), /Frame/);
    }
    expectTypeErr(() => executionVsMid(f, bad as never, {}), /Frame/);
    expectTypeErr(() => stressGrid(bad as never, f), /Frame/);
    if (bad !== undefined && !(typeof bad === "object" && bad !== null && !Array.isArray(bad))) {
      expectTypeErr(() => stressGrid(f, bad as never), /Frame/);
    }
    expectTypeErr(() => stressGrid(f, bad as never, {}), /Frame/);
  }

  // 2. All FrameFn closures (including curried executionVsMid/stressGrid & all-constant solver configs) reject non-Frame args with E-TYPE
  type ValS = {
    readonly sym: { readonly dtype: any; readonly nullable: false };
    readonly ts: { readonly dtype: any; readonly nullable: false };
    readonly px: { readonly dtype: any; readonly nullable: false };
    readonly bid: { readonly dtype: any; readonly nullable: false };
    readonly ask: { readonly dtype: any; readonly nullable: false };
  };
  const frameFns: readonly ((frame: unknown) => unknown)[] = [
    executionVsMid(f) as never,
    executionVsMid(f, {}) as never,
    stressGrid(f) as never,
    stressGrid(f, {}) as never,
    withBsGreeks({ spot: 100, strike: 100, rate: 0.05, vol: 0.2, time: 1 }) as never,
    solveRoot({ f: (_r, x) => x.sub(2), initial: 1 }) as never,
    impliedVol({ price: 10, spot: 100, strike: 100, rate: 0.05, time: 1 }) as never,
    drawdown<ValS, "px">({ value: "px", orderBy: "ts" }) as never,
    realizedVol<ValS, "px">({ price: "px", orderBy: "ts" }) as never,
    volRegime<ValS, "px">({ price: "px", orderBy: "ts" }) as never,
    parkinsonVol<ValS, "ask", "bid">({ high: "ask", low: "bid", orderBy: "ts" }) as never,
    bondYtm({ price: 100, couponRate: 0.05, maturity: 5 }) as never,
    zSpread({ price: 100, couponRate: 0.05, maturity: 5, zeroRate: 0.03 }) as never,
    zSpread({ price: 100, cashFlows: [{ time: 1, cashFlow: 105, zeroRate: 0.03 }] }) as never,
    volTargetWeights<ValS, "px">({ price: "px", by: "sym", on: "ts" }) as never,
    rollingBeta<ValS, "px", "bid">({ assetReturn: "px", factorReturn: "bid", orderBy: "ts" }) as never,
    cvar<ValS, "px">({ returns: "px" }) as never,
    maxDrawdownDuration<ValS, "px">({ value: "px", orderBy: "ts" }) as never,
    portfolioReturns<ValS, "px", "bid", "ts">({ returns: "px", weight: "bid", asset: "sym", on: "ts" }) as never,
    mertonInvert({ equityValue: 50, equityVol: 0.4, debt: 80, rate: 0.05, time: 1 }) as never,
  ];
  for (const fn of frameFns) {
    for (const bad of badFrames) {
      expectTypeErr(() => fn(bad), /Frame/);
    }
  }

  // 3. bsGreeks missing/null opts and invalid kind throw E-TYPE (never raw TypeError)
  expectTypeErr(() => (bsGreeks as () => unknown)());
  expectTypeErr(() => bsGreeks(undefined as never));
  expectTypeErr(() => bsGreeks(null as never));
  expectTypeErr(() => bsGreeks({ spot: 100, strike: 100, rate: 0.05, vol: 0.2, time: 1, kind: 123 as never }));

  // 4. Non-string prefix rejected across all prefix-accepting qf exports
  for (const badPrefix of [123, null, true, {}]) {
    expectTypeErr(() => withBsGreeks({ spot: 100, strike: 100, rate: 0.05, vol: 0.2, time: 1, prefix: badPrefix as never }), /prefix/);
    expectTypeErr(() => drawdown<ValS, "px">({ value: "px", prefix: badPrefix as never }), /prefix/);
    expectTypeErr(() => volRegime<ValS, "px">({ price: "px", prefix: badPrefix as never }), /prefix/);
    expectTypeErr(() => volTargetWeights<ValS, "px">({ price: "px", by: "sym", on: "ts", prefix: badPrefix as never }), /prefix/);
    expectTypeErr(() => rollingBeta<ValS, "px", "bid">({ assetReturn: "px", factorReturn: "bid", prefix: badPrefix as never }), /prefix/);
    expectTypeErr(() => cvar<ValS, "px">({ returns: "px", prefix: badPrefix as never }), /prefix/);
    expectTypeErr(() => maxDrawdownDuration<ValS, "px">({ value: "px", prefix: badPrefix as never }), /prefix/);
    expectTypeErr(() => portfolioReturns<ValS, "px", "bid", "ts">({ returns: "px", weight: "bid", asset: "sym", on: "ts", prefix: badPrefix as never }), /prefix/);
    expectTypeErr(() => mertonInvert({ equityValue: 50, equityVol: 0.4, debt: 80, rate: 0.05, time: 1, prefix: badPrefix as never }), /prefix/);
    expectTypeErr(() => stressGrid(f, f, { prefix: badPrefix as never }), /prefix/);
  }
});



test("S3, S14, L11 [fixture]: sharpe, informationRatio, sortino, and calmar return NULL (never Inf/NaN) on zero variance, n < 2, NaN, underflow, and Inf inputs (#451)", () => {
  db.exec(`CREATE TABLE ${DB}.ratio_edge (sym String, day UInt8, ret Float64, bench Float64, dd Float64) ENGINE = Memory`);
  db.exec(`INSERT INTO ${DB}.ratio_edge VALUES
    ('const',    1, -0.01, -0.015, -0.0100),
    ('const',    2, -0.01, -0.015, -0.0199),
    ('const',    3, -0.01, -0.015, -0.0297),
    ('const',    4, -0.01, -0.015, -0.0394),
    ('constpos', 1,  0.01,  0.010,  0.0000),
    ('constpos', 2,  0.01,  0.010,  0.0000),
    ('one',      1,  0.02,  0.010, -0.0300),
    ('oneneg',   1, -0.01,  0.000,  0.0000),
    ('onenan',   1,  nan,   0.000,  nan),
    ('nan',      1,  0.01,  0.000, -0.0100),
    ('nan',      2,  nan,   0.000,  nan),
    ('nan',      3, -0.02,  0.010, -0.0400),
    ('nan',      4,  0.03,  nan,   -0.0200),
    ('allnan',   1,  nan,   0.000,  nan),
    ('allnan',   2,  nan,   0.000,  nan),
    ('under',    1,  1.00,  0.000,  0.0000),
    ('under',    2, -1e-200, 0.000, -1e-320),
    ('inf',      1,  inf,   0.000, -0.1000),
    ('inf',      2,  0.01,  0.000, -0.1000),
    ('ninf',     1, -inf,   0.000, -0.1000),
    ('ninf',     2,  0.01,  0.000, -0.1000)`);
  const edge = tableRef(DB, "ratio_edge", { sym: t.String, day: t.UInt8, ret: t.Float64, bench: t.Float64, dd: t.Float64 });
  const ratioPlan = edge
    .groupBy("sym")
    .agg((r) => ({
      sh: sharpe({ returns: r.ret, annualize: 252 }),
      sh0: sharpe({ returns: r.ret, annualize: 252, ddof: 0 }),
      ir: informationRatio({ returns: r.ret, benchmark: r.bench, annualize: 252 }),
      srt: sortino({ returns: r.ret, annualize: 252 }),
      cal: calmar({ returns: r.ret, drawdown: r.dd, annualize: 252 }),
      cal_arith: calmar({ returns: r.ret, drawdown: r.dd, annualize: 252, method: "arithmetic" }),
    }))
    .sortBy("sym");
  assert.equal(planHash(loadPlan(canonicalize(ratioPlan.toIR()), { mode: "safe" })), planHash(ratioPlan.toIR()));
  const rows = db.run(ratioPlan);
  const by = Object.fromEntries(rows.map((r) => [r.sym as string, r]));
  const s252 = Math.sqrt(252);
  for (const row of rows) {
    for (const k of ["sh", "sh0", "ir", "srt", "cal", "cal_arith"]) {
      const v = row[k];
      assert.ok(v === null || Number.isFinite(Number(v)), `${String(row.sym)}.${k} must be NULL or finite, got ${String(v)}`);
    }
  }

  // Zero variance: constant returns and constant active returns -> NULL Sharpe/IR (previously ±Inf).
  assert.equal(by["const"]!.sh, null, "zero-variance sharpe -> NULL");
  assert.equal(by["const"]!.sh0, null, "zero-variance sharpe (ddof 0) -> NULL");
  assert.equal(by["const"]!.ir, null, "zero tracking error informationRatio -> NULL");
  // Sortino and Calmar do not divide by std, so constant negative returns with drawdown stay well-defined.
  closeTo(by["const"]!.srt, -s252, 1e-10, "constant negative sortino = -sqrt(252)");
  closeTo(by["const"]!.cal, (Math.pow(0.99, 252) - 1) / 0.0394, 1e-7, "constant-return calmar (cagr default)");
  closeTo(by["const"]!.cal_arith, (-0.01 * 252) / 0.0394, 1e-10, "constant-return calmar (arithmetic)");

  // Constant positive returns with zero drawdown -> NULL everywhere.
  for (const k of ["sh", "sh0", "ir", "srt", "cal", "cal_arith"]) {
    assert.equal(by["constpos"]![k], null, `constant positive zero-drawdown ${k} -> NULL`);
  }

  // n < 2: sample std undefined (ddof 1), population std zero (ddof 0) -> NULL; no downside -> NULL sortino.
  assert.equal(by["one"]!.sh, null, "1-obs sharpe -> NULL");
  assert.equal(by["one"]!.sh0, null, "1-obs sharpe (ddof 0) -> NULL");
  assert.equal(by["one"]!.ir, null, "1-obs informationRatio -> NULL");
  assert.equal(by["one"]!.srt, null, "1-obs positive return has no downside -> NULL sortino");
  closeTo(by["one"]!.cal, (Math.pow(1.02, 252) - 1) / 0.03, 1e-6, "1-obs calmar (cagr default)");
  closeTo(by["one"]!.cal_arith, (0.02 * 252) / 0.03, 1e-10, "1-obs calmar (arithmetic)");

  // n = 1 negative return: sharpe/ir NULL, sortino well-defined (-sqrt(252)), calmar NULL (no drawdown).
  assert.equal(by["oneneg"]!.sh, null, "1-obs negative sharpe -> NULL");
  assert.equal(by["oneneg"]!.ir, null, "1-obs negative informationRatio -> NULL");
  closeTo(by["oneneg"]!.srt, -s252, 1e-10, "1-obs negative sortino = -sqrt(252)");
  assert.equal(by["oneneg"]!.cal, null, "1-obs no drawdown calmar -> NULL");
  assert.equal(by["oneneg"]!.cal_arith, null, "1-obs no drawdown calmar (arithmetic) -> NULL");

  // n = 1 NaN -> NULL everywhere.
  for (const k of ["sh", "sh0", "ir", "srt", "cal", "cal_arith"]) assert.equal(by["onenan"]![k], null, `1-obs NaN ${k} -> NULL`);

  // NaN inputs are skipped (like skewness/cagr), never poisoning the group to NaN.
  const rets = [0.01, -0.02, 0.03];
  const mean = rets.reduce((s, x) => s + x, 0) / rets.length;
  const cagrNan = Math.exp((rets.reduce((s, x) => s + Math.log(1 + x), 0) / rets.length) * 252) - 1;
  const sdSamp = Math.sqrt(rets.reduce((s, x) => s + (x - mean) ** 2, 0) / (rets.length - 1));
  const sdPop = Math.sqrt(rets.reduce((s, x) => s + (x - mean) ** 2, 0) / rets.length);
  closeTo(by["nan"]!.sh, (mean / sdSamp) * s252, 1e-10, "sharpe skips NaN returns");
  closeTo(by["nan"]!.sh0, (mean / sdPop) * s252, 1e-10, "sharpe (ddof 0) skips NaN returns");
  const active = [0.01 - 0.0, -0.02 - 0.01];
  const aMean = (active[0]! + active[1]!) / 2;
  const aSd = Math.sqrt(((active[0]! - aMean) ** 2 + (active[1]! - aMean) ** 2) / 1);
  closeTo(by["nan"]!.ir, (aMean / aSd) * s252, 1e-10, "informationRatio skips pairs containing NaN");
  const downDev = Math.sqrt(rets.reduce((s, x) => s + Math.min(0, x) ** 2, 0) / rets.length);
  closeTo(by["nan"]!.srt, (mean / downDev) * s252, 1e-10, "sortino skips NaN returns");
  closeTo(by["nan"]!.cal, cagrNan / 0.04, 1e-7, "calmar (cagr default) skips NaN returns and drawdowns");
  closeTo(by["nan"]!.cal_arith, (mean * 252) / 0.04, 1e-10, "calmar (arithmetic) skips NaN returns and drawdowns");

  // All-NaN group: every ratio is NULL.
  for (const k of ["sh", "sh0", "ir", "srt", "cal", "cal_arith"]) assert.equal(by["allnan"]![k], null, `all-NaN ${k} -> NULL`);

  // Underflow of downside^2 to 0 (sortino) and overflow of ratio (calmar) -> NULL (never ±Inf).
  assert.equal(by["under"]!.srt, null, "downside-variance underflow sortino -> NULL (not Inf)");
  assert.equal(by["under"]!.cal, null, "subnormal-drawdown overflow calmar -> NULL (not Inf)");
  assert.equal(by["under"]!.cal_arith, null, "subnormal-drawdown overflow calmar (arithmetic) -> NULL (not Inf)");

  // ±Inf inputs never produce ±Inf/NaN results.
  for (const grp of ["inf", "ninf"] as const) {
    for (const k of ["sh", "sh0", "ir", "srt", "cal", "cal_arith"]) {
      assert.equal(by[grp]![k], null, `${grp}.${k} -> NULL (never Inf/NaN)`);
    }
  }

  // A constant-return asset no longer tops a sortBy(sharpe) ranking.
  const ranked = db.run(
    edge
      .groupBy("sym")
      .agg((r) => ({ sh: sharpe({ returns: r.ret }) }))
      .filter((r) => r.sh.notNull())
      .sortBy((r) => [r.sh.desc()]),
  );
  assert.deepEqual(ranked.map((r) => r.sym), ["under", "nan"]);
});

test("§5.6 [fixture]: qf.weightedVega dayCountBasis alias, qf.stressGrid by alias, and conflict E-TYPE guards (#459)", () => {
  const hold = tableRef(DB, "alias_hold", { book: t.String, mv: t.Float64, dv01: t.Float64 });
  const scen = tableRef(DB, "alias_scen", { scenario: t.String, r_bps: t.Float64 });
  const opt = tableRef(DB, "alias_opt", { vega: t.Float64, tau: t.Float64 });

  // weightedVega dayCountBasis produces identical IR SQL to deprecated annualize
  const sqlBasis = opt.assign((r) => ({ w: weightedVega({ vega: r.vega, time: r.tau, fulcrumDays: 30, dayCountBasis: 252 }) })).sql().sql;
  const sqlAnn = opt.assign((r) => ({ w: weightedVega({ vega: r.vega, time: r.tau, fulcrumDays: 30, annualize: 252 }) })).sql().sql;
  assert.equal(sqlBasis, sqlAnn);
  assert.throws(
    () => opt.assign((r) => ({ w: weightedVega({ vega: r.vega, time: r.tau, dayCountBasis: 365, annualize: 365 } as never) })),
    (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE",
  );

  // stressGrid by produces identical planHash to deprecated groupBy
  const pBy = stressGrid(hold, scen, { marketValue: "mv", dv01: "dv01", rateShockBps: "r_bps", by: "book" });
  const pGrp = stressGrid(hold, scen, { marketValue: "mv", dv01: "dv01", rateShockBps: "r_bps", groupBy: "book" });
  assert.equal(planHash(pBy.toIR()), planHash(pGrp.toIR()));
  assert.throws(
    () => stressGrid(hold, scen, { marketValue: "mv", dv01: "dv01", rateShockBps: "r_bps", by: "book", groupBy: "book" } as never),
    (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE",
  );
});

test("§5.6 [fixture]: independent published textbook/library oracles and numerical stability for BS, Greeks, scipy moments, empyrical ratios, bonds, and rollingBeta (#459)", () => {
  // 1. Hull, Options, Futures, and Other Derivatives:
  //    Ch. 15 Ex. 15.6: S0=42, K=40, r=0.10, sigma=0.20, T=0.5 -> call = 4.76 (4.7594), put = 0.81 (0.8086)
  //    Ch. 19 Greeks:   S0=49, K=50, r=0.05, sigma=0.20, T=0.3846 -> delta=0.5216, gamma=0.0655, vega=12.1052, theta=-4.3054 (-0.0118/day), rho=8.9066
  db.exec(
    `CREATE TABLE ${DB}.oracle_bs (id String, spot Float64, strike Float64, rate Float64, vol Float64, tau Float64, q Float64) ENGINE = Memory`,
  );
  db.exec(`INSERT INTO ${DB}.oracle_bs VALUES
    ('hull_ch15', 42, 40, 0.10, 0.20, 0.5,    0.0),
    ('hull_ch19', 49, 50, 0.05, 0.20, 0.3846, 0.0)`);
  const bsTbl = tableRef(DB, "oracle_bs", {
    id: t.String,
    spot: t.Float64,
    strike: t.Float64,
    rate: t.Float64,
    vol: t.Float64,
    tau: t.Float64,
    q: t.Float64,
  });
  const bsRows = db.run(
    bsTbl
      .assign((r) => {
        const gCall = bsGreeks({ spot: r.spot, strike: r.strike, rate: r.rate, vol: r.vol, time: r.tau, kind: "call", dividend: r.q });
        const gDesk = bsGreeks({ spot: r.spot, strike: r.strike, rate: r.rate, vol: r.vol, time: r.tau, kind: "call", dividend: r.q, convention: "desk" });
        const putPx = bsPrice({ spot: r.spot, strike: r.strike, rate: r.rate, vol: r.vol, time: r.tau, kind: "put", dividend: r.q });
        return {
          call_px: gCall.price,
          put_px: putPx,
          delta: gCall.delta,
          gamma: gCall.gamma,
          vega: gCall.vega,
          theta: gCall.theta,
          rho: gCall.rho,
          vega_desk: gDesk.vega,
          theta_desk: gDesk.theta,
        };
      })
      .sortBy("id"),
  );
  const hull15 = bsRows.find((r) => r.id === "hull_ch15")!;
  closeTo(hull15.call_px, 4.759422, 1e-5, "Hull Ch.15 call price (~4.76)");
  closeTo(hull15.put_px, 0.808599, 1e-5, "Hull Ch.15 put price (~0.81)");
  const hull19 = bsRows.find((r) => r.id === "hull_ch19")!;
  closeTo(hull19.delta, 0.5216, 1e-4, "Hull Ch.19 call delta");
  closeTo(hull19.gamma, 0.0655, 1e-4, "Hull Ch.19 call gamma");
  closeTo(hull19.vega, 12.1052, 5e-4, "Hull Ch.19 call vega (math)");
  closeTo(hull19.vega_desk, 0.1211, 1e-4, "Hull Ch.19 call vega (desk per 1%)");
  closeTo(hull19.theta, -4.3054, 5e-4, "Hull Ch.19 call theta (math/year)");
  closeTo(hull19.theta_desk, -0.0118, 1e-4, "Hull Ch.19 call theta (desk/day)");
  closeTo(hull19.rho, 8.9066, 5e-4, "Hull Ch.19 call rho (math)");

  // 2. Fixed-income textbook worked constants:
  //    a) 10Y 5% semiannual bond at 6% yield, $1000 face: P = 925.6126, Dmac = 7.8950, Dmod = 7.6650, DV01 = 0.7095, Conv = 71.7854 (~71.79)
  //    b) Ritchken Ch. 9 5Y 8% semiannual par bond at 8% yield, $1000 face: P = 1000, Dmac = 4.2177 (8.435/2), Dmod = 4.0554 (8.111/2), Conv = 20.1886 (80.75/4)
  db.exec(
    `CREATE TABLE ${DB}.oracle_bonds (id String, coupon Float64, yld Float64, mat Float64, face Float64, freq UInt8) ENGINE = Memory`,
  );
  db.exec(`INSERT INTO ${DB}.oracle_bonds VALUES
    ('10y_5pct_6y', 0.05, 0.06, 10, 1000, 2),
    ('5y_8pct_8y',  0.08, 0.08,  5, 1000, 2)`);
  const bondTbl = tableRef(DB, "oracle_bonds", {
    id: t.String,
    coupon: t.Float64,
    yld: t.Float64,
    mat: t.Float64,
    face: t.Float64,
    freq: t.UInt8,
  });
  const bondRows = db.run(
    bondTbl.assign((r) => {
      const m = bondMetrics({ couponRate: r.coupon, yield: r.yld, maturity: r.mat, face: r.face, frequency: r.freq });
      return { price: m.price, mac: m.macaulayDuration, mod: m.modifiedDuration, dv01: m.dv01, conv: m.convexity };
    }),
  );
  const b10 = bondRows.find((r) => r.id === "10y_5pct_6y")!;
  closeTo(b10.price, 925.6126256977221, 1e-8, "10Y 5%@6% price");
  closeTo(b10.mac, 7.894997340182341, 1e-8, "10Y 5%@6% Macaulay duration");
  closeTo(b10.mod, 7.665045961342078, 1e-8, "10Y 5%@6% Modified duration");
  closeTo(b10.dv01, 0.7094863318371563, 1e-9, "10Y 5%@6% DV01");
  closeTo(b10.conv, 71.78539801290003, 1e-8, "10Y 5%@6% convexity");
  const b5 = bondRows.find((r) => r.id === "5y_8pct_8y")!;
  closeTo(b5.price, 1000.0, 1e-8, "5Y 8%@8% par price");
  closeTo(b5.mac, 4.217665805264614, 1e-8, "5Y 8%@8% Macaulay duration");
  closeTo(b5.mod, 4.055447889677514, 1e-8, "5Y 8%@8% Modified duration");
  closeTo(b5.conv, 20.188580796529337, 1e-8, "5Y 8%@8% convexity");

  // 3. scipy.stats.skew / kurtosis (bias=True and bias=False, fisher=True/False) + shifted high-mean stability:
  //    a) SciPy docstring array: [2, 8, 0, 4, 1, 9, 9, 0] -> skew(bias=True) == 0.2650554122698573
  //    b) Shifted high-mean / tiny-spread series: [1000.0000, 1000.0001, 1000.0002, 1000.0004]
  //    c) Large mean=1e9, std~1.3e6 series: [999e6, 1000e6, 1001e6, 1002.5e6]
  db.exec(`CREATE TABLE ${DB}.oracle_moments (grp String, x Float64) ENGINE = Memory`);
  db.exec(`INSERT INTO ${DB}.oracle_moments VALUES
    ('scipy', 2), ('scipy', 8), ('scipy', 0), ('scipy', 4), ('scipy', 1), ('scipy', 9), ('scipy', 9), ('scipy', 0),
    ('shifted', 1000.0000), ('shifted', 1000.0001), ('shifted', 1000.0002), ('shifted', 1000.0004),
    ('large', 999000000), ('large', 1000000000), ('large', 1001000000), ('large', 1002500000),
    ('const1000', 1000.0001), ('const1000', 1000.0001), ('const1000', 1000.0001), ('const1000', 1000.0001)`);
  const momTbl = tableRef(DB, "oracle_moments", { grp: t.String, x: t.Float64 });
  const momRows = db.run(
    momTbl
      .assign((r) => ({ anchor: r.x.min().over({ by: "grp" }) }))
      .groupBy("grp")
      .agg((r) => ({
        sk_pop: skewness({ returns: r.x }),
        sk_samp: skewness({ returns: r.x, bias: false }),
        kt_pop: kurtosis({ returns: r.x }),
        kt_samp: kurtosis({ returns: r.x, bias: false }),
        kt_pop_p: kurtosis({ returns: r.x, excess: false }),
        kt_samp_p: kurtosis({ returns: r.x, excess: false, bias: false }),
        sk_anc_pop: skewness({ returns: r.x, anchor: r.anchor }),
        sk_anc_samp: skewness({ returns: r.x, bias: false, anchor: r.anchor }),
        kt_anc_pop: kurtosis({ returns: r.x, anchor: r.anchor }),
        kt_anc_samp: kurtosis({ returns: r.x, bias: false, anchor: r.anchor }),
        kt_anc_samp_p: kurtosis({ returns: r.x, excess: false, bias: false, anchor: r.anchor }),
      }))
      .sortBy("grp"),
  );
  const byMom = Object.fromEntries(momRows.map((r) => [String(r.grp), r]));
  // Pinned scipy.stats constants for [2, 8, 0, 4, 1, 9, 9, 0]
  closeTo(byMom["scipy"]!.sk_pop, 0.2650554122698573, 1e-12, "scipy.stats.skew(bias=True)");
  closeTo(byMom["scipy"]!.sk_samp, 0.3305821804079746, 1e-12, "scipy.stats.skew(bias=False)");
  closeTo(byMom["scipy"]!.kt_pop, -1.6660010752838508, 1e-12, "scipy.stats.kurtosis(fisher=True, bias=True)");
  closeTo(byMom["scipy"]!.kt_samp, -2.098602258096087, 1e-12, "scipy.stats.kurtosis(fisher=True, bias=False)");
  closeTo(byMom["scipy"]!.kt_pop_p, 1.3339989247161492, 1e-12, "scipy.stats.kurtosis(fisher=False, bias=True)");
  closeTo(byMom["scipy"]!.kt_samp_p, 0.9013977419039132, 1e-12, "scipy.stats.kurtosis(fisher=False, bias=False)");

  // Shifted high-mean [1000.0000..1000.0004]: Float64 representation at 1000 has ~1e-10 relative ULP error vs 1e-4 deltas; anchored hits ~1e-9 while un-anchored avoids 73691 catastrophe
  closeTo(byMom["shifted"]!.sk_anc_pop, 0.43465075957466537, 1e-8, "shifted anchored g1");
  closeTo(byMom["shifted"]!.sk_anc_samp, 0.7528371991317251, 1e-8, "shifted anchored G1");
  closeTo(byMom["shifted"]!.kt_anc_pop, -1.1542857142857146, 1e-8, "shifted anchored g2");
  closeTo(byMom["shifted"]!.kt_anc_samp, 0.3428571428571403, 1e-8, "shifted anchored G2");
  closeTo(byMom["shifted"]!.kt_anc_samp_p, 3.3428571428571403, 1e-8, "shifted anchored Pearson G2+3");
  closeTo(byMom["shifted"]!.sk_pop, 0.43465075957466537, 5e-4, "shifted un-anchored skewness avoids catastrophe");

  // Large mean=1e9, std~1.3e6 works accurately WITHOUT explicit anchor via centered cov/var
  closeTo(byMom["large"]!.sk_pop, 0.24394285237600866, 1e-7, "1e9 scale un-anchored g1");
  closeTo(byMom["large"]!.sk_samp, 0.4225214144585212, 1e-7, "1e9 scale un-anchored G1");
  closeTo(byMom["large"]!.kt_pop, -1.2554808280199146, 1e-6, "1e9 scale un-anchored g2");
  closeTo(byMom["large"]!.kt_samp, -0.4161062101493589, 1e-6, "1e9 scale un-anchored G2");

  // Constant high-mean -> NULL (never FP noise)
  assert.equal(byMom["const1000"]!.sk_pop, null);
  assert.equal(byMom["const1000"]!.kt_pop, null);
  assert.equal(byMom["const1000"]!.kt_anc_pop, null);

  // 4. empyrical Sharpe, Sortino (mar defaults to riskFree; explicit mar overrides), and Calmar (cagr & arithmetic)
  db.exec(`CREATE TABLE ${DB}.oracle_ratios (grp String, ret Float64, dd Float64) ENGINE = Memory`);
  db.exec(`INSERT INTO ${DB}.oracle_ratios VALUES
    ('emp', 0.02,  0.00),
    ('emp', -0.01, -0.01),
    ('emp', 0.03,  0.00),
    ('emp', -0.02, -0.02),
    ('emp', 0.01, -0.0102),
    ('wipeout', 0.05, -0.02),
    ('wipeout', -1.0, -0.90)`);
  const empTbl = tableRef(DB, "oracle_ratios", { grp: t.String, ret: t.Float64, dd: t.Float64 });
  const empRows = db.run(
    empTbl
      .groupBy("grp")
      .agg((r) => ({
        sh: sharpe({ returns: r.ret, riskFree: 0.0001, annualize: 252 }),
        srt_rf: sortino({ returns: r.ret, riskFree: 0.0001, annualize: 252 }),
        srt_mar: sortino({ returns: r.ret, riskFree: 0.0001, mar: 0.005, annualize: 252 }),
        cal_cagr: calmar({ returns: r.ret, drawdown: r.dd, annualize: 252 }),
        cal_arith: calmar({ returns: r.ret, drawdown: r.dd, annualize: 252, method: "arithmetic" }),
      }))
      .sortBy("grp"),
  );
  const emp = empRows.find((r) => r.grp === "emp")!;
  closeTo(emp.sh, 4.51666680969135, 1e-10, "empyrical.sharpe_ratio with per-period riskFree");
  closeTo(emp.srt_rf, 9.310080648191137, 1e-10, "empyrical.sortino_ratio (mar defaults to riskFree)");
  closeTo(emp.srt_mar, 7.183363131733835, 1e-10, "sortino with explicit mar override");
  closeTo(emp.cal_cagr, 166.28183596456054, 1e-6, "empyrical.calmar_ratio (CAGR default)");
  closeTo(emp.cal_arith, 75.6, 1e-10, "calmar with method: arithmetic");
  const wipe = empRows.find((r) => r.grp === "wipeout")!;
  assert.equal(wipe.cal_cagr, null, "calmar CAGR returns NULL on 1 + r <= 0 wipeout");

  // 5. rollingBeta stability on shifted, 1e9-scale, 1e-11-scale, and constant 1e9 series
  db.exec(`CREATE TABLE ${DB}.oracle_rb (sym String, d UInt8, x Float64, y Float64) ENGINE = Memory`);
  db.exec(`INSERT INTO ${DB}.oracle_rb VALUES
    ('shift', 1, 1000.0000, 5000.0000), ('shift', 2, 1000.0001, 5000.0002), ('shift', 3, 1000.0002, 5000.0004), ('shift', 4, 1000.0003, 5000.0006),
    ('large', 1, 1000000000, -2000000000), ('large', 2, 1001000000, -1998500000), ('large', 3, 1002000000, -1997000000), ('large', 4, 1003000000, -1995500000),
    ('tiny',  1, 1e-11, 2.5e-11), ('tiny', 2, 2e-11, 5.0e-11), ('tiny', 3, 3e-11, 7.5e-11), ('tiny', 4, 4e-11, 10.0e-11),
    ('flat',  1, 1000000000, 10.0), ('flat', 2, 1000000000, 20.0), ('flat', 3, 1000000000, 30.0), ('flat', 4, 1000000000, 40.0)`);
  const rbTbl = tableRef(DB, "oracle_rb", { sym: t.String, d: t.UInt8, x: t.Float64, y: t.Float64 }).expect(
    law.unique("sym", "d"),
    { assume: true },
  );
  const rbRows = db.run(
    rbTbl
      .pipe(rollingBeta({ assetReturn: "y", factorReturn: "x", by: "sym", orderBy: "d", rows: 3, minPeriods: 2 }))
      .filter((r) => r.d.eq(4))
      .sortBy("sym"),
  );
  const byRb = Object.fromEntries(rbRows.map((r) => [String(r.sym), r]));
  closeTo(byRb["shift"]!.beta, 2.0, 1e-6, "rollingBeta shifted series (1000 + 1e-4*i)");
  closeTo(byRb["large"]!.beta, 1.5, 1e-9, "rollingBeta large series (1e9)");
  closeTo(byRb["tiny"]!.beta, 2.5, 1e-10, "rollingBeta tiny series (1e-11)");
  assert.equal(byRb["flat"]!.beta, null, "rollingBeta constant 1e9 series -> NULL");
  assert.equal(byRb["flat"]!.alpha, null);
  assert.equal(byRb["flat"]!.residual, null);
});

test("§5.6 [property]: Black-Scholes put-call parity, finite-difference Greeks, impliedVol / bondYtm round-trips, and option error guards (#459)", () => {
  // 1. Put-call parity and central finite-difference Greeks across moneyness, dividend, and maturity grid
  db.exec(
    `CREATE TABLE ${DB}.prop_bs_grid (id UInt16, s Float64, k Float64, r Float64, q Float64, sig Float64, tau Float64, kind String) ENGINE = Memory`,
  );
  const bsValues: string[] = [];
  let id = 1;
  for (const s of [80, 100, 125]) {
    for (const k of [90, 100, 110]) {
      for (const q of [0.0, 0.025]) {
        for (const sig of [0.15, 0.35, 0.65]) {
          for (const tau of [0.25, 1.5]) {
            for (const kind of ["call", "put"]) {
              bsValues.push(`(${id++}, ${s}, ${k}, 0.05, ${q}, ${sig}, ${tau}, '${kind}')`);
            }
          }
        }
      }
    }
  }
  db.exec(`INSERT INTO ${DB}.prop_bs_grid VALUES ${bsValues.join(",")}`);
  const grid = tableRef(DB, "prop_bs_grid", {
    id: t.UInt16,
    s: t.Float64,
    k: t.Float64,
    r: t.Float64,
    q: t.Float64,
    sig: t.Float64,
    tau: t.Float64,
    kind: t.String,
  });

  const hS = 1e-4;
  const hSig = 1e-5;
  const hR = 1e-5;
  const hT = 1e-5;
  const checkRows = db.run(
    grid.assign((x) => {
      const c = bsPrice({ spot: x.s, strike: x.k, rate: x.r, vol: x.sig, time: x.tau, kind: "call", dividend: x.q });
      const p = bsPrice({ spot: x.s, strike: x.k, rate: x.r, vol: x.sig, time: x.tau, kind: "put", dividend: x.q });
      const g = bsGreeks({ spot: x.s, strike: x.k, rate: x.r, vol: x.sig, time: x.tau, kind: x.kind, dividend: x.q });
      const vpS = bsPrice({ spot: x.s.add(hS), strike: x.k, rate: x.r, vol: x.sig, time: x.tau, kind: x.kind, dividend: x.q });
      const vmS = bsPrice({ spot: x.s.sub(hS), strike: x.k, rate: x.r, vol: x.sig, time: x.tau, kind: x.kind, dividend: x.q });
      const vpSig = bsPrice({ spot: x.s, strike: x.k, rate: x.r, vol: x.sig.add(hSig), time: x.tau, kind: x.kind, dividend: x.q });
      const vmSig = bsPrice({ spot: x.s, strike: x.k, rate: x.r, vol: x.sig.sub(hSig), time: x.tau, kind: x.kind, dividend: x.q });
      const vpR = bsPrice({ spot: x.s, strike: x.k, rate: x.r.add(hR), vol: x.sig, time: x.tau, kind: x.kind, dividend: x.q });
      const vmR = bsPrice({ spot: x.s, strike: x.k, rate: x.r.sub(hR), vol: x.sig, time: x.tau, kind: x.kind, dividend: x.q });
      const vpT = bsPrice({ spot: x.s, strike: x.k, rate: x.r, vol: x.sig, time: x.tau.add(hT), kind: x.kind, dividend: x.q });
      const vmT = bsPrice({ spot: x.s, strike: x.k, rate: x.r, vol: x.sig, time: x.tau.sub(hT), kind: x.kind, dividend: x.q });
      return {
        parity_err: c.sub(p).sub(x.s.mul(x.q.neg().mul(x.tau).exp()).sub(x.k.mul(x.r.neg().mul(x.tau).exp()))).abs(),
        delta_err: g.delta.sub(vpS.sub(vmS).div(2 * hS)).abs(),
        gamma_err: g.gamma.sub(vpS.sub(g.price.mul(2)).add(vmS).div(hS * hS)).abs(),
        vega_err: g.vega.sub(vpSig.sub(vmSig).div(2 * hSig)).abs(),
        theta_err: g.theta.sub(vpT.sub(vmT).div(2 * hT).neg()).abs(),
        rho_err: g.rho.sub(vpR.sub(vmR).div(2 * hR)).abs(),
      };
    }),
  );
  assert.equal(checkRows.length, 216);
  for (const row of checkRows) {
    assert.ok(num(row.parity_err) < 1e-10, `id=${row.id} parity err ${row.parity_err}`);
    assert.ok(num(row.delta_err) < 1e-6, `id=${row.id} delta fd err ${row.delta_err}`);
    assert.ok(num(row.gamma_err) < 1e-4, `id=${row.id} gamma fd err ${row.gamma_err}`);
    assert.ok(num(row.vega_err) < 1e-5, `id=${row.id} vega fd err ${row.vega_err}`);
    assert.ok(num(row.theta_err) < 1e-5, `id=${row.id} theta fd err ${row.theta_err}`);
    assert.ok(num(row.rho_err) < 1e-5, `id=${row.id} rho fd err ${row.rho_err}`);
  }

  // 2. Round-trip impliedVol(bsPrice(sigma)) == sigma for calls & puts
  const ivRound = db.run(
    grid
      .filter((r) => r.tau.eq(1.5).and(r.q.eq(0.0)))
      .assign((x) => ({
        opt_px: bsPrice({
          spot: x.s,
          strike: x.k,
          rate: x.r,
          vol: x.sig,
          time: x.tau,
          kind: x.kind,
          dividend: x.q,
        }),
      }))
      .pipe(
        impliedVol({
          price: "opt_px",
          spot: "s",
          strike: "k",
          rate: "r",
          time: "tau",
          kind: "kind",
          dividend: "q",
          iterations: 8,
          tolerance: 1e-10,
          as: "solved_iv",
        }),
      ),
  );
  for (const row of ivRound) {
    assert.equal(Boolean(row.solved_iv_converged), true, `id=${row.id} impliedVol did not converge`);
    closeTo(row.solved_iv, num(row.sig), 1e-7, `id=${row.id} impliedVol round-trip`);
  }

  // 3. Round-trip bondYtm(bondPrice(y)) == y across coupons, yields, maturities, and frequencies
  db.exec(
    `CREATE TABLE ${DB}.prop_bond_grid (id UInt16, coupon Float64, yld Float64, mat Float64, face Float64, freq UInt8) ENGINE = Memory`,
  );
  const bondValues: string[] = [];
  let bid = 1;
  for (const coupon of [0.02, 0.05, 0.09]) {
    for (const yld of [0.015, 0.045, 0.08, 0.11]) {
      for (const freq of [1, 2, 4]) {
        bondValues.push(`(${bid++}, ${coupon}, ${yld}, 7, 1000, ${freq})`);
      }
    }
  }
  db.exec(`INSERT INTO ${DB}.prop_bond_grid VALUES ${bondValues.join(",")}`);
  const bGrid = tableRef(DB, "prop_bond_grid", {
    id: t.UInt16,
    coupon: t.Float64,
    yld: t.Float64,
    mat: t.Float64,
    face: t.Float64,
    freq: t.UInt8,
  });
  const ytmRows = db.run(
    bGrid
      .assign((r) => ({
        px: bondPrice({ couponRate: r.coupon, yield: r.yld, maturity: r.mat, face: r.face, frequency: r.freq }),
      }))
      .pipe(
        bondYtm({
          price: "px",
          couponRate: "coupon",
          maturity: "mat",
          face: "face",
          frequency: "freq",
          iterations: 8,
          tolerance: 1e-11,
          as: "solved_y",
        }),
      ),
  );
  assert.equal(ytmRows.length, 36);
  for (const row of ytmRows) {
    assert.equal(Boolean(row.solved_y_converged), true, `bond id=${row.id} ytm did not converge`);
    closeTo(row.solved_y, num(row.yld), 1e-9, `bond id=${row.id} ytm round-trip`);
  }

  // 4. New option validation guards (E-TYPE)
  assert.throws(
    () => grid.agg((r) => ({ x: calmar({ returns: r.s, drawdown: r.k, method: "invalid" as never }) })),
    (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE",
  );
  assert.throws(
    () => grid.agg((r) => ({ x: skewness({ returns: r.s, bias: "no" as never }) })),
    (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE",
  );
  assert.throws(
    () => grid.agg((r) => ({ x: kurtosis({ returns: r.s, bias: "no" as never }) })),
    (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE",
  );
  assert.throws(
    () => grid.agg((r) => ({ x: skewness({ returns: r.s, anchor: "bad" as never }) })),
    (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE",
  );
});

function assertQfParity(remoteTbl: Table, localTbl: Table, label: string): void {
  assert.deepEqual(
    localTbl.columns.map((c) => c.name),
    remoteTbl.columns.map((c) => c.name),
    `${label}: column names mismatch`,
  );
  assert.equal(localTbl.numRows, remoteTbl.numRows, `${label}: row count mismatch`);
  for (let r = 0; r < remoteTbl.numRows; r++) {
    for (const col of remoteTbl.columns) {
      const rv = remoteTbl.col(col.name).get(r);
      const lv = localTbl.col(col.name).get(r);
      if (rv === null || lv === null) {
        assert.equal(lv, rv, `${label} row ${r} col ${col.name}`);
      } else if (typeof rv === "number" && typeof lv === "number") {
        if (Number.isNaN(rv)) assert.ok(Number.isNaN(lv), `${label} row ${r} col ${col.name}: NaN`);
        // Match FAST_MATH_TOLERANCE = 1e-8 (test/differential.ts:135, decision 0127): ClickHouse SIMD log()/exp() differs from IEEE 754 Math.log/Math.exp by ~2.5e-9 relative.
        else assert.ok(Math.abs(lv - rv) <= 1e-8 * Math.max(1, Math.abs(rv)), `${label} row ${r} col ${col.name}: ${lv} vs ${rv}`);
      } else if (typeof (rv as { toISOString?: () => string }).toISOString === "function") {
        assert.equal(
          (lv as { toISOString?: () => string }).toISOString?.(),
          (rv as { toISOString: () => string }).toISOString(),
          `${label} row ${r} col ${col.name}`,
        );
      } else {
        assert.equal(lv, rv, `${label} row ${r} col ${col.name}`);
      }
    }
  }
}

test("§5.6, §5.7, L9 [fixture]: qf.executionVsMid, qf.volTargetWeights, qf.portfolioReturns, and qf.stressGrid produce identical results on toLocal() and ClickHouse", async () => {
  db.exec(`DROP TABLE IF EXISTS ${DB}.qf_loc_trades`);
  db.exec(`DROP TABLE IF EXISTS ${DB}.qf_loc_quotes`);
  db.exec(`DROP TABLE IF EXISTS ${DB}.qf_loc_panel`);
  db.exec(`DROP TABLE IF EXISTS ${DB}.qf_loc_hold`);
  db.exec(`DROP TABLE IF EXISTS ${DB}.qf_loc_scen`);

  db.exec(`CREATE TABLE ${DB}.qf_loc_trades (sym String, ts DateTime('UTC'), price Float64, side String) ENGINE = Memory`);
  db.exec(`INSERT INTO ${DB}.qf_loc_trades VALUES ('AAPL', '2026-01-01 09:30:05', 100.10, 'buy'), ('AAPL', '2026-01-01 09:30:20', 99.95, 'sell')`);
  db.exec(`CREATE TABLE ${DB}.qf_loc_quotes (sym String, ts DateTime('UTC'), bid Float64, ask Float64) ENGINE = Memory`);
  db.exec(`INSERT INTO ${DB}.qf_loc_quotes VALUES ('AAPL', '2026-01-01 09:30:00', 100.00, 100.20), ('AAPL', '2026-01-01 09:30:15', 99.90, 100.10)`);

  db.exec(`CREATE TABLE ${DB}.qf_loc_panel (asset String, day Date, close Float64, w Float64) ENGINE = Memory`);
  db.exec(`INSERT INTO ${DB}.qf_loc_panel VALUES
    ('SPY', '2026-01-01', 100.0, 0.6), ('SPY', '2026-01-02', 102.0, 0.5), ('SPY', '2026-01-05', 101.0, 0.7), ('SPY', '2026-01-06', 103.0, 0.6),
    ('TLT', '2026-01-01',  50.0, 0.4), ('TLT', '2026-01-02',  49.5, 0.5), ('TLT', '2026-01-05',  50.5, 0.3), ('TLT', '2026-01-06',  50.0, 0.4)`);

  db.exec(`CREATE TABLE ${DB}.qf_loc_hold (book String, mv Float64, dv01 Float64) ENGINE = Memory`);
  db.exec(`INSERT INTO ${DB}.qf_loc_hold VALUES ('rates', 1000000, -450), ('rates', 500000, -150), ('credit', 250000, -80)`);
  db.exec(`CREATE TABLE ${DB}.qf_loc_scen (scenario String, r_bps Float64) ENGINE = Memory`);
  db.exec(`INSERT INTO ${DB}.qf_loc_scen VALUES ('up25', 25), ('dn25', -25)`);

  const conn = await connect({ url: "http://127.0.0.1:8123", transport: db.transport() });
  try {
    const trades = tableRef(DB, "qf_loc_trades", { sym: t.String, ts: t.DateTime("UTC"), price: t.Float64, side: t.String });
    const quotes = tableRef(DB, "qf_loc_quotes", { sym: t.String, ts: t.DateTime("UTC"), bid: t.Float64, ask: t.Float64 });
    const panel = tableRef(DB, "qf_loc_panel", { asset: t.String, day: t.Date, close: t.Float64, w: t.Float64 }).withRoles({
      eventTime: "day",
      entityKeys: ["asset"],
      uniqueOrder: true,
    });
    const hold = tableRef(DB, "qf_loc_hold", { book: t.String, mv: t.Float64, dv01: t.Float64 });
    const scen = tableRef(DB, "qf_loc_scen", { scenario: t.String, r_bps: t.Float64 });

    const [tTbl, qTbl, pTbl, hTbl, sTbl] = await Promise.all([
      conn.attach(trades).collect(),
      conn.attach(quotes).collect(),
      conn.attach(panel).collect(),
      conn.attach(hold).collect(),
      conn.attach(scen).collect(),
    ]);

    const remExec = await conn
      .attach(executionVsMid(trades, quotes, { on: "sym", time: ["ts", "ts"], price: "price", side: "side" }).sortBy("sym", "ts"))
      .collect();
    const locExec = executionVsMid(toLocal(tTbl), toLocal(qTbl), {
      on: "sym",
      time: ["ts", "ts"],
      price: "price",
      side: "side",
    })
      .sortBy("sym", "ts")
      .collect() as unknown as Table;
    assertQfParity(remExec, locExec, "qf.executionVsMid");

    const remVt = await conn
      .attach(panel.pipe(volTargetWeights({ price: "close", by: "asset", orderBy: "day", rows: 3, minPeriods: 2, targetVol: 0.15 })).sortBy("asset", "day"))
      .collect();
    const locVt = (toLocal(pTbl) as never as typeof panel)
      .pipe(volTargetWeights({ price: "close", by: "asset", orderBy: "day", rows: 3, minPeriods: 2, targetVol: 0.15 }))
      .sortBy("asset", "day")
      .collect() as unknown as Table;
    assertQfParity(remVt, locVt, "qf.volTargetWeights");

    const portPanel = panel.assign((r) => ({ ret: r.close.pctChange(1, { by: "asset", orderBy: "day" }) }));
    const portLocalBase = toLocal(pTbl).assign((r) => ({ ret: r.close.pctChange(1, { by: "asset", orderBy: "day" }) }));
    const remPort = await conn
      .attach(
        portPanel
          .pipe(portfolioReturns({ returns: "ret", weight: "w", asset: "asset", orderBy: "day", lagWeights: 1, costBps: 5, volRows: 2 }))
          .sortBy("day"),
      )
      .collect();
    const locPort = (portLocalBase as never as typeof portPanel)
      .pipe(portfolioReturns({ returns: "ret", weight: "w", asset: "asset", orderBy: "day", lagWeights: 1, costBps: 5, volRows: 2 }))
      .sortBy("day")
      .collect() as unknown as Table;
    assertQfParity(remPort, locPort, "qf.portfolioReturns");

    const remGrid = await conn
      .attach(stressGrid(hold, scen, { marketValue: "mv", dv01: "dv01", rateShockBps: "r_bps", by: ["scenario", "book"] }).sortBy("scenario", "book"))
      .collect();
    const locGrid = stressGrid(toLocal(hTbl), toLocal(sTbl), {
      marketValue: "mv",
      dv01: "dv01",
      rateShockBps: "r_bps",
      by: ["scenario", "book"],
    })
      .sortBy("scenario", "book")
      .collect() as unknown as Table;
    assertQfParity(remGrid, locGrid, "qf.stressGrid");
  } finally {
    await conn.disconnect();
  }
});

test("§5.6, §5.7, L9, L11, L12 [fixture]: #537 qf.rollingSharpe, rollingSortino, portfolioExposure, brinsonAttribution, periodReturns, and uniform measure roles on ClickHouse and LocalFrame", async () => {
  // 1. rollingSharpe & rollingSortino
  db.exec(`DROP TABLE IF EXISTS ${DB}.qf_roll_rets`);
  db.exec(`CREATE TABLE ${DB}.qf_roll_rets (fund String, dt Date, ret Float64) ENGINE = Memory`);
  // Fund A: returns [0.02, -0.01, 0.03, -0.02, 0.01]; Fund B: constant 0.01 (zero std & zero downside -> NULL)
  db.exec(`INSERT INTO ${DB}.qf_roll_rets VALUES
    ('A', '2025-01-01', 0.02),
    ('A', '2025-01-02', -0.01),
    ('A', '2025-01-03', 0.03),
    ('A', '2025-01-04', -0.02),
    ('A', '2025-01-05', 0.01),
    ('B', '2025-01-01', 0.01),
    ('B', '2025-01-02', 0.01),
    ('B', '2025-01-03', 0.01)`);
  const retTbl = tableRef(DB, "qf_roll_rets", { fund: t.String, dt: t.Date, ret: t.Float64 })
    .withRoles({ entityKeys: ["fund"], eventTime: "dt", uniqueOrder: true });

  const qRs = retTbl.pipe(rollingSharpe({ returns: "ret", by: "fund", on: "dt", rows: 3, annualize: 252 })).sortBy("fund", "dt");
  const qRso = retTbl.pipe(rollingSortino({ returns: "ret", by: "fund", on: "dt", rows: 3, annualize: 252 })).sortBy("fund", "dt");
  assert.equal(qRs.checkCausal().ok, true, "rollingSharpe must be causal");
  assert.equal(qRso.checkCausal().ok, true, "rollingSortino must be causal");
  assert.equal(planHash(loadPlan(canonicalize(qRs.toIR()), { mode: "safe" })), planHash(qRs.toIR()));
  assert.equal(planHash(loadPlan(canonicalize(qRso.toIR()), { mode: "safe" })), planHash(qRso.toIR()));

  const rsRows = db.run(qRs);
  // Window [0.02, -0.01, 0.03]: mean = 0.04/3, sample var = ((0.02-0.04/3)^2 + (-0.01-0.04/3)^2 + (0.03-0.04/3)^2)/2
  const w3 = [0.02, -0.01, 0.03];
  const m3 = (w3[0]! + w3[1]! + w3[2]!) / 3;
  const s3 = Math.sqrt(w3.reduce((acc, x) => acc + (x - m3) ** 2, 0) / 2);
  closeTo(rsRows[2]!.rolling_sharpe, (m3 / s3) * Math.sqrt(252), 1e-9, "rollingSharpe row 3");
  assert.equal(rsRows[0]!.rolling_sharpe, null, "row 1 < minPeriods=2 -> NULL");
  assert.equal(rsRows[7]!.rolling_sharpe, null, "constant returns std=0 -> NULL");

  const rsoRows = db.run(qRso);
  // Downside sq of [0.02, -0.01, 0.03] with mar=0 -> [0, 0.0001, 0], mean = 0.0001/3, dd = sqrt(0.0001/3)
  const dd3 = Math.sqrt(0.0001 / 3);
  closeTo(rsoRows[2]!.rolling_sortino, (m3 / dd3) * Math.sqrt(252), 1e-9, "rollingSortino row 3");
  assert.equal(rsoRows[7]!.rolling_sortino, null, "all-positive returns downside dev=0 -> NULL");

  // 2. portfolioExposure (long/short book: net, gross, long, short, counts, HHI, effective_n, max_abs_weight)
  db.exec(`DROP TABLE IF EXISTS ${DB}.qf_exp_pos`);
  db.exec(`CREATE TABLE ${DB}.qf_exp_pos (dt Date, sym String, w Float64) ENGINE = Memory`);
  // 2025-01-01: [0.6, 0.4, -0.5, 0.0] -> net=0.5, gross=1.5, long=1.0, short=0.5, long_cnt=2, short_cnt=1, pos_cnt=3,
  // sum(w^2)=0.36+0.16+0.25=0.77, hhi=0.77/2.25, effective_n=2.25/0.77, max_abs=0.6
  db.exec(`INSERT INTO ${DB}.qf_exp_pos VALUES
    ('2025-01-01', 'AAPL', 0.6),
    ('2025-01-01', 'MSFT', 0.4),
    ('2025-01-01', 'XOM', -0.5),
    ('2025-01-01', 'CASH', 0.0),
    ('2025-01-02', 'AAPL', 0.25),
    ('2025-01-02', 'MSFT', 0.25),
    ('2025-01-02', 'GOOG', 0.25),
    ('2025-01-02', 'AMZN', 0.25)`);
  const expTbl = tableRef(DB, "qf_exp_pos", { dt: t.Date, sym: t.String, w: t.Float64 });
  const qExp = expTbl.pipe(portfolioExposure({ weight: "w", by: "dt" }));
  assert.equal(planHash(loadPlan(canonicalize(qExp.toIR()), { mode: "safe" })), planHash(qExp.toIR()));
  const expRows = db.run(qExp);
  assert.equal(expRows.length, 2);
  closeTo(expRows[0]!.net_exposure, 0.5, 1e-12);
  closeTo(expRows[0]!.gross_exposure, 1.5, 1e-12);
  closeTo(expRows[0]!.long_exposure, 1.0, 1e-12);
  closeTo(expRows[0]!.short_exposure, 0.5, 1e-12);
  assert.equal(Number(expRows[0]!.long_count), 2);
  assert.equal(Number(expRows[0]!.short_count), 1);
  assert.equal(Number(expRows[0]!.position_count), 3);
  closeTo(expRows[0]!.hhi, 0.77 / 2.25, 1e-12);
  closeTo(expRows[0]!.effective_n, 2.25 / 0.77, 1e-12);
  closeTo(expRows[0]!.max_abs_weight, 0.6, 1e-12);
  // Equal-weight 4-asset book -> HHI = 0.25, effective_n = 4
  closeTo(expRows[1]!.hhi, 0.25, 1e-12);
  closeTo(expRows[1]!.effective_n, 4.0, 1e-12);

  // 3. brinsonAttribution (Brinson-Fachler "bf" & Brinson-Hood-Beebower "bhb")
  db.exec(`DROP TABLE IF EXISTS ${DB}.qf_brinson`);
  db.exec(`CREATE TABLE ${DB}.qf_brinson (sector String, wp Float64, wb Float64, rp Float64, rb Float64) ENGINE = Memory`);
  // Tech: wp=0.6, wb=0.4, rp=0.10, rb=0.08; Fin: wp=0.4, wb=0.6, rp=0.04, rb=0.05
  // R_p = 0.6*0.10 + 0.4*0.04 = 0.076; R_b = 0.4*0.08 + 0.6*0.05 = 0.062; active = 0.014
  db.exec(`INSERT INTO ${DB}.qf_brinson VALUES
    ('Tech', 0.6, 0.4, 0.10, 0.08),
    ('Fin',  0.4, 0.6, 0.04, 0.05)`);
  const brTbl = tableRef(DB, "qf_brinson", {
    sector: t.String,
    wp: t.Float64,
    wb: t.Float64,
    rp: t.Float64,
    rb: t.Float64,
  });
  const qBf = brTbl.pipe(
    brinsonAttribution({
      sector: "sector",
      portfolioWeight: "wp",
      benchmarkWeight: "wb",
      portfolioReturn: "rp",
      benchmarkReturn: "rb",
      model: "bf",
    }),
  );
  const qBhb = brTbl.pipe(
    brinsonAttribution({
      sector: "sector",
      portfolioWeight: "wp",
      benchmarkWeight: "wb",
      portfolioReturn: "rp",
      benchmarkReturn: "rb",
      model: "bhb",
    }),
  );
  assert.equal(planHash(loadPlan(canonicalize(qBf.toIR()), { mode: "safe" })), planHash(qBf.toIR()));
  const bfRows = db.run(qBf);
  const bySecBf = Object.fromEntries(bfRows.map((r) => [String(r.sector), r]));
  // BF Tech: alloc = (0.6-0.4)*(0.08-0.062) = 0.0036, sel = 0.4*(0.10-0.08) = 0.008, inter = 0.2*0.02 = 0.004
  closeTo(bySecBf["Tech"]!.allocation, 0.0036, 1e-12, "BF Tech allocation");
  closeTo(bySecBf["Tech"]!.selection, 0.008, 1e-12, "BF Tech selection");
  closeTo(bySecBf["Tech"]!.interaction, 0.004, 1e-12, "BF Tech interaction");
  // BF Fin: alloc = (0.4-0.6)*(0.05-0.062) = 0.0024, sel = 0.6*(-0.01) = -0.006, inter = (-0.2)*(-0.01) = 0.002
  closeTo(bySecBf["Fin"]!.allocation, 0.0024, 1e-12, "BF Fin allocation");
  closeTo(bySecBf["Fin"]!.selection, -0.006, 1e-12, "BF Fin selection");
  closeTo(bySecBf["Fin"]!.interaction, 0.002, 1e-12, "BF Fin interaction");
  // Sum of total_effect across sectors equals exact active return R_p - R_b = 0.014!
  const bfTotal = bfRows.reduce((acc, r) => acc + Number(r.total_effect), 0);
  assert.ok(Math.abs(bfTotal - 0.014) < 1e-12, `BF total_effect sum ${bfTotal} must equal active return 0.014`);

  const bhbRows = db.run(qBhb);
  const bySecBhb = Object.fromEntries(bhbRows.map((r) => [String(r.sector), r]));
  // BHB Tech: alloc = (0.6-0.4)*0.08 = 0.016; Fin: alloc = (-0.2)*0.05 = -0.010 -> sum alloc = 0.006 (same as BF!)
  closeTo(bySecBhb["Tech"]!.allocation, 0.016, 1e-12, "BHB Tech allocation");
  closeTo(bySecBhb["Fin"]!.allocation, -0.010, 1e-12, "BHB Fin allocation");
  const bhbTotal = bhbRows.reduce((acc, r) => acc + Number(r.total_effect), 0);
  assert.ok(Math.abs(bhbTotal - 0.014) < 1e-12, `BHB total_effect sum ${bhbTotal} must equal active return 0.014`);

  // 4. periodReturns (month-end & quarter-end, returns compounded mode + price NAV mode via #510)
  db.exec(`DROP TABLE IF EXISTS ${DB}.qf_period_bars`);
  db.exec(`CREATE TABLE ${DB}.qf_period_bars (fund String, dt Date, nav Float64, ret Float64) ENGINE = Memory`);
  // Jan: 100 -> 110 (+10%, ret +0.05 then +0.0476190476...); Feb: 110 -> 121 (+10%); Apr (Q2): 121 -> 133.1 (+10%)
  db.exec(`INSERT INTO ${DB}.qf_period_bars VALUES
    ('F1', '2025-01-15', 105.0, 0.05),
    ('F1', '2025-01-31', 110.0, 0.047619047619047616),
    ('F1', '2025-02-14', 115.5, 0.05),
    ('F1', '2025-02-28', 121.0, 0.047619047619047616),
    ('F1', '2025-04-30', 133.1, 0.10)`);
  const pBars = tableRef(DB, "qf_period_bars", { fund: t.String, dt: t.Date, nav: t.Float64, ret: t.Float64 })
    .withRoles({ entityKeys: ["fund"], eventTime: "dt", uniqueOrder: true });

  const qPrRetM = pBars.pipe(periodReturns({ time: "dt", returns: "ret", by: "fund", period: "month" }));
  const qPrPxM = pBars.pipe(periodReturns({ time: "dt", price: "nav", by: "fund", period: "month" }));
  const qPrPxQ = pBars.pipe(periodReturns({ time: "dt", price: "nav", by: "fund", period: "quarter" }));
  assert.equal(planHash(loadPlan(canonicalize(qPrRetM.toIR()), { mode: "safe" })), planHash(qPrRetM.toIR()));
  assert.equal(planHash(loadPlan(canonicalize(qPrPxM.toIR()), { mode: "safe" })), planHash(qPrPxM.toIR()));

  const retMRows = db.run(qPrRetM);
  assert.deepEqual(retMRows.map((r) => r.period_end), ["2025-01-31", "2025-02-28", "2025-04-30"]);
  closeTo(retMRows[0]!.period_return, 0.10, 1e-8, "Jan compounded return = 10%");
  closeTo(retMRows[1]!.period_return, 0.10, 1e-8, "Feb compounded return = 10%");
  closeTo(retMRows[2]!.period_return, 0.10, 1e-8, "Apr compounded return = 10%");

  const pxMRows = db.run(qPrPxM);
  assert.equal(pxMRows[0]!.period_return, null, "first month NAV return is NULL");
  closeTo(pxMRows[1]!.period_return, 0.10, 1e-12, "Feb NAV return = 121/110 - 1 = 10%");
  closeTo(pxMRows[2]!.period_return, 0.10, 1e-12, "Apr NAV return = 133.1/121 - 1 = 10%");

  const pxQRows = db.run(qPrPxQ);
  assert.deepEqual(pxQRows.map((r) => r.period_end), ["2025-03-31", "2025-06-30"]);
  assert.equal(pxQRows[0]!.period_return, null);
  closeTo(pxQRows[1]!.period_return, 0.10, 1e-12, "Q2 NAV return = 133.1/121 - 1 = 10%");

  // 5. Uniform measure roles across qf outputs block silent rollup() averaging (L12)
  assert.throws(() => qRs.pipe(rollup({ by: [], columns: ["rolling_sharpe"] })), /E-ROLE/);
  assert.throws(() => qRso.pipe(rollup({ by: [], columns: ["rolling_sortino"] })), /E-ROLE/);
  assert.throws(() => qExp.pipe(rollup({ by: [], columns: ["hhi"] })), /E-ROLE/);
  assert.throws(() => qExp.pipe(rollup({ by: [], columns: ["effective_n"] })), /E-ROLE/);
  assert.throws(() => qBf.pipe(rollup({ by: [], columns: ["portfolio_return"] })), /E-ROLE/);
  assert.match(qBf.pipe(rollup({ by: [], columns: ["allocation", "selection", "interaction", "total_effect"] })).sql().sql, /\bsum\(/i);
  assert.throws(() => pBars.pipe(realizedVol({ price: "nav", by: "fund", on: "dt", rows: 3 })).pipe(rollup({ by: [], columns: ["realized_vol"] })), /E-ROLE/);
  assert.throws(() => pBars.pipe(drawdown({ value: "nav", by: "fund", on: "dt" })).pipe(rollup({ by: [], columns: ["drawdown_pct"] })), /E-ROLE/);
  assert.throws(() => retTbl.pipe(cvar({ returns: "ret", by: "fund", confidence: 0.95 })).pipe(rollup({ by: [], columns: ["cvar"] })), /E-ROLE/);

  // 6. LocalFrame parity for all 5 new qf functions
  const conn = await connect({ url: "http://127.0.0.1:8123", transport: db.transport() });
  try {
    const [retData, expData, brData, pData] = await Promise.all([
      conn.attach(retTbl).collect(),
      conn.attach(expTbl).collect(),
      conn.attach(brTbl).collect(),
      conn.attach(pBars).collect(),
    ]);
    assertQfParity(
      await conn.attach(qRs).collect(),
      (toLocal(retData) as never as typeof retTbl).pipe(rollingSharpe({ returns: "ret", by: "fund", on: "dt", rows: 3, annualize: 252 })).sortBy("fund", "dt").collect() as unknown as Table,
      "qf.rollingSharpe",
    );
    assertQfParity(
      await conn.attach(qRso).collect(),
      (toLocal(retData) as never as typeof retTbl).pipe(rollingSortino({ returns: "ret", by: "fund", on: "dt", rows: 3, annualize: 252 })).sortBy("fund", "dt").collect() as unknown as Table,
      "qf.rollingSortino",
    );
    assertQfParity(
      await conn.attach(qExp).collect(),
      (toLocal(expData) as never as typeof expTbl).pipe(portfolioExposure({ weight: "w", by: "dt" })).collect() as unknown as Table,
      "qf.portfolioExposure",
    );
    assertQfParity(
      await conn.attach(qBf).collect(),
      (toLocal(brData) as never as typeof brTbl).pipe(brinsonAttribution({ sector: "sector", portfolioWeight: "wp", benchmarkWeight: "wb", portfolioReturn: "rp", benchmarkReturn: "rb", model: "bf" })).collect() as unknown as Table,
      "qf.brinsonAttribution(bf)",
    );
    assertQfParity(
      await conn.attach(qPrRetM).collect(),
      (toLocal(pData) as never as typeof pBars).pipe(periodReturns({ time: "dt", returns: "ret", by: "fund", period: "month" })).collect() as unknown as Table,
      "qf.periodReturns(returns,month)",
    );
    assertQfParity(
      await conn.attach(qPrPxQ).collect(),
      (toLocal(pData) as never as typeof pBars).pipe(periodReturns({ time: "dt", price: "nav", by: "fund", period: "quarter" })).collect() as unknown as Table,
      "qf.periodReturns(price,quarter)",
    );
  } finally {
    await conn.disconnect();
    db.exec(`DROP TABLE IF EXISTS ${DB}.qf_roll_rets`);
    db.exec(`DROP TABLE IF EXISTS ${DB}.qf_exp_pos`);
    db.exec(`DROP TABLE IF EXISTS ${DB}.qf_brinson`);
    db.exec(`DROP TABLE IF EXISTS ${DB}.qf_period_bars`);
  }
  assert.equal(qf.rollingSharpe, rollingSharpe);
  assert.equal(qf.rollingSortino, rollingSortino);
  assert.equal(qf.portfolioExposure, portfolioExposure);
  assert.equal(qf.brinsonAttribution, brinsonAttribution);
  assert.equal(qf.periodReturns, periodReturns);
});

test("§5.6, L9, L11, L12 [fixture]: (decision 0190, #573) qf curried stressGrid, role defaults (entityKeys/eventTime/by:[]), and uniform on alias", async () => {
  db.exec(`DROP TABLE IF EXISTS ${DB}.qf573_hold`);
  db.exec(`DROP TABLE IF EXISTS ${DB}.qf573_scen`);
  db.exec(`DROP TABLE IF EXISTS ${DB}.qf573_bars`);
  db.exec(`CREATE TABLE ${DB}.qf573_hold (book String, mv Float64, dv01 Float64, delta Float64) ENGINE = Memory`);
  db.exec(`INSERT INTO ${DB}.qf573_hold VALUES ('RATES', 1000000, 500, 0), ('EQ', 500000, 0, 1.0)`);
  db.exec(`CREATE TABLE ${DB}.qf573_scen (scenario String, r_bps Float64, eq_pct Float64) ENGINE = Memory`);
  db.exec(`INSERT INTO ${DB}.qf573_scen VALUES ('RiskOff', -50, -0.10), ('Rally', 25, 0.05)`);
  db.exec(`CREATE TABLE ${DB}.qf573_bars (fund String, dt Date, ret Float64, nav Float64) ENGINE = Memory`);
  db.exec(`INSERT INTO ${DB}.qf573_bars VALUES
    ('A', '2025-01-02',  0.01, 101.0), ('A', '2025-01-03', -0.02, 98.98), ('A', '2025-01-06', 0.03, 101.95), ('A', '2025-01-07', -0.01, 100.93),
    ('B', '2025-01-02', -0.03,  97.0), ('B', '2025-01-03',  0.02, 98.94), ('B', '2025-01-06', 0.01,  99.93), ('B', '2025-01-07', -0.04,  95.93)`);

  try {
    const holdTbl = tableRef(DB, "qf573_hold", { book: t.String, mv: t.Float64, dv01: t.Float64, delta: t.Float64 });
    const scenTbl = tableRef(DB, "qf573_scen", { scenario: t.String, r_bps: t.Float64, eq_pct: t.Float64 });
    const barsTbl = tableRef(DB, "qf573_bars", { fund: t.String, dt: t.Date, ret: t.Float64, nav: t.Float64 }).withRoles({
      entityKeys: ["fund"],
      eventTime: "dt",
      uniqueOrder: true,
    });

    // 1. Curried stressGrid(scenarios, opts?) matches direct stressGrid(holdings, scenarios, opts?) on ClickHouse and LocalFrame
    const sgOpts = {
      marketValue: "mv",
      dv01: "dv01",
      delta: "delta",
      rateShockBps: "r_bps",
      equityShockPct: "eq_pct",
      by: ["scenario"],
    } as const;
    const sgDirect = stressGrid(holdTbl, scenTbl, sgOpts).sortBy("scenario");
    const sgPiped = holdTbl.pipe(stressGrid(scenTbl, sgOpts)).sortBy("scenario");
    assert.equal(planHash(sgPiped.toIR()), planHash(sgDirect.toIR()));
    assert.deepEqual(db.run(sgPiped), db.run(sgDirect));

    // Eager option validation on curried stressGrid
    assert.throws(
      () => stressGrid(scenTbl, { bogus: 1 } as never),
      (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE",
    );

    // LocalFrame parity for curried and direct stressGrid without casts (H-37, decision 0223)
    const conn = await connect({ url: "http://127.0.0.1:8123", transport: db.transport() });
    try {
      const [hData, sData] = await Promise.all([conn.attach(holdTbl).collect(), conn.attach(scenTbl).collect()]);
      const locHold = toLocal(hData);
      const locScen = toLocal(sData);
      const locGridPiped = locHold.pipe(stressGrid(locScen, sgOpts)).sortBy("scenario");
      const locGridDirect = stressGrid(locHold, locScen, sgOpts).sortBy("scenario");
      const _checkSgPiped: LocalFrame<any> = locGridPiped;
      const _checkSgDirect: LocalFrame<any> = locGridDirect;
      void _checkSgPiped;
      void _checkSgDirect;
      assertQfParity(await conn.attach(sgDirect).collect(), locGridPiped.collect() as unknown as Table, "qf.stressGrid(curried)");
      assertQfParity(await conn.attach(sgDirect).collect(), locGridDirect.collect() as unknown as Table, "qf.stressGrid(direct)");
    } finally {
      await conn.disconnect();
    }

    // 2. volTargetWeights defaults both `by` (entityKeys) and `on`/`orderBy` (eventTime)
    const vtRole = barsTbl.pipe(volTargetWeights({ returns: "ret", rows: 3, minPeriods: 2, targetVol: 0.12 })).sortBy("fund", "dt");
    const vtExplicit = barsTbl.pipe(volTargetWeights({ returns: "ret", by: "fund", on: "dt", rows: 3, minPeriods: 2, targetVol: 0.12 })).sortBy("fund", "dt");
    assert.equal(planHash(vtRole.toIR()), planHash(vtExplicit.toIR()));
    assert.equal(vtRole.checkCausal().ok, true);
    assert.deepEqual(db.run(vtRole), db.run(vtExplicit));

    // 3. cvar defaults `by` from `entityKeys` and respects explicit `by: []` ungrouped (statically too, ADR 0233)
    const cvarRoleRows = db.run(barsTbl.pipe(cvar({ returns: "ret", confidence: 0.5 })));
    assert.equal(cvarRoleRows.length, 2, "cvar defaults by from entityKeys ['fund']");
    const cvarDirectRole = cvar(barsTbl, { returns: "ret", confidence: 0.5 }).sortBy("fund");
    assert.equal(db.run(cvarDirectRole).length, 2, "direct cvar keeps entityKeys ['fund'] statically and at runtime");
    const cvarGlobal = cvar(barsTbl, { returns: "ret", confidence: 0.5, by: [] });
    // @ts-expect-error explicit by: [] removes entityKeys column 'fund' from output schema (ADR 0233)
    assert.throws(() => cvarGlobal.sortBy("fund"), /E-NAME/);
    const cvarGlobalRows = db.run(barsTbl.pipe(cvar({ returns: "ret", confidence: 0.5, by: [] })));
    assert.equal(cvarGlobalRows.length, 1, "cvar explicit by: [] aggregates globally");

    // 4. periodReturns accepts `on` alias, defaults `on` and `by` from roles, respects `by: []`, rejects `on` + `time`
    const prRole = barsTbl.pipe(periodReturns({ returns: "ret", period: "month" }));
    const prExplicit = barsTbl.pipe(periodReturns({ time: "dt", returns: "ret", by: "fund", period: "month" }));
    const prOn = barsTbl.pipe(periodReturns({ on: "dt", returns: "ret", by: "fund", period: "month" }));
    assert.equal(planHash(prRole.toIR()), planHash(prExplicit.toIR()));
    assert.equal(planHash(prOn.toIR()), planHash(prExplicit.toIR()));
    assert.equal(db.run(barsTbl.pipe(periodReturns({ on: "dt", returns: "ret", by: [], period: "month" }))).length, 1);
    assert.throws(
      () => barsTbl.pipe(periodReturns({ on: "dt", time: "dt", returns: "ret", period: "month" } as never)),
      (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE",
    );
  } finally {
    db.exec(`DROP TABLE IF EXISTS ${DB}.qf573_hold`);
    db.exec(`DROP TABLE IF EXISTS ${DB}.qf573_scen`);
    db.exec(`DROP TABLE IF EXISTS ${DB}.qf573_bars`);
  }
});

test("§5.6, L1, L10 [fixture]: dual-mode qf transforms match pipe SQL, preserve Frame/LocalFrame types, and reject invalid arguments (#628, decision 0220)", () => {
  const f = tableRef(DB, "qf628_all", {
    sym: t.String,
    sector: t.String,
    dt: t.Date,
    price: t.Float64,
    high: t.Float64,
    low: t.Float64,
    ret: t.Float64,
    bench_ret: t.Float64,
    w: t.Float64,
    bw: t.Float64,
    spot: t.Float64,
    strike: t.Float64,
    rate: t.Float64,
    vol: t.Float64,
    time: t.Float64,
    opt_px: t.Float64,
    bond_px: t.Float64,
    coupon: t.Float64,
    mat: t.Float64,
    zero_r: t.Float64,
    eq_val: t.Float64,
    eq_vol: t.Float64,
    debt: t.Float64,
  }).withRoles({ eventTime: "dt", entityKeys: ["sym"], uniqueOrder: true });

  const bsOpts = { spot: "spot", strike: "strike", rate: "rate", vol: "vol", time: "time", kind: "call" } as const;
  const srOpts = { as: "root_x", f: (_r: any, x: any) => x.mul(x).sub(lit(4, t.Float64)), initial: 1.5, iterations: 4 } as const;
  const ivOpts = { price: "opt_px", spot: "spot", strike: "strike", rate: "rate", time: "time", kind: "call", iterations: 4 } as const;
  const ddOpts = { value: "price", on: "dt", by: "sym" } as const;
  const rvOpts = { price: "price", on: "dt", by: "sym", rows: 3, minPeriods: 2 } as const;
  const vrOpts = { price: "price", on: "dt", by: "sym", rows: 3, minPeriods: 2 } as const;
  const pvOpts = { high: "high", low: "low", on: "dt", by: "sym", rows: 3, minPeriods: 2 } as const;
  const ytmOpts = { price: "bond_px", couponRate: "coupon", maturity: "mat", iterations: 4 } as const;
  const zsOpts = { price: "bond_px", couponRate: "coupon", maturity: "mat", zeroRate: "zero_r", iterations: 4 } as const;
  const vtOpts = { returns: "ret", on: "dt", by: "sym", rows: 3, minPeriods: 2, targetVol: 0.12 } as const;
  const rbOpts = { assetReturn: "ret", factorReturn: "bench_ret", on: "dt", by: "sym", rows: 3, minPeriods: 2 } as const;
  const rshOpts = { returns: "ret", on: "dt", by: "sym", rows: 3, minPeriods: 2 } as const;
  const rsoOpts = { returns: "ret", on: "dt", by: "sym", rows: 3, minPeriods: 2 } as const;
  const peOpts = { weight: "w", by: "dt" } as const;
  const brOpts = { sector: "sector", portfolioWeight: "w", benchmarkWeight: "bw", portfolioReturn: "ret", benchmarkReturn: "bench_ret", by: "dt" } as const;
  const prOpts = { returns: "ret", on: "dt", by: "sym", period: "month" } as const;
  const cvOpts = { returns: "ret", confidence: 0.95, by: "sym" } as const;
  const mddOpts = { value: "price", on: "dt", by: "sym" } as const;
  const portOpts = { returns: "ret", weight: "w", asset: "sym", on: "dt" } as const;
  const mertOpts = { equityValue: "eq_val", equityVol: "eq_vol", debt: "debt", rate: "rate", time: "time", iterations: 3 } as const;

  const pairs = [
    [withBsGreeks(f, bsOpts), f.pipe(withBsGreeks(bsOpts))],
    [solveRoot(f, srOpts), f.pipe(solveRoot(srOpts))],
    [impliedVol(f, ivOpts), f.pipe(impliedVol(ivOpts))],
    [drawdown(f, ddOpts), f.pipe(drawdown(ddOpts))],
    [realizedVol(f, rvOpts), f.pipe(realizedVol(rvOpts))],
    [volRegime(f, vrOpts), f.pipe(volRegime(vrOpts))],
    [parkinsonVol(f, pvOpts), f.pipe(parkinsonVol(pvOpts))],
    [bondYtm(f, ytmOpts), f.pipe(bondYtm(ytmOpts))],
    [zSpread(f, zsOpts), f.pipe(zSpread(zsOpts))],
    [volTargetWeights(f, vtOpts), f.pipe(volTargetWeights(vtOpts))],
    [rollingBeta(f, rbOpts), f.pipe(rollingBeta(rbOpts))],
    [rollingSharpe(f, rshOpts), f.pipe(rollingSharpe(rshOpts))],
    [rollingSortino(f, rsoOpts), f.pipe(rollingSortino(rsoOpts))],
    [portfolioExposure(f, peOpts), f.pipe(portfolioExposure(peOpts))],
    [brinsonAttribution(f, brOpts), f.pipe(brinsonAttribution(brOpts))],
    [periodReturns(f, prOpts), f.pipe(periodReturns(prOpts))],
    [cvar(f, cvOpts), f.pipe(cvar(cvOpts))],
    [maxDrawdownDuration(f, mddOpts), f.pipe(maxDrawdownDuration(mddOpts))],
    [portfolioReturns(f, portOpts), f.pipe(portfolioReturns(portOpts))],
    [mertonInvert(f, mertOpts), f.pipe(mertonInvert(mertOpts))],
  ] as const;

  for (const [direct, piped] of pairs) {
    assert.deepEqual(direct.sql(), piped.sql());
    assert.equal(planHash(direct.toIR()), planHash(piped.toIR()));
  }

  // LocalFrame preservation & execution parity across qf single-frame transforms
  const loc = toLocal(
    fromRows(
      [
        { sym: "A", sector: "Tech", dt: "2026-01-01", price: 100, high: 102, low: 98, ret: 0.01, bench_ret: 0.008, w: 0.6, bw: 0.5, spot: 100, strike: 100, rate: 0.05, vol: 0.2, time: 1.0, opt_px: 10.45, bond_px: 98, coupon: 0.05, mat: 2, zero_r: 0.04, eq_val: 50, eq_vol: 0.3, debt: 40 },
        { sym: "A", sector: "Tech", dt: "2026-01-02", price: 104, high: 106, low: 101, ret: 0.04, bench_ret: 0.02, w: 0.6, bw: 0.5, spot: 104, strike: 100, rate: 0.05, vol: 0.2, time: 1.0, opt_px: 13.0, bond_px: 99, coupon: 0.05, mat: 2, zero_r: 0.04, eq_val: 52, eq_vol: 0.3, debt: 40 },
        { sym: "A", sector: "Tech", dt: "2026-01-03", price: 102, high: 105, low: 100, ret: -0.02, bench_ret: -0.01, w: 0.6, bw: 0.5, spot: 102, strike: 100, rate: 0.05, vol: 0.2, time: 1.0, opt_px: 11.7, bond_px: 97, coupon: 0.05, mat: 2, zero_r: 0.04, eq_val: 51, eq_vol: 0.3, debt: 40 },
      ],
      {
        columns: {
          sym: t.String,
          sector: t.String,
          dt: t.Date,
          price: t.Float64,
          high: t.Float64,
          low: t.Float64,
          ret: t.Float64,
          bench_ret: t.Float64,
          w: t.Float64,
          bw: t.Float64,
          spot: t.Float64,
          strike: t.Float64,
          rate: t.Float64,
          vol: t.Float64,
          time: t.Float64,
          opt_px: t.Float64,
          bond_px: t.Float64,
          coupon: t.Float64,
          mat: t.Float64,
          zero_r: t.Float64,
          eq_val: t.Float64,
          eq_vol: t.Float64,
          debt: t.Float64,
        },
      },
    ),
  ).withRoles({ eventTime: "dt", entityKeys: ["sym"], uniqueOrder: true });

  const locPairs: readonly (readonly [LocalFrame<any>, LocalFrame<any>])[] = [
    [withBsGreeks(loc, bsOpts), loc.pipe(withBsGreeks(bsOpts))],
    [solveRoot(loc, srOpts), loc.pipe(solveRoot(srOpts))],
    [impliedVol(loc, ivOpts), loc.pipe(impliedVol(ivOpts))],
    [drawdown(loc, ddOpts), loc.pipe(drawdown(ddOpts))],
    [realizedVol(loc, rvOpts), loc.pipe(realizedVol(rvOpts))],
    [volRegime(loc, vrOpts), loc.pipe(volRegime(vrOpts))],
    [parkinsonVol(loc, pvOpts), loc.pipe(parkinsonVol(pvOpts))],
    [bondYtm(loc, ytmOpts), loc.pipe(bondYtm(ytmOpts))],
    [zSpread(loc, zsOpts), loc.pipe(zSpread(zsOpts))],
    [volTargetWeights(loc, vtOpts), loc.pipe(volTargetWeights(vtOpts))],
    [rollingBeta(loc, rbOpts), loc.pipe(rollingBeta(rbOpts))],
    [rollingSharpe(loc, rshOpts), loc.pipe(rollingSharpe(rshOpts))],
    [rollingSortino(loc, rsoOpts), loc.pipe(rollingSortino(rsoOpts))],
    [portfolioExposure(loc, peOpts), loc.pipe(portfolioExposure(peOpts))],
    [brinsonAttribution(loc, brOpts), loc.pipe(brinsonAttribution(brOpts))],
    [periodReturns(loc, prOpts), loc.pipe(periodReturns(prOpts))],
    [cvar(loc, cvOpts), loc.pipe(cvar(cvOpts))],
    [maxDrawdownDuration(loc, mddOpts), loc.pipe(maxDrawdownDuration(mddOpts))],
    [portfolioReturns(loc, portOpts), loc.pipe(portfolioReturns(portOpts))],
    [mertonInvert(loc, mertOpts), loc.pipe(mertonInvert(mertOpts))],
  ];

  for (const [lDirect, lPiped] of locPairs) {
    assert.deepEqual(lDirect.collect().toObjects(), lPiped.collect().toObjects());
  }

  // Invalid arguments reject cleanly with E-TYPE across all 20 transforms
  for (const fnItem of [
    withBsGreeks, solveRoot, impliedVol, drawdown, realizedVol, volRegime, parkinsonVol,
    bondYtm, zSpread, volTargetWeights, rollingBeta, rollingSharpe, rollingSortino,
    portfolioExposure, brinsonAttribution, periodReturns, cvar, maxDrawdownDuration,
    portfolioReturns, mertonInvert,
  ] as const) {
    assert.throws(() => (fnItem as (...a: unknown[]) => unknown)(f), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
    assert.throws(() => (fnItem as (...a: unknown[]) => unknown)(42, {}), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
    assert.throws(() => (fnItem as (...a: unknown[]) => unknown)(f, { bogus: 1 }), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
    assert.throws(() => (fnItem as (...a: unknown[]) => unknown)(f, {}, "extra"), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
  }
});

test("§5.6, §5.7, L9, L11 [fixture]: (#669, decision 0223) qf.diff supports core log2/log10 (M-29), all 6 rolling transforms reject conflicting { window, rows } (L-11), and executionVsMid/stressGrid preserve LocalFrame types (H-37)", () => {
  // 1. M-29: qf.diff() and qf.grad() on core log2() and log10() (plus chain rule, 2nd derivative, constant folding)
  db.exec(`DROP TABLE IF EXISTS ${DB}.qf669_log`);
  db.exec(`CREATE TABLE ${DB}.qf669_log (x Float64, y Float64) ENGINE = Memory`);
  db.exec(`INSERT INTO ${DB}.qf669_log VALUES (2.0, 4.0), (10.0, 8.0)`);
  const logTbl = tableRef(DB, "qf669_log", { x: t.Float64, y: t.Float64 });

  const qLog = logTbl.select((r) => {
    const f10 = r.x.log10();
    const f2 = r.x.log2();
    const chain = r.x.mul(3).add(1).log10();
    const g = grad(r.x.log10().add(r.y.log2()), ["x", "y"]);
    return {
      x: r.x,
      d_log10: diff(f10, "x"),
      d_log2: diff(f2, "x"),
      d_chain: diff(chain, "x"),
      d2_log10: diff(diff(f10, "x"), "x"),
      d_const: diff(lit(5, t.Float64).log10(), "x"),
      gx: g.x,
      gy: g.y,
    };
  }).sortBy("x");

  assert.equal(planHash(loadPlan(canonicalize(qLog.toIR()), { mode: "safe" })), planHash(qLog.toIR()));
  const chLog = db.run(qLog);
  assert.equal(chLog.length, 2);
  for (const [idx, [xv, yv]] of [[2, 4], [10, 8]].entries()) {
    const row = chLog[idx]!;
    closeTo(row["d_log10"], 1 / (xv! * Math.LN10), 1e-12);
    closeTo(row["d_log2"], 1 / (xv! * Math.LN2), 1e-12);
    closeTo(row["d_chain"], 3 / ((3 * xv! + 1) * Math.LN10), 1e-12);
    closeTo(row["d2_log10"], -1 / (xv! * xv! * Math.LN10), 1e-12);
    closeTo(row["d_const"], 0, 1e-12);
    closeTo(row["gx"], 1 / (xv! * Math.LN10), 1e-12);
    closeTo(row["gy"], 1 / (yv! * Math.LN2), 1e-12);
  }

  // LocalFrame parity for qf.diff log2/log10
  const locLog = toLocal(
    fromRows([{ x: 2, y: 4 }, { x: 10, y: 8 }], { columns: { x: t.Float64, y: t.Float64 } }),
  )
    .select((r) => ({
      x: r.x,
      d_log10: diff(r.x.log10(), "x"),
      d_log2: diff(r.x.log2(), "x"),
      d_chain: diff(r.x.mul(3).add(1).log10(), "x"),
    }))
    .sortBy("x")
    .collect()
    .toObjects();
  assert.ok(Math.abs(Number(locLog[0]!.d_log10) - 1 / (2 * Math.LN10)) < 1e-12);
  assert.ok(Math.abs(Number(locLog[0]!.d_log2) - 1 / (2 * Math.LN2)) < 1e-12);
  assert.ok(Math.abs(Number(locLog[1]!.d_chain) - 3 / (31 * Math.LN10)) < 1e-12);

  // 2. L-11: All 6 rolling qf transforms reject simultaneous `{ window, rows }` with E-TYPE in both pipe & direct modes
  const barTbl = tableRef(DB, "qf669_bars", {
    sym: t.String,
    dt: t.Date,
    px: t.Float64,
    high: t.Float64,
    low: t.Float64,
    ret: t.Float64,
    mkt: t.Float64,
  });
  const conflictCalls: readonly (() => unknown)[] = [
    () => realizedVol({ price: "px", window: "5d", rows: 5 } as never),
    () => realizedVol(barTbl, { price: "px", window: "5d", rows: 5 }),
    () => parkinsonVol({ high: "high", low: "low", window: "5d", rows: 5 } as never),
    () => parkinsonVol(barTbl, { high: "high", low: "low", window: "5d", rows: 5 }),
    () => volTargetWeights({ price: "px", by: "sym", on: "dt", window: "5d", rows: 5 } as never),
    () => volTargetWeights({ returns: "ret", by: "sym", on: "dt", window: "5d", rows: 5 } as never),
    () => volTargetWeights(barTbl, { returns: "ret", by: "sym", on: "dt", window: "5d", rows: 5 }),
    () => rollingBeta({ assetReturn: "ret", factorReturn: "mkt", window: "5d", rows: 5 }),
    () => rollingBeta(barTbl, { assetReturn: "ret", factorReturn: "mkt", window: "5d", rows: 5 }),
    () => rollingSharpe({ returns: "ret", window: "5d", rows: 5 }),
    () => rollingSharpe(barTbl, { returns: "ret", window: "5d", rows: 5 }),
    () => rollingSortino({ returns: "ret", window: "5d", rows: 5 }),
    () => rollingSortino(barTbl, { returns: "ret", window: "5d", rows: 5 }),
  ];
  for (const call of conflictCalls) {
    assert.throws(call, (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE" && /window.*rows/i.test(e.message));
  }

  // 3. H-37: executionVsMid and stressGrid accept LocalFrame pairs cleanly, preserve LocalFrame types, and reject mixed Frame/LocalFrame
  const srvTrades = tableRef(DB, "qf669_tr", { sym: t.String, ts: t.DateTime("UTC"), px: t.Float64 });
  const srvQuotes = tableRef(DB, "qf669_qt", { sym: t.String, ts: t.DateTime("UTC"), bid: t.Float64, ask: t.Float64 });
  const locTrades = toLocal(
    fromRows([{ sym: "AAPL", ts: "2026-01-01T10:00:05Z", px: 100.2 }], {
      columns: { sym: t.String, ts: t.DateTime("UTC"), px: t.Float64 },
    }),
  );
  const locQuotes = toLocal(
    fromRows([{ sym: "AAPL", ts: "2026-01-01T10:00:00Z", bid: 100.0, ask: 100.2 }], {
      columns: { sym: t.String, ts: t.DateTime("UTC"), bid: t.Float64, ask: t.Float64 },
    }),
  );
  const locExec = executionVsMid(locTrades, locQuotes);
  const _checkLocExec: LocalFrame<any> = locExec;
  void _checkLocExec;
  const execRows = locExec.collect().toObjects();
  assert.equal(execRows.length, 1);
  assert.ok(Math.abs(Number(execRows[0]!.mid) - 100.1) < 1e-12);
  assert.ok(Math.abs(Number(execRows[0]!.slippage) - 0.1) < 1e-12);

  const srvHold = tableRef(DB, "qf669_h", { id: t.String, mv: t.Float64, dv01: t.Float64 });
  const srvScen = tableRef(DB, "qf669_s", { scenario: t.String, r_bps: t.Float64 });
  const locHold = toLocal(fromRows([{ id: "b1", mv: 1000, dv01: 2 }], { columns: { id: t.String, mv: t.Float64, dv01: t.Float64 } }));
  const locScen = toLocal(fromRows([{ scenario: "up50", r_bps: 50 }], { columns: { scenario: t.String, r_bps: t.Float64 } }));
  const locSg = stressGrid(locHold, locScen, { dv01: "dv01", rateShockBps: "r_bps" });
  const _checkLocSg: LocalFrame<any> = locSg;
  void _checkLocSg;
  assert.equal(locSg.collect().toObjects()[0]!.total_pnl, -100);

  // @ts-expect-error cannot mix server Frame trades with LocalFrame quotes
  const _badExecMix1 = (): unknown => executionVsMid(srvTrades, locQuotes);
  // @ts-expect-error cannot mix LocalFrame trades with server Frame quotes
  const _badExecMix2 = (): unknown => executionVsMid(locTrades, srvQuotes);
  // @ts-expect-error cannot mix server Frame holdings with LocalFrame scenarios
  const _badSgMix1 = (): unknown => stressGrid(srvHold, locScen);
  // @ts-expect-error cannot mix LocalFrame holdings with server Frame scenarios
  const _badSgMix2 = (): unknown => stressGrid(locHold, srvScen);
  // @ts-expect-error cannot pipe server Frame holdings into LocalFrame curried stressGrid
  const _badSgMix3 = (): unknown => srvHold.pipe(stressGrid(locScen));
  assert.equal(typeof _badExecMix1, "function");
  assert.equal(typeof _badExecMix2, "function");
  assert.equal(typeof _badSgMix1, "function");
  assert.equal(typeof _badSgMix2, "function");
  assert.equal(typeof _badSgMix3, "function");
});

test("§5.6, L1, L10 [fixture]: (#676, decision 0228) qf.executionVsMid supports curried trades.pipe(executionVsMid(quotes, opts?)) on Frame and LocalFrame", () => {
  const srvTrades = tableRef(DB, "qf676_tr", { sym: t.String, ts: t.DateTime("UTC"), px: t.Float64, side: t.String });
  const srvQuotes = tableRef(DB, "qf676_qt", { sym: t.String, ts: t.DateTime("UTC"), bid: t.Float64, ask: t.Float64 });
  const opts = { on: "sym", time: "ts", side: "side", price: "px", bid: "bid", ask: "ask" } as const;

  const directDefault = executionVsMid(srvTrades, srvQuotes);
  const pipedDefault = srvTrades.pipe(executionVsMid(srvQuotes));
  assert.deepEqual(directDefault.sql(), pipedDefault.sql());
  assert.equal(planHash(directDefault.toIR()), planHash(pipedDefault.toIR()));

  const directOpts = executionVsMid(srvTrades, srvQuotes, opts);
  const pipedOpts = srvTrades.pipe(executionVsMid(srvQuotes, opts));
  assert.deepEqual(directOpts.sql(), pipedOpts.sql());
  assert.equal(planHash(directOpts.toIR()), planHash(pipedOpts.toIR()));

  const locTrades = toLocal(
    fromRows(
      [
        { sym: "AAPL", ts: "2026-01-01T10:00:05Z", px: 100.2, side: "buy" },
        { sym: "AAPL", ts: "2026-01-01T10:00:10Z", px: 100.0, side: "sell" },
      ],
      { columns: { sym: t.String, ts: t.DateTime("UTC"), px: t.Float64, side: t.String } },
    ),
  );
  const locQuotes = toLocal(
    fromRows([{ sym: "AAPL", ts: "2026-01-01T10:00:00Z", bid: 100.0, ask: 100.2 }], {
      columns: { sym: t.String, ts: t.DateTime("UTC"), bid: t.Float64, ask: t.Float64 },
    }),
  );

  const locDirect = executionVsMid(locTrades, locQuotes, opts);
  const locPiped = locTrades.pipe(executionVsMid(locQuotes, opts));
  const locPipedDefault = locTrades.pipe(executionVsMid(locQuotes));
  const _checkLocPiped: LocalFrame<any> = locPiped;
  const _checkLocPipedDefault: LocalFrame<any> = locPipedDefault;
  void _checkLocPiped;
  void _checkLocPipedDefault;
  assert.deepEqual(locDirect.collect().toObjects(), locPiped.collect().toObjects());
  assert.deepEqual(executionVsMid(locTrades, locQuotes).collect().toObjects(), locPipedDefault.collect().toObjects());

  // @ts-expect-error cannot pipe server Frame trades into LocalFrame curried executionVsMid
  const _badCurriedMix = (): unknown => srvTrades.pipe(executionVsMid(locQuotes, opts));
  assert.equal(typeof _badCurriedMix, "function");

  // Runtime validation in curried mode: non-Frame, unknown options, bad time option, extra args
  assert.throws(() => (executionVsMid as (...a: unknown[]) => unknown)(), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
  assert.throws(() => (executionVsMid as (...a: unknown[]) => unknown)(42), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
  assert.throws(() => (executionVsMid as (...a: unknown[]) => unknown)(srvQuotes, { bogus: 1 }), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
  assert.throws(() => (executionVsMid as (...a: unknown[]) => unknown)(srvQuotes, { time: ["a"] }), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
  assert.throws(() => (executionVsMid as (...a: unknown[]) => unknown)(srvQuotes, 42), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
  assert.throws(() => (executionVsMid as (...a: unknown[]) => unknown)(srvTrades, srvQuotes, {}, "extra"), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
  assert.throws(() => (executionVsMid(srvQuotes) as (...a: unknown[]) => unknown)(42), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
});






test("L12 [fixture]: (Wave E2, #735) qf role-defaulted transforms preserve entityKeys statically when by is omitted and drop them on by: []", () => {
  db.exec(`DROP TABLE IF EXISTS ${DB}.qf735_bars`);
  db.exec(`DROP TABLE IF EXISTS ${DB}.qf735_port`);
  db.exec(`DROP TABLE IF EXISTS ${DB}.qf735_br`);
  db.exec(`CREATE TABLE ${DB}.qf735_bars (fund String, desk String, dt Date, ret Float64) ENGINE = Memory`);
  db.exec(`INSERT INTO ${DB}.qf735_bars VALUES
    ('F1', 'D1', '2025-01-02', 0.01), ('F1', 'D1', '2025-01-03', -0.02),
    ('F2', 'D2', '2025-01-02', 0.03), ('F2', 'D2', '2025-01-03', -0.04)`);
  db.exec(`CREATE TABLE ${DB}.qf735_port (book String, desk String, sym String, dt Date, ret Float64, w Float64) ENGINE = Memory`);
  db.exec(`INSERT INTO ${DB}.qf735_port VALUES
    ('B1', 'D1', 'AAPL', '2025-01-02', 0.01, 0.5), ('B1', 'D1', 'MSFT', '2025-01-02', 0.02, 0.5),
    ('B1', 'D1', 'AAPL', '2025-01-03', 0.03, 0.5), ('B1', 'D1', 'MSFT', '2025-01-03', -0.01, 0.5),
    ('B2', 'D2', 'GOOG', '2025-01-02', -0.01, 1.0), ('B2', 'D2', 'GOOG', '2025-01-03', 0.02, 1.0)`);
  db.exec(`CREATE TABLE ${DB}.qf735_br (fund String, desk String, sector String, wp Float64, wb Float64, rp Float64, rb Float64) ENGINE = Memory`);
  db.exec(`INSERT INTO ${DB}.qf735_br VALUES
    ('F1', 'D1', 'Tech', 0.6, 0.5, 0.04, 0.03), ('F1', 'D1', 'Health', 0.4, 0.5, 0.01, 0.02),
    ('F2', 'D2', 'Tech', 0.3, 0.5, 0.02, 0.03), ('F2', 'D2', 'Health', 0.7, 0.5, 0.05, 0.02)`);

  try {
    const barsPlain = tableRef(DB, "qf735_bars", { fund: t.String, desk: t.String, dt: t.Date, ret: t.Float64 });
    const barsRoled = barsPlain.withRoles({ entityKeys: ["fund"], eventTime: "dt", uniqueOrder: true });

    // 1. qf.cvar: omitted by inherits entityKeys; by: [] drops it; explicit by overrides; plain frame stays ungrouped
    const cvarRole = cvar(barsRoled, { returns: "ret", confidence: 0.5 }).select("fund", "var", "cvar", "tail_obs").sortBy("fund");
    assert.equal(db.run(cvarRole).length, 2);
    assert.equal(
      planHash(cvar(barsRoled, { returns: "ret", confidence: 0.5 }).toIR()),
      planHash(cvar(barsRoled, { returns: "ret", confidence: 0.5, by: "fund" }).toIR()),
    );
    const cvarEmpty = cvar(barsRoled, { returns: "ret", confidence: 0.5, by: [] });
    // @ts-expect-error explicit by: [] drops entityKeys column 'fund'
    assert.throws(() => cvarEmpty.sortBy("fund"), /E-NAME/);
    assert.equal(db.run(cvarEmpty).length, 1);
    const cvarDesk = cvar(barsRoled, { returns: "ret", confidence: 0.5, by: "desk" }).sortBy("desk");
    // @ts-expect-error explicit by: 'desk' replaces entityKeys column 'fund'
    assert.throws(() => cvarDesk.sortBy("fund"), /E-NAME/);
    assert.equal(db.run(cvarDesk).length, 2);
    const cvarPlain = cvar(barsPlain, { returns: "ret", confidence: 0.5 });
    // @ts-expect-error unannotated frame remains ungrouped when by is omitted
    assert.throws(() => cvarPlain.sortBy("fund"), /E-NAME/);
    assert.equal(db.run(cvarPlain).length, 1);

    // 2. qf.portfolioReturns: inherits entityKeys excluding asset; by: [] drops entityKeys; explicit by overrides; plain frame stays ungrouped
    const portPlain = tableRef(DB, "qf735_port", {
      book: t.String,
      desk: t.String,
      sym: t.String,
      dt: t.Date,
      ret: t.Float64,
      w: t.Float64,
    }).expect(law.unique("sym", "dt"), { assume: true });
    const portRoled = portPlain.withRoles({ entityKeys: ["book", "sym"], eventTime: "dt" });
    const prRole = portfolioReturns(portRoled, { returns: "ret", weight: "w", asset: "sym", on: "dt", lagWeights: 0 })
      .select("book", "dt", "net_return")
      .sortBy("book", "dt");
    // @ts-expect-error asset column 'sym' is excluded from inherited entityKeys
    assert.throws(() => portfolioReturns(portRoled, { returns: "ret", weight: "w", asset: "sym", on: "dt", lagWeights: 0 }).sortBy("sym"), /E-NAME/);
    assert.equal(db.run(prRole).length, 4);
    assert.equal(
      planHash(portfolioReturns(portRoled, { returns: "ret", weight: "w", asset: "sym", on: "dt", lagWeights: 0 }).toIR()),
      planHash(portfolioReturns(portRoled, { returns: "ret", weight: "w", asset: "sym", on: "dt", by: "book", lagWeights: 0 }).toIR()),
    );
    const prEmpty = portfolioReturns(portRoled, { returns: "ret", weight: "w", asset: "sym", on: "dt", by: [], lagWeights: 0 });
    // @ts-expect-error explicit by: [] drops entityKeys column 'book'
    assert.throws(() => prEmpty.sortBy("book"), /E-NAME/);
    assert.equal(db.run(prEmpty).length, 2);
    const prDesk = portfolioReturns(portRoled, { returns: "ret", weight: "w", asset: "sym", on: "dt", by: "desk", lagWeights: 0 }).sortBy("desk", "dt");
    // @ts-expect-error explicit by: 'desk' replaces entityKeys column 'book'
    assert.throws(() => prDesk.sortBy("book"), /E-NAME/);
    assert.equal(db.run(prDesk).length, 4);
    const prPlain = portfolioReturns(portPlain, { returns: "ret", weight: "w", asset: "sym", on: "dt", lagWeights: 0 });
    // @ts-expect-error unannotated frame remains ungrouped by book when by is omitted
    assert.throws(() => prPlain.sortBy("book"), /E-NAME/);
    assert.equal(db.run(prPlain).length, 2);

    // 3. qf.brinsonAttribution: inherits entityKeys (excluding sector); by: [] drops it; explicit by overrides; plain frame stays ungrouped
    const brPlain = tableRef(DB, "qf735_br", {
      fund: t.String,
      desk: t.String,
      sector: t.String,
      wp: t.Float64,
      wb: t.Float64,
      rp: t.Float64,
      rb: t.Float64,
    });
    const brRoled = brPlain.withRoles({ entityKeys: ["fund"] });
    const brOpts = { sector: "sector", portfolioWeight: "wp", benchmarkWeight: "wb", portfolioReturn: "rp", benchmarkReturn: "rb" } as const;
    const brRole = brinsonAttribution(brRoled, brOpts).select("fund", "sector", "total_effect").sortBy("fund", "sector");
    assert.equal(db.run(brRole).length, 4);
    assert.equal(
      planHash(brinsonAttribution(brRoled, brOpts).toIR()),
      planHash(brinsonAttribution(brRoled, { ...brOpts, by: "fund" }).toIR()),
    );
    const brEmpty = brinsonAttribution(brRoled, { ...brOpts, by: [] });
    // @ts-expect-error explicit by: [] drops entityKeys column 'fund'
    assert.throws(() => brEmpty.sortBy("fund"), /E-NAME/);
    assert.equal(db.run(brEmpty).length, 2);
    const brDesk = brinsonAttribution(brRoled, { ...brOpts, by: "desk" }).sortBy("desk", "sector");
    // @ts-expect-error explicit by: 'desk' replaces entityKeys column 'fund'
    assert.throws(() => brDesk.sortBy("fund"), /E-NAME/);
    assert.equal(db.run(brDesk).length, 4);
    const brPlainOut = brinsonAttribution(brPlain, brOpts);
    // @ts-expect-error unannotated frame omits 'fund' when by is omitted
    assert.throws(() => brPlainOut.sortBy("fund"), /E-NAME/);
    assert.equal(db.run(brPlainOut).length, 2);

    // 4. qf.periodReturns: inherits entityKeys when by is omitted; by: [] drops it; explicit by overrides; plain frame stays ungrouped
    const perRole = periodReturns(barsRoled, { returns: "ret", period: "month" })
      .select("fund", "period_end", "period_return")
      .sortBy("fund", "period_end");
    assert.equal(db.run(perRole).length, 2);
    assert.equal(
      planHash(periodReturns(barsRoled, { returns: "ret", period: "month" }).toIR()),
      planHash(periodReturns(barsRoled, { on: "dt", returns: "ret", by: "fund", period: "month" }).toIR()),
    );
    const perEmpty = periodReturns(barsRoled, { on: "dt", returns: "ret", by: [], period: "month" });
    // @ts-expect-error explicit by: [] drops entityKeys column 'fund'
    assert.throws(() => perEmpty.sortBy("fund"), /E-NAME/);
    assert.equal(db.run(perEmpty).length, 1);
    const perDesk = periodReturns(barsRoled, { on: "dt", returns: "ret", by: "desk", period: "month" }).sortBy("desk", "period_end");
    // @ts-expect-error explicit by: 'desk' replaces entityKeys column 'fund'
    assert.throws(() => perDesk.sortBy("fund"), /E-NAME/);
    assert.equal(db.run(perDesk).length, 2);
    const perPlain = periodReturns(barsPlain, { on: "dt", returns: "ret", period: "month" });
    // @ts-expect-error unannotated frame omits 'fund' when by is omitted
    assert.throws(() => perPlain.sortBy("fund"), /E-NAME/);
    assert.equal(db.run(perPlain).length, 1);

    // 5. qf.executionVsMid: inherits trades entityKeys as join key when present on quotes (no duplicate _right column)
    const tradesRoled = tableRef(DB, "qf735_trades", { ticker: t.String, ts: t.DateTime64(3, "UTC"), px: t.Float64 })
      .withRoles({ entityKeys: ["ticker"], eventTime: "ts" });
    const quotesTbl = tableRef(DB, "qf735_quotes", { ticker: t.String, ts: t.DateTime64(3, "UTC"), bid: t.Float64, ask: t.Float64 })
      .withRoles({ eventTime: "ts" });
    const evmRole = executionVsMid(tradesRoled, quotesTbl).select("ticker", "mid", "slippage_bps");
    // @ts-expect-error inherited join key 'ticker' is deduplicated, so 'ticker_right' is not emitted
    assert.throws(() => executionVsMid(tradesRoled, quotesTbl).select("ticker_right"), /E-NAME/);
    assert.equal(
      planHash(executionVsMid(tradesRoled, quotesTbl).toIR()),
      planHash(executionVsMid(tradesRoled, quotesTbl, { on: "ticker" }).toIR()),
    );
    assert.ok(evmRole.sql().sql.includes("ASOF LEFT JOIN"));
  } finally {
    db.exec(`DROP TABLE IF EXISTS ${DB}.qf735_bars`);
    db.exec(`DROP TABLE IF EXISTS ${DB}.qf735_port`);
    db.exec(`DROP TABLE IF EXISTS ${DB}.qf735_br`);
  }
});

test("§5.6, S3 [fixture]: (#791, ADR 0261) qf.solveRoot returns boolean false (never null) for converged when residual is NULL", () => {
  const inp = toLocal(
    fromRows(
      [{ id: 1, y: null as number | null }, { id: 2, y: 4 }],
      { columns: { id: t.UInt8, y: t.Nullable(t.Float64) } },
    ),
  );
  const out = inp
    .pipe(solveRoot({ as: "x", f: (r, x) => x.mul(x).sub(r.y!), initial: 1.5 }))
    .sortBy("id")
    .collect()
    .toObjects();
  assert.equal(out[0]!["x_converged"], false);
  assert.equal(out[1]!["x_converged"], true);
  assert.ok(Math.abs(Number(out[1]!["x"]) - 2) < 1e-6);
});
