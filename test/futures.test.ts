// Tests for `@chdf/chdf/packs/futures` (§3.2, §5.6; decision 0126).
// Runs against embedded ClickHouse by default, and against live ClickHouse servers when
// `CHDF_ENGINE_URL` is set (26.8 baseline and latest).

import assert from "node:assert/strict";
import { before, test } from "node:test";
import { Engine } from "../dogfood/engine.ts";
import {
  ChdfError,
  canonicalize,
  connect,
  law,
  loadPlan,
  planHash,
  t,
  tableRef,
  toLocal,
  type LocalFrame,
  type Table,
} from "../src/index.ts";
import { fromRows } from "../src/io.ts";
import {
  calendarSpread,
  cattleCrush,
  cheapestToDeliver,
  continuousReturns,
  convenienceYield,
  cotIndex,
  crackSpread,
  curveButterfly,
  darkSpread,
  futures,
  futuresButterfly,
  futuresReturnDecomp,
  oilshare,
  panamaAdjust,
  physicalBasis,
  rollYield,
  seasonalZScore,
  sofrFutures,
  soybeanCrush,
  sparkSpread,
  treasuryBasis,
} from "../src/packs/futures.ts";
import { drawdown } from "../src/packs/qf.ts";

const DB = "futures_pack_test";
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

function codeOf(fn: () => unknown): string | undefined {
  try {
    fn();
    return undefined;
  } catch (err) {
    return err instanceof ChdfError ? err.code : undefined;
  }
}

before(() => {
  db = new Engine();
  db.create(DB);

  // 1. Curve & storage quotes
  db.exec(`CREATE TABLE ${DB}.curves (
    id UInt8,
    front Float64,
    belly Float64,
    back Float64,
    dt Float64,
    spot Float64,
    rate Float64,
    storage Float64
  ) ENGINE = Memory`);
  db.exec(`INSERT INTO ${DB}.curves VALUES
    (1, 82.0, 80.5, 79.0, 0.25, 83.0, 0.05, 0.02),
    (2, 75.0, 77.5, 80.0, 0.50, 74.0, 0.04, 0.01),
    (3, 80.0, 80.0, 80.0, 0.25, 80.0, 0.03, 0.00),
    (4, 80.0, 79.0, 78.0, 0.00, 80.0, 0.04, 0.01),
    (5,  0.0, 75.0, 76.0, 0.25,  0.0, 0.04, 0.01)`);

  // 2. Active-contract daily bars with roll dates & outgoing contract closes
  db.exec(`CREATE TABLE ${DB}.active_bars (
    root String,
    date Date,
    contract String,
    close Float64,
    prev_contract_close Nullable(Float64)
  ) ENGINE = Memory`);
  db.exec(`INSERT INTO ${DB}.active_bars VALUES
    ('CL', '2025-05-01', 'CLM5', 70.0, NULL),
    ('CL', '2025-05-02', 'CLM5', 71.4, NULL),
    ('CL', '2025-05-05', 'CLN5', 75.0, 72.114),
    ('CL', '2025-05-06', 'CLN5', 76.5, NULL),
    ('CL', '2025-05-07', 'CLQ5', 79.0, 75.735),
    ('CL', '2025-05-08', 'CLQ5', 80.58, NULL),
    ('NG', '2025-05-01', 'NGM5',  3.0, NULL),
    ('NG', '2025-05-02', 'NGM5',  3.3, NULL),
    ('NG', '2025-05-05', 'NGN5',  3.8,  3.135),
    ('NG', '2025-05-06', 'NGN5',  3.99, NULL)`);

  // 3. Commodity spread quotes (energy, ags, cattle, power)
  db.exec(`CREATE TABLE ${DB}.commodities (
    id UInt8,
    crude Float64,
    rbob Float64,
    ho Float64,
    beans Float64,
    meal Float64,
    oil_cents Float64,
    oil_dollars Float64,
    live_cattle Float64,
    feeder_cattle Float64,
    corn Float64,
    power Float64,
    gas Float64,
    coal Float64,
    carbon Float64
  ) ENGINE = Memory`);
  db.exec(`INSERT INTO ${DB}.commodities VALUES
    (1, 75.0, 2.50, 2.60, 12.00, 350.0, 48.0, 0.48, 190.0, 250.0, 4.50, 65.0, 3.50, 4.00, 70.0),
    (2, 80.0, 2.40, 2.80, 11.50,   0.0,  0.0, 0.00, 185.0, 240.0, 4.20, 45.0, 4.00, 3.50, 50.0)`);

  // 4. SOFR futures quotes
  db.exec(`CREATE TABLE ${DB}.sofr (
    id UInt8,
    price Float64,
    rate_vol Float64,
    t1 Float64,
    t2 Float64
  ) ENGINE = Memory`);
  db.exec(`INSERT INTO ${DB}.sofr VALUES
    (1, 95.25, 0.012, 1.0, 1.25),
    (2, 96.00, 0.010, 2.0, 2.25),
    (3, 95.50, -0.01, 1.0, 1.25)`);

  // 5. Deliverable Treasury bond baskets (3 bonds per contract/date + a tie-break date)
  db.exec(`CREATE TABLE ${DB}.treasury_baskets (
    contract String,
    date Date,
    bond_id String,
    clean_price Float64,
    futures_price Float64,
    cf Float64,
    ai0 Float64,
    ai1 Float64,
    coupon Float64,
    days Int32,
    repo Float64,
    bond_dv01 Float64
  ) ENGINE = Memory`);
  db.exec(`INSERT INTO ${DB}.treasury_baskets VALUES
    ('TYH6', '2026-01-15', 'BOND_A',  98.50, 110.0, 0.8850, 0.50, 1.25, 0.0, 60, 0.045, 0.0620),
    ('TYH6', '2026-01-15', 'BOND_B', 101.20, 110.0, 0.9160, 0.40, 1.30, 0.0, 60, 0.045, 0.0710),
    ('TYH6', '2026-01-15', 'BOND_C',  96.80, 110.0, 0.8700, 0.30, 1.00, 0.0, 60, 0.045, 0.0580),
    ('TYH6', '2026-01-16', 'BOND_Z',  99.00, 110.0, 0.8950, 0.50, 1.25, 0.0, 60, 0.045, 0.0640),
    ('TYH6', '2026-01-16', 'BOND_A',  99.00, 110.0, 0.8950, 0.50, 1.25, 0.0, 60, 0.045, 0.0640),
    ('TYH6', '2026-01-17', 'BOND_BAD', 99.00, 110.0, 0.0,   0.50, 1.25, 0.0,  0, 0.045, 0.0640)`);

  // 6. Seasonal inventory data (6 years x 2 months for NG)
  db.exec(`CREATE TABLE ${DB}.seasonal_storage (
    symbol String,
    date Date,
    month UInt8,
    inventory Float64
  ) ENGINE = Memory`);
  db.exec(`INSERT INTO ${DB}.seasonal_storage VALUES
    ('NG', '2020-01-15', 1, 2800.0),
    ('NG', '2021-01-15', 1, 3000.0),
    ('NG', '2022-01-15', 1, 2600.0),
    ('NG', '2023-01-15', 1, 2900.0),
    ('NG', '2024-01-15', 1, 3100.0),
    ('NG', '2025-01-15', 1, 3400.0),
    ('NG', '2020-07-15', 7, 3200.0),
    ('NG', '2021-07-15', 7, 3200.0),
    ('NG', '2022-07-15', 7, 3300.0)`);

  // 7. Weekly CFTC COT positioning
  db.exec(`CREATE TABLE ${DB}.cot_reports (
    market String,
    date Date,
    long_pos Float64,
    short_pos Float64,
    open_interest Float64
  ) ENGINE = Memory`);
  db.exec(`INSERT INTO ${DB}.cot_reports VALUES
    ('CL', '2025-01-07', 250.0, 150.0, 1000.0),
    ('CL', '2025-01-14', 300.0, 100.0, 1000.0),
    ('CL', '2025-01-21', 200.0, 150.0, 1000.0),
    ('CL', '2025-01-28', 275.0, 125.0, 1000.0),
    ('CL', '2025-02-04', 200.0, 100.0,    0.0),
    ('GC', '2025-01-07', 100.0,  50.0,  500.0),
    ('GC', '2025-01-14', 100.0,  50.0,  500.0)`);
});

test("§5.1 [fixture]: rollYield, convenienceYield, calendarSpread, and curveButterfly match exact closed forms on ClickHouse", () => {
  const curves = tableRef(DB, "curves", {
    id: t.UInt8,
    front: t.Float64,
    belly: t.Float64,
    back: t.Float64,
    dt: t.Float64,
    spot: t.Float64,
    rate: t.Float64,
    storage: t.Float64,
  });

  const rows = db.run(
    curves
      .assign((r) => {
        const ryLog = rollYield({ frontPrice: r.front, backPrice: r.back, dt: r.dt, method: "log" });
        const rySimple = rollYield({ frontPrice: r.front, backPrice: r.back, dt: r.dt, method: "simple" });
        return {
          ry_log: ryLog.annualizedRollYield,
          ry_simple: rySimple.annualizedRollYield,
          ry_spread: ryLog.calendarSpread,
          regime: ryLog.regime,
          conv_y: convenienceYield({ spot: r.spot, future: r.front, rate: r.rate, storageCost: r.storage, time: r.dt }),
          conv_y_nostore: convenienceYield({ spot: r.spot, future: r.front, rate: r.rate, time: r.dt }),
          cal_abs: calendarSpread({ nearPrice: r.front, farPrice: r.back }),
          cal_rel: calendarSpread({ nearPrice: r.front, farPrice: r.back, relative: true }),
          fly_def: curveButterfly({ front: r.front, belly: r.belly, back: r.back }),
          fly_w: curveButterfly({ front: r.front, belly: r.belly, back: r.back, frontWeight: 0.5, bellyWeight: -1, backWeight: 0.5 }),
        };
      })
      .sortBy("id"),
  );

  // Row 1: backwardation (82 > 79), dt=0.25
  closeTo(rows[0]!.ry_log, Math.log(82 / 79) / 0.25, 1e-8, "row1 ry_log");
  closeTo(rows[0]!.ry_simple, (82 / 79 - 1) / 0.25, 1e-12, "row1 ry_simple");
  closeTo(rows[0]!.ry_spread, 3.0, 1e-12, "row1 calendarSpread");
  assert.equal(rows[0]!.regime, "backwardation");
  closeTo(rows[0]!.conv_y, 0.05 + 0.02 - Math.log(82 / 83) / 0.25, 1e-8, "row1 convenienceYield");
  closeTo(rows[0]!.conv_y_nostore, 0.05 - Math.log(82 / 83) / 0.25, 1e-8, "row1 convenienceYield no storage");
  closeTo(rows[0]!.cal_abs, 3.0, 1e-12, "row1 cal_abs");
  closeTo(rows[0]!.cal_rel, 3.0 / 82.0, 1e-12, "row1 cal_rel");
  closeTo(rows[0]!.fly_def, 82 - 2 * 80.5 + 79, 1e-12, "row1 fly_def");
  closeTo(rows[0]!.fly_w, 0.5 * 82 - 80.5 + 0.5 * 79, 1e-12, "row1 fly_w");

  // Row 2: contango (75 < 80), dt=0.5
  closeTo(rows[1]!.ry_log, Math.log(75 / 80) / 0.5, 1e-8, "row2 ry_log");
  closeTo(rows[1]!.ry_simple, (75 / 80 - 1) / 0.5, 1e-12, "row2 ry_simple");
  assert.equal(rows[1]!.regime, "contango");
  closeTo(rows[1]!.conv_y, 0.04 + 0.01 - Math.log(75 / 74) / 0.5, 1e-8, "row2 convenienceYield");

  // Row 3: flat (80 == 80)
  closeTo(rows[2]!.ry_log, 0.0, 1e-12, "row3 ry_log");
  assert.equal(rows[2]!.regime, "flat");

  // Row 4: dt == 0 -> annualizedRollYield & convenienceYield NULL
  assert.equal(rows[3]!.ry_log, null);
  assert.equal(rows[3]!.ry_simple, null);
  assert.equal(rows[3]!.conv_y, null);
  assert.equal(rows[3]!.regime, "backwardation");

  // Row 5: front == 0, spot == 0 -> invalid prices NULL
  assert.equal(rows[4]!.ry_log, null);
  assert.equal(rows[4]!.regime, null);
  assert.equal(rows[4]!.conv_y, null);
  assert.equal(rows[4]!.cal_rel, null);
});

test("§5.2, S1, S17 [fixture]: continuousReturns stitches zero-jump causal returns & index, futuresReturnDecomp decomposes returns, and panamaAdjust aligns historical prices", () => {
  const bars = tableRef(DB, "active_bars", {
    root: t.String,
    date: t.Date,
    contract: t.String,
    close: t.Float64,
    prev_contract_close: t.Nullable(t.Float64),
  }).expect(law.unique("root", "date"), { assume: true });

  // 1. Causal continuousReturns WITH prevContractClose
  const contPlan = bars
    .pipe(
      continuousReturns({
        close: "close",
        contract: "contract",
        prevContractClose: "prev_contract_close",
        by: "root",
        orderBy: "date",
      }),
    )
    .sortBy("root", "date");

  const causal = contPlan.checkCausal();
  assert.equal(causal.ok, true, `continuousReturns must be certified causal: ${JSON.stringify(causal)}`);
  assert.deepEqual(causal.opaque, [], "continuousReturns must emit zero opaque nodes");

  const contRows = db.run(contPlan);
  const cl = contRows.filter((r) => r.root === "CL");
  assert.equal(cl.length, 6);
  // CL daily returns:
  // d0 (CLM5 70.0): roll=false, ret=NULL, idx=100
  // d1 (CLM5 71.4): roll=false, ret=71.4/70.0 - 1 = +0.02, idx=102
  // d2 (CLN5 75.0, out=72.114): roll=true, ret=72.114/71.4 - 1 = +0.01 (NO jump from 71.4 -> 75.0!), idx=103.02
  // d3 (CLN5 76.5): roll=false, ret=76.5/75.0 - 1 = +0.02, idx=105.0804
  // d4 (CLQ5 79.0, out=75.735): roll=true, ret=75.735/76.5 - 1 = -0.01, idx=104.029596
  // d5 (CLQ5 80.58): roll=false, ret=80.58/79.0 - 1 = +0.02, idx=106.11018792
  assert.equal(cl[0]!.roll_flag, "false");
  assert.equal(cl[0]!.return, null);
  closeTo(cl[0]!.index_level, 100.0, 1e-8, "CL d0 idx");

  assert.equal(cl[1]!.roll_flag, "false");
  closeTo(cl[1]!.return, 0.02, 1e-12, "CL d1 ret");
  closeTo(cl[1]!.index_level, 102.0, 1e-8, "CL d1 idx");

  assert.equal(cl[2]!.roll_flag, "true");
  closeTo(cl[2]!.return, 0.01, 1e-12, "CL d2 roll ret (no gap jump)");
  closeTo(cl[2]!.index_level, 103.02, 1e-8, "CL d2 idx");

  assert.equal(cl[3]!.roll_flag, "false");
  closeTo(cl[3]!.return, 0.02, 1e-12, "CL d3 ret");
  closeTo(cl[3]!.index_level, 105.0804, 1e-8, "CL d3 idx");

  assert.equal(cl[4]!.roll_flag, "true");
  closeTo(cl[4]!.return, -0.01, 1e-12, "CL d4 roll ret");
  closeTo(cl[4]!.index_level, 104.029596, 1e-8, "CL d4 idx");

  assert.equal(cl[5]!.roll_flag, "false");
  closeTo(cl[5]!.return, 0.02, 1e-12, "CL d5 ret");
  closeTo(cl[5]!.index_level, 106.11018792, 1e-8, "CL d5 idx");

  // NG partition independently stitched:
  // d0=3.0 (idx 100), d1=3.3 (+10%, idx 110), d2 roll out=3.135 (-5%, idx 104.5), d3=3.99 (+5%, idx 109.725)
  const ng = contRows.filter((r) => r.root === "NG");
  closeTo(ng[2]!.return, -0.05, 1e-12, "NG d2 roll ret");
  closeTo(ng[3]!.index_level, 109.725, 1e-8, "NG d3 idx");

  // 2. Causal continuousReturns WITHOUT prevContractClose -> 0 return on roll bar
  const noPrevPlan = bars
    .filter((r) => r.root.eq("CL"))
    .pipe(continuousReturns({ close: "close", contract: "contract", by: "root", orderBy: "date", baseLevel: 1000, prefix: "er_" }))
    .sortBy("date");
  assert.equal(noPrevPlan.checkCausal().ok, true);
  const noPrev = db.run(noPrevPlan);
  assert.equal(noPrev[2]!.er_roll_flag, "true");
  closeTo(noPrev[2]!.er_return, 0.0, 1e-12, "omitted prevContractClose roll ret = 0");
  closeTo(noPrev[2]!.er_index_level, 1020.0, 1e-8, "omitted prevContractClose idx flat on roll");

  // 3. futuresReturnDecomp (additive & multiplicative)
  const decompRows = db.run(
    bars
      .filter((r) => r.root.eq("CL"))
      .limit(1)
      .assign(() => {
        const add = futuresReturnDecomp({ spotReturn: 0.08, rollReturn: 0.03, collateralReturn: 0.04 });
        const addNoCol = futuresReturnDecomp({ spotReturn: 0.08, rollReturn: -0.02 });
        const mult = futuresReturnDecomp({ spotReturn: 0.1, rollReturn: 0.05, collateralReturn: 0.04, compounding: "multiplicative" });
        return {
          add_excess: add.excessReturn,
          add_total: add.totalReturn,
          add_nc_total: addNoCol.totalReturn,
          mult_excess: mult.excessReturn,
          mult_total: mult.totalReturn,
        };
      }),
  );
  closeTo(decompRows[0]!.add_excess, 0.11, 1e-12, "additive excess");
  closeTo(decompRows[0]!.add_total, 0.15, 1e-12, "additive total");
  closeTo(decompRows[0]!.add_nc_total, 0.06, 1e-12, "additive default collateral=0");
  closeTo(decompRows[0]!.mult_excess, 1.1 * 1.05 - 1, 1e-12, "mult excess");
  closeTo(decompRows[0]!.mult_total, 1.1 * 1.05 * 1.04 - 1, 1e-12, "mult total");

  // 4. panamaAdjust — explicitly non-causal backward shift so latest contract stays raw
  const panamaPlan = bars
    .pipe(
      panamaAdjust({
        close: "close",
        contract: "contract",
        prevContractClose: "prev_contract_close",
        by: "root",
        orderBy: "date",
        as: "adj_close",
      }),
    )
    .sortBy("root", "date");

  // Explicitly verify checkCausal flags panamaAdjust as non-causal (display only!)
  assert.equal(panamaPlan.checkCausal().ok, false, "panamaAdjust must be flagged non-causal by checkCausal()");

  const pRows = db.run(panamaPlan).filter((r) => r.root === "CL");
  // Roll 1 gap (d2): 75.0 - 72.114 = 2.886
  // Roll 2 gap (d4): 79.0 - 75.735 = 3.265
  // Total gap = 6.151
  // Latest contract (d4, d5): raw close (79.0, 80.58)
  // Middle contract (d2, d3): close + 3.265 -> (78.265, 79.765)
  // First contract (d0, d1): close + 6.151 -> (76.151, 77.551)
  closeTo(pRows[0]!.adj_close, 70.0 + 6.151, 1e-12, "panama d0");
  closeTo(pRows[1]!.adj_close, 71.4 + 6.151, 1e-12, "panama d1");
  closeTo(pRows[2]!.adj_close, 75.0 + 3.265, 1e-12, "panama d2");
  closeTo(pRows[3]!.adj_close, 76.5 + 3.265, 1e-12, "panama d3");
  closeTo(pRows[4]!.adj_close, 79.0, 1e-12, "panama d4 latest raw");
  closeTo(pRows[5]!.adj_close, 80.58, 1e-12, "panama d5 latest raw");
  // Check roll-bar transition equals exact outgoing contract move (no jump!):
  closeTo(String(Number(pRows[2]!.adj_close) - Number(pRows[1]!.adj_close)), 72.114 - 71.4, 1e-12, "roll 1 smooth diff");
  closeTo(String(Number(pRows[4]!.adj_close) - Number(pRows[3]!.adj_close)), 75.735 - 76.5, 1e-12, "roll 2 smooth diff");
});

test("§5.3 [fixture]: crackSpread, soybeanCrush, oilshare, cattleCrush, sparkSpread, and darkSpread match CME conventions on ClickHouse", () => {
  const comm = tableRef(DB, "commodities", {
    id: t.UInt8,
    crude: t.Float64,
    rbob: t.Float64,
    ho: t.Float64,
    beans: t.Float64,
    meal: t.Float64,
    oil_cents: t.Float64,
    oil_dollars: t.Float64,
    live_cattle: t.Float64,
    feeder_cattle: t.Float64,
    corn: t.Float64,
    power: t.Float64,
    gas: t.Float64,
    coal: t.Float64,
    carbon: t.Float64,
  });

  const rows = db.run(
    comm
      .assign((r) => ({
        crack_321: crackSpread({ preset: "3:2:1", crude: r.crude, gasoline: r.rbob, distillate: r.ho }),
        crack_532: crackSpread({ preset: "5:3:2", crude: r.crude, gasoline: r.rbob, distillate: r.ho }),
        crack_11: crackSpread({ preset: "1:1", crude: r.crude, product: r.rbob }),
        crack_custom: crackSpread({ crude: r.crude, gasoline: r.rbob, distillate: r.ho, crudeRatio: 3, gasRatio: 2, distRatio: 1 }),
        crack_bad: crackSpread({ crude: r.crude, gasoline: r.rbob, distillate: r.ho, crudeRatio: 0, gasRatio: 2, distRatio: 1 }),
        crush_cents: soybeanCrush({ beans: r.beans, meal: r.meal, oil: r.oil_cents }),
        crush_dollars: soybeanCrush({ beans: r.beans, meal: r.meal, oil: r.oil_dollars, oilUnits: "dollars_per_lb" }),
        oilsh: oilshare({ meal: r.meal, oil: r.oil_cents }),
        oilsh_dollars: oilshare({ meal: r.meal, oil: r.oil_dollars, oilUnits: "dollars_per_lb" }),
        cattle_cwt: cattleCrush({ liveCattle: r.live_cattle, feederCattle: r.feeder_cattle, corn: r.corn }),
        cattle_cpl: cattleCrush({ liveCattle: r.live_cattle, feederCattle: r.feeder_cattle, corn: r.corn, cattleUnits: "cents_per_lb" }),
        spark_def: sparkSpread({ power: r.power, gas: r.gas }),
        spark_hr: sparkSpread({ power: r.power, gas: r.gas, heatRate: 8.5 }),
        dark_def: darkSpread({ power: r.power, coal: r.coal }),
        dark_clean: darkSpread({ power: r.power, coal: r.coal, heatRate: 9.5, carbon: r.carbon, emissionFactor: 0.9 }),
      }))
      .sortBy("id"),
  );

  // Row 1: crude=75, rbob=2.50, ho=2.60
  const exp321 = (2 * 42 * 2.5 + 42 * 2.6) / 3 - 75;
  const exp532 = (3 * 42 * 2.5 + 2 * 42 * 2.6) / 5 - 75;
  const exp11 = 42 * 2.5 - 75;
  closeTo(rows[0]!.crack_321, exp321, 1e-12, "crack 3:2:1");
  closeTo(rows[0]!.crack_532, exp532, 1e-12, "crack 5:3:2");
  closeTo(rows[0]!.crack_11, exp11, 1e-12, "crack 1:1");
  closeTo(rows[0]!.crack_custom, exp321, 1e-12, "crack custom == 3:2:1");
  assert.equal(rows[0]!.crack_bad, null);

  // Soybean crush: 0.022 * 350 + 0.11 * 48 - 12.00 = 7.7 + 5.28 - 12 = 0.98
  closeTo(rows[0]!.crush_cents, 0.98, 1e-12, "soybeanCrush cents/lb");
  closeTo(rows[0]!.crush_dollars, 0.98, 1e-12, "soybeanCrush $/lb");
  closeTo(rows[0]!.oilsh, 5.28 / (5.28 + 7.7), 1e-12, "oilshare cents/lb");
  closeTo(rows[0]!.oilsh_dollars, 5.28 / (5.28 + 7.7), 1e-12, "oilshare $/lb");
  // Row 2 has meal=0, oil=0 -> oilshare NULL
  assert.equal(rows[1]!.oilsh, null);

  // Cattle crush: 12.5 * 190 - 7.5 * 250 - 50 * 4.5 = 2375 - 1875 - 225 = 275
  closeTo(rows[0]!.cattle_cwt, 275.0, 1e-12, "cattleCrush $/cwt");
  closeTo(rows[0]!.cattle_cpl, 275.0, 1e-12, "cattleCrush cents/lb");

  // Spark & Dark spreads
  closeTo(rows[0]!.spark_def, 65 - 7.0 * 3.5, 1e-12, "spark default");
  closeTo(rows[0]!.spark_hr, 65 - 8.5 * 3.5, 1e-12, "spark custom heatRate");
  closeTo(rows[0]!.dark_def, 65 - 9.0 * 4.0, 1e-12, "dark default");
  closeTo(rows[0]!.dark_clean, 65 - 9.5 * 4.0 - 0.9 * 70.0, 1e-12, "clean dark spread");
});

test("§5.4 [fixture]: sofrFutures, treasuryBasis, and cheapestToDeliver pick highest-IRR / lowest-net-basis CTD deterministically on ClickHouse", () => {
  const sofr = tableRef(DB, "sofr", {
    id: t.UInt8,
    price: t.Float64,
    rate_vol: t.Float64,
    t1: t.Float64,
    t2: t.Float64,
  });

  const sofrRows = db.run(
    sofr
      .assign((r) => {
        const sr3 = sofrFutures({ price: r.price, contract: "SR3", rateVol: r.rate_vol, t1: r.t1, t2: r.t2 });
        const sr3Fwd = sofrFutures({ price: r.price, contract: "SR3", rateVol: r.rate_vol, t1: r.t1, t2: r.t2, compounding: "forward" });
        const sr1 = sofrFutures({ price: r.price, contract: "SR1" });
        return {
          sr3_rate: sr3.impliedRate,
          sr3_dv01: sr3.dv01,
          sr3_conv: sr3.convexityAdjustment,
          sr3_fwd: sr3.impliedForwardRate,
          sr3_euro_conv: sr3Fwd.convexityAdjustment,
          sr1_dv01: sr1.dv01,
          sr1_conv: sr1.convexityAdjustment,
        };
      })
      .sortBy("id"),
  );

  const expConvInArrears = 0.5 * 0.012 * 0.012 * (1.0 * 1.25 + (0.25 * 0.25) / 3);
  const expConvForward = 0.5 * 0.012 * 0.012 * 1.0 * 1.25;
  closeTo(sofrRows[0]!.sr3_rate, 0.0475, 1e-12, "SR3 impliedRate");
  closeTo(sofrRows[0]!.sr3_dv01, 25.0, 1e-12, "SR3 dv01");
  closeTo(sofrRows[0]!.sr3_conv, expConvInArrears, 1e-12, "SR3 default in_arrears convexityAdjustment");
  closeTo(sofrRows[0]!.sr3_fwd, 0.0475 - expConvInArrears, 1e-12, "SR3 impliedForwardRate");
  closeTo(sofrRows[0]!.sr3_euro_conv, expConvForward, 1e-12, "SR3 explicit forward convexityAdjustment");
  closeTo(sofrRows[0]!.sr1_dv01, 41.67, 1e-12, "SR1 dv01");
  closeTo(sofrRows[0]!.sr1_conv, 0.0, 1e-12, "SR1 default conv=0");
  // Row 3 has negative rateVol -> convexityAdjustment NULL
  assert.equal(sofrRows[2]!.sr3_conv, null);

  // Treasury basis + CTD over 3-bond delivery basket
  const baskets = tableRef(DB, "treasury_baskets", {
    contract: t.String,
    date: t.Date,
    bond_id: t.String,
    clean_price: t.Float64,
    futures_price: t.Float64,
    cf: t.Float64,
    ai0: t.Float64,
    ai1: t.Float64,
    coupon: t.Float64,
    days: t.Int32,
    repo: t.Float64,
    bond_dv01: t.Float64,
  });

  // Direct treasuryBasis verification on all rows including invalid row (cf=0, days=0)
  const basisRows = db.run(
    baskets
      .assign((r) => {
        const b = treasuryBasis({
          cleanPrice: r.clean_price,
          futuresPrice: r.futures_price,
          conversionFactor: r.cf,
          accruedSettle: r.ai0,
          accruedDelivery: r.ai1,
          interimCoupon: r.coupon,
          daysToDelivery: r.days,
          repoRate: r.repo,
          bondDv01: r.bond_dv01,
        });
        return {
          invoice: b.invoicePrice,
          dirty: b.dirtyPrice,
          gross: b.grossBasis,
          irr: b.impliedRepoRate,
          carry: b.carry,
          net: b.netBasis,
          fut_dv01: b.futuresDv01!,
        };
      })
      .sortBy("date", "bond_id"),
  );

  // Check BOND_B (2026-01-15): clean=101.2, fut=110, cf=0.916, ai0=0.4, ai1=1.3, days=60, repo=0.045, dv01=0.071
  const bondB = basisRows.find((r) => r.date === "2026-01-15" && r.bond_id === "BOND_B")!;
  const expInvB = 110 * 0.916 + 1.3;
  const expDirtyB = 101.2 + 0.4;
  const expGrossB = 101.2 - 110 * 0.916;
  const expIrrB = ((expInvB - expDirtyB) / expDirtyB) * (360 / 60);
  const expCarryB = 1.3 - 0.4 - expDirtyB * 0.045 * (60 / 360);
  const expNetB = expGrossB - expCarryB;
  closeTo(bondB.invoice, expInvB, 1e-12, "BOND_B invoice");
  closeTo(bondB.dirty, expDirtyB, 1e-12, "BOND_B dirty");
  closeTo(bondB.gross, expGrossB, 1e-12, "BOND_B grossBasis");
  closeTo(bondB.irr, expIrrB, 1e-12, "BOND_B impliedRepoRate");
  closeTo(bondB.carry, expCarryB, 1e-12, "BOND_B carry");
  closeTo(bondB.net, expNetB, 1e-12, "BOND_B netBasis");
  closeTo(bondB.fut_dv01, 0.071 / 0.916, 1e-12, "BOND_B futuresDv01");

  // Invalid row (2026-01-17) returns NULLs
  const badRow = basisRows.find((r) => r.bond_id === "BOND_BAD")!;
  assert.equal(badRow.invoice, null);
  assert.equal(badRow.irr, null);
  assert.equal(badRow.net, null);
  assert.equal(badRow.fut_dv01, null);

  // CTD selection by max_irr (default): BOND_B wins 2026-01-15, BOND_A beats BOND_Z by asc(bond_id) tie-break on 2026-01-16
  const ctdIrrPlan = baskets
    .pipe(
      cheapestToDeliver({
        contract: "contract",
        date: "date",
        bondId: "bond_id",
        cleanPrice: "clean_price",
        futuresPrice: "futures_price",
        conversionFactor: "cf",
        accruedSettle: "ai0",
        accruedDelivery: "ai1",
        interimCoupon: "coupon",
        daysToDelivery: "days",
        repoRate: "repo",
        bondDv01: "bond_dv01",
      }),
    )
    .sortBy("date");
  const ctdIrrCert = ctdIrrPlan.checkCausal();
  assert.equal(ctdIrrCert.ok, true, `cheapestToDeliver(max_irr) must be causal: ${JSON.stringify(ctdIrrCert.violations)}`);
  assert.equal(ctdIrrCert.opaque.length, 0);
  assert.equal(ctdIrrPlan.expect(law.causal()).ledger().laws[0]!.verdict, "proved");
  const ctdIrr = db.run(ctdIrrPlan);
  assert.equal(ctdIrr.length, 2, "invalid 2026-01-17 basket filtered out; 2 valid dates remain");
  assert.equal(ctdIrr[0]!.bond_id, "BOND_B");
  closeTo(ctdIrr[0]!.futures_dv01, 0.071 / 0.916, 1e-12, "CTD futures_dv01 = bond_dv01 / cf");
  assert.equal(ctdIrr[1]!.bond_id, "BOND_A", "deterministic asc(bond_id) tie-breaker on 2026-01-16");

  // CTD selection by min_net_basis also selects BOND_B on 2026-01-15 and passes checkCausal()
  const ctdNetPlan = baskets
    .pipe(
      cheapestToDeliver({
        contract: "contract",
        date: "date",
        bondId: "bond_id",
        cleanPrice: "clean_price",
        futuresPrice: "futures_price",
        conversionFactor: "cf",
        accruedSettle: "ai0",
        accruedDelivery: "ai1",
        interimCoupon: "coupon",
        daysToDelivery: "days",
        repoRate: "repo",
        bondDv01: "bond_dv01",
        criterion: "min_net_basis",
      }),
    )
    .sortBy("date");
  const ctdNetCert = ctdNetPlan.checkCausal();
  assert.equal(ctdNetCert.ok, true, `cheapestToDeliver(min_net_basis) must be causal: ${JSON.stringify(ctdNetCert.violations)}`);
  assert.equal(ctdNetCert.opaque.length, 0);
  const ctdNet = db.run(ctdNetPlan);
  assert.equal(ctdNet[0]!.bond_id, "BOND_B");
  assert.equal(ctdNet[1]!.bond_id, "BOND_A");
});

test("§5.5, S1, S17 [fixture]: physicalBasis, seasonalZScore (causal), and cotIndex (causal) behave accurately on ClickHouse", () => {
  // 1. physicalBasis
  const curves = tableRef(DB, "curves", {
    id: t.UInt8,
    front: t.Float64,
    spot: t.Float64,
  });
  const basisRows = db.run(
    curves
      .assign((r) => ({
        pb_abs: physicalBasis({ spot: r.spot, future: r.front }),
        pb_rel: physicalBasis({ spot: r.spot, future: r.front, relative: true }),
      }))
      .sortBy("id"),
  );
  closeTo(basisRows[0]!.pb_abs, 1.0, 1e-12, "physicalBasis abs");
  closeTo(basisRows[0]!.pb_rel, 1.0 / 82.0, 1e-12, "physicalBasis rel");
  assert.equal(basisRows[4]!.pb_rel, null, "physicalBasis rel NULL when future == 0");

  // 2. seasonalZScore (strictly preceding years -> causal!)
  const storage = tableRef(DB, "seasonal_storage", {
    symbol: t.String,
    date: t.Date,
    month: t.UInt8,
    inventory: t.Float64,
  }).expect(law.unique("symbol", "month", "date"), { assume: true });

  const szPlan = storage
    .pipe(seasonalZScore({ value: "inventory", seasonKey: "month", by: "symbol", orderBy: "date", years: 5, minPeriods: 2 }))
    .sortBy("month", "date");
  const szCausal = szPlan.checkCausal();
  assert.equal(szCausal.ok, true, `seasonalZScore must be certified causal: ${JSON.stringify(szCausal)}`);
  assert.deepEqual(szCausal.opaque, []);

  const szRows = db.run(szPlan);
  const jan = szRows.filter((r) => r.month === "1");
  // Prior years for 2020 -> 0 obs (NULL), 2021 -> 1 obs (<minPeriods=2, NULL), 2022 -> [2800, 3000] (mean=2900, std=sqrt(20000))
  assert.equal(jan[0]!.seasonal_mean, null);
  assert.equal(jan[1]!.seasonal_mean, null);
  const std2022 = Math.sqrt(20000);
  closeTo(jan[2]!.seasonal_mean, 2900.0, 1e-10, "Jan 2022 trailing mean");
  closeTo(jan[2]!.seasonal_std, std2022, 1e-10, "Jan 2022 trailing std");
  closeTo(jan[2]!.seasonal_z, (2600 - 2900) / std2022, 1e-10, "Jan 2022 z");

  // Jan 2025 compares 3400 strictly against prior 5 Januaries [2800, 3000, 2600, 2900, 3100]:
  // mean = 2880, sample var = (( -80)^2 + 120^2 + (-280)^2 + 20^2 + 220^2) / 4 = 148000 / 4 = 37000, std = sqrt(37000)
  const mean2025 = 2880.0;
  const std2025 = Math.sqrt(37000);
  closeTo(jan[5]!.seasonal_mean, mean2025, 1e-10, "Jan 2025 5y trailing mean");
  closeTo(jan[5]!.seasonal_std, std2025, 1e-10, "Jan 2025 5y trailing std");
  closeTo(jan[5]!.seasonal_z, (3400 - mean2025) / std2025, 1e-10, "Jan 2025 seasonal z");

  // July 2022 has prior [3200, 3200] -> std = 0 -> seasonal_z = NULL
  const jul = szRows.filter((r) => r.month === "7");
  closeTo(jul[2]!.seasonal_mean, 3200.0, 1e-10, "Jul 2022 mean");
  closeTo(jul[2]!.seasonal_std, 0.0, 1e-10, "Jul 2022 std=0");
  assert.equal(jul[2]!.seasonal_z, null, "Jul 2022 zero std -> z NULL");

  // 3. cotIndex (causal!)
  const cot = tableRef(DB, "cot_reports", {
    market: t.String,
    date: t.Date,
    long_pos: t.Float64,
    short_pos: t.Float64,
    open_interest: t.Float64,
  }).expect(law.unique("market", "date"), { assume: true });

  const cotPlan = cot
    .pipe(cotIndex({ long: "long_pos", short: "short_pos", openInterest: "open_interest", by: "market", orderBy: "date", rows: 4, minPeriods: 2 }))
    .sortBy("market", "date");
  const cotCausal = cotPlan.checkCausal();
  assert.equal(cotCausal.ok, true, `cotIndex must be certified causal: ${JSON.stringify(cotCausal)}`);
  assert.deepEqual(cotCausal.opaque, []);

  const cotRows = db.run(cotPlan);
  const clCot = cotRows.filter((r) => r.market === "CL");
  // CL net_pct_oi: [0.10, 0.20, 0.05, 0.15, NULL]
  closeTo(clCot[0]!.net_position, 100.0, 1e-12, "CL w0 net_position");
  closeTo(clCot[0]!.net_pct_oi, 0.10, 1e-12, "CL w0 net_pct_oi");
  assert.equal(clCot[0]!.cot_index, null, "CL w0 < minPeriods");
  closeTo(clCot[1]!.cot_index, 1.0, 1e-12, "CL w1 max of [0.10, 0.20] -> 1.0");
  closeTo(clCot[2]!.cot_index, 0.0, 1e-12, "CL w2 min of [0.10, 0.20, 0.05] -> 0.0");
  closeTo(clCot[3]!.cot_index, (0.15 - 0.05) / (0.20 - 0.05), 1e-12, "CL w3 in [0.05, 0.20]");
  assert.equal(clCot[4]!.net_pct_oi, null, "CL w4 OI=0 -> net_pct_oi NULL");
  assert.equal(clCot[4]!.cot_index, null, "CL w4 OI=0 -> cot_index NULL");

  // GC has identical net_pct_oi [0.10, 0.10] -> max == min -> cot_index NULL
  const gcCot = cotRows.filter((r) => r.market === "GC");
  assert.equal(gcCot[1]!.cot_index, null, "GC flat positioning -> cot_index NULL");
});

test("L1, L10, L11 [fixture]: every futures pack plan round-trips through canonicalize() + loadPlan({ mode: 'safe' }) with zero allowFunctions, namespace is frozen, and bad inputs throw E-TYPE", () => {
  assert.equal(Object.isFrozen(futures), true);
  assert.equal(futures.rollYield, rollYield);
  assert.equal(futures.cheapestToDeliver, cheapestToDeliver);
  assert.equal(futures.cotIndex, cotIndex);

  const curves = tableRef(DB, "curves", {
    id: t.UInt8,
    front: t.Float64,
    belly: t.Float64,
    back: t.Float64,
    dt: t.Float64,
    spot: t.Float64,
    rate: t.Float64,
    storage: t.Float64,
  });
  const bars = tableRef(DB, "active_bars", {
    root: t.String,
    date: t.Date,
    contract: t.String,
    close: t.Float64,
    prev_contract_close: t.Nullable(t.Float64),
  }).expect(law.unique("root", "date"), { assume: true });
  const baskets = tableRef(DB, "treasury_baskets", {
    contract: t.String,
    date: t.Date,
    bond_id: t.String,
    clean_price: t.Float64,
    futures_price: t.Float64,
    cf: t.Float64,
    ai0: t.Float64,
    ai1: t.Float64,
    coupon: t.Float64,
    days: t.Int32,
    repo: t.Float64,
    bond_dv01: t.Float64,
  });
  const storage = tableRef(DB, "seasonal_storage", {
    symbol: t.String,
    date: t.Date,
    month: t.UInt8,
    inventory: t.Float64,
  }).expect(law.unique("symbol", "month", "date"), { assume: true });
  const cot = tableRef(DB, "cot_reports", {
    market: t.String,
    date: t.Date,
    long_pos: t.Float64,
    short_pos: t.Float64,
    open_interest: t.Float64,
  }).expect(law.unique("market", "date"), { assume: true });

  const frames = [
    curves.assign((r) => ({
      ry: rollYield({ frontPrice: r.front, backPrice: r.back, dt: r.dt }).annualizedRollYield,
      cy: convenienceYield({ spot: r.spot, future: r.front, rate: r.rate, storageCost: r.storage, time: r.dt }),
      cs: calendarSpread({ nearPrice: r.front, farPrice: r.back, relative: true }),
      bf: curveButterfly({ front: r.front, belly: r.belly, back: r.back }),
      rd: futuresReturnDecomp({ spotReturn: 0.05, rollReturn: 0.02, collateralReturn: 0.04 }).totalReturn,
      ck: crackSpread({ preset: "3:2:1", crude: r.front, gasoline: 2.5, distillate: 2.6 }),
      sb: soybeanCrush({ beans: 12, meal: 350, oil: 48 }),
      os: oilshare({ meal: 350, oil: 48 }),
      cc: cattleCrush({ liveCattle: 190, feederCattle: 250, corn: 4.5 }),
      sp: sparkSpread({ power: 65, gas: 3.5 }),
      dk: darkSpread({ power: 65, coal: 4, carbon: 70, emissionFactor: 0.9 }),
      sf: sofrFutures({ price: 95.25, rateVol: 0.012, t1: 1, t2: 1.25 }).impliedForwardRate,
      tb: treasuryBasis({ cleanPrice: 99, futuresPrice: 110, conversionFactor: 0.89, daysToDelivery: 60, repoRate: 0.045, bondDv01: 0.06 }).impliedRepoRate,
      pb: physicalBasis({ spot: r.spot, future: r.front, relative: true }),
    })),
    bars.pipe(continuousReturns({ close: "close", contract: "contract", prevContractClose: "prev_contract_close", by: "root", orderBy: "date" })),
    bars.pipe(panamaAdjust({ close: "close", contract: "contract", prevContractClose: "prev_contract_close", by: "root", orderBy: "date" })),
    baskets.pipe(
      cheapestToDeliver({
        contract: "contract",
        date: "date",
        bondId: "bond_id",
        cleanPrice: "clean_price",
        futuresPrice: "futures_price",
        conversionFactor: "cf",
        daysToDelivery: "days",
        repoRate: "repo",
        bondDv01: "bond_dv01",
      }),
    ),
    storage.pipe(seasonalZScore({ value: "inventory", seasonKey: "month", by: "symbol", orderBy: "date" })),
    cot.pipe(cotIndex({ long: "long_pos", short: "short_pos", openInterest: "open_interest", by: "market", orderBy: "date" })),
  ];

  for (const frame of frames) {
    const plan = frame.toIR();
    const json = canonicalize(plan);
    const loaded = loadPlan(json, { mode: "safe" });
    assert.equal(planHash(loaded), planHash(plan), "safe-mode round-trip must preserve planHash with zero allowFunctions");
  }

  // Input validation checks (E-TYPE)
  assert.equal(codeOf(() => rollYield({ frontPrice: 80, backPrice: 78, dt: 0.25, method: "bad" as never })), "E-TYPE");
  assert.equal(codeOf(() => continuousReturns({ close: "close", contract: "contract", baseLevel: -10 })), "E-TYPE");
  assert.equal(codeOf(() => crackSpread({ preset: "3:2:1", crude: 75 })), "E-TYPE");
  assert.equal(codeOf(() => crackSpread({ preset: "1:1", crude: 75 })), "E-TYPE");
  assert.equal(codeOf(() => soybeanCrush({ beans: 12, meal: 350, oil: 48, oilUnits: "bad" as never })), "E-TYPE");
  assert.equal(codeOf(() => sofrFutures({ price: 95, contract: "SR3", rateVol: 0.01 })), "E-TYPE");
  assert.equal(codeOf(() => cheapestToDeliver({ contract: "c", bondId: "b", cleanPrice: "p", futuresPrice: "f", conversionFactor: "cf", daysToDelivery: "d", repoRate: "r", criterion: "bad" as never })), "E-TYPE");
  assert.equal(codeOf(() => seasonalZScore({ value: "v", seasonKey: "m", years: 1 })), "E-TYPE");
  assert.equal(codeOf(() => cotIndex({ long: "l", short: "s", openInterest: "oi", rows: 1 })), "E-TYPE");
});

test("§5.2, §5.4, §5.5 [fixture]: futures pack enforces E-NAME on missing columns and E-TYPE on non-numeric columns offline (#389)", () => {
  const isErr = (code: string, match?: RegExp) => (err: unknown): boolean =>
    err instanceof ChdfError && err.code === code && (match ? match.test(`${err.message} ${err.suggestion}`) : true);

  const bars = tableRef(DB, "active_bars", {
    root: t.String,
    date: t.Date,
    contract: t.String,
    close: t.Float64,
    prev_contract_close: t.Nullable(t.Float64),
  });
  const baskets = tableRef(DB, "treasury_baskets", {
    contract: t.String,
    date: t.Date,
    bond_id: t.String,
    clean_price: t.Float64,
    futures_price: t.Float64,
    cf: t.Float64,
    ai0: t.Float64,
    ai1: t.Float64,
    coupon: t.Float64,
    days: t.Int32,
    repo: t.Float64,
    bond_dv01: t.Float64,
  });
  const storage = tableRef(DB, "seasonal_storage", {
    symbol: t.String,
    date: t.Date,
    month: t.UInt8,
    inventory: t.Float64,
  });
  const cot = tableRef(DB, "cot_reports", {
    market: t.String,
    date: t.Date,
    long_pos: t.Float64,
    short_pos: t.Float64,
    open_interest: t.Float64,
  });

  // Missing columns -> E-NAME with closest-match suggestion
  assert.throws(
    () => bars.pipe(continuousReturns({ close: "clsoe" as never, contract: "contract", by: "root", orderBy: "date" })),
    isErr("E-NAME", /Did you mean "close"\?/),
  );
  assert.throws(
    () => bars.pipe(panamaAdjust({ close: "clsoe" as never, contract: "contract", prevContractClose: "prev_contract_close", by: "root", orderBy: "date" })),
    isErr("E-NAME", /Did you mean "close"\?/),
  );
  assert.throws(
    () =>
      baskets.pipe(
        cheapestToDeliver({
          contract: "contract",
          bondId: "bond_id",
          cleanPrice: "clean_prise" as never,
          futuresPrice: "futures_price",
          conversionFactor: "cf",
          daysToDelivery: "days",
          repoRate: "repo",
        }),
      ),
    isErr("E-NAME", /Did you mean "clean_price"\?/),
  );
  assert.throws(
    () => storage.pipe(seasonalZScore({ value: "inventroy" as never, seasonKey: "month", by: "symbol", orderBy: "date" })),
    isErr("E-NAME", /Did you mean "inventory"\?/),
  );
  assert.throws(
    () => cot.pipe(cotIndex({ long: "long_pss" as never, short: "short_pos", openInterest: "open_interest", by: "market", orderBy: "date" })),
    isErr("E-NAME", /Did you mean "long_pos"\?/),
  );

  // Non-numeric columns (String/Date) -> E-TYPE offline
  assert.throws(
    () => bars.pipe(continuousReturns({ close: "contract" as never, contract: "contract", by: "root", orderBy: "date" })),
    isErr("E-TYPE", /numeric column.*String/),
  );
  assert.throws(
    () => bars.pipe(panamaAdjust({ close: "close", contract: "contract", prevContractClose: "contract" as never, by: "root", orderBy: "date" })),
    isErr("E-TYPE", /numeric column.*String/),
  );
  assert.throws(
    () =>
      baskets.pipe(
        cheapestToDeliver({
          contract: "contract",
          bondId: "bond_id",
          cleanPrice: "bond_id" as never,
          futuresPrice: "futures_price",
          conversionFactor: "cf",
          daysToDelivery: "days",
          repoRate: "repo",
        }),
      ),
    isErr("E-TYPE", /numeric column.*String/),
  );
  assert.throws(
    () => storage.pipe(seasonalZScore({ value: "symbol" as never, seasonKey: "month", by: "symbol", orderBy: "date" })),
    isErr("E-TYPE", /numeric column.*String/),
  );
  assert.throws(
    () => cot.pipe(cotIndex({ long: "market" as never, short: "short_pos", openInterest: "open_interest", by: "market", orderBy: "date" })),
    isErr("E-TYPE", /numeric column.*String/),
  );
  assert.throws(
    () => bars.assign((r) => ({ c: crackSpread({ preset: "1:1", crude: r.contract as never, product: 2.5 }) })),
    isErr("E-TYPE", /numeric expression.*String/),
  );
});

test("L11, S1, S3 [fixture]: continuousReturns carries across NULL/NaN settlement bars without PnL drift, panamaAdjust propagates missing roll NULLs, and seasonalZScore/cotIndex isolate NaN (#391)", () => {
  // 1. continuousReturns: 100 -> 110 -> NULL -> 132 -> 132 -> NaN -> 132, plus roll bar right after a NULL bar!
  db.exec(`CREATE TABLE ${DB}.gap_bars (
    root String,
    day UInt8,
    contract String,
    close Nullable(Float64),
    prev_contract_close Nullable(Float64)
  ) ENGINE = Memory`);
  db.exec(`INSERT INTO ${DB}.gap_bars VALUES
    ('NULL_GAP', 1, 'CLM5', 100.0, NULL),
    ('NULL_GAP', 2, 'CLM5', 110.0, NULL),
    ('NULL_GAP', 3, 'CLM5', NULL,  NULL),
    ('NULL_GAP', 4, 'CLM5', 132.0, NULL),
    ('NULL_GAP', 5, 'CLM5', 132.0, NULL),
    ('NAN_GAP',  1, 'CLM5', 100.0, NULL),
    ('NAN_GAP',  2, 'CLM5', 110.0, NULL),
    ('NAN_GAP',  3, 'CLM5', nan,   NULL),
    ('NAN_GAP',  4, 'CLM5', 132.0, NULL),
    ('ROLL_GAP', 1, 'CLM5', 100.0, NULL),
    ('ROLL_GAP', 2, 'CLM5', 110.0, NULL),
    ('ROLL_GAP', 3, 'CLM5', NULL,  NULL),
    ('ROLL_GAP', 4, 'CLN5', 125.0, 121.0),
    ('ROLL_GAP', 5, 'CLN5', 130.0, NULL)`);
  const gapBars = tableRef(DB, "gap_bars", {
    root: t.String,
    day: t.UInt8,
    contract: t.String,
    close: t.Nullable(t.Float64),
    prev_contract_close: t.Nullable(t.Float64),
  }).expect(law.unique("root", "day"), { assume: true });

  // 1a. Default missingClose: "carry"
  const carryPlan = gapBars
    .pipe(continuousReturns({ close: "close", contract: "contract", prevContractClose: "prev_contract_close", by: "root", orderBy: "day" }))
    .sortBy("root", "day");
  const carryCausal = carryPlan.checkCausal();
  assert.equal(carryCausal.ok, true, `continuousReturns(carry) must be certified causal: ${JSON.stringify(carryCausal)}`);
  assert.deepEqual(carryCausal.opaque, []);
  assert.equal(planHash(loadPlan(canonicalize(carryPlan.toIR()), { mode: "safe" })), planHash(carryPlan.toIR()));

  const carryRows = db.run(carryPlan);
  // ClickHouse server vectorized SIMD log()/exp() has ~1e-9 relative error (decision 0127); index_level uses 1e-8 throughout.
  const nullGap = carryRows.filter((r) => r.root === "NULL_GAP");
  assert.equal(nullGap[0]!.return, null);
  closeTo(nullGap[0]!.index_level, 100.0, 1e-8, "NULL_GAP d1 idx");
  closeTo(nullGap[1]!.return, 0.1, 1e-12, "NULL_GAP d2 ret");
  closeTo(nullGap[1]!.index_level, 110.0, 1e-8, "NULL_GAP d2 idx");
  assert.equal(nullGap[2]!.return, null, "NULL_GAP d3 NULL bar -> NULL return");
  closeTo(nullGap[2]!.index_level, 110.0, 1e-8, "NULL_GAP d3 idx holds at 110.0");
  closeTo(nullGap[3]!.return, 0.2, 1e-12, "NULL_GAP d4 computes 132/110 - 1 = +20%");
  closeTo(nullGap[3]!.index_level, 132.0, 1e-8, "NULL_GAP d4 idx = 132.0 (zero PnL erasure!)");
  closeTo(nullGap[4]!.return, 0.0, 1e-12, "NULL_GAP d5 ret = 0");
  closeTo(nullGap[4]!.index_level, 132.0, 1e-8, "NULL_GAP d5 idx = 132.0");

  const nanGap = carryRows.filter((r) => r.root === "NAN_GAP");
  assert.equal(nanGap[2]!.return, null, "NAN_GAP d3 NaN bar -> NULL return");
  closeTo(nanGap[2]!.index_level, 110.0, 1e-8, "NAN_GAP d3 idx holds at 110.0");
  closeTo(nanGap[3]!.return, 0.2, 1e-12, "NAN_GAP d4 computes 132/110 - 1 = +20%");
  closeTo(nanGap[3]!.index_level, 132.0, 1e-8, "NAN_GAP d4 idx = 132.0");

  // Roll bar immediately after a NULL bar computes prevContractClose (121) / last valid close of outgoing CLM5 (110) - 1 = +10%!
  const rollGap = carryRows.filter((r) => r.root === "ROLL_GAP");
  assert.equal(rollGap[2]!.return, null);
  closeTo(rollGap[2]!.index_level, 110.0, 1e-8);
  assert.equal(rollGap[3]!.roll_flag, "true");
  closeTo(rollGap[3]!.return, 121.0 / 110.0 - 1, 1e-12, "roll bar after NULL uses last valid close of outgoing contract");
  closeTo(rollGap[3]!.index_level, 121.0, 1e-8, "ROLL_GAP d4 idx = 121.0");
  closeTo(rollGap[4]!.return, 130.0 / 125.0 - 1, 1e-12, "ROLL_GAP d5 uses new contract close 125");
  closeTo(rollGap[4]!.index_level, 121.0 * (130.0 / 125.0), 1e-8, "ROLL_GAP d5 idx");

  // 1b. Explicit missingClose: "skip" preserves strict adjacent-bar shift(1) behavior
  const skipPlan = gapBars
    .filter((r) => r.root.eq("NULL_GAP"))
    .pipe(continuousReturns({ close: "close", contract: "contract", by: "root", orderBy: "day", missingClose: "skip" }))
    .sortBy("day");
  assert.equal(skipPlan.checkCausal().ok, true);
  assert.equal(planHash(loadPlan(canonicalize(skipPlan.toIR()), { mode: "safe" })), planHash(skipPlan.toIR()));
  const skipRows = db.run(skipPlan);
  assert.equal(skipRows[2]!.return, null, "skip d3 NULL");
  assert.equal(skipRows[3]!.return, null, "skip d4 post-NULL is also NULL");
  closeTo(skipRows[3]!.index_level, 110.0, 1e-8, "skip d4 holds at 110.0");
  closeTo(skipRows[4]!.return, 0.0, 1e-12);
  assert.equal(codeOf(() => continuousReturns({ close: "close", contract: "contract", missingClose: "bad" as never })), "E-TYPE");

  // 2. panamaAdjust: missing prevContractClose on Roll 1 must emit NULL on historical bars prior to Roll 1 (never pretend rollGap = 0!)
  db.exec(`CREATE TABLE ${DB}.panama_missing (
    root String,
    day UInt8,
    contract String,
    close Nullable(Float64),
    prev_contract_close Nullable(Float64)
  ) ENGINE = Memory`);
  db.exec(`INSERT INTO ${DB}.panama_missing VALUES
    ('CL', 1, 'CLM5', 70.0, NULL),
    ('CL', 2, 'CLM5', 71.4, NULL),
    ('CL', 3, 'CLN5', 75.0, NULL),
    ('CL', 4, 'CLN5', 76.5, NULL),
    ('CL', 5, 'CLQ5', 79.0, 75.735),
    ('CL', 6, 'CLQ5', 80.58, NULL)`);
  const panamaMissing = tableRef(DB, "panama_missing", {
    root: t.String,
    day: t.UInt8,
    contract: t.String,
    close: t.Nullable(t.Float64),
    prev_contract_close: t.Nullable(t.Float64),
  }).expect(law.unique("root", "day"), { assume: true });
  const pmRows = db.run(
    panamaMissing
      .pipe(panamaAdjust({ close: "close", contract: "contract", prevContractClose: "prev_contract_close", by: "root", orderBy: "day" }))
      .sortBy("day"),
  );
  // Bars 1..2 precede Roll 1 (which has missing prevContractClose) -> MUST be NULL (not silently unadjusted with 0 rollGap)
  assert.equal(pmRows[0]!.panama_close, null, "bar before missing-prevContractClose roll must be NULL");
  assert.equal(pmRows[1]!.panama_close, null, "bar before missing-prevContractClose roll must be NULL");
  // Bars 3..4 only cross valid Roll 2 (+3.265) -> exact adjusted prices; Bars 5..6 are latest contract -> raw prices
  closeTo(pmRows[2]!.panama_close, 75.0 + 3.265, 1e-10, "bar on/after missing roll still shifts cleanly by valid Roll 2");
  closeTo(pmRows[3]!.panama_close, 76.5 + 3.265, 1e-10);
  closeTo(pmRows[4]!.panama_close, 79.0, 1e-10);
  closeTo(pmRows[5]!.panama_close, 80.58, 1e-10);

  // 3. seasonalZScore: NaN year must NOT poison subsequent years
  db.exec(`CREATE TABLE ${DB}.seasonal_nan (symbol String, date Date, month UInt8, inventory Float64) ENGINE = Memory`);
  db.exec(`INSERT INTO ${DB}.seasonal_nan VALUES
    ('NG', '2020-01-15', 1, 2800.0),
    ('NG', '2021-01-15', 1, 3000.0),
    ('NG', '2022-01-15', 1, nan),
    ('NG', '2023-01-15', 1, 2900.0),
    ('NG', '2024-01-15', 1, 3100.0)`);
  const seasonalNan = tableRef(DB, "seasonal_nan", { symbol: t.String, date: t.Date, month: t.UInt8, inventory: t.Float64 })
    .expect(law.unique("symbol", "month", "date"), { assume: true });
  const szNanPlan = seasonalNan
    .pipe(seasonalZScore({ value: "inventory", seasonKey: "month", by: "symbol", orderBy: "date", years: 5, minPeriods: 2 }))
    .sortBy("date");
  assert.equal(szNanPlan.checkCausal().ok, true);
  const szNanRows = db.run(szNanPlan);
  assert.equal(szNanRows[2]!.seasonal_z, null, "NaN year seasonal_z is NULL");
  // 2023 compares against prior valid years [2800, 3000] (skipping 2022 NaN!)
  closeTo(szNanRows[3]!.seasonal_mean, 2900.0, 1e-10, "2023 seasonal_mean ignores 2022 NaN");
  closeTo(szNanRows[3]!.seasonal_z, 0.0, 1e-10, "2023 seasonal_z ignores 2022 NaN");
  // 2024 compares against [2800, 3000, 2900] -> mean 2900, std 100, z = +2.0
  closeTo(szNanRows[4]!.seasonal_mean, 2900.0, 1e-10, "2024 seasonal_mean ignores 2022 NaN");
  closeTo(szNanRows[4]!.seasonal_std, 100.0, 1e-10, "2024 seasonal_std ignores 2022 NaN");
  closeTo(szNanRows[4]!.seasonal_z, 2.0, 1e-10, "2024 seasonal_z = +2.0");

  // 4. cotIndex: NaN in long/short/openInterest must NOT poison subsequent weeks
  db.exec(`CREATE TABLE ${DB}.cot_nan (market String, date Date, long_pos Float64, short_pos Float64, open_interest Float64) ENGINE = Memory`);
  db.exec(`INSERT INTO ${DB}.cot_nan VALUES
    ('CL', '2025-01-07', 250.0, 150.0, 1000.0),
    ('CL', '2025-01-14', nan,   100.0, 1000.0),
    ('CL', '2025-01-21', 300.0, 100.0, 1000.0),
    ('CL', '2025-01-28', 275.0, 125.0, 1000.0)`);
  const cotNan = tableRef(DB, "cot_nan", {
    market: t.String,
    date: t.Date,
    long_pos: t.Float64,
    short_pos: t.Float64,
    open_interest: t.Float64,
  }).expect(law.unique("market", "date"), { assume: true });
  const cotNanPlan = cotNan
    .pipe(cotIndex({ long: "long_pos", short: "short_pos", openInterest: "open_interest", by: "market", orderBy: "date", rows: 4, minPeriods: 2 }))
    .sortBy("date");
  assert.equal(cotNanPlan.checkCausal().ok, true);
  const cotNanRows = db.run(cotNanPlan);
  assert.equal(cotNanRows[1]!.net_pct_oi, null, "NaN long -> net_pct_oi NULL");
  assert.equal(cotNanRows[1]!.cot_index, null, "NaN long -> cot_index NULL");
  // Week 3 (net_pct_oi = 0.20) against valid window [0.10, 0.20] -> cot_index = 1.0
  closeTo(cotNanRows[2]!.cot_index, 1.0, 1e-12, "week 3 cot_index not poisoned by week 2 NaN");
  // Week 4 (net_pct_oi = 0.15) against valid window [0.10, 0.20] -> cot_index = 0.5
  closeTo(cotNanRows[3]!.cot_index, 0.5, 1e-12, "week 4 cot_index not poisoned by week 2 NaN");
});

test("§5.6 [fixture]: futures preserves static output schemas, accepts all concrete TInt widths, and rejects unknown options with E-TYPE suggestions (#392)", () => {
  type AssertNotDynamic<F> = F extends { readonly c: infer R } ? (string extends keyof R ? never : true) : never;

  const bars = tableRef(DB, "typed_fut_bars", {
    root: t.String,
    date: t.Date,
    month: t.UInt8,
    contract: t.String,
    close: t.Float64,
    prev_close: t.Nullable(t.Float64),
    long_pos: t.Float64,
    short_pos: t.Float64,
    oi: t.Float64,
    i32: t.Int32,
    u16: t.UInt16,
    i64: t.Int64,
    f32: t.Float32,
    dec: t.Decimal(18, 2),
  }).expect(law.unique("root", "date"), { assume: true });
  const baskets = tableRef(DB, "typed_fut_baskets", {
    contract: t.String,
    date: t.Date,
    bond_id: t.String,
    clean: t.Float64,
    fut_px: t.Float64,
    cf: t.Float64,
    days: t.Int32,
    repo: t.Float64,
    dv01: t.Float64,
  }).expect(law.unique("contract", "date", "bond_id"), { assume: true });

  // Concrete TInt<W, S>, Float32, Decimal(18, 2) expressions accepted with zero casts.
  const widePlan = bars.assign((r) => ({
    ry: rollYield({ frontPrice: r.i32, backPrice: r.u16, dt: 0.25 }).annualizedRollYield,
    cy: convenienceYield({ spot: r.dec, future: r.f32, rate: 0.04, time: 0.25 }),
    ck: crackSpread({ preset: "3:2:1", crude: r.i64, gasoline: 2.5, distillate: 2.6 }),
    sf: sofrFutures({ price: r.f32 }).impliedForwardRate,
    tb: treasuryBasis({ cleanPrice: r.dec, futuresPrice: r.f32, conversionFactor: 0.89, daysToDelivery: r.u16, repoRate: 0.04 }).impliedRepoRate,
    pb: physicalBasis({ spot: r.i32, future: r.i64 }),
  }));
  assert.ok(widePlan.sql().sql.includes("ry"));

  // Every futures FrameFn preserves exact static schema (no DynamicSchema, no `!` needed downstream).
  const fCont = bars.pipe(continuousReturns({ close: "close", contract: "contract", prevContractClose: "prev_close", by: "root", orderBy: "date", prefix: "c_" }));
  const _okCont: AssertNotDynamic<typeof fCont> = true;
  const fContDown = fCont.filter((r) => r.c_roll_flag.eq(false)).assign((r) => ({ v: r.c_return.add(r.c_index_level).add(r.close) }));
  assert.ok(fContDown.sql().sql.includes("c_index_level"));

  const fPan = bars.pipe(panamaAdjust({ close: "close", contract: "contract", prevContractClose: "prev_close", by: "root", orderBy: "date", as: "adj_close" }));
  const _okPan: AssertNotDynamic<typeof fPan> = true;
  const fPanDown = fPan.assign((r) => ({ v: r.adj_close.sub(r.close) }));
  assert.ok(fPanDown.sql().sql.includes("adj_close"));

  const fCtdDv = baskets.pipe(
    cheapestToDeliver({
      contract: "contract",
      date: "date",
      bondId: "bond_id",
      cleanPrice: "clean",
      futuresPrice: "fut_px",
      conversionFactor: "cf",
      daysToDelivery: "days",
      repoRate: "repo",
      bondDv01: "dv01",
    }),
  );
  const _okCtdDv: AssertNotDynamic<typeof fCtdDv> = true;
  const fCtdDvDown = fCtdDv.assign((r) => ({ v: r.implied_repo_rate.add(r.net_basis).add(r.futures_dv01) }));
  assert.ok(fCtdDvDown.sql().sql.includes("futures_dv01"));

  const fCtdPlain = baskets.pipe(
    cheapestToDeliver({
      contract: "contract",
      bondId: "bond_id",
      cleanPrice: "clean",
      futuresPrice: "fut_px",
      conversionFactor: "cf",
      daysToDelivery: "days",
      repoRate: "repo",
    }),
  );
  const _okCtdPlain: AssertNotDynamic<typeof fCtdPlain> = true;
  const fCtdPlainDown = fCtdPlain.assign((r) => ({ v: r.invoice_price.add(r.dirty_price).add(r.gross_basis).add(r.carry) }));
  assert.ok(fCtdPlainDown.sql().sql.includes("invoice_price"));

  const fSz = bars.pipe(seasonalZScore({ value: "close", seasonKey: "month", by: "root", orderBy: "date", years: 3, prefix: "s_" }));
  const _okSz: AssertNotDynamic<typeof fSz> = true;
  const fSzDown = fSz.assign((r) => ({ v: r.s_seasonal_mean.add(r.s_seasonal_std).add(r.s_seasonal_z) }));
  assert.ok(fSzDown.sql().sql.includes("s_seasonal_z"));

  const fCot = bars.pipe(cotIndex({ long: "long_pos", short: "short_pos", openInterest: "oi", by: "root", orderBy: "date", rows: 4 }));
  const _okCot: AssertNotDynamic<typeof fCot> = true;
  const fCotDown = fCot.assign((r) => ({ v: r.net_position.add(r.net_pct_oi).add(r.cot_index) }));
  assert.ok(fCotDown.sql().sql.includes("cot_index"));

  void [_okCont, _okPan, _okCtdDv, _okCtdPlain, _okSz, _okCot];

  // Runtime takes() option-key allowlists across all 19 futures exports.
  const expectUnknownOpt = (fnCall: () => unknown, badKey: string, expectedGuess: string) => {
    assert.throws(fnCall, (err: unknown) => {
      assert.ok(err instanceof ChdfError, `expected ChdfError, got ${String(err)}`);
      assert.equal(err.code, "E-TYPE");
      assert.ok(err.message.includes(badKey), `message should mention ${badKey}: ${err.message}`);
      assert.ok((err.suggestion ?? "").includes(expectedGuess), `suggestion should mention ${expectedGuess}: ${err.suggestion}`);
      return true;
    });
  };

  expectUnknownOpt(() => rollYield({ front_price: 80, backPrice: 78, dt: 0.25 } as never), "front_price", "frontPrice");
  expectUnknownOpt(() => convenienceYield({ spot: 80, future: 78, rate: 0.04, time: 0.25, storage_cost: 0.01 } as never), "storage_cost", "storageCost");
  expectUnknownOpt(() => calendarSpread({ nearPrice: 80, farPrice: 78, near_price: 80 } as never), "near_price", "nearPrice");
  expectUnknownOpt(() => curveButterfly({ front: 80, belly: 79, back: 78, front_weight: 1 } as never), "front_weight", "frontWeight");
  expectUnknownOpt(() => continuousReturns({ close: "close", contract: "contract", base_level: 100 } as never), "base_level", "baseLevel");
  expectUnknownOpt(() => futuresReturnDecomp({ spotReturn: 0.05, rollReturn: 0.02, spot_return: 0.05 } as never), "spot_return", "spotReturn");
  expectUnknownOpt(() => panamaAdjust({ close: "close", contract: "contract", prevContractClose: "prev_close", order_by: "date" } as never), "order_by", "orderBy");
  expectUnknownOpt(() => crackSpread({ preset: "3:2:1", crude: 80, gasoline: 2.5, distillate: 2.6, gallons_per_barrel: 42 } as never), "gallons_per_barrel", "gallonsPerBarrel");
  expectUnknownOpt(() => soybeanCrush({ beans: 12, meal: 350, oil: 48, oil_units: "cents_per_lb" } as never), "oil_units", "oilUnits");
  expectUnknownOpt(() => oilshare({ meal: 350, oil: 48, meal_yield_lb: 44 } as never), "meal_yield_lb", "mealYieldLb");
  expectUnknownOpt(() => cattleCrush({ liveCattle: 190, feederCattle: 250, corn: 4.5, live_weight_lb: 1250 } as never), "live_weight_lb", "liveWeightLb");
  expectUnknownOpt(() => sparkSpread({ power: 65, gas: 3.5, heat_rate: 7 } as never), "heat_rate", "heatRate");
  expectUnknownOpt(() => darkSpread({ power: 65, coal: 4, emission_factor: 0.9 } as never), "emission_factor", "emissionFactor");
  expectUnknownOpt(() => sofrFutures({ price: 95.25, rate_vol: 0.01 } as never), "rate_vol", "rateVol");
  expectUnknownOpt(() => treasuryBasis({ cleanPrice: 99, futuresPrice: 110, conversionFactor: 0.89, daysToDelivery: 60, repoRate: 0.04, repo_rate: 0.04 } as never), "repo_rate", "repoRate");
  expectUnknownOpt(() => cheapestToDeliver({ contract: "contract", bondId: "bond_id", cleanPrice: "clean", futuresPrice: "fut_px", conversionFactor: "cf", daysToDelivery: "days", repoRate: "repo", bond_dv01: "dv01" } as never), "bond_dv01", "bondDv01");
  expectUnknownOpt(() => physicalBasis({ spot: 80, future: 78, rel: true } as never), "rel", "relative");
  expectUnknownOpt(() => seasonalZScore({ value: "close", seasonKey: "month", min_periods: 2 } as never), "min_periods", "minPeriods");
  expectUnknownOpt(() => cotIndex({ long: "long_pos", short: "short_pos", openInterest: "oi", open_interest: "oi" } as never), "open_interest", "openInterest");
});

test("§5.1, §5.3, §5.4, §5.5, L1, L11, S1, S17 [fixture]: Decision 0130 (#394) futuresButterfly, soybean/cattle unit conversions, sofrFutures t2<t1 guard, treasuryBasis/CTD interim coupon repo reinvestment + rowNumber uniqueness into qf.drawdown, and seasonal_pct", () => {
  assert.equal(futuresButterfly, curveButterfly);
  assert.equal(futures.futuresButterfly, futuresButterfly);

  // 1. futuresButterfly conventions, soybeanCrush beanUnits, cattleCrush cornUnits/dollars_per_lb, sofrFutures t2<t1, treasuryBasis daysFromCouponToDelivery
  db.exec(`CREATE TABLE ${DB}.fut_394_one (id UInt8) ENGINE = Memory`);
  db.exec(`INSERT INTO ${DB}.fut_394_one VALUES (1)`);
  const one = tableRef(DB, "fut_394_one", { id: t.UInt8 });

  // Exact CME IRR identity check with interim coupon C = 2.0, d_c = 30, D = 90, B = 360:
  // clean = 100.5, fut = 112.0, cf = 0.88, ai0 = 1.2, ai1 = 0.4 -> dirty = 101.7, invoice = 98.96
  const dirty = 100.5 + 1.2;
  const invoice = 112.0 * 0.88 + 0.4;
  const cpn = 2.0;
  const dc = 30;
  const days = 90;
  const expectedIrr = (invoice + cpn - dirty) / (dirty * (days / 360) - cpn * (dc / 360));

  const calcRows = db.run(
    one.assign(() => {
      const sofrBad = sofrFutures({ price: 95.25, rateVol: 0.012, t1: 1.5, t2: 1.25 });
      const tb = treasuryBasis({
        cleanPrice: 100.5,
        futuresPrice: 112.0,
        conversionFactor: 0.88,
        accruedSettle: 1.2,
        accruedDelivery: 0.4,
        interimCoupon: cpn,
        daysFromCouponToDelivery: dc,
        daysToDelivery: days,
        repoRate: expectedIrr,
      });
      const tbBadDc = treasuryBasis({
        cleanPrice: 100.5,
        futuresPrice: 112.0,
        conversionFactor: 0.88,
        interimCoupon: cpn,
        daysFromCouponToDelivery: 120, // > daysToDelivery (90) -> NULL
        daysToDelivery: days,
        repoRate: 0.04,
      });
      return {
        bf_wings: futuresButterfly({ front: 80, belly: 78.5, back: 78 }),
        bf_belly: futuresButterfly({ front: 80, belly: 78.5, back: 78, convention: "belly" }),
        soy_usd: soybeanCrush({ beans: 12.5, meal: 380, oil: 48 }),
        soy_cents: soybeanCrush({ beans: 1250, meal: 380, oil: 48, beanUnits: "cents_per_bu" }),
        cattle_std: cattleCrush({ liveCattle: 190, feederCattle: 250, corn: 4.5 }),
        cattle_zc: cattleCrush({ liveCattle: 190, feederCattle: 250, corn: 450, cornUnits: "cents_per_bu" }),
        cattle_dlb: cattleCrush({ liveCattle: 1.9, feederCattle: 2.5, corn: 450, cattleUnits: "dollars_per_lb", cornUnits: "cents_per_bu" }),
        sofr_bad_conv: sofrBad.convexityAdjustment,
        sofr_bad_fwd: sofrBad.impliedForwardRate,
        tb_irr: tb.impliedRepoRate,
        tb_net_at_irr: tb.netBasis,
        tb_bad_irr: tbBadDc.impliedRepoRate,
        tb_bad_carry: tbBadDc.carry,
      };
    }),
  );
  const c = calcRows[0]!;
  closeTo(c["bf_wings"], 80 - 2 * 78.5 + 78, 1e-12, "futuresButterfly default wings convention");
  closeTo(c["bf_belly"], -num(c["bf_wings"]), 1e-12, "futuresButterfly belly convention is exact negation");
  closeTo(c["soy_cents"], num(c["soy_usd"]), 1e-12, "soybeanCrush beanUnits: cents_per_bu matches dollars_per_bu");
  closeTo(c["cattle_zc"], num(c["cattle_std"]), 1e-12, "cattleCrush cornUnits: cents_per_bu matches dollars_per_bu");
  closeTo(c["cattle_dlb"], num(c["cattle_std"]), 1e-12, "cattleCrush cattleUnits: dollars_per_lb matches dollars_per_cwt");
  assert.equal(c["sofr_bad_conv"], null, "sofrFutures t2 < t1 -> convexityAdjustment NULL");
  assert.equal(c["sofr_bad_fwd"], null, "sofrFutures t2 < t1 -> impliedForwardRate NULL");
  closeTo(c["tb_irr"], expectedIrr, 1e-12, "treasuryBasis exact CME IRR with interim coupon reinvestment");
  closeTo(c["tb_net_at_irr"], 0.0, 1e-12, "exact CME identity: repoRate == impliedRepoRate => netBasis == 0");
  assert.equal(c["tb_bad_irr"], null, "daysFromCouponToDelivery > daysToDelivery -> IRR NULL");
  assert.equal(c["tb_bad_carry"], null, "daysFromCouponToDelivery > daysToDelivery -> carry NULL");

  // 2. cheapestToDeliver: duplicate bondId emits strictly 1 row per (contract, date) AND chains into qf.drawdown with ZERO E-ORDER!
  db.exec(`CREATE TABLE ${DB}.ctd_dup_394 (
    contract String,
    date Date,
    bond_id String,
    clean_price Float64,
    futures_price Float64,
    cf Float64,
    ai0 Float64,
    ai1 Float64,
    coupon Float64,
    dc Int32,
    days Int32,
    repo Float64
  ) ENGINE = Memory`);
  // Duplicate ('TYM5', '2025-03-03', 'BOND_A') rows + 3 consecutive dates to verify downstream drawdown!
  db.exec(`INSERT INTO ${DB}.ctd_dup_394 VALUES
    ('TYM5', '2025-03-03', 'BOND_A', 100.5, 112.0, 0.88, 1.2, 0.4, 2.0, 30, 90, 0.04),
    ('TYM5', '2025-03-03', 'BOND_A', 100.5, 112.0, 0.88, 1.2, 0.4, 2.0, 30, 90, 0.04),
    ('TYM5', '2025-03-03', 'BOND_B', 103.0, 112.0, 0.88, 1.2, 0.4, 2.0, 30, 90, 0.04),
    ('TYM5', '2025-03-04', 'BOND_A', 100.2, 112.0, 0.88, 1.2, 0.4, 2.0, 29, 89, 0.04),
    ('TYM5', '2025-03-05', 'BOND_A', 100.8, 112.0, 0.88, 1.2, 0.4, 2.0, 28, 88, 0.04)`);
  const ctdDup = tableRef(DB, "ctd_dup_394", {
    contract: t.String,
    date: t.Date,
    bond_id: t.String,
    clean_price: t.Float64,
    futures_price: t.Float64,
    cf: t.Float64,
    ai0: t.Float64,
    ai1: t.Float64,
    coupon: t.Float64,
    dc: t.Int32,
    days: t.Int32,
    repo: t.Float64,
  });

  const ctdChained = ctdDup
    .pipe(
      cheapestToDeliver({
        contract: "contract",
        date: "date",
        bondId: "bond_id",
        cleanPrice: "clean_price",
        futuresPrice: "futures_price",
        conversionFactor: "cf",
        accruedSettle: "ai0",
        accruedDelivery: "ai1",
        interimCoupon: "coupon",
        daysFromCouponToDelivery: "dc",
        daysToDelivery: "days",
        repoRate: "repo",
      }),
    )
    .pipe(drawdown({ value: "net_basis", by: "contract", on: "date" }))
    .sortBy("date");
  assert.equal(ctdChained.checkCausal().ok, true, "CTD -> qf.drawdown must be certified causal");
  assert.equal(planHash(loadPlan(canonicalize(ctdChained.toIR()), { mode: "safe" })), planHash(ctdChained.toIR()));
  const ctdRows = db.run(ctdChained);
  assert.equal(ctdRows.length, 3, "rowNumber() guarantees strictly 1 CTD row per (contract, date) even with duplicate bondId rows");
  assert.equal(ctdRows[0]!["bond_id"], "BOND_A");
  closeTo(ctdRows[0]!["implied_repo_rate"], expectedIrr, 1e-12, "cheapestToDeliver forwards daysFromCouponToDelivery");
  assert.ok(Number.isFinite(num(ctdRows[2]!["drawdown"], "downstream qf.drawdown over CTD net_basis succeeds")));

  // 3. seasonalZScore: causal seasonal_pct = Phi(seasonal_z) = 0.5 * erfc(-z / sqrt(2))
  db.exec(`CREATE TABLE ${DB}.seas_394 (root String, yr UInt16, wk UInt8, storage Float64) ENGINE = Memory`);
  db.exec(`INSERT INTO ${DB}.seas_394 VALUES
    ('NG', 2020, 10, 1800.0),
    ('NG', 2021, 10, 1900.0),
    ('NG', 2022, 10, 2000.0),
    ('NG', 2023, 10, 1900.0),
    ('NG', 2024, 10, 2100.0)`);
  const seasTbl = tableRef(DB, "seas_394", { root: t.String, yr: t.UInt16, wk: t.UInt8, storage: t.Float64 })
    .expect(law.unique("root", "wk", "yr"), { assume: true });
  const seasPlan = seasTbl
    .pipe(seasonalZScore({ value: "storage", seasonKey: "wk", by: "root", orderBy: "yr", years: 4, minPeriods: 2, prefix: "s_" }))
    .sortBy("yr");
  assert.equal(seasPlan.checkCausal().ok, true, "seasonalZScore with seasonal_pct must remain certified causal");
  assert.equal(planHash(loadPlan(canonicalize(seasPlan.toIR()), { mode: "safe" })), planHash(seasPlan.toIR()));
  const seasRows = db.run(seasPlan);
  // yr 2020 & 2021: < 2 prior observations -> seasonal_z & seasonal_pct NULL
  assert.equal(seasRows[0]!["s_seasonal_pct"], null);
  assert.equal(seasRows[1]!["s_seasonal_pct"], null);
  // yr 2023: prior 3 obs = [1800, 1900, 2000] -> mean = 1900, std = 100 -> storage = 1900 -> z = 0 -> seasonal_pct = 0.5!
  closeTo(seasRows[3]!["s_seasonal_z"], 0.0, 1e-12, "yr 2023 seasonal_z = 0");
  closeTo(seasRows[3]!["s_seasonal_pct"], 0.5, 1e-12, "yr 2023 seasonal_pct = Phi(0) = 0.5");
  // yr 2024: prior 4 obs = [1800, 1900, 2000, 1900] -> mean = 1900, std = sqrt(20000/3) = 81.649658... -> z > 2.4 -> pct > 0.99
  const z24 = num(seasRows[4]!["s_seasonal_z"]);
  assert.ok(z24 > 2.4 && num(seasRows[4]!["s_seasonal_pct"]) > 0.99 && num(seasRows[4]!["s_seasonal_pct"]) < 1.0);
});

test("§8.2, §8.3, §13, L11 [fixture]: Decision 0131 (#396) futures.panamaAdjust emits A-NONCAUSAL, A-MODEL-ASSUMPTION, and model ledger entry even without eventTime", () => {
  const plainBars = tableRef(DB, "fut_396", {
    root: t.String,
    date: t.Date,
    contract: t.String,
    close: t.Float64,
    prev_close: t.Float64,
  }).expect(law.unique("root", "date"), { assume: true });

  const pan = plainBars.pipe(
    panamaAdjust({
      close: "close",
      contract: "contract",
      prevContractClose: "prev_close",
      by: "root",
      orderBy: "date",
    }),
  );

  const modelEntries = pan.ledger().entries.filter((e) => e.source === "model");
  assert.equal(modelEntries.length, 1);
  assert.equal(modelEntries[0]!.verdict, "assumed");
  assert.match(modelEntries[0]!.what, /futures\.panamaAdjust: backward additive roll shift uses future roll gaps \(non-causal display series\)/);

  const codes = pan.advise().map((a) => a.code);
  assert.ok(codes.includes("A-MODEL-ASSUMPTION"), `expected A-MODEL-ASSUMPTION in ${JSON.stringify(codes)}`);
  assert.ok(codes.includes("A-NONCAUSAL"), `expected A-NONCAUSAL in ${JSON.stringify(codes)}`);

  // Even without an eventTime role, checkCausal() flags the explicit non-causal display adjustment!
  const cert = pan.checkCausal();
  assert.equal(cert.ok, false);
  assert.ok(cert.violations.some((v) => v.reason.includes("panamaAdjust")));

  // Safe-mode IR round-trip preserves plan hash.
  assert.equal(planHash(loadPlan(canonicalize(pan.toIR()), { mode: "safe" })), planHash(pan.toIR()));
});

test("§5.6 [fixture]: packs/futures validates Frame arguments on all FrameFn closures (#412) and rejects non-string prefix", () => {
  const expectTypeErr = (fn: () => unknown, pattern?: RegExp): void => {
    assert.throws(fn, (err: unknown) => {
      assert.ok(err instanceof ChdfError, `expected ChdfError, got ${String(err)}`);
      assert.equal(err.code, "E-TYPE", `expected E-TYPE, got ${err.code}: ${err.message}`);
      if (pattern) assert.match(err.message, pattern);
      return true;
    });
  };

  const badFrames: unknown[] = [undefined, null, 123, "frame", {}, []];
  const frameFns: readonly ((frame: unknown) => unknown)[] = [
    continuousReturns({ close: "close", contract: "contract", orderBy: "date" }) as never,
    panamaAdjust({ close: "close", contract: "contract", prevContractClose: "prev_close", orderBy: "date" }) as never,
    cheapestToDeliver({
      contract: "contract",
      bondId: "bond_id",
      cleanPrice: "clean",
      futuresPrice: "fut",
      conversionFactor: "cf",
      daysToDelivery: "days",
      repoRate: "repo",
    }) as never,
    seasonalZScore({ value: "inventory", seasonKey: "month", orderBy: "date" }) as never,
    cotIndex({ long: "long", short: "short", openInterest: "oi", orderBy: "date" }) as never,
  ];
  for (const fn of frameFns) {
    for (const bad of badFrames) {
      expectTypeErr(() => fn(bad), /Frame/);
    }
  }

  for (const badPrefix of [123, null, true, {}]) {
    expectTypeErr(() => continuousReturns({ close: "close", contract: "contract", prefix: badPrefix as never }), /prefix/);
    expectTypeErr(() => seasonalZScore({ value: "inventory", seasonKey: "month", prefix: badPrefix as never }), /prefix/);
    expectTypeErr(() => cotIndex({ long: "long", short: "short", openInterest: "oi", prefix: badPrefix as never }), /prefix/);
  }
});

test("§5.6 [fixture]: treasuryBasis and cheapestToDeliver match published Hull and CME Treasury CTD worked examples (#459)", () => {
  // 1. Hull, Options, Futures, and Other Derivatives (Ch. 6, Cheapest-to-Deliver Bond):
  // Futures quoted at 93-08 (= 93.25). Deliverable basket clean prices & CME conversion factors:
  // Bond 1: 99.50 / 1.0382 -> invoice 96.80715 (~96.81), delivery cost 2.69285 (~2.69)
  // Bond 2: 143.50 / 1.5188 -> invoice 141.6281 (~141.63), delivery cost 1.87190 (~1.87)  [CTD]
  // Bond 3: 119.75 / 1.2615 -> invoice 117.634875 (~117.63), delivery cost 2.115125 (~2.12)
  // 2. CME 10Y Treasury Note (ZN) multi-note worked case: F = 108-08 (108.25):
  // Note A: 98.60 / 0.9069 -> grossBasis +0.428125  [CTD]
  // Note B: 100.00 / 0.9153 -> grossBasis +0.918775
  // Note C: 96.06 / 0.8732 -> grossBasis +1.536100
  db.exec(
    `CREATE TABLE ${DB}.ctd_textbook (contract String, dt Date, bond_id String, clean Float64, fut Float64, cf Float64, days UInt16, repo Float64) ENGINE = Memory`,
  );
  db.exec(`INSERT INTO ${DB}.ctd_textbook VALUES
    ('US_HULL', '2026-06-01', 'BOND_1', 99.50, 93.25, 1.0382, 30, 0.04),
    ('US_HULL', '2026-06-01', 'BOND_2', 143.50, 93.25, 1.5188, 30, 0.04),
    ('US_HULL', '2026-06-01', 'BOND_3', 119.75, 93.25, 1.2615, 30, 0.04),
    ('ZN_CME',  '2026-12-01', 'NOTE_A', 98.60, 108.25, 0.9069, 30, 0.04),
    ('ZN_CME',  '2026-12-01', 'NOTE_B', 100.00, 108.25, 0.9153, 30, 0.04),
    ('ZN_CME',  '2026-12-01', 'NOTE_C', 96.06, 108.25, 0.8732, 30, 0.04)`);

  const tbl = tableRef(DB, "ctd_textbook", {
    contract: t.String,
    dt: t.Date,
    bond_id: t.String,
    clean: t.Float64,
    fut: t.Float64,
    cf: t.Float64,
    days: t.UInt16,
    repo: t.Float64,
  });

  const basisRows = db.run(
    tbl
      .assign((r) => {
        const tb = treasuryBasis({
          cleanPrice: r.clean,
          futuresPrice: r.fut,
          conversionFactor: r.cf,
          daysToDelivery: r.days,
          repoRate: r.repo,
        });
        return {
          invoice: tb.invoicePrice,
          gross: tb.grossBasis,
          net: tb.netBasis,
        };
      })
      .sortBy("contract", "bond_id"),
  );
  const byId = Object.fromEntries(basisRows.map((r) => [String(r.bond_id), r]));

  // Pinned Hull Ch. 6 numbers (AI = 0 at invoice = F * CF)
  closeTo(byId["BOND_1"]!.invoice, 96.81215, 1e-12, "Hull Bond 1 invoice (~96.81)");
  closeTo(byId["BOND_1"]!.gross, 2.68785, 1e-12, "Hull Bond 1 cost (~2.69)");
  closeTo(byId["BOND_2"]!.invoice, 141.6281, 1e-12, "Hull Bond 2 invoice (~141.63)");
  closeTo(byId["BOND_2"]!.gross, 1.8719, 1e-12, "Hull Bond 2 cost (~1.87)");
  closeTo(byId["BOND_3"]!.invoice, 117.634875, 1e-12, "Hull Bond 3 invoice (~117.63)");
  closeTo(byId["BOND_3"]!.gross, 2.115125, 1e-12, "Hull Bond 3 cost (~2.12)");

  // Pinned CME ZN numbers
  closeTo(byId["NOTE_A"]!.gross, 0.428075, 1e-12, "CME Note A gross basis");
  closeTo(byId["NOTE_B"]!.gross, 0.918775, 1e-12, "CME Note B gross basis");
  closeTo(byId["NOTE_C"]!.gross, 1.5361, 1e-12, "CME Note C gross basis");

  const ctd = db.run(
    tbl
      .pipe(
        cheapestToDeliver({
          contract: "contract",
          date: "dt",
          bondId: "bond_id",
          cleanPrice: "clean",
          futuresPrice: "fut",
          conversionFactor: "cf",
          daysToDelivery: "days",
          repoRate: "repo",
          criterion: "min_net_basis",
        }),
      )
      .sortBy("contract"),
  );
  assert.equal(ctd.length, 2);
  assert.equal(ctd[0]!.contract, "US_HULL");
  assert.equal(ctd[0]!.bond_id, "BOND_2", "Hull Ch. 6 cheapest-to-deliver is Bond 2 (143.50 / 1.5188)");
  assert.equal(ctd[1]!.contract, "ZN_CME");
  assert.equal(ctd[1]!.bond_id, "NOTE_A", "CME ZN cheapest-to-deliver is Note A (98.60 / 0.9069)");
});

function assertFutParity(remoteTbl: Table, localTbl: Table, label: string): void {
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
        assert.ok(Math.abs(lv - rv) <= 1e-9 * Math.max(1, Math.abs(rv)), `${label} row ${r} col ${col.name}: ${lv} vs ${rv}`);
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

test("§5.6, §5.7, L9 [fixture]: futures.continuousReturns and futures.cheapestToDeliver produce identical results on toLocal() and ClickHouse", async () => {
  const conn = await connect({ url: "http://127.0.0.1:8123", transport: db.transport() });
  try {
    const bars = tableRef(DB, "active_bars", {
      root: t.String,
      date: t.Date,
      contract: t.String,
      close: t.Float64,
      prev_contract_close: t.Nullable(t.Float64),
    }).expect(law.unique("root", "date"), { assume: true });
    db.exec(`DROP TABLE IF EXISTS ${DB}.fut_loc_ctd`);
    db.exec(`CREATE TABLE ${DB}.fut_loc_ctd (contract String, dt Date, bond_id String, clean Float64, fut Float64, cf Float64, days UInt16, repo Float64) ENGINE = Memory`);
    db.exec(`INSERT INTO ${DB}.fut_loc_ctd VALUES
      ('US_HULL', '2025-05-01', 'BOND_1', 99.50, 93.25, 1.0382, 60, 0.10),
      ('US_HULL', '2025-05-01', 'BOND_2', 143.50, 93.25, 1.5188, 60, 0.10),
      ('US_HULL', '2025-05-01', 'BOND_3', 119.75, 93.25, 1.2615, 60, 0.10),
      ('ZN_CME',  '2025-05-01', 'NOTE_A', 98.60, 108.25, 0.9069, 90, 0.05),
      ('ZN_CME',  '2025-05-01', 'NOTE_B', 102.30, 108.25, 0.9365, 90, 0.05)`);
    const ctdTbl = tableRef(DB, "fut_loc_ctd", {
      contract: t.String,
      dt: t.Date,
      bond_id: t.String,
      clean: t.Float64,
      fut: t.Float64,
      cf: t.Float64,
      days: t.UInt16,
      repo: t.Float64,
    });
    const [barsData, ctdData] = await Promise.all([conn.attach(bars).collect(), conn.attach(ctdTbl).collect()]);

    const remCont = await conn
      .attach(
        bars
          .pipe(continuousReturns({ close: "close", contract: "contract", prevContractClose: "prev_contract_close", by: "root", orderBy: "date" }))
          .sortBy("root", "date"),
      )
      .collect();
    const locCont = (toLocal(barsData) as never as typeof bars)
      .pipe(continuousReturns({ close: "close", contract: "contract", prevContractClose: "prev_contract_close", by: "root", orderBy: "date" }))
      .sortBy("root", "date")
      .collect() as unknown as Table;
    assertFutParity(remCont, locCont, "futures.continuousReturns");

    const ctdSpec = {
      contract: "contract",
      date: "dt",
      bondId: "bond_id",
      cleanPrice: "clean",
      futuresPrice: "fut",
      conversionFactor: "cf",
      daysToDelivery: "days",
      repoRate: "repo",
      criterion: "min_net_basis",
    } as const;
    const remCtd = await conn.attach(ctdTbl.pipe(cheapestToDeliver(ctdSpec)).sortBy("contract")).collect();
    const locCtd = (toLocal(ctdData) as never as typeof ctdTbl)
      .pipe(cheapestToDeliver(ctdSpec))
      .sortBy("contract")
      .collect() as unknown as Table;
    assertFutParity(remCtd, locCtd, "futures.cheapestToDeliver");
  } finally {
    await conn.disconnect();
    db.exec(`DROP TABLE IF EXISTS ${DB}.fut_loc_ctd`);
  }
});

test("§5.6, L12 [fixture]: #537 futures transforms tag derived levels, basis, z-scores, and COT outputs as nonAdditive to prevent silent rollup averaging", () => {
  const barTbl = tableRef(DB, "fut_role_bars", {
    root: t.String,
    dt: t.Date,
    contract: t.String,
    close: t.Float64,
    prev_close: t.Float64,
  }).withRoles({ entityKeys: ["root"], eventTime: "dt", uniqueOrder: true });
  const cont = barTbl.pipe(
    continuousReturns({ close: "close", contract: "contract", prevContractClose: "prev_close", by: "root", orderBy: "dt" }),
  );
  assert.throws(() => cont.agg((r) => ({ bad: r.index_level.sum() })), /E-ROLE/);
  assert.throws(() => cont.agg((r) => ({ bad: r.index_level.mean() })), /E-ROLE/);
  // Per-bar return remains usable for downstream Sharpe/mean calculations
  assert.match(cont.agg((r) => ({ avg_ret: r.return.mean() })).sql().sql, /\bavg(?:OrNull)?\(/i);

  const pan = barTbl.pipe(
    panamaAdjust({ close: "close", contract: "contract", prevContractClose: "prev_close", by: "root", orderBy: "dt" }),
  );
  assert.throws(() => pan.agg((r) => ({ bad: r.panama_close.sum() })), /E-ROLE/);

  const ctd = tableRef(DB, "fut_role_ctd", {
    contract: t.String,
    dt: t.Date,
    bond_id: t.String,
    clean: t.Float64,
    fut: t.Float64,
    cf: t.Float64,
    days: t.UInt16,
    repo: t.Float64,
    dv01: t.Float64,
  }).pipe(
    cheapestToDeliver({
      contract: "contract",
      date: "dt",
      bondId: "bond_id",
      cleanPrice: "clean",
      futuresPrice: "fut",
      conversionFactor: "cf",
      daysToDelivery: "days",
      repoRate: "repo",
      bondDv01: "dv01",
    }),
  );
  assert.throws(() => ctd.agg((r) => ({ bad: r.net_basis.mean() })), /E-ROLE/);
  assert.throws(() => ctd.agg((r) => ({ bad: r.implied_repo_rate.mean() })), /E-ROLE/);
  assert.throws(() => ctd.agg((r) => ({ bad: r.futures_dv01.sum() })), /E-ROLE/);

  const sz = tableRef(DB, "fut_role_sz", { dt: t.Date, wk: t.UInt8, val: t.Float64 })
    .withRoles({ eventTime: "dt", uniqueOrder: true })
    .pipe(seasonalZScore({ value: "val", seasonKey: "wk", on: "dt", years: 3 }));
  assert.throws(() => sz.agg((r) => ({ bad: r.seasonal_z.mean() })), /E-ROLE/);
  assert.throws(() => sz.agg((r) => ({ bad: r.seasonal_std.mean() })), /E-ROLE/);

  const cot = tableRef(DB, "fut_role_cot", { dt: t.Date, l: t.Float64, s: t.Float64, oi: t.Float64 })
    .withRoles({ eventTime: "dt", uniqueOrder: true })
    .pipe(cotIndex({ long: "l", short: "s", openInterest: "oi", on: "dt", rows: 5 }));
  assert.throws(() => cot.agg((r) => ({ bad: r.cot_index.mean() })), /E-ROLE/);
  assert.throws(() => cot.agg((r) => ({ bad: r.net_position.sum() })), /E-ROLE/);
});

test("§5.6, L9, L11, L12 [fixture]: (decision 0190, #573) futures role defaults (entityKeys/eventTime/by:[]), on alias, and cheapestToDeliver qualify() parity", async () => {
  db.exec(`DROP TABLE IF EXISTS ${DB}.fut573_bars`);
  db.exec(`DROP TABLE IF EXISTS ${DB}.fut573_ctd`);
  db.exec(`CREATE TABLE ${DB}.fut573_bars (root String, dt Date, contract String, close Float64, prev_close Nullable(Float64)) ENGINE = Memory`);
  db.exec(`INSERT INTO ${DB}.fut573_bars VALUES
    ('CL', '2025-01-13', 'CLG5', 76.5, NULL), ('CL', '2025-01-14', 'CLG5', 77.8, NULL), ('CL', '2025-01-15', 'CLH5', 77.2, 78.0),
    ('ZN', '2025-01-13', 'ZNH5', 108.5, NULL), ('ZN', '2025-01-14', 'ZNH5', 108.8, NULL), ('ZN', '2025-01-15', 'ZNM5', 108.4, 109.0)`);
  db.exec(`CREATE TABLE ${DB}.fut573_ctd (contract String, dt Date, bond_id String, clean Float64, fut Float64, cf Float64, days UInt16, repo Float64) ENGINE = Memory`);
  db.exec(`INSERT INTO ${DB}.fut573_ctd VALUES
    ('TYH6', '2026-06-01', 'B1', 99.50, 93.25, 1.0382, 30, 0.04),
    ('TYH6', '2026-06-01', 'B2', 143.50, 93.25, 1.5188, 30, 0.04),
    ('TYH6', '2026-06-02', 'B1', 99.60, 93.30, 1.0382, 29, 0.04),
    ('TYH6', '2026-06-02', 'B2', 143.40, 93.30, 1.5188, 29, 0.04)`);

  try {
    const barsTbl = tableRef(DB, "fut573_bars", {
      root: t.String,
      dt: t.Date,
      contract: t.String,
      close: t.Float64,
      prev_close: t.Nullable(t.Float64),
    }).withRoles({ entityKeys: ["root"], eventTime: "dt", uniqueOrder: true });

    // 1. continuousReturns & panamaAdjust inherit entityKeys + eventTime, respect by: [], and reject on + orderBy
    const crRole = barsTbl.pipe(continuousReturns({ close: "close", contract: "contract", prevContractClose: "prev_close" })).sortBy("root", "dt");
    const crExp = barsTbl.pipe(continuousReturns({ close: "close", contract: "contract", prevContractClose: "prev_close", by: "root", on: "dt" })).sortBy("root", "dt");
    assert.deepEqual(db.run(crRole), db.run(crExp));
    assert.equal(crRole.checkCausal().ok, true);

    const panRole = barsTbl.pipe(panamaAdjust({ close: "close", contract: "contract", prevContractClose: "prev_close" })).sortBy("root", "dt");
    const panExp = barsTbl.pipe(panamaAdjust({ close: "close", contract: "contract", prevContractClose: "prev_close", by: "root", on: "dt" })).sortBy("root", "dt");
    assert.deepEqual(db.run(panRole), db.run(panExp));

    // Reject simultaneous `on` + `orderBy`
    assert.throws(
      () => barsTbl.pipe(continuousReturns({ close: "close", contract: "contract", on: "dt", orderBy: "dt" } as never)),
      (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE",
    );
    assert.throws(
      () => barsTbl.pipe(panamaAdjust({ close: "close", contract: "contract", prevContractClose: "prev_close", on: "dt", orderBy: "dt" } as never)),
      (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE",
    );

    // 2. cheapestToDeliver: `on` alias, `eventTime` role default, qualify(rowNumber), causality, and LocalFrame parity
    const ctdTbl = tableRef(DB, "fut573_ctd", {
      contract: t.String,
      dt: t.Date,
      bond_id: t.String,
      clean: t.Float64,
      fut: t.Float64,
      cf: t.Float64,
      days: t.UInt16,
      repo: t.Float64,
    }).withRoles({ eventTime: "dt" });
    const baseOpts = {
      contract: "contract",
      bondId: "bond_id",
      cleanPrice: "clean",
      futuresPrice: "fut",
      conversionFactor: "cf",
      daysToDelivery: "days",
      repoRate: "repo",
      criterion: "min_net_basis",
    } as const;
    const ctdRole = ctdTbl.pipe(cheapestToDeliver(baseOpts)).sortBy("contract", "dt");
    const ctdOn = ctdTbl.pipe(cheapestToDeliver({ ...baseOpts, on: "dt" })).sortBy("contract", "dt");
    const ctdDate = ctdTbl.pipe(cheapestToDeliver({ ...baseOpts, date: "dt" })).sortBy("contract", "dt");
    assert.equal(planHash(ctdRole.toIR()), planHash(ctdDate.toIR()));
    assert.equal(planHash(ctdOn.toIR()), planHash(ctdDate.toIR()));
    assert.equal(planHash(loadPlan(canonicalize(ctdRole.toIR()), { mode: "safe" })), planHash(ctdRole.toIR()));
    assert.equal(ctdRole.checkCausal().ok, true);
    const ctdRows = db.run(ctdRole);
    assert.equal(ctdRows.length, 2);
    assert.equal(ctdRows[0]!.bond_id, "B2");
    assert.equal(ctdRows[1]!.bond_id, "B2");

    assert.throws(
      () => ctdTbl.pipe(cheapestToDeliver({ ...baseOpts, on: "dt", date: "dt" } as never)),
      (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE",
    );

    // LocalFrame parity for panamaAdjust + cheapestToDeliver
    const conn = await connect({ url: "http://127.0.0.1:8123", transport: db.transport() });
    try {
      const [bData, cData] = await Promise.all([conn.attach(barsTbl).collect(), conn.attach(ctdTbl).collect()]);
      assertFutParity(
        await conn.attach(panExp).collect(),
        toLocal(bData).pipe(panamaAdjust({ close: "close", contract: "contract", prevContractClose: "prev_close", by: "root", on: "dt" })).sortBy("root", "dt").collect() as unknown as Table,
        "futures.panamaAdjust(on)",
      );
      assertFutParity(
        await conn.attach(ctdOn).collect(),
        toLocal(cData).pipe(cheapestToDeliver({ ...baseOpts, on: "dt" })).sortBy("contract", "dt").collect() as unknown as Table,
        "futures.cheapestToDeliver(qualify+on)",
      );
    } finally {
      await conn.disconnect();
    }
  } finally {
    db.exec(`DROP TABLE IF EXISTS ${DB}.fut573_bars`);
    db.exec(`DROP TABLE IF EXISTS ${DB}.fut573_ctd`);
  }
});

test("§5.6, L1, L10 [fixture]: dual-mode futures transforms match pipe SQL, preserve Frame/LocalFrame types, and reject invalid arguments (#628, decision 0220)", () => {
  const barFrame = tableRef(DB, "f628_bars", {
    root: t.String,
    dt: t.Date,
    contract: t.String,
    close: t.Float64,
    prev_close: t.Nullable(t.Float64),
  }).withRoles({ eventTime: "dt", entityKeys: ["root"], uniqueOrder: true });

  const ctdFrame = tableRef(DB, "f628_ctd", {
    contract: t.String,
    dt: t.Date,
    bond_id: t.String,
    clean: t.Float64,
    fut: t.Float64,
    cf: t.Float64,
    days: t.UInt16,
    repo: t.Float64,
  });

  const seasFrame = tableRef(DB, "f628_seas", {
    root: t.String,
    dt: t.Date,
    wk: t.UInt8,
    val: t.Float64,
  }).withRoles({ eventTime: "dt", entityKeys: ["root"], uniqueOrder: true });

  const cotFrame = tableRef(DB, "f628_cot", {
    market: t.String,
    dt: t.Date,
    long_pos: t.Float64,
    short_pos: t.Float64,
    oi: t.Float64,
  }).withRoles({ eventTime: "dt", entityKeys: ["market"], uniqueOrder: true });

  const crOpts = { close: "close", contract: "contract", prevContractClose: "prev_close", by: "root", on: "dt" } as const;
  const panOpts = { close: "close", contract: "contract", prevContractClose: "prev_close", by: "root", on: "dt" } as const;
  const ctdOpts = {
    contract: "contract",
    on: "dt",
    bondId: "bond_id",
    cleanPrice: "clean",
    futuresPrice: "fut",
    conversionFactor: "cf",
    daysToDelivery: "days",
    repoRate: "repo",
  } as const;
  const seasOpts = { value: "val", seasonKey: "wk", on: "dt", by: "root", years: 3, minPeriods: 2 } as const;
  const cotOpts = { long: "long_pos", short: "short_pos", openInterest: "oi", on: "dt", by: "market", rows: 3, minPeriods: 2 } as const;

  const pairs = [
    [continuousReturns(barFrame, crOpts), barFrame.pipe(continuousReturns(crOpts))],
    [panamaAdjust(barFrame, panOpts), barFrame.pipe(panamaAdjust(panOpts))],
    [cheapestToDeliver(ctdFrame, ctdOpts), ctdFrame.pipe(cheapestToDeliver(ctdOpts))],
    [seasonalZScore(seasFrame, seasOpts), seasFrame.pipe(seasonalZScore(seasOpts))],
    [cotIndex(cotFrame, cotOpts), cotFrame.pipe(cotIndex(cotOpts))],
  ] as const;

  for (const [direct, piped] of pairs) {
    assert.deepEqual(direct.sql(), piped.sql());
    assert.equal(planHash(direct.toIR()), planHash(piped.toIR()));
  }

  // LocalFrame preservation & execution parity across all 5 transforms
  const locBar = toLocal(
    fromRows(
      [
        { root: "CL", dt: "2026-01-01", contract: "CLG6", close: 70, prev_close: null },
        { root: "CL", dt: "2026-01-02", contract: "CLG6", close: 72, prev_close: null },
        { root: "CL", dt: "2026-01-03", contract: "CLH6", close: 74, prev_close: 73 },
      ],
      { columns: { root: t.String, dt: t.Date, contract: t.String, close: t.Float64, prev_close: t.Nullable(t.Float64) } },
    ),
  ).withRoles({ eventTime: "dt", entityKeys: ["root"], uniqueOrder: true });
  const locCtd = toLocal(
    fromRows(
      [
        { contract: "TYH6", dt: "2026-01-02", bond_id: "B1", clean: 99, fut: 110, cf: 0.9, days: 60, repo: 0.04 },
        { contract: "TYH6", dt: "2026-01-02", bond_id: "B2", clean: 98, fut: 110, cf: 0.895, days: 60, repo: 0.04 },
      ],
      { columns: { contract: t.String, dt: t.Date, bond_id: t.String, clean: t.Float64, fut: t.Float64, cf: t.Float64, days: t.UInt16, repo: t.Float64 } },
    ),
  );
  const locSeas = toLocal(
    fromRows(
      [
        { root: "NG", dt: "2024-01-05", wk: 1, val: 2.5 },
        { root: "NG", dt: "2025-01-05", wk: 1, val: 3.0 },
        { root: "NG", dt: "2026-01-05", wk: 1, val: 3.5 },
      ],
      { columns: { root: t.String, dt: t.Date, wk: t.UInt8, val: t.Float64 } },
    ),
  ).withRoles({ eventTime: "dt", entityKeys: ["root"], uniqueOrder: true });
  const locCot = toLocal(
    fromRows(
      [
        { market: "GC", dt: "2026-01-01", long_pos: 200, short_pos: 100, oi: 500 },
        { market: "GC", dt: "2026-01-08", long_pos: 220, short_pos: 90, oi: 520 },
        { market: "GC", dt: "2026-01-15", long_pos: 180, short_pos: 110, oi: 510 },
      ],
      { columns: { market: t.String, dt: t.Date, long_pos: t.Float64, short_pos: t.Float64, oi: t.Float64 } },
    ),
  ).withRoles({ eventTime: "dt", entityKeys: ["market"], uniqueOrder: true });

  const lCr: LocalFrame<any> = continuousReturns(locBar, crOpts);
  const lPan: LocalFrame<any> = panamaAdjust(locBar, panOpts);
  const lCtd: LocalFrame<any> = cheapestToDeliver(locCtd, ctdOpts);
  const lSeas: LocalFrame<any> = seasonalZScore(locSeas, seasOpts);
  const lCot: LocalFrame<any> = cotIndex(locCot, cotOpts);

  assert.deepEqual(lCr.collect().toObjects(), locBar.pipe(continuousReturns(crOpts)).collect().toObjects());
  assert.deepEqual(lPan.collect().toObjects(), locBar.pipe(panamaAdjust(panOpts)).collect().toObjects());
  assert.deepEqual(lCtd.collect().toObjects(), locCtd.pipe(cheapestToDeliver(ctdOpts)).collect().toObjects());
  assert.deepEqual(lSeas.collect().toObjects(), locSeas.pipe(seasonalZScore(seasOpts)).collect().toObjects());
  assert.deepEqual(lCot.collect().toObjects(), locCot.pipe(cotIndex(cotOpts)).collect().toObjects());

  // Invalid arguments reject cleanly with E-TYPE
  for (const fn of [continuousReturns, panamaAdjust, cheapestToDeliver, seasonalZScore, cotIndex] as const) {
    assert.equal(codeOf(() => (fn as (...a: unknown[]) => unknown)(barFrame)), "E-TYPE");
    assert.equal(codeOf(() => (fn as (...a: unknown[]) => unknown)(42, {})), "E-TYPE");
    assert.equal(codeOf(() => (fn as (...a: unknown[]) => unknown)(barFrame, { bogus: 1 })), "E-TYPE");
    assert.equal(codeOf(() => (fn as (...a: unknown[]) => unknown)(barFrame, {}, "extra")), "E-TYPE");
  }
});






test("L12 [fixture]: (Wave E2, #735) futures row-preserving transforms retain declared entityKeys statically and at runtime", () => {
  const barTbl = tableRef(DB, "f735_bars", {
    root: t.String,
    dt: t.Date,
    contract: t.String,
    close: t.Float64,
    prev_close: t.Nullable(t.Float64),
  }).withRoles({ entityKeys: ["root"], eventTime: "dt", uniqueOrder: true });

  const crRole = continuousReturns(barTbl, { close: "close", contract: "contract" }).select("root", "dt", "return").sortBy("root", "dt");
  const crUngrouped = continuousReturns(barTbl, { close: "close", contract: "contract", by: [] }).select("root", "dt", "return").sortBy("root", "dt");
  const panRole = panamaAdjust(barTbl, { close: "close", contract: "contract", prevContractClose: "prev_close" }).select("root", "dt", "panama_close").sortBy("root", "dt");
  assert.equal(
    planHash(continuousReturns(barTbl, { close: "close", contract: "contract" }).toIR()),
    planHash(continuousReturns(barTbl, { close: "close", contract: "contract", by: "root", on: "dt" }).toIR()),
  );
  assert.notEqual(planHash(crRole.toIR()), planHash(crUngrouped.toIR()));
  assert.ok(panRole.sql().sql.includes("panama_close"));

  const seasTbl = tableRef(DB, "f735_seas", {
    root: t.String,
    dt: t.Date,
    week: t.UInt8,
    val: t.Float64,
  }).withRoles({ entityKeys: ["root"], eventTime: "dt", uniqueOrder: true });
  const seasRole = seasonalZScore(seasTbl, { value: "val", seasonKey: "week" }).select("root", "dt", "seasonal_z").sortBy("root", "dt");
  assert.equal(
    planHash(seasonalZScore(seasTbl, { value: "val", seasonKey: "week" }).toIR()),
    planHash(seasonalZScore(seasTbl, { value: "val", seasonKey: "week", by: "root" }).toIR()),
  );
  assert.ok(seasRole.sql().sql.includes("seasonal_z"));

  const cotTbl = tableRef(DB, "f735_cot", {
    market: t.String,
    dt: t.Date,
    long_pos: t.Float64,
    short_pos: t.Float64,
    oi: t.Float64,
  }).withRoles({ entityKeys: ["market"], eventTime: "dt", uniqueOrder: true });
  const cotRole = cotIndex(cotTbl, { long: "long_pos", short: "short_pos", openInterest: "oi" })
    .select("market", "dt", "cot_index")
    .sortBy("market", "dt");
  assert.ok(cotRole.sql().sql.includes("cot_index"));
});

test("§5.6, S1, L12 [fixture]: (#791, ADR 0261) futures.cheapestToDeliver deduplicates duplicate rows, passes checkCausal(), and marks invoice_price nonAdditive", () => {
  const ctdTbl = tableRef(DB, "f791_ctd", {
    contract: t.String,
    dt: t.Date,
    bond_id: t.String,
    clean: t.Float64,
    fut: t.Float64,
    cf: t.Float64,
    days: t.UInt16,
    repo: t.Float64,
  });
  const q = cheapestToDeliver(ctdTbl, {
    contract: "contract",
    on: "dt",
    bondId: "bond_id",
    cleanPrice: "clean",
    futuresPrice: "fut",
    conversionFactor: "cf",
    daysToDelivery: "days",
    repoRate: "repo",
  });
  assert.equal(q.checkCausal().ok, true);
  const invRole = (q.roles().roles.measures ?? []).find(([col]) => col === "invoice_price")?.[1];
  assert.equal(invRole?.kind, "nonAdditive");

  const dupRows = toLocal(
    fromRows(
      [
        { contract: "TYM6", dt: "2026-03-03", bond_id: "BOND_A", clean: 99, fut: 110, cf: 0.9, days: 60, repo: 0.04 },
        { contract: "TYM6", dt: "2026-03-03", bond_id: "BOND_A", clean: 99, fut: 110, cf: 0.9, days: 60, repo: 0.04 },
        { contract: "TYM6", dt: "2026-03-03", bond_id: "BOND_B", clean: 98, fut: 110, cf: 0.895, days: 60, repo: 0.04 },
      ],
      { columns: { contract: t.String, dt: t.Date, bond_id: t.String, clean: t.Float64, fut: t.Float64, cf: t.Float64, days: t.UInt16, repo: t.Float64 } },
    ),
  );
  const out = cheapestToDeliver(dupRows, {
    contract: "contract",
    on: "dt",
    bondId: "bond_id",
    cleanPrice: "clean",
    futuresPrice: "fut",
    conversionFactor: "cf",
    daysToDelivery: "days",
    repoRate: "repo",
  })
    .collect()
    .toObjects();
  assert.equal(out.length, 1);
  assert.equal(out[0]!["bond_id"], "BOND_B");
});
