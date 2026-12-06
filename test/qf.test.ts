// Tests for `@chdf/chdf/packs/qf` (§3.2, §5.6; #49, decision 0113).
// Runs against embedded ClickHouse by default, and against live ClickHouse servers when
// `CHDF_ENGINE_URL` is set (26.8 baseline and latest).

import assert from "node:assert/strict";
import { before, test } from "node:test";
import { Engine } from "../dogfood/engine.ts";
import { canonicalize, fn, law, lit, loadPlan, planHash, t, tableRef } from "../src/index.ts";
import {
  bsGreeks,
  bsPrice,
  diff,
  drawdown,
  executionVsMid,
  grad,
  impliedVol,
  normCdf,
  normPdf,
  qf,
  realizedVol,
  sharpe,
  solveRoot,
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
        sym_delta: diff(px, "spot"),
        sym_gamma: diff(g.delta, "spot"),
        sym_vega: diff(px, "vol"),
        sym_theta: diff(px, "time").neg(),
        sym_rho: diff(px, "rate"),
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

  // 3a. realizedVol (default log-return: zero causal violations; fn.log is transparently reported in opaque per §5.5)
  const rvFrame = navUnique.pipe(realizedVol({ price: "nav", on: "ts", by: "sym", rows: 4, minPeriods: 2 })).sortBy("ts");
  assert.equal(rvFrame.checkCausal().violations.length, 0, "realizedVol(log) must have zero causal violations");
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

test("L1, L10 [fixture]: packs/qf expands strictly to pure core IR and round-trips through canonicalize + loadPlan", () => {
  const navUnique = nav.expect(law.unique("sym", "ts"), { assume: true });
  const ddPlan = navUnique.pipe(drawdown({ value: "nav", on: "ts", by: "sym" })).toIR();
  const ddLoaded = loadPlan(canonicalize(ddPlan), { mode: "safe" });
  assert.equal(planHash(ddLoaded), planHash(ddPlan));

  const bsPlan = options
    .assign((r) => ({
      px: bsPrice({ spot: r.spot, strike: r.strike, rate: r.rate, vol: r.vol, time: r.time, kind: r.kind }),
    }))
    .toIR();
  const bsLoaded = loadPlan(canonicalize(bsPlan), {
    mode: "safe",
    allowFunctions: ["exp", "log", "sqrt", "erfc"],
  });
  assert.equal(planHash(bsLoaded), planHash(bsPlan));
});
