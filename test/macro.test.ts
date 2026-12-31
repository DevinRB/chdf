// Tests for `@chdf/chdf/packs/macro` (§3.2, §5.6; decision 0125).
// Runs against embedded ClickHouse by default, and against live ClickHouse servers when
// `CHDF_ENGINE_URL` is set (26.8 baseline and latest).

import assert from "node:assert/strict";
import { before, test } from "node:test";
import { Engine } from "../dogfood/engine.ts";
import {
  ChdfError,
  asc,
  canonicalize,
  connect,
  createModel,
  law,
  lit,
  loadPlan,
  planHash,
  rollup,
  t,
  tableRef,
  toLocal,
  type LocalFrame,
  type Table,
} from "../src/index.ts";
import { fromRows } from "../src/io.ts";
import {
  balanceSheetRoles,
  breakevenInflation,
  convertCurrency,
  creditFundamentals,
  debtDynamics,
  debtServiceRatio,
  fedFundsImpliedMove,
  fisherRealRate,
  forwardInflation,
  fxCarry,
  macro,
  macroQuadrant,
  macroSurprise,
  maturityWall,
  periodEndSnapshot,
  realExchangeRate,
  regimeAttribution,
  vintageAsOf,
  vintageRoles,
} from "../src/packs/macro.ts";

const DB = "macro_pack_test";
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

  // 1. Market trades & bitemporal GDP vintages (ALFRED/FRED style)
  db.exec(`CREATE TABLE ${DB}.market_panel (
    id UInt8,
    country String,
    date Date,
    spy_px Float64
  ) ENGINE = Memory`);
  db.exec(`INSERT INTO ${DB}.market_panel VALUES
    (1, 'US', '2025-01-15', 590.0),
    (2, 'US', '2025-03-15', 605.0),
    (3, 'US', '2025-05-15', 618.0),
    (4, 'EU', '2025-03-15', 520.0),
    (5, 'EU', '2025-05-15', 530.0)`);

  // On 2025-02-01, US publishes BOTH a revision to 2024-Q3 (2.8) AND initial 2024-Q4 (2.3).
  // On 2025-05-01, US publishes revised 2024-Q4 (2.5).
  // A 2025-03-15 US row MUST see 2024-Q4 = 2.3 (published 2025-02-01), NEVER 2.5 (published 2025-05-01) and NEVER 2.8 (older period_date)!
  db.exec(`CREATE TABLE ${DB}.gdp_vintages (
    country String,
    period_date Date,
    published_at Date,
    gdp_yoy Float64
  ) ENGINE = Memory`);
  db.exec(`INSERT INTO ${DB}.gdp_vintages VALUES
    ('US', '2024-09-30', '2025-02-01', 2.8),
    ('US', '2024-12-31', '2025-02-01', 2.3),
    ('US', '2024-12-31', '2025-05-01', 2.5),
    ('EU', '2024-12-31', '2025-02-15', 1.1),
    ('EU', '2024-12-31', '2025-05-01', 1.3)`);

  // 2. Sovereign quarterly balance sheets & fiscal flows
  db.exec(`CREATE TABLE ${DB}.sovereigns (
    country String,
    region String,
    ccy String,
    date Date,
    public_debt Float64,
    gdp Float64,
    primary_balance Float64,
    pb_to_gdp Float64,
    bond_yield Float64
  ) ENGINE = Memory`);
  db.exec(`INSERT INTO ${DB}.sovereigns VALUES
    ('US', 'NA', 'USD', '2024-03-31', 34000.0, 7000.0, -210.0, -3.0, 4.2),
    ('US', 'NA', 'USD', '2024-06-30', 34800.0, 7200.0, -144.0, -2.0, 4.4),
    ('CA', 'NA', 'USD', '2024-03-31',  1200.0,  500.0,   10.0,  2.0, 3.5),
    ('CA', 'NA', 'USD', '2024-06-30',  1250.0,  500.0,    5.0,  1.0, 3.6),
    ('DE', 'EU', 'EUR', '2024-03-31',  2500.0, 1000.0,   20.0,  2.0, 2.4),
    ('DE', 'EU', 'EUR', '2024-06-30',  2550.0, 1000.0,   10.0,  1.0, 2.5)`);

  // 3. Macro releases for macroSurprise
  db.exec(`CREATE TABLE ${DB}.macro_releases (
    series_id String,
    date Date,
    actual Float64,
    expected Float64
  ) ENGINE = Memory`);
  db.exec(`INSERT INTO ${DB}.macro_releases VALUES
    ('CPI', '2025-01-01', 2.1, 2.0),
    ('CPI', '2025-02-01', 2.4, 2.2),
    ('CPI', '2025-03-01', 2.0, 2.1),
    ('CPI', '2025-04-01', 2.6, 2.2),
    ('CPI', '2025-05-01', 2.5, 2.5),
    ('GDP', '2025-01-01', 10.0, 10.0),
    ('GDP', '2025-02-01', 12.0, 11.0),
    ('GDP', '2025-03-01', 14.0, 12.0),
    ('GDP', '2025-04-01', 20.0, 14.0)`);

  // 4. Growth x inflation signals for macroQuadrant
  db.exec(`CREATE TABLE ${DB}.quad_signals (
    id UInt8,
    growth Nullable(Float64),
    inflation Nullable(Float64)
  ) ENGINE = Memory`);
  db.exec(`INSERT INTO ${DB}.quad_signals VALUES
    (1,  0.5,  0.3),
    (2,  0.5, -0.3),
    (3, -0.5,  0.3),
    (4, -0.5, -0.3),
    (5,  0.0,  0.0),
    (6, NULL,  0.2),
    (7,  0.2, NULL)`);

  // 5. Return panel for regimeAttribution
  db.exec(`CREATE TABLE ${DB}.regime_returns (
    asset String,
    regime Nullable(String),
    ret Nullable(Float64)
  ) ENGINE = Memory`);
  db.exec(`INSERT INTO ${DB}.regime_returns VALUES
    ('EQ', 'goldilocks',  0.02),
    ('EQ', 'goldilocks',  0.04),
    ('EQ', 'goldilocks', -0.01),
    ('EQ', 'goldilocks',  0.03),
    ('EQ', 'stagflation', -0.03),
    ('EQ', 'stagflation', -0.01),
    ('EQ', 'stagflation',  0.01),
    ('EQ', 'deflation',    0.05),
    ('EQ', NULL,           0.10),
    ('EQ', 'goldilocks',   NULL)`);

  // 6. Debt dynamics & DSR rows
  db.exec(`CREATE TABLE ${DB}.debt_cases (
    id UInt8,
    d Float64,
    r Float64,
    g Float64,
    pb Float64,
    s Float64
  ) ENGINE = Memory`);
  db.exec(`INSERT INTO ${DB}.debt_cases VALUES
    (1, 1.0, 0.05, 0.03,  0.01, 40.0),
    (2, 1.2, 0.02, 0.05, -0.02, 20.0),
    (3, 2.0, 0.00, 0.04,  0.00, 40.0),
    (4, 2.0, 1e-12, 0.04, 0.00, 40.0),
    (5, 1.0, 0.04, -1.0,  0.00,  0.0),
    (6, -0.5, 0.04, 0.02, 0.00, 10.0)`);

  // 7. Debt maturity schedule for maturityWall
  db.exec(`CREATE TABLE ${DB}.debt_schedule (
    issuer String,
    currency String,
    maturity_year UInt16,
    principal Float64,
    coupon Float64,
    refi_rate Float64
  ) ENGINE = Memory`);
  db.exec(`INSERT INTO ${DB}.debt_schedule VALUES
    ('ACME', 'USD', 2026, 100.0, 0.03, 0.06),
    ('ACME', 'USD', 2026, 300.0, 0.05, 0.06),
    ('ACME', 'USD', 2027, 600.0, 0.04, 0.055),
    ('BETA', 'EUR', 2026, 200.0, 0.02, 0.04),
    ('BETA', 'EUR', 2027, 200.0, 0.03, 0.04)`);

  // 8. Corporate credit fundamentals
  db.exec(`CREATE TABLE ${DB}.credit_rows (
    id UInt8,
    ebitda Float64,
    interest Float64,
    total_debt Float64,
    cash Float64,
    fixed_charges Float64,
    equity Float64
  ) ENGINE = Memory`);
  db.exec(`INSERT INTO ${DB}.credit_rows VALUES
    (1, 200.0, 25.0, 600.0, 100.0, 40.0, 400.0),
    (2,   0.0, 10.0, 300.0,  50.0, 10.0, 100.0),
    (3, 100.0,  0.0, 200.0,  50.0,  0.0, -250.0)`);

  // 9. Rates, inflation, Fed Funds futures, and FX rows
  db.exec(`CREATE TABLE ${DB}.rates_fx (
    id UInt8,
    nominal Float64,
    real_y Float64,
    infl Float64,
    r5 Float64,
    r10 Float64,
    t1 Float64,
    t2 Float64,
    ff_px Float64,
    r_pre Float64,
    meet_day Float64,
    days_mo Float64,
    nom_fx Float64,
    p_for Float64,
    p_dom Float64,
    ppp_base Float64,
    r_dom Float64,
    r_for Float64,
    spot Float64,
    fwd Float64,
    tenor Float64
  ) ENGINE = Memory`);
  db.exec(`INSERT INTO ${DB}.rates_fx VALUES
    (1, 0.05, 0.025, 0.02, 0.022, 0.025, 5.0, 10.0, 95.425, 0.045, 15.0, 30.0, 1.10, 120.0, 100.0, 1.20, 0.05, 0.03, 1.10, 1.111, 0.5),
    (2, 0.04, 0.015, -1.0, 0.022, 0.025, 10.0, 5.0, 95.600, 0.045, 15.0, 30.0, 1.10, 120.0,   0.0, 1.20, 0.05, 0.03, 1.10, 1.122, 1.0),
    (3, 0.04, 0.015, 0.02, 0.020, 0.020, 5.0, 10.0, 95.500, 0.045, 15.0, 30.0, 1.10, 120.0, 100.0, 1.20, 0.04, 0.04, 1.00, 1.000, 1.0),
    (4, 0.04, 0.015, 0.02, 0.020, 0.020, 5.0, 10.0, 95.100, 0.045, 30.0, 30.0, 1.10, 120.0, 100.0, 0.00, 0.04, 0.02, 0.00, 1.050, 1.0),
    (5, 0.04, 0.015, 0.02, 0.020, 0.020, 5.0, 10.0, 95.100, 0.045, 15.0, 30.0, 1.10, 120.0, 100.0, 1.20, 0.04, 0.02, 1.10, 1.120, 0.0)`);
});

const marketPanel = tableRef(DB, "market_panel", {
  id: t.UInt8,
  country: t.String,
  date: t.Date,
  spy_px: t.Float64,
});

const gdpVintages = tableRef(DB, "gdp_vintages", {
  country: t.String,
  period_date: t.Date,
  published_at: t.Date,
  gdp_yoy: t.Float64,
});

const sovereigns = tableRef(DB, "sovereigns", {
  country: t.String,
  region: t.String,
  ccy: t.String,
  date: t.Date,
  public_debt: t.Float64,
  gdp: t.Float64,
  primary_balance: t.Float64,
  pb_to_gdp: t.Float64,
  bond_yield: t.Float64,
});

const macroReleases = tableRef(DB, "macro_releases", {
  series_id: t.String,
  date: t.Date,
  actual: t.Float64,
  expected: t.Float64,
});

const quadSignals = tableRef(DB, "quad_signals", {
  id: t.UInt8,
  growth: t.Nullable(t.Float64),
  inflation: t.Nullable(t.Float64),
});

const regimeReturns = tableRef(DB, "regime_returns", {
  asset: t.String,
  regime: t.Nullable(t.String),
  ret: t.Nullable(t.Float64),
});

const debtCases = tableRef(DB, "debt_cases", {
  id: t.UInt8,
  d: t.Float64,
  r: t.Float64,
  g: t.Float64,
  pb: t.Float64,
  s: t.Float64,
});

const debtSchedule = tableRef(DB, "debt_schedule", {
  issuer: t.String,
  currency: t.String,
  maturity_year: t.UInt16,
  principal: t.Float64,
  coupon: t.Float64,
  refi_rate: t.Float64,
});

const creditRows = tableRef(DB, "credit_rows", {
  id: t.UInt8,
  ebitda: t.Float64,
  interest: t.Float64,
  total_debt: t.Float64,
  cash: t.Float64,
  fixed_charges: t.Float64,
  equity: t.Float64,
});

const ratesFx = tableRef(DB, "rates_fx", {
  id: t.UInt8,
  nominal: t.Float64,
  real_y: t.Float64,
  infl: t.Float64,
  r5: t.Float64,
  r10: t.Float64,
  t1: t.Float64,
  t2: t.Float64,
  ff_px: t.Float64,
  r_pre: t.Float64,
  meet_day: t.Float64,
  days_mo: t.Float64,
  nom_fx: t.Float64,
  p_for: t.Float64,
  p_dom: t.Float64,
  ppp_base: t.Float64,
  r_dom: t.Float64,
  r_for: t.Float64,
  spot: t.Float64,
  fwd: t.Float64,
  tenor: t.Float64,
});

test("§4.1, S1, S17 [fixture]: vintageAsOf() prevents revision lookahead, breaks multi-period same-publication ties by latest periodDate, and passes checkCausal()", () => {
  const taggedVintages = gdpVintages.withRoles(
    vintageRoles({ entityKeys: ["country"], publishedAt: "published_at", value: "gdp_yoy" }),
  );
  const aligned = vintageAsOf(marketPanel, taggedVintages, {
    asOf: "date",
    publishedAt: "published_at",
    periodDate: "period_date",
    by: "country",
  }).sortBy("id");

  const cert = aligned.checkCausal();
  assert.equal(cert.ok, true, `expected causal certificate ok, got violations: ${JSON.stringify(cert.violations)}, opaque: ${JSON.stringify(cert.opaque)}`);
  assert.equal(cert.violations.length, 0);
  assert.equal(cert.opaque.length, 0);

  const rows = db.run(aligned);
  assert.equal(rows.length, 5);
  // Row 1: US 2025-01-15 -> before any US publication -> NULL
  assert.equal(rows[0]!["gdp_yoy"], null);
  // Row 2: US 2025-03-15 -> sees 2024-Q4 initial release published 2025-02-01 (2.3), NOT 2024-Q3 (2.8) and NOT revised 2.5 published 2025-05-01!
  assert.equal(rows[1]!["period_date"], "2024-12-31");
  assert.equal(rows[1]!["published_at"], "2025-02-01");
  closeTo(rows[1]!["gdp_yoy"], 2.3, 1e-12, "US March sees initial Feb 1 release");
  // Row 3: US 2025-05-15 -> sees revised 2024-Q4 published 2025-05-01 (2.5)
  assert.equal(rows[2]!["published_at"], "2025-05-01");
  closeTo(rows[2]!["gdp_yoy"], 2.5, 1e-12, "US May sees revised May 1 release");
  // Row 4 & 5: EU partition isolation
  closeTo(rows[3]!["gdp_yoy"], 1.1, 1e-12, "EU March sees Feb 15 release");
  closeTo(rows[4]!["gdp_yoy"], 1.3, 1e-12, "EU May sees May 1 release");

  // Contrast: joining a vintageRoles()-annotated table on period_date instead of published_at MUST fail checkCausal()!
  const leaky = marketPanel
    .withRoles({ eventTime: "date" })
    .asofJoin(taggedVintages, { on: "country", time: ["date", "period_date"], direction: "backward", tieBreak: "published_at" });
  assert.equal(leaky.checkCausal().ok, false, "joining on period_date instead of knownAt=published_at must fail checkCausal()");
});

test("§4.1, L12 [fixture]: vintageRoles() and balanceSheetRoles() enforce snapshot, ratio, nonAdditive, and currencyColumn safety under createModel() / rollup()", () => {
  // vintageRoles marks value column nonAdditive -> rollup refuses summing vintages
  const vFrame = gdpVintages.withRoles(vintageRoles({ entityKeys: ["country"], value: "gdp_yoy" }));
  assert.equal(codeOf(() => rollup(vFrame, { by: "country", columns: ["gdp_yoy"] })), "E-ROLE");

  // balanceSheetRoles tags public_debt as snapshot, gdp/primary_balance as additive, pb_to_gdp as ratio, bond_yield as nonAdditive, ccy as currencyColumn
  const bsFrame = sovereigns.withRoles(
    balanceSheetRoles({
      entityKeys: ["country"],
      eventTime: "date",
      stocks: ["public_debt"],
      flows: ["gdp", "primary_balance"],
      ratios: [{ column: "pb_to_gdp", numerator: "primary_balance", denominator: "gdp", scale: 100 }],
      nonAdditive: ["bond_yield"],
      currencyColumn: "ccy",
    }),
  );

  // 1. Snapshot stock cannot be summed across quarters (E-ROLE)
  assert.equal(
    codeOf(() => bsFrame.groupBy("country").agg((r) => ({ bad_sum: r.public_debt.sum() })).sql()),
    "E-ROLE",
    "snapshot debt stock must reject sum()",
  );
  // 2. Snapshot cannot collapse across entities (grouping by region drops country entityKey -> E-ROLE)
  assert.equal(codeOf(() => rollup(bsFrame, { by: ["region", "ccy"], columns: ["public_debt"] })), "E-ROLE");
  // 3. Non-additive bond_yield cannot be rolled up automatically (E-ROLE)
  assert.equal(codeOf(() => rollup(bsFrame, { by: ["country", "ccy"], columns: ["bond_yield"] })), "E-ROLE");
  // 4. L12 currencyColumn protection: rolling up flows without grouping or pinning ccy fails with E-ROLE
  assert.equal(codeOf(() => rollup(bsFrame, { by: ["region"], columns: ["gdp"] })), "E-ROLE");

  // 5. Safe rollups via createModel:
  const model = createModel({ [DB]: { sovereigns: bsFrame } });
  // Closing debt stock per (country, ccy) uses last() across quarters:
  const closingDebt = db.run(
    model.db[DB].sovereigns.rollup({ by: ["country", "ccy"], columns: ["public_debt"] }).sortBy("country"),
  );
  assert.equal(closingDebt.length, 3);
  closeTo(closingDebt[0]!["public_debt"], 1250.0, 1e-9, "CA closing debt");
  closeTo(closingDebt[1]!["public_debt"], 2550.0, 1e-9, "DE closing debt");
  closeTo(closingDebt[2]!["public_debt"], 34800.0, 1e-9, "US closing debt");

  // Ratio pb_to_gdp recomputes sum(primary_balance) / sum(gdp) * 100 cleanly per currency!
  // USD: primary_balance = -210 - 144 + 10 + 5 = -339; gdp = 7000 + 7200 + 500 + 500 = 15200 -> -339 / 15200 * 100 = -2.2302631578947367%
  // EUR: primary_balance = 20 + 10 = 30; gdp = 2000 -> 1.5%
  const fiscalByCcy = db.run(
    model.db[DB].sovereigns.rollup({ by: ["ccy"], columns: ["gdp", "primary_balance", "pb_to_gdp"] }).sortBy("ccy"),
  );
  assert.equal(fiscalByCcy.length, 2);
  closeTo(fiscalByCcy[0]!["gdp"], 2000.0, 1e-9, "EUR gdp");
  closeTo(fiscalByCcy[0]!["primary_balance"], 30.0, 1e-9, "EUR primary_balance");
  closeTo(fiscalByCcy[0]!["pb_to_gdp"], 1.5, 1e-9, "EUR pb_to_gdp weighted ratio");
  closeTo(fiscalByCcy[1]!["gdp"], 15200.0, 1e-9, "USD gdp");
  closeTo(fiscalByCcy[1]!["primary_balance"], -339.0, 1e-9, "USD primary_balance");
  closeTo(fiscalByCcy[1]!["pb_to_gdp"], (-339 / 15200) * 100, 1e-9, "USD pb_to_gdp weighted ratio");

  // Pinned currency in where allows rolling up without ccy in by
  const usdOnly = db.run(rollup(bsFrame, { where: { ccy: "USD" }, columns: ["gdp", "pb_to_gdp"] }));
  closeTo(usdOnly[0]!["gdp"], 15200.0, 1e-9, "USD pinned gdp");
  closeTo(usdOnly[0]!["pb_to_gdp"], (-339 / 15200) * 100, 1e-9, "USD pinned pb_to_gdp");
});

test("§4.2, S1, S17 [fixture]: macroSurprise() computes consensus and trailing-mean surprises + z-scores and passes checkCausal()", () => {
  // 1. Explicit expected column (CPI surprises: [0.1, 0.2, -0.1, 0.4, 0.0])
  const cpiWithExp = macroReleases
    .filter((r) => r.series_id.eq("CPI"))
    .withRoles({ eventTime: "date", entityKeys: ["series_id"], uniqueOrder: true })
    .pipe(macroSurprise({ actual: "actual", expected: "expected", by: "series_id", on: "date", rows: 3, minPeriods: 3, prefix: "cpi_" }))
    .sortBy("date");

  const cert1 = cpiWithExp.checkCausal();
  assert.equal(cert1.ok, true, `macroSurprise (expected) must be causal: ${JSON.stringify(cert1.violations)}`);
  assert.equal(cert1.opaque.length, 0);

  const rows1 = db.run(cpiWithExp);
  assert.equal(rows1.length, 5);
  closeTo(rows1[0]!["cpi_surprise"], 0.1, 1e-9);
  assert.equal(rows1[0]!["cpi_surprise_z"], null, "fewer than minPeriods=3");
  assert.equal(rows1[1]!["cpi_surprise_z"], null, "fewer than minPeriods=3");
  // Bar 2 (2025-03-01): window of surprises = [0.1, 0.2, -0.1], mean = 0.2/3, sample std = sqrt(((0.1-m)^2+(0.2-m)^2+(-0.1-m)^2)/2)
  const w2 = [0.1, 0.2, -0.1];
  const m2 = (w2[0]! + w2[1]! + w2[2]!) / 3;
  const s2 = Math.sqrt(w2.reduce((a, v) => a + (v - m2) ** 2, 0) / 2);
  closeTo(rows1[2]!["cpi_surprise"], -0.1, 1e-9);
  closeTo(rows1[2]!["cpi_surprise_z"], (-0.1 - m2) / s2, 1e-9, "CPI bar 2 z-score");
  // Bar 3 (2025-04-01): window = [0.2, -0.1, 0.4]
  const w3 = [0.2, -0.1, 0.4];
  const m3 = (w3[0]! + w3[1]! + w3[2]!) / 3;
  const s3 = Math.sqrt(w3.reduce((a, v) => a + (v - m3) ** 2, 0) / 2);
  closeTo(rows1[3]!["cpi_surprise"], 0.4, 1e-9);
  closeTo(rows1[3]!["cpi_surprise_z"], (0.4 - m3) / s3, 1e-9, "CPI bar 3 z-score");

  // 2. Omitted expected column -> causal trailing mean of strictly preceding `rows` bars (GDP: [10, 12, 14, 20], rows=2, minPeriods=2)
  const gdpTrailing = macroReleases
    .filter((r) => r.series_id.eq("GDP"))
    .withRoles({ eventTime: "date", entityKeys: ["series_id"], uniqueOrder: true })
    .pipe(macroSurprise({ actual: "actual", by: "series_id", orderBy: [asc("date")], rows: 2, minPeriods: 2 }))
    .sortBy("date");

  const cert2 = gdpTrailing.checkCausal();
  assert.equal(cert2.ok, true, `macroSurprise (trailing mean) must be causal: ${JSON.stringify(cert2.violations)}`);
  assert.equal(cert2.opaque.length, 0);

  const rows2 = db.run(gdpTrailing);
  assert.equal(rows2.length, 4);
  // Bar 0 (10): no prior bar -> surprise NULL
  assert.equal(rows2[0]!["surprise"], null);
  assert.equal(rows2[0]!["surprise_z"], null);
  // Bar 1 (12): trailing mean of [10] = 10 -> surprise = 2; only 1 surprise -> z NULL
  closeTo(rows2[1]!["surprise"], 2.0, 1e-9, "GDP bar 1 trailing surprise");
  assert.equal(rows2[1]!["surprise_z"], null);
  // Bar 2 (14): trailing mean of [10, 12] = 11 -> surprise = 3; window of surprises = [2, 3], mean = 2.5, sample std = sqrt(0.5), z = +1/sqrt(2)
  closeTo(rows2[2]!["surprise"], 3.0, 1e-9, "GDP bar 2 trailing surprise");
  closeTo(rows2[2]!["surprise_z"], (3 - 2.5) / Math.SQRT1_2, 1e-9, "GDP bar 2 z-score");
  // Bar 3 (20): trailing mean of [12, 14] = 13 -> surprise = 7; window of surprises = [3, 7], mean = 5, sample std = sqrt(8), z = +1/sqrt(2)
  closeTo(rows2[3]!["surprise"], 7.0, 1e-9, "GDP bar 3 trailing surprise");
  closeTo(rows2[3]!["surprise_z"], (7 - 5) / Math.sqrt(8), 1e-9, "GDP bar 3 z-score");
});

test("§4.2 [fixture]: macroQuadrant() and regimeAttribution() classify all 4 regimes with NULL handling and exact performance attribution", () => {
  const quads = db.run(
    quadSignals
      .assign((r) => ({
        q_default: macroQuadrant({ growth: r.growth, inflation: r.inflation }),
        q_shifted: macroQuadrant({ growth: r.growth, inflation: r.inflation, growthThreshold: 0.25, inflationThreshold: 0.25 }),
      }))
      .sortBy("id"),
  );
  assert.equal(quads[0]!["q_default"], "reflation");
  assert.equal(quads[1]!["q_default"], "goldilocks");
  assert.equal(quads[2]!["q_default"], "stagflation");
  assert.equal(quads[3]!["q_default"], "deflation");
  assert.equal(quads[4]!["q_default"], "reflation", "exact threshold 0,0 maps to reflation");
  assert.equal(quads[5]!["q_default"], null, "NULL growth maps to NULL");
  assert.equal(quads[6]!["q_default"], null, "NULL inflation maps to NULL");
  assert.equal(quads[4]!["q_shifted"], "deflation", "0 < 0.25 for both thresholds -> deflation");

  const attr = db.run(
    regimeReturns
      .pipe(regimeAttribution({ regime: "regime", returns: "ret", by: "asset", annualize: 12, riskFree: 0.005 }))
      .sortBy("regime"),
  );
  // NULL regime row and NULL return row dropped by default -> 3 regimes: deflation (1 obs), goldilocks (4 obs), stagflation (3 obs)
  assert.equal(attr.length, 3);
  const byRegime = Object.fromEntries(attr.map((row) => [row["regime"]!, row]));

  // goldilocks: [0.02, 0.04, -0.01, 0.03] -> mean = 0.02, sample std = sqrt((0 + 0.0004 + 0.0009 + 0.0001)/3) = sqrt(0.0014/3), hit_rate = 0.75
  const gMean = 0.02;
  const gStd = Math.sqrt(0.0014 / 3);
  assert.equal(byRegime["goldilocks"]!["obs"], "4");
  closeTo(byRegime["goldilocks"]!["ann_return"], gMean * 12, 1e-9, "goldilocks ann_return");
  closeTo(byRegime["goldilocks"]!["ann_vol"], gStd * Math.sqrt(12), 1e-9, "goldilocks ann_vol");
  closeTo(byRegime["goldilocks"]!["sharpe"], ((gMean - 0.005) / gStd) * Math.sqrt(12), 1e-9, "goldilocks sharpe");
  closeTo(byRegime["goldilocks"]!["hit_rate"], 0.75, 1e-9, "goldilocks hit_rate");

  // stagflation: [-0.03, -0.01, 0.01] -> mean = -0.01, sample std = 0.02, hit_rate = 1/3
  assert.equal(byRegime["stagflation"]!["obs"], "3");
  closeTo(byRegime["stagflation"]!["ann_return"], -0.12, 1e-9, "stagflation ann_return");
  closeTo(byRegime["stagflation"]!["ann_vol"], 0.02 * Math.sqrt(12), 1e-9, "stagflation ann_vol");
  closeTo(byRegime["stagflation"]!["sharpe"], ((-0.01 - 0.005) / 0.02) * Math.sqrt(12), 1e-9, "stagflation sharpe");
  closeTo(byRegime["stagflation"]!["hit_rate"], 1 / 3, 1e-9, "stagflation hit_rate");

  // deflation: 1 obs -> sample std is NULL -> sharpe is NULL (no Inf/NaN), hit_rate = 1.0
  assert.equal(byRegime["deflation"]!["obs"], "1");
  closeTo(byRegime["deflation"]!["ann_return"], 0.6, 1e-9, "deflation ann_return");
  assert.equal(byRegime["deflation"]!["sharpe"], null, "1-obs regime must return NULL sharpe");
  closeTo(byRegime["deflation"]!["hit_rate"], 1.0, 1e-9, "deflation hit_rate");
});

test("§4.3 [fixture]: debtDynamics(), debtServiceRatio(), maturityWall(), and creditFundamentals() match closed-form math and NULL guards", () => {
  // 1. debtDynamics & debtServiceRatio
  const debtRes = db.run(
    debtCases
      .assign((r) => {
        const dd = debtDynamics({ debtToGdp: r.d, nominalRate: r.r, nominalGrowth: r.g, primaryBalance: r.pb });
        const ddNoPb = debtDynamics({ debtToGdp: r.d, nominalRate: r.r, nominalGrowth: r.g });
        return {
          gr_spread: dd.growthRateSpread,
          snowball: dd.snowball,
          pb_star: dd.stabilizingPrimaryBalance,
          delta_d: dd.projectedDebtChange,
          delta_d_nopb: ddNoPb.projectedDebtChange,
          dsr: debtServiceRatio({ debtToIncome: r.d, rate: r.r, maturityPeriods: r.s }),
        };
      })
      .sortBy("id"),
  );

  // Row 1: d=1.0, r=0.05, g=0.03, pb=0.01, s=40
  const sb1 = ((0.05 - 0.03) / 1.03) * 1.0;
  closeTo(debtRes[0]!["gr_spread"], -0.02, 1e-12);
  closeTo(debtRes[0]!["snowball"], sb1, 1e-12);
  closeTo(debtRes[0]!["pb_star"], sb1, 1e-12);
  closeTo(debtRes[0]!["delta_d"], sb1 - 0.01, 1e-12);
  closeTo(debtRes[0]!["delta_d_nopb"], sb1, 1e-12);
  closeTo(debtRes[0]!["dsr"], (0.05 / (1 - 1.05 ** -40)) * 1.0, 1e-12, "DSR positive rate");

  // Row 2: d=1.2, r=0.02, g=0.05, pb=-0.02, s=20 (favorable g > r)
  const sb2 = ((0.02 - 0.05) / 1.05) * 1.2;
  closeTo(debtRes[1]!["gr_spread"], 0.03, 1e-12);
  closeTo(debtRes[1]!["snowball"], sb2, 1e-12);
  closeTo(debtRes[1]!["delta_d"], sb2 - -0.02, 1e-12);
  closeTo(debtRes[1]!["dsr"], (0.02 / (1 - 1.02 ** -20)) * 1.2, 1e-12);

  // Row 3: r=0.0 -> exact zero-rate limit dti / s = 2.0 / 40 = 0.05
  closeTo(debtRes[2]!["dsr"], 0.05, 1e-12, "DSR zero-rate limit");
  // Row 4: r=1e-12 -> smooth near-zero limit = 0.05
  closeTo(debtRes[3]!["dsr"], 0.05, 1e-9, "DSR near-zero continuity");
  // Row 5: g=-1.0 (1+g=0) -> snowball/delta_d NULL; s=0 -> DSR NULL
  assert.equal(debtRes[4]!["snowball"], null);
  assert.equal(debtRes[4]!["delta_d"], null);
  assert.equal(debtRes[4]!["dsr"], null);
  // Row 6: dti = -0.5 < 0 -> DSR NULL
  assert.equal(debtRes[5]!["dsr"], null);

  // 2. maturityWall with `by` + constant refiRate AND without `by` + column refiRate (single-scan: zero A-CTE-RESCAN!)
  const wallByIssuerPlan = debtSchedule
    .pipe(maturityWall({ bucket: "maturity_year", principal: "principal", coupon: "coupon", by: ["issuer", "currency"], refiRate: 0.06 }))
    .sortBy("issuer", "maturity_year");
  assert.equal(
    wallByIssuerPlan.advise().some((a) => a.code === "A-CTE-RESCAN"),
    false,
    "macro.maturityWall(by) must use single-scan over() with zero A-CTE-RESCAN",
  );
  const wallByIssuer = db.run(wallByIssuerPlan);
  assert.equal(wallByIssuer.length, 4);
  // ACME 2026: principal = 400 (share 0.4), wac = (100*0.03 + 300*0.05)/400 = 0.045, shock = 400*(0.06-0.045) = 6.0
  assert.equal(wallByIssuer[0]!["issuer"], "ACME");
  assert.equal(wallByIssuer[0]!["maturity_year"], "2026");
  closeTo(wallByIssuer[0]!["maturing_principal"], 400.0, 1e-9);
  closeTo(wallByIssuer[0]!["share_of_total"], 0.4, 1e-9);
  closeTo(wallByIssuer[0]!["weighted_avg_coupon"], 0.045, 1e-9);
  closeTo(wallByIssuer[0]!["rate_reset_shock"], 6.0, 1e-9);
  // ACME 2027: principal = 600 (share 0.6), wac = 0.04, shock = 600*(0.06-0.04) = 12.0
  closeTo(wallByIssuer[1]!["maturing_principal"], 600.0, 1e-9);
  closeTo(wallByIssuer[1]!["share_of_total"], 0.6, 1e-9);
  closeTo(wallByIssuer[1]!["weighted_avg_coupon"], 0.04, 1e-9);
  closeTo(wallByIssuer[1]!["rate_reset_shock"], 12.0, 1e-9);
  // BETA 2026 & 2027: 200 each -> share 0.5 each
  closeTo(wallByIssuer[2]!["share_of_total"], 0.5, 1e-9);
  closeTo(wallByIssuer[3]!["share_of_total"], 0.5, 1e-9);

  // Global maturity wall (no `by`) with column `refi_rate`
  const wallGlobalPlan = debtSchedule
    .pipe(maturityWall({ bucket: "maturity_year", principal: "principal", coupon: "coupon", refiRate: "refi_rate" }))
    .sortBy("maturity_year");
  assert.equal(
    wallGlobalPlan.advise().some((a) => a.code === "A-CTE-RESCAN"),
    false,
    "macro.maturityWall(global) must use single-scan over() with zero A-CTE-RESCAN",
  );
  const wallGlobal = db.run(wallGlobalPlan);
  assert.equal(wallGlobal.length, 2);
  // 2026 total = 600 / 1400, 2027 total = 800 / 1400
  closeTo(wallGlobal[0]!["maturing_principal"], 600.0, 1e-9);
  closeTo(wallGlobal[0]!["share_of_total"], 600 / 1400, 1e-9);
  // 2026 wac = (3 + 15 + 4)/600 = 22/600; refi weighted = (24 + 8)/600 = 32/600 -> shock = 600*(32-22)/600 = 10.0
  closeTo(wallGlobal[0]!["weighted_avg_coupon"], 22 / 600, 1e-9);
  closeTo(wallGlobal[0]!["rate_reset_shock"], 10.0, 1e-9);
  closeTo(wallGlobal[1]!["share_of_total"], 800 / 1400, 1e-9);

  // 3. creditFundamentals
  const cfRes = db.run(
    creditRows
      .assign((r) => ({
        ...creditFundamentals({
          ebitda: r.ebitda,
          interestExpense: r.interest,
          totalDebt: r.total_debt,
          cash: r.cash,
          fixedCharges: r.fixed_charges,
          equity: r.equity,
        }),
        no_eq_dtc: creditFundamentals({
          ebitda: r.ebitda,
          interestExpense: r.interest,
          totalDebt: r.total_debt,
        }).debtToCapital,
      }))
      .sortBy("id"),
  );
  // Row 1: ebitda=200, int=25, debt=600, cash=100, fc=40, eq=400
  closeTo(cfRes[0]!["interestCoverage"], 8.0, 1e-12);
  closeTo(cfRes[0]!["grossLeverage"], 3.0, 1e-12);
  closeTo(cfRes[0]!["netLeverage"], 2.5, 1e-12);
  closeTo(cfRes[0]!["fixedChargeCoverage"], 5.0, 1e-12);
  closeTo(cfRes[0]!["debtToCapital"], 0.6, 1e-12);
  assert.equal(cfRes[0]!["no_eq_dtc"], null, "omitted equity yields NULL debtToCapital");
  // Row 2: ebitda=0 -> gross/net leverage NULL, interestCoverage = 0
  closeTo(cfRes[1]!["interestCoverage"], 0.0, 1e-12);
  assert.equal(cfRes[1]!["grossLeverage"], null);
  assert.equal(cfRes[1]!["netLeverage"], null);
  // Row 3: interest=0, fixed=0, debt+equity=-50 <= 0 -> interestCoverage, fixedChargeCoverage, debtToCapital all NULL
  assert.equal(cfRes[2]!["interestCoverage"], null);
  assert.equal(cfRes[2]!["fixedChargeCoverage"], null);
  assert.equal(cfRes[2]!["debtToCapital"], null);
  closeTo(cfRes[2]!["grossLeverage"], 2.0, 1e-12);
  closeTo(cfRes[2]!["netLeverage"], 1.5, 1e-12);
});

test("§4.4 [fixture]: fisherRealRate(), breakevenInflation(), forwardInflation(), fedFundsImpliedMove(), realExchangeRate(), and fxCarry() match exact formulas", () => {
  const res = db.run(
    ratesFx
      .assign((r) => {
        const ff = fedFundsImpliedMove({
          futuresPrice: r.ff_px,
          preMeetingRate: r.r_pre,
          meetingDay: r.meet_day,
          daysInMonth: r.days_mo,
        });
        const rfx = realExchangeRate({
          nominalFx: r.nom_fx,
          foreignPrice: r.p_for,
          domesticPrice: r.p_dom,
          pppBaseline: r.ppp_base,
        });
        const carry = fxCarry({
          domesticRate: r.r_dom,
          foreignRate: r.r_for,
          spot: r.spot,
          forward: r.fwd,
          time: r.tenor,
        });
        return {
          fisher_exact: fisherRealRate({ nominal: r.nominal, inflation: r.infl }),
          fisher_lin: fisherRealRate({ nominal: r.nominal, inflation: r.infl, exact: false }),
          bei_lin: breakevenInflation({ nominalYield: r.nominal, realYield: r.real_y }),
          bei_exact: breakevenInflation({ nominalYield: r.nominal, realYield: r.real_y, exact: true }),
          fwd_lin: forwardInflation({ nearRate: r.r5, nearTime: r.t1, farRate: r.r10, farTime: r.t2 }),
          fwd_comp: forwardInflation({ nearRate: r.r5, nearTime: r.t1, farRate: r.r10, farTime: r.t2, compounding: "compound" }),
          ff_avg: ff.impliedAvgRate,
          ff_post: ff.postMeetingRate,
          ff_bps: ff.expectedMoveBps,
          ff_hike: ff.impliedHikeProb,
          ff_cut: ff.impliedCutProb,
          real_fx: rfx.realFx,
          ppp_dev: rfx.pppDeviation!,
          rate_carry: carry.rateDiffCarry,
          fwd_carry: carry.forwardImpliedCarry!,
        };
      })
      .sortBy("id"),
  );

  // Row 1: exact happy path + FedWatch 60% hike case
  closeTo(res[0]!["fisher_exact"], 1.05 / 1.02 - 1, 1e-12);
  closeTo(res[0]!["fisher_lin"], 0.03, 1e-12);
  closeTo(res[0]!["bei_lin"], 0.025, 1e-12);
  closeTo(res[0]!["bei_exact"], 1.05 / 1.025 - 1, 1e-12);
  closeTo(res[0]!["fwd_lin"], 0.028, 1e-12, "5y5y linear forward inflation");
  closeTo(res[0]!["fwd_comp"], (1.025 ** 10 / 1.022 ** 5) ** (1 / 5) - 1, 1e-12, "5y5y compound forward inflation");
  closeTo(res[0]!["ff_avg"], 0.04575, 1e-12);
  closeTo(res[0]!["ff_post"], 0.0465, 1e-12);
  closeTo(res[0]!["ff_bps"], 15.0, 1e-9);
  closeTo(res[0]!["ff_hike"], 0.6, 1e-9);
  closeTo(res[0]!["ff_cut"], 0.0, 1e-9);
  closeTo(res[0]!["real_fx"], 1.1 * (120 / 100), 1e-12);
  closeTo(res[0]!["ppp_dev"], 1.32 / 1.2 - 1, 1e-12);
  closeTo(res[0]!["rate_carry"], 0.02, 1e-12);
  closeTo(res[0]!["fwd_carry"], (1.111 / 1.1 - 1) / 0.5, 1e-12);

  // Row 2: infl = -1.0 -> fisher_exact NULL; t2 < t1 -> fwd NULL; FedWatch 80% cut case (95.60); p_dom = 0 -> real_fx NULL
  assert.equal(res[1]!["fisher_exact"], null);
  assert.equal(res[1]!["fwd_lin"], null);
  assert.equal(res[1]!["fwd_comp"], null);
  closeTo(res[1]!["ff_avg"], 0.044, 1e-12);
  closeTo(res[1]!["ff_post"], 0.043, 1e-12);
  closeTo(res[1]!["ff_bps"], -20.0, 1e-9);
  closeTo(res[1]!["ff_hike"], 0.0, 1e-9);
  closeTo(res[1]!["ff_cut"], 0.8, 1e-9);
  assert.equal(res[1]!["real_fx"], null);
  assert.equal(res[1]!["ppp_dev"], null);

  // Row 3: FedWatch hold case (95.50 -> 0 bps, 0% hike, 0% cut)
  closeTo(res[2]!["ff_post"], 0.045, 1e-12);
  closeTo(res[2]!["ff_bps"], 0.0, 1e-9);
  closeTo(res[2]!["ff_hike"], 0.0, 1e-9);
  closeTo(res[2]!["ff_cut"], 0.0, 1e-9);

  // Row 4: meetingDay == daysInMonth -> FedWatch NULL; ppp_base = 0 -> ppp_dev NULL; spot = 0 -> fwd_carry NULL
  assert.equal(res[3]!["ff_avg"], null);
  assert.equal(res[3]!["ff_post"], null);
  assert.equal(res[3]!["ff_bps"], null);
  assert.equal(res[3]!["ff_hike"], null);
  assert.equal(res[3]!["ff_cut"], null);
  assert.equal(res[3]!["ppp_dev"], null);
  assert.equal(res[3]!["fwd_carry"], null);

  // Row 5: large implied hike (+80 bps -> clamped at 1.0, cut 0.0); tenor = 0 -> fwd_carry NULL
  closeTo(res[4]!["ff_bps"], 80.0, 1e-9);
  closeTo(res[4]!["ff_hike"], 1.0, 1e-9, "hike probability clamped to 1");
  closeTo(res[4]!["ff_cut"], 0.0, 1e-9);
  assert.equal(res[4]!["fwd_carry"], null);
});

test("L1, L10, L11 [fixture]: packs/macro expands strictly to pure core IR with zero opaque calls and round-trips through canonicalize + loadPlan(safe)", async () => {
  // L1: Frame is not thenable; namespace is frozen and mirrors every named export
  assert.equal(Object.isFrozen(macro), true);
  assert.equal(macro.vintageAsOf, vintageAsOf);
  assert.equal(macro.vintageRoles, vintageRoles);
  assert.equal(macro.balanceSheetRoles, balanceSheetRoles);
  assert.equal(macro.macroSurprise, macroSurprise);
  assert.equal(macro.macroQuadrant, macroQuadrant);
  assert.equal(macro.regimeAttribution, regimeAttribution);
  assert.equal(macro.debtDynamics, debtDynamics);
  assert.equal(macro.debtServiceRatio, debtServiceRatio);
  assert.equal(macro.maturityWall, maturityWall);
  assert.equal(macro.creditFundamentals, creditFundamentals);
  assert.equal(macro.fisherRealRate, fisherRealRate);
  assert.equal(macro.breakevenInflation, breakevenInflation);
  assert.equal(macro.forwardInflation, forwardInflation);
  assert.equal(macro.fedFundsImpliedMove, fedFundsImpliedMove);
  assert.equal(macro.realExchangeRate, realExchangeRate);
  assert.equal(macro.fxCarry, fxCarry);

  const plans = [
    vintageAsOf(marketPanel, gdpVintages, { by: "country" }),
    macroReleases
      .expect(law.unique("series_id", "date"), { assume: true })
      .pipe(macroSurprise({ actual: "actual", by: "series_id", on: "date", rows: 3 }))
      .assign((r) => ({
        q: macroQuadrant({ growth: r["actual"]!, inflation: r["expected"]! }),
      })),
    regimeReturns.pipe(regimeAttribution({ regime: "regime", returns: "ret", by: "asset" })),
    debtSchedule.pipe(maturityWall({ bucket: "maturity_year", principal: "principal", coupon: "coupon", by: "issuer", refiRate: 0.06 })),
    debtCases.assign((r) => ({
      ...debtDynamics({ debtToGdp: r.d, nominalRate: r.r, nominalGrowth: r.g, primaryBalance: r.pb }),
      dsr: debtServiceRatio({ debtToIncome: r.d, rate: r.r, maturityPeriods: r.s }),
    })),
    creditRows.assign((r) => ({ ...creditFundamentals({ ebitda: r.ebitda, interestExpense: r.interest, totalDebt: r.total_debt, equity: r.equity }) })),
    ratesFx.assign((r) => ({
      fr: fisherRealRate({ nominal: r.nominal, inflation: r.infl }),
      bei: breakevenInflation({ nominalYield: r.nominal, realYield: r.real_y, exact: true }),
      fwd: forwardInflation({ nearRate: r.r5, nearTime: r.t1, farRate: r.r10, farTime: r.t2, compounding: "compound" }),
      ...fedFundsImpliedMove({ futuresPrice: r.ff_px, preMeetingRate: r.r_pre, meetingDay: r.meet_day, daysInMonth: r.days_mo }),
      ...realExchangeRate({ nominalFx: r.nom_fx, foreignPrice: r.p_for, domesticPrice: r.p_dom }),
      ...fxCarry({ domesticRate: r.r_dom, foreignRate: r.r_for }),
    })),
  ];

  assert.equal(await plans[0], plans[0], "L1: Frame resolves to itself without executing");

  for (const frame of plans) {
    const ir = frame.toIR();
    const json = canonicalize(ir);
    // Zero `allowFunctions` required in safe mode -> proves 100% pure core IR with zero fn.* escape hatches!
    const reloaded = loadPlan(json, { mode: "safe" });
    assert.equal(planHash(reloaded), planHash(ir), "canonicalize + loadPlan(safe) preserves planHash");
  }
});

test("L12, L5, S13 [fixture]: maturityWall & regimeAttribution enforce E-ROLE through casts, preserve Decimal exactness, and macro pack validates missing/non-numeric columns (#389)", () => {
  db.exec(`CREATE TABLE ${DB}.debt_decimal (
    as_of_date Date,
    issuer String,
    currency String,
    maturity_year UInt16,
    principal Decimal(18, 2),
    coupon Float64
  ) ENGINE = Memory`);
  // Values > 2^53 / 100 so Float64 would lose cent precision, while Decimal(18, 2) stays exact!
  db.exec(`INSERT INTO ${DB}.debt_decimal VALUES
    ('2025-12-31', 'ACME', 'USD', 2026, 90071992547409.01, 0.04),
    ('2025-12-31', 'ACME', 'USD', 2026,              0.02, 0.06),
    ('2025-12-31', 'ACME', 'USD', 2027, 10000000000000.05, 0.05),
    ('2025-12-31', 'BETA', 'EUR', 2026, 50000000000000.10, 0.03),
    ('2026-01-31', 'ACME', 'USD', 2026, 90071992547409.01, 0.04)`);

  const debtDec = tableRef(DB, "debt_decimal", {
    as_of_date: t.Date,
    issuer: t.String,
    currency: t.String,
    maturity_year: t.UInt16,
    principal: t.Decimal(18, 2),
    coupon: t.Float64,
  });

  // 1. Mixed-currency flows: maturityWall MUST throw E-ROLE when currency is neither grouped nor pinned.
  const flowGuarded = debtDec.withRoles(
    balanceSheetRoles({
      eventTime: "as_of_date",
      entityKeys: ["issuer"],
      flows: ["principal"],
      currencyColumn: "currency",
    }),
  );
  assert.equal(
    codeOf(() => flowGuarded.pipe(maturityWall({ bucket: "maturity_year", principal: "principal", coupon: "coupon" }))),
    "E-ROLE",
    "maturityWall must reject ungrouped mixed-currency principal with E-ROLE",
  );
  assert.equal(
    codeOf(() => flowGuarded.pipe(maturityWall({ bucket: "maturity_year", principal: "principal", coupon: "coupon", by: ["issuer"] }))),
    "E-ROLE",
    "maturityWall grouped only by issuer (missing currency) must throw E-ROLE",
  );

  // Grouping by currency OR pinning to a single currency SUCCEEDS and preserves exact Decimal(38, 2) maturing_principal!
  const byCurrency = flowGuarded
    .filter((r) => r.as_of_date.eq("2025-12-31"))
    .pipe(maturityWall({ bucket: "maturity_year", principal: "principal", coupon: "coupon", by: ["currency"] }))
    .sortBy("currency", "maturity_year");
  const mpField = byCurrency.info().fields.find((f) => f.name === "maturing_principal");
  assert.equal(mpField?.typeText, "Decimal(38, 2)", "maturing_principal must preserve Decimal(38, 2) exactness");
  const byCcyRows = db.run(byCurrency);
  assert.equal(byCcyRows.length, 3);
  assert.equal(byCcyRows[0]!["currency"], "EUR");
  assert.equal(byCcyRows[0]!["maturing_principal"], "50000000000000.1");
  assert.equal(byCcyRows[1]!["currency"], "USD");
  assert.equal(byCcyRows[1]!["maturing_principal"], "90071992547409.03");
  assert.equal(byCcyRows[2]!["maturing_principal"], "10000000000000.05");

  const usdPinned = flowGuarded
    .filter((r) => r.currency.eq("USD").and(r.as_of_date.eq("2025-12-31")))
    .pipe(maturityWall({ bucket: "maturity_year", principal: "principal", coupon: "coupon" }))
    .sortBy("maturity_year");
  const usdRows = db.run(usdPinned);
  assert.equal(usdRows.length, 2);
  assert.equal(usdRows[0]!["maturing_principal"], "90071992547409.03");

  // 2. Snapshot stock principal: maturityWall MUST throw E-ROLE unless eventTime (as_of_date) AND currency are grouped!
  const stockGuarded = debtDec.withRoles(
    balanceSheetRoles({
      eventTime: "as_of_date",
      entityKeys: ["issuer"],
      stocks: ["principal"],
      currencyColumn: "currency",
    }),
  );
  assert.equal(
    codeOf(() => stockGuarded.pipe(maturityWall({ bucket: "maturity_year", principal: "principal", coupon: "coupon", by: ["currency"] }))),
    "E-ROLE",
    "maturityWall summing snapshot stock principal across dates must throw E-ROLE",
  );
  assert.doesNotThrow(
    () => stockGuarded.pipe(maturityWall({ bucket: "maturity_year", principal: "principal", coupon: "coupon", by: ["as_of_date", "currency"] })).sql(),
    "maturityWall summing snapshot stock at a single instant (as_of_date + currency in by) is admitted",
  );

  // 3. regimeAttribution MUST enforce E-ROLE when returns is tagged nonAdditive or has ungrouped currencyColumn.
  const nonAddRet = regimeReturns.withRoles({
    measures: [["ret", { kind: "nonAdditive", reason: "index level" }]],
  });
  assert.equal(
    codeOf(() => nonAddRet.pipe(regimeAttribution({ regime: "regime", returns: "ret" }))),
    "E-ROLE",
    "regimeAttribution must enforce E-ROLE on nonAdditive returns through Float64 cast",
  );

  // 4. Offline column existence (E-NAME with closest-match suggestion) & numeric dtype guards (E-TYPE).
  assert.throws(
    () => debtSchedule.pipe(maturityWall({ bucket: "maturity_year", principal: "principel" as never, coupon: "coupon" })),
    (err: unknown) => err instanceof ChdfError && err.code === "E-NAME" && err.suggestion.includes('"principal"'),
  );
  assert.throws(
    () => debtSchedule.pipe(maturityWall({ bucket: "maturity_year", principal: "issuer" as never, coupon: "coupon" })),
    (err: unknown) => err instanceof ChdfError && err.code === "E-TYPE" && /numeric column/.test(err.message),
  );
  assert.throws(
    () => macroReleases.pipe(macroSurprise({ actual: "actul" as never, by: "series_id", on: "date" })),
    (err: unknown) => err instanceof ChdfError && err.code === "E-NAME" && err.suggestion.includes('"actual"'),
  );
  assert.throws(
    () => macroReleases.pipe(macroSurprise({ actual: "series_id" as never, by: "series_id", on: "date" })),
    (err: unknown) => err instanceof ChdfError && err.code === "E-TYPE" && /numeric column/.test(err.message),
  );
  assert.throws(
    () => regimeReturns.pipe(regimeAttribution({ regime: "regme" as never, returns: "ret" })),
    (err: unknown) => err instanceof ChdfError && err.code === "E-NAME" && err.suggestion.includes('"regime"'),
  );
  assert.throws(
    () => regimeReturns.pipe(regimeAttribution({ regime: "regime", returns: "asset" as never })),
    (err: unknown) => err instanceof ChdfError && err.code === "E-TYPE" && /numeric column/.test(err.message),
  );
  assert.throws(
    () => vintageAsOf(marketPanel, gdpVintages, { asOf: "dte", by: "country" }),
    (err: unknown) => err instanceof ChdfError && err.code === "E-NAME" && err.suggestion.includes('"date"'),
  );
  assert.throws(
    () => debtSchedule.assign((r) => ({ x: fisherRealRate({ nominal: r.issuer as never, inflation: 0.02 }) })),
    (err: unknown) => err instanceof ChdfError && err.code === "E-TYPE" && /numeric expression/.test(err.message),
  );
});

test("L11, S1, S3 [fixture]: macroSurprise isolates NaN without window poisoning and fedFundsImpliedMove maps NaN to NULL (#391)", () => {
  // 1. macroSurprise (both explicit expected AND trailing-mean expected): NaN row emits NULL and never poisons subsequent bars
  db.exec(`CREATE TABLE ${DB}.macro_nan (
    series_id String,
    date Date,
    actual Float64,
    expected Float64
  ) ENGINE = Memory`);
  db.exec(`INSERT INTO ${DB}.macro_nan VALUES
    ('CPI', '2025-01-01', 2.1, 2.0),
    ('CPI', '2025-02-01', 2.4, 2.2),
    ('CPI', '2025-03-01', nan, 2.1),
    ('CPI', '2025-04-01', 2.0, 2.1),
    ('CPI', '2025-05-01', 2.6, 2.2),
    ('CPI', '2025-06-01', 2.5, nan)`);
  const macroNan = tableRef(DB, "macro_nan", {
    series_id: t.String,
    date: t.Date,
    actual: t.Float64,
    expected: t.Float64,
  }).withRoles({ eventTime: "date", entityKeys: ["series_id"], uniqueOrder: true });

  const expPlan = macroNan
    .pipe(macroSurprise({ actual: "actual", expected: "expected", by: "series_id", on: "date", rows: 4, minPeriods: 2 }))
    .sortBy("date");
  assert.equal(expPlan.checkCausal().ok, true);
  assert.equal(planHash(loadPlan(canonicalize(expPlan.toIR()), { mode: "safe" })), planHash(expPlan.toIR()));
  const expRows = db.run(expPlan);
  assert.equal(expRows[2]!["surprise"], null, "NaN actual -> NULL surprise");
  assert.equal(expRows[2]!["surprise_z"], null, "NaN actual -> NULL surprise_z");
  // Bar 3 (2025-04-01): surprises in trailing 4 rows are [0.1, 0.2, NULL, -0.1] -> finite z-score!
  const w = [0.1, 0.2, -0.1];
  const m = (0.1 + 0.2 - 0.1) / 3;
  const s = Math.sqrt(w.reduce((a, v) => a + (v - m) ** 2, 0) / 2);
  closeTo(expRows[3]!["surprise"], -0.1, 1e-9);
  closeTo(expRows[3]!["surprise_z"], (-0.1 - m) / s, 1e-9, "bar 3 surprise_z not poisoned by bar 2 NaN");
  assert.ok(Number.isFinite(num(expRows[4]!["surprise_z"], "bar 4 surprise_z not poisoned")));
  assert.equal(expRows[5]!["surprise"], null, "NaN expected -> NULL surprise");
  assert.equal(expRows[5]!["surprise_z"], null, "NaN expected -> NULL surprise_z");

  const trailPlan = macroNan
    .pipe(macroSurprise({ actual: "actual", by: "series_id", on: "date", rows: 4, minPeriods: 2 }))
    .sortBy("date");
  assert.equal(trailPlan.checkCausal().ok, true);
  assert.equal(planHash(loadPlan(canonicalize(trailPlan.toIR()), { mode: "safe" })), planHash(trailPlan.toIR()));
  const trailRows = db.run(trailPlan);
  assert.equal(trailRows[2]!["surprise"], null, "trailing-mean NaN bar -> NULL");
  assert.ok(Number.isFinite(num(trailRows[3]!["surprise"], "bar 3 trailing surprise not poisoned by bar 2 NaN")));
  assert.ok(Number.isFinite(num(trailRows[4]!["surprise_z"], "bar 4 trailing surprise_z not poisoned")));

  // 2. fedFundsImpliedMove: NaN inputs must emit NULL (never NaN!) in probabilities and rates
  db.exec(`CREATE TABLE ${DB}.ff_nan (
    id UInt8,
    ff_px Float64,
    r_pre Float64,
    meet_day Float64,
    days_mo Float64,
    step Float64
  ) ENGINE = Memory`);
  db.exec(`INSERT INTO ${DB}.ff_nan VALUES
    (1, nan,    0.045, 15.0, 30.0, 0.0025),
    (2, 95.425, nan,   15.0, 30.0, 0.0025),
    (3, 95.425, 0.045, 15.0, 30.0, nan),
    (4, 95.425, 0.045, 15.0, 30.0, 0.0025)`);
  const ffNan = tableRef(DB, "ff_nan", {
    id: t.UInt8,
    ff_px: t.Float64,
    r_pre: t.Float64,
    meet_day: t.Float64,
    days_mo: t.Float64,
    step: t.Float64,
  });
  const ffRows = db.run(
    ffNan
      .assign((r) => ({
        ...fedFundsImpliedMove({
          futuresPrice: r.ff_px,
          preMeetingRate: r.r_pre,
          meetingDay: r.meet_day,
          daysInMonth: r.days_mo,
          step: r.step,
        }),
      }))
      .sortBy("id"),
  );
  // Row 1 (NaN futuresPrice) & Row 2 (NaN preMeetingRate): all outputs MUST be NULL (never NaN)
  for (const idx of [0, 1]) {
    assert.equal(ffRows[idx]!["impliedAvgRate"], null);
    assert.equal(ffRows[idx]!["postMeetingRate"], null);
    assert.equal(ffRows[idx]!["expectedMoveBps"], null);
    assert.equal(ffRows[idx]!["impliedHikeProb"], null);
    assert.equal(ffRows[idx]!["impliedCutProb"], null);
  }
  // Row 3 (NaN step): rates valid, probabilities NULL (never NaN)
  closeTo(ffRows[2]!["expectedMoveBps"], 15.0, 1e-9);
  assert.equal(ffRows[2]!["impliedHikeProb"], null);
  assert.equal(ffRows[2]!["impliedCutProb"], null);
  // Row 4 (valid): exact 60% hike
  closeTo(ffRows[3]!["impliedHikeProb"], 0.6, 1e-9);
  closeTo(ffRows[3]!["impliedCutProb"], 0.0, 1e-9);
});

test("§5.6 [fixture]: macro preserves static output schemas, accepts all concrete TInt widths, and rejects unknown options with E-TYPE suggestions (#392)", () => {
  type AssertNotDynamic<F> = F extends { readonly c: infer R } ? (string extends keyof R ? never : true) : never;

  const mkt = tableRef(DB, "typed_mkt", {
    country: t.String,
    date: t.Date,
    ret: t.Float64,
    growth: t.Float64,
    inflation: t.Float64,
    i32: t.Int32,
    u16: t.UInt16,
    i64: t.Int64,
    f32: t.Float32,
    dec: t.Decimal(18, 2),
  }).expect(law.unique("country", "date"), { assume: true });
  const vint = tableRef(DB, "typed_vint", {
    country: t.String,
    period_date: t.Date,
    published_at: t.Date,
    val: t.Float64,
  }).expect(law.unique("country", "period_date", "published_at"), { assume: true });
  const sched = tableRef(DB, "typed_sched", {
    issuer: t.String,
    yr: t.UInt16,
    principal: t.Float64,
    coupon: t.Float64,
  });

  // Concrete TInt<W, S>, Float32, Decimal(18, 2) expressions accepted with zero casts.
  const widePlan = mkt.assign((r) => ({
    q: macroQuadrant({ growth: r.i32, inflation: r.f32, growthThreshold: r.u16 }),
    sb: debtDynamics({ debtToGdp: r.dec, nominalRate: 0.04, nominalGrowth: 0.05 }).snowball,
    dsr: debtServiceRatio({ debtToIncome: r.f32, rate: 0.03, maturityPeriods: r.u16 }),
    ic: creditFundamentals({ ebitda: r.i64, interestExpense: r.i32, totalDebt: r.dec }).interestCoverage,
    fr: fisherRealRate({ nominal: r.f32, inflation: 0.02 }),
    ff: fedFundsImpliedMove({ futuresPrice: r.f32, preMeetingRate: 0.045, meetingDay: r.u16, daysInMonth: r.i32 }).expectedMoveBps,
  }));
  assert.ok(widePlan.sql().sql.includes("ff"));

  // Every macro Frame/FrameFn preserves exact static schema (no DynamicSchema, no `!` needed downstream).
  const fVint = vintageAsOf(mkt, vint, { by: "country" });
  const _okVint: AssertNotDynamic<typeof fVint> = true;
  const fVintDown = fVint.assign((r) => ({ c: r.val.add(r.growth) }));
  assert.ok(fVintDown.sql().sql.includes("val"));

  const fSurp = mkt.pipe(macroSurprise({ actual: "growth", by: "country", on: "date", rows: 4, prefix: "gdp_" }));
  const _okSurp: AssertNotDynamic<typeof fSurp> = true;
  const fSurpDown = fSurp.assign((r) => ({
    c: r.gdp_surprise.add(r.gdp_surprise_z).add(r.growth),
    quad: macroQuadrant({ growth: r.gdp_surprise_z, inflation: r.inflation }),
  }));
  assert.ok(fSurpDown.sql().sql.includes("gdp_surprise_z"));

  const fAttr = fSurpDown.pipe(regimeAttribution({ regime: "quad", returns: "ret", by: "country" }));
  const _okAttr: AssertNotDynamic<typeof fAttr> = true;
  const fAttrDown = fAttr.filter((r) => r.obs.gt(0)).assign((r) => ({ c: r.sharpe.add(r.ann_return).add(r.ann_vol).add(r.hit_rate) }));
  assert.ok(fAttrDown.sql().sql.includes("sharpe"));

  const fWallRefi = sched.pipe(maturityWall({ bucket: "yr", principal: "principal", coupon: "coupon", by: "issuer", refiRate: 0.06 }));
  const _okWallRefi: AssertNotDynamic<typeof fWallRefi> = true;
  const fWallRefiDown = fWallRefi.assign((r) => ({
    c: r.maturing_principal.add(r.rate_reset_shock).add(r.share_of_total).add(r.weighted_avg_coupon),
  }));
  assert.ok(fWallRefiDown.sql().sql.includes("rate_reset_shock"));

  const fWallPlain = sched.pipe(maturityWall({ bucket: "yr", principal: "principal", coupon: "coupon", by: "issuer" }));
  const _okWallPlain: AssertNotDynamic<typeof fWallPlain> = true;
  const fWallPlainDown = fWallPlain.assign((r) => ({ c: r.share_of_total.add(r.weighted_avg_coupon) }));
  assert.ok(fWallPlainDown.sql().sql.includes("weighted_avg_coupon"));

  void [_okVint, _okSurp, _okAttr, _okWallRefi, _okWallPlain];

  // Runtime takes() option-key allowlists across all 16 macro exports.
  const expectUnknownOpt = (fnCall: () => unknown, badKey: string, expectedGuess: string) => {
    assert.throws(fnCall, (err: unknown) => {
      assert.ok(err instanceof ChdfError, `expected ChdfError, got ${String(err)}`);
      assert.equal(err.code, "E-TYPE");
      assert.ok(err.message.includes(badKey), `message should mention ${badKey}: ${err.message}`);
      assert.ok((err.suggestion ?? "").includes(expectedGuess), `suggestion should mention ${expectedGuess}: ${err.suggestion}`);
      return true;
    });
  };

  expectUnknownOpt(() => vintageAsOf(mkt, vint, { published_at: "published_at" } as never), "published_at", "publishedAt");
  expectUnknownOpt(() => vintageRoles({ published_at: "published_at" } as never), "published_at", "publishedAt");
  expectUnknownOpt(() => balanceSheetRoles({ entity_keys: ["issuer"] } as never), "entity_keys", "entityKeys");
  expectUnknownOpt(() => balanceSheetRoles({ ratios: [{ column: "r", numerator: "a", denominator: "b", scal: 100 } as never] }), "scal", "scale");
  expectUnknownOpt(() => macroSurprise({ actual: "growth", min_periods: 3 } as never), "min_periods", "minPeriods");
  expectUnknownOpt(() => macroQuadrant({ growth: 1, inflation: 1, growth_threshold: 0 } as never), "growth_threshold", "growthThreshold");
  expectUnknownOpt(() => regimeAttribution({ regime: "country", returns: "ret", risk_free: 0 } as never), "risk_free", "riskFree");
  expectUnknownOpt(() => debtDynamics({ debtToGdp: 1, nominalRate: 0.04, nominalGrowth: 0.05, primary_balance: 0 } as never), "primary_balance", "primaryBalance");
  expectUnknownOpt(() => debtServiceRatio({ debtToIncome: 1, rate: 0.03, maturity_periods: 10 } as never), "maturity_periods", "maturityPeriods");
  expectUnknownOpt(() => maturityWall({ bucket: "yr", principal: "principal", coupon: "coupon", refi_rate: 0.06 } as never), "refi_rate", "refiRate");
  expectUnknownOpt(() => creditFundamentals({ ebitda: 100, interestExpense: 10, totalDebt: 200, total_debt: 200 } as never), "total_debt", "totalDebt");
  expectUnknownOpt(() => fisherRealRate({ nominal: 0.05, inflation: 0.02, exac: true } as never), "exac", "exact");
  expectUnknownOpt(() => breakevenInflation({ nominalYield: 0.05, realYield: 0.02, real_yield: 0.02 } as never), "real_yield", "realYield");
  expectUnknownOpt(() => forwardInflation({ nearRate: 0.02, nearTime: 5, farRate: 0.03, farTime: 10, compound: "linear" } as never), "compound", "compounding");
  expectUnknownOpt(() => fedFundsImpliedMove({ futuresPrice: 95, preMeetingRate: 0.04, meetingDay: 15, daysInMonth: 30, days_in_month: 30 } as never), "days_in_month", "daysInMonth");
  expectUnknownOpt(() => realExchangeRate({ nominalFx: 1.1, foreignPrice: 100, domesticPrice: 100, ppp_baseline: 1 } as never), "ppp_baseline", "pppBaseline");
  expectUnknownOpt(() => fxCarry({ domesticRate: 0.05, foreignRate: 0.03, domestic_rate: 0.05 } as never), "domestic_rate", "domesticRate");
});

test("§4.1, §4.2, §4.3, §4.4, L1, L11, S1, S17 [fixture]: Decision 0130 (#394) vintageAsOf monotone frontier & strictBefore, BIS quarterly debtServiceRatio, unclamped expectedSteps, pair_base_quote fxCarry, regimeAttribution cagr/minObs/prefix, and forwardInflation aliases", () => {
  // 1. vintageAsOf: out-of-order historical revision MUST NOT overwrite newer published period
  db.exec(`CREATE TABLE ${DB}.vint_ooo_394 (
    series_id String,
    period_date Date,
    published_at Date,
    gdp_yoy Float64
  ) ENGINE = Memory`);
  db.exec(`INSERT INTO ${DB}.vint_ooo_394 VALUES
    ('US_GDP', '2024-12-31', '2025-02-01', 3.1),
    ('US_GDP', '2024-03-31', '2025-02-15', 1.4),
    ('US_GDP', '2024-12-31', '2025-02-20', 3.3)`);
  db.exec(`CREATE TABLE ${DB}.trades_ooo_394 (
    series_id String,
    date Date
  ) ENGINE = Memory`);
  db.exec(`INSERT INTO ${DB}.trades_ooo_394 VALUES
    ('US_GDP', '2025-02-01'),
    ('US_GDP', '2025-02-18'),
    ('US_GDP', '2025-03-01')`);

  const vintOoo = tableRef(DB, "vint_ooo_394", {
    series_id: t.String,
    period_date: t.Date,
    published_at: t.Date,
    gdp_yoy: t.Float64,
  }).withRoles(vintageRoles({ publishedAt: "published_at", entityKeys: ["series_id"] }));
  const trOoo = tableRef(DB, "trades_ooo_394", {
    series_id: t.String,
    date: t.Date,
  }).withRoles({ eventTime: "date", entityKeys: ["series_id"], uniqueOrder: true });

  // Default latestPeriod: true -> Feb 18 trade still sees 2024-Q4 (3.1), NOT retroactively revised 2024-Q1 (1.4); Mar 1 sees 2024-Q4 revision (3.3)!
  const frontierPlan = vintageAsOf(trOoo, vintOoo, {
    asOf: "date",
    publishedAt: "published_at",
    periodDate: "period_date",
    by: "series_id",
  }).sortBy("date");
  assert.equal(frontierPlan.checkCausal().ok, true, "vintageAsOf monotone frontier must be 100% causal");
  assert.equal(planHash(loadPlan(canonicalize(frontierPlan.toIR()), { mode: "safe" })), planHash(frontierPlan.toIR()));
  const frontierRows = db.run(frontierPlan);
  assert.equal(frontierRows.length, 3);
  closeTo(frontierRows[0]!["gdp_yoy"], 3.1, 1e-12, "Feb 1 exact-match trade sees 2024-Q4 initial");
  assert.equal(frontierRows[1]!["period_date"], "2024-12-31", "Feb 18 trade MUST still see 2024-Q4, not 2024-Q1 revision");
  closeTo(frontierRows[1]!["gdp_yoy"], 3.1, 1e-12, "Feb 18 trade sees 2024-Q4 initial (3.1)");
  assert.equal(frontierRows[2]!["period_date"], "2024-12-31", "Mar 1 trade sees 2024-Q4");
  closeTo(frontierRows[2]!["gdp_yoy"], 3.3, 1e-12, "Mar 1 trade picks up Feb 20 revision to current 2024-Q4 frontier (3.3)");

  // Opt-out latestPeriod: false -> Feb 18 sees raw publication-order row (2024-Q1 = 1.4)
  const rawPubRows = db.run(
    vintageAsOf(trOoo, vintOoo, {
      asOf: "date",
      publishedAt: "published_at",
      periodDate: "period_date",
      latestPeriod: false,
      by: "series_id",
    }).sortBy("date"),
  );
  assert.equal(rawPubRows[1]!["period_date"], "2024-03-31");
  closeTo(rawPubRows[1]!["gdp_yoy"], 1.4, 1e-12, "latestPeriod: false falls back to raw publishedAt ASOF");

  // strictBefore: true -> Feb 1 trade does NOT see same-day Feb 1 release (prevents intraday release lookahead on Date panels)
  const strictPlan = vintageAsOf(trOoo, vintOoo, {
    asOf: "date",
    publishedAt: "published_at",
    periodDate: "period_date",
    strictBefore: true,
    by: "series_id",
  }).sortBy("date");
  assert.equal(strictPlan.checkCausal().ok, true);
  const strictRows = db.run(strictPlan);
  assert.equal(strictRows[0]!["gdp_yoy"], null, "strictBefore: true excludes same-day Feb 1 release");
  closeTo(strictRows[1]!["gdp_yoy"], 3.1, 1e-12, "strictBefore: true still sees prior Feb 1 release on Feb 18");
  closeTo(strictRows[2]!["gdp_yoy"], 3.3, 1e-12, "strictBefore: true sees prior Feb 20 revision on Mar 1");
  assert.throws(
    () => vintageAsOf(trOoo, vintOoo, { asOf: "date", publishedAt: "published_at", strictBefore: true, allowExact: true }),
    /strictBefore/,
  );

  // 2. debtServiceRatio (BIS quarterly periodsPerYear + maturityYears), fedFundsImpliedMove (expectedSteps), fxCarry (pair_base_quote), forwardInflation aliases
  db.exec(`CREATE TABLE ${DB}.macro_394_one (id UInt8) ENGINE = Memory`);
  db.exec(`INSERT INTO ${DB}.macro_394_one VALUES (1)`);
  const one = tableRef(DB, "macro_394_one", { id: t.UInt8 });
  // +37.5 bp implied move on day 15 of 30 from r_pre=0.045: avg = 0.045 + 0.00375/2 = 0.046875 -> px = 95.3125
  // -37.5 bp implied move: avg = 0.045 - 0.00375/2 = 0.043125 -> px = 95.6875
  const cipSpot = 1.10;
  const rBase = 0.03; // EUR (foreign)
  const rQuote = 0.05; // USD (domestic)
  const cipT = 0.5;
  const cipFwd = (cipSpot * (1 + rQuote * cipT)) / (1 + rBase * cipT);

  const calcRows = db.run(
    one.assign(() => {
      const ffHike = fedFundsImpliedMove({ futuresPrice: 95.3125, preMeetingRate: 0.045, meetingDay: 15, daysInMonth: 30, step: 0.0025 });
      const ffCut = fedFundsImpliedMove({ futuresPrice: 95.6875, preMeetingRate: 0.045, meetingDay: 15, daysInMonth: 30, step: 0.0025 });
      const fxPair = fxCarry({
        domesticRate: rQuote,
        foreignRate: rBase,
        spot: cipSpot,
        forward: cipFwd,
        time: cipT,
        quoteConvention: "pair_base_quote",
      });
      const fxDom = fxCarry({
        domesticRate: rQuote,
        foreignRate: rBase,
        spot: cipSpot,
        forward: cipFwd,
        time: cipT,
      });
      return {
        dsr_manual: debtServiceRatio({ debtToIncome: 1.5 * 4, rate: 0.06 / 4, maturityPeriods: 72 }),
        dsr_qtr_yrs: debtServiceRatio({ debtToIncome: 1.5, rate: 0.06, maturityYears: 18, periodsPerYear: 4 }),
        dsr_qtr_per: debtServiceRatio({ debtToIncome: 1.5, rate: 0.06, maturityPeriods: 72, periodsPerYear: 4 }),
        ff_hike_steps: ffHike.expectedSteps,
        ff_hike_prob: ffHike.impliedHikeProb,
        ff_cut_steps: ffCut.expectedSteps,
        ff_cut_prob: ffCut.impliedCutProb,
        pair_diff: fxPair.rateDiffCarry,
        pair_imp: fxPair.forwardImpliedCarry!,
        dom_diff: fxDom.rateDiffCarry,
        dom_imp: fxDom.forwardImpliedCarry!,
        fwd_lin: forwardInflation({ nearRate: 0.022, nearTime: 5, farRate: 0.025, farTime: 10, compounding: "linear" }),
        fwd_cont: forwardInflation({ nearRate: 0.022, nearTime: 5, farRate: 0.025, farTime: 10, compounding: "continuous" }),
        fwd_cmp: forwardInflation({ nearRate: 0.022, nearTime: 5, farRate: 0.025, farTime: 10, compounding: "compound" }),
        fwd_ann: forwardInflation({ nearRate: 0.022, nearTime: 5, farRate: 0.025, farTime: 10, compounding: "annual" }),
      };
    }),
  );
  const c = calcRows[0]!;
  closeTo(c["dsr_qtr_yrs"], num(c["dsr_manual"]), 1e-12, "BIS quarterly DSR with maturityYears matches manual quarterly scaling");
  closeTo(c["dsr_qtr_per"], num(c["dsr_manual"]), 1e-12, "BIS quarterly DSR with maturityPeriods matches manual quarterly scaling");
  closeTo(c["ff_hike_steps"], 1.5, 1e-9, "+37.5 bp move -> expectedSteps = +1.5");
  closeTo(c["ff_hike_prob"], 1.0, 1e-9, "single-step impliedHikeProb remains clamped at 1.0");
  closeTo(c["ff_cut_steps"], -1.5, 1e-9, "-37.5 bp move -> expectedSteps = -1.5");
  closeTo(c["ff_cut_prob"], 1.0, 1e-9, "single-step impliedCutProb remains clamped at 1.0");
  closeTo(c["pair_diff"], rBase - rQuote, 1e-12, "pair_base_quote rateDifferential = foreignRate - domesticRate");
  closeTo(c["pair_imp"], (cipSpot / cipFwd - 1) / cipT, 1e-12, "pair_base_quote impliedCarry = (S/F - 1)/T");
  assert.ok(num(c["pair_imp"]) < 0 && num(c["pair_diff"]) < 0, "pair_base_quote CIP carry and rate differential share sign");
  closeTo(c["dom_diff"], rQuote - rBase, 1e-12, "domestic_per_foreign rateDifferential unchanged");
  closeTo(c["dom_imp"], (cipFwd / cipSpot - 1) / cipT, 1e-12, "domestic_per_foreign impliedCarry unchanged");
  closeTo(c["fwd_cont"], num(c["fwd_lin"]), 1e-12, "forwardInflation continuous === linear");
  closeTo(c["fwd_ann"], num(c["fwd_cmp"]), 1e-12, "forwardInflation annual === compound");
  assert.throws(() => debtServiceRatio({ debtToIncome: 1.5, rate: 0.06, maturityPeriods: 72, maturityYears: 18 }), /exactly one/);
  assert.throws(() => debtServiceRatio({ debtToIncome: 1.5, rate: 0.06 } as never), /maturityPeriods/);

  // 3. regimeAttribution: cagr, minObs, prefix, and -100% wipeout NULL guard
  db.exec(`CREATE TABLE ${DB}.reg_394 (regime String, ret Float64) ENGINE = Memory`);
  db.exec(`INSERT INTO ${DB}.reg_394 VALUES
    ('goldilocks', 0.10),
    ('goldilocks', 0.20),
    ('goldilocks', -0.05),
    ('stagflation', 0.02),
    ('stagflation', -0.01),
    ('crash', 0.05),
    ('crash', -1.00),
    ('crash', 0.10)`);
  const regTbl = tableRef(DB, "reg_394", { regime: t.String, ret: t.Float64 });
  const regPlan = regTbl
    .pipe(regimeAttribution({ regime: "regime", returns: "ret", annualize: 12, minObs: 3, prefix: "r_" }))
    .sortBy("regime");
  assert.equal(planHash(loadPlan(canonicalize(regPlan.toIR()), { mode: "safe" })), planHash(regPlan.toIR()));
  const regRows = db.run(regPlan);
  assert.equal(regRows.length, 3);
  const byReg = Object.fromEntries(regRows.map((r) => [String(r["regime"]), r]));
  // goldilocks: 3 obs >= minObs -> valid cagr = exp(mean(ln(1+r))*12) - 1
  // ClickHouse server vectorized SIMD log()/exp() has ~1e-9 relative error (decision 0127), amplified by annualize=12.
  const goldExpectedCagr = Math.exp(((Math.log(1.1) + Math.log(1.2) + Math.log(0.95)) / 3) * 12) - 1;
  assert.equal(Number(byReg["goldilocks"]!["r_obs"]), 3);
  closeTo(byReg["goldilocks"]!["r_cagr"], goldExpectedCagr, 1e-8, "regimeAttribution geometric cagr");
  assert.ok(num(byReg["goldilocks"]!["r_sharpe"]) > 0);
  // stagflation: 2 obs < minObs (3) -> obs preserved, metrics NULL
  assert.equal(Number(byReg["stagflation"]!["r_obs"]), 2);
  for (const k of ["r_ann_return", "r_cagr", "r_ann_vol", "r_sharpe", "r_hit_rate"]) {
    assert.equal(byReg["stagflation"]![k], null, `stagflation ${k} must be NULL when obs < minObs`);
  }
  // crash: 3 obs >= minObs, includes -100% wipeout -> r_cagr NULL while r_ann_return stays finite
  assert.equal(Number(byReg["crash"]!["r_obs"]), 3);
  assert.equal(byReg["crash"]!["r_cagr"], null, "regimeAttribution cagr must be NULL on -100% wipeout");
  assert.ok(Number.isFinite(num(byReg["crash"]!["r_ann_return"])));
});

test("§8.3, §13, L11 [fixture]: Decision 0131 (#396) macro.vintageAsOf records A-MODEL-ASSUMPTION when auto-annotating knownAt on unannotated macroSeries", () => {
  const base = tableRef(DB, "base_396", { country: t.String, date: t.Date, ret: t.Float64 });
  const rawMacro = tableRef(DB, "macro_396", {
    country: t.String,
    published_at: t.Date,
    period_date: t.Date,
    cpi: t.Float64,
  });

  // Unannotated macroSeries -> vintageAsOf auto-annotates knownAt and records a model assumption.
  const autoPlan = vintageAsOf(base, rawMacro, { by: "country" });
  const autoModel = autoPlan.ledger().entries.filter((e) => e.source === "model");
  assert.equal(autoModel.length, 1);
  assert.equal(autoModel[0]!.verdict, "assumed");
  assert.match(autoModel[0]!.what, /macro\.vintageAsOf: auto-annotated knownAt on unannotated macroSeries table/);
  assert.ok(autoPlan.advise().some((a) => a.code === "A-MODEL-ASSUMPTION" && a.message.includes("auto-annotated knownAt")));
  assert.equal(planHash(loadPlan(canonicalize(autoPlan.toIR()), { mode: "safe" })), planHash(autoPlan.toIR()));

  // Explicitly annotated macroSeries via vintageRoles() -> zero auto-knownAt model assumption!
  const governedMacro = rawMacro.withRoles(vintageRoles({ publishedAt: "published_at", entityKeys: "country" }));
  const governedPlan = vintageAsOf(base, governedMacro, { by: "country" });
  assert.equal(governedPlan.ledger().entries.filter((e) => e.source === "model").length, 0);
  assert.equal(governedPlan.advise().filter((a) => a.code === "A-MODEL-ASSUMPTION").length, 0);
});

test("L12, S17, L11 [fixture]: Decision 0132 (#397) macro.convertCurrency translates mixed-currency positions causally, attributes FX returns, and transitions roles on ClickHouse", () => {
  assert.equal(macro.convertCurrency, convertCurrency);

  db.exec(`CREATE TABLE ${DB}.fx_pos_397 (
    pos String,
    date Date,
    currency String,
    mv Float64,
    pnl Float64,
    local_ret Float64
  ) ENGINE = Memory`);
  db.exec(`INSERT INTO ${DB}.fx_pos_397 VALUES
    ('US_EQ', '2025-01-01', 'USD',   1000.0,   50.0, 0.05),
    ('EU_EQ', '2025-01-01', 'EUR',   1000.0,   40.0, 0.04),
    ('JP_EQ', '2025-01-01', 'JPY', 100000.0, 2000.0, 0.02),
    ('US_EQ', '2025-01-03', 'USD',   1020.0,   20.0, 0.02),
    ('EU_EQ', '2025-01-03', 'EUR',   1050.0,   50.0, 0.05),
    ('JP_EQ', '2025-01-03', 'JPY', 101000.0, 1000.0, 0.01)`);

  // FX table intentionally omits USD (self-currency short-circuit) and has quotes on 01-01, 01-02 (prior to 01-03), and 01-05 (future — must never leak!)
  db.exec(`CREATE TABLE ${DB}.fx_rates_397 (
    currency String,
    quote_date Date,
    spot Float64,
    fwd Float64,
    carry Float64
  ) ENGINE = Memory`);
  db.exec(`INSERT INTO ${DB}.fx_rates_397 VALUES
    ('EUR', '2025-01-01', 1.1000, 1.1011, 0.0010),
    ('EUR', '2025-01-02', 1.1220, 1.124244, 0.0020),
    ('EUR', '2025-01-05', 1.5000, 1.5015, 0.0010),
    ('JPY', '2025-01-01', 0.0065, 0.006513, 0.0020),
    ('JPY', '2025-01-02', 0.00663, 0.00664326, 0.0020),
    ('JPY', '2025-01-05', 0.0100, 0.01002, 0.0020)`);

  const pos = tableRef(DB, "fx_pos_397", {
    pos: t.String,
    date: t.Date,
    currency: t.String,
    mv: t.Float64,
    pnl: t.Float64,
    local_ret: t.Float64,
  }).withRoles(balanceSheetRoles({ entityKeys: ["pos"], stocks: ["mv"], flows: ["pnl"], currencyColumn: "currency" }));

  const fx = tableRef(DB, "fx_rates_397", {
    currency: t.String,
    quote_date: t.Date,
    spot: t.Float64,
    fwd: t.Float64,
    carry: t.Float64,
  });

  // 1. Raw mixed-currency sums MUST fail with E-ROLE
  assert.equal(codeOf(() => pos.groupBy("date").agg((r) => ({ total: r.mv.sum() })).sql()), "E-ROLE");
  assert.equal(codeOf(() => pos.agg((r) => ({ total: r.pnl.sum() })).sql()), "E-ROLE");

  // 2. Converted snapshot MV: causal, safe-mode round-trip, preserves snapshot role with fixed currency: "USD"
  const convMv = convertCurrency(pos, fx, {
    value: "mv",
    baseCurrency: "USD",
    asOf: "date",
    time: "quote_date",
    spot: "spot",
    localReturn: "local_ret",
    carryRate: "carry",
  });
  assert.equal(convMv.checkCausal().ok, true, "convertCurrency must pass checkCausal()");
  assert.equal(planHash(loadPlan(canonicalize(convMv.toIR()), { mode: "safe" })), planHash(convMv.toIR()));

  // Snapshot role preserved: summing across multiple dates without grouping by date still fails E-ROLE,
  // while summing across formerly mixed-currency positions at each date succeeds!
  assert.equal(codeOf(() => convMv.agg((r) => ({ bad_multi_date: r.mv_usd.sum() })).sql()), "E-ROLE");
  const byDate = db.run(convMv.groupBy("date").agg((r) => ({ total_usd: r.mv_usd.sum() })).sortBy("date"));
  assert.equal(byDate.length, 2);
  // 2025-01-01: 1000*1 + 1000*1.10 + 100000*0.0065 = 2750
  closeTo(byDate[0]!["total_usd"], 2750.0, 1e-10, "2025-01-01 converted USD total");
  // 2025-01-03 (backward ASOF picks 01-02 rates, NOT 01-05 future!): 1020*1 + 1050*1.122 + 101000*0.00663 = 2867.73
  closeTo(byDate[1]!["total_usd"], 2867.73, 1e-10, "2025-01-03 converted USD total (backward ASOF)");

  // Verify per-position FX rate, self-currency short-circuit, and return attribution on 2025-01-03
  const detail = db.run(convMv.filter((r) => r.date.eq("2025-01-03")).sortBy("pos"));
  const byPos = Object.fromEntries(detail.map((r) => [String(r["pos"]), r]));
  // US_EQ (already USD): fx_rate = 1, fx_return = 0, unhedged = hedged = local = 0.02
  closeTo(byPos["US_EQ"]!["fx_rate"], 1.0, 1e-12, "USD self fx_rate = 1");
  closeTo(byPos["US_EQ"]!["mv_usd"], 1020.0, 1e-12, "USD self mv_usd = mv");
  closeTo(byPos["US_EQ"]!["fx_return"], 0.0, 1e-12, "USD self fx_return = 0");
  closeTo(byPos["US_EQ"]!["unhedged_return"], 0.02, 1e-12, "USD unhedged_return = local_return");
  closeTo(byPos["US_EQ"]!["hedged_return"], 0.02, 1e-12, "USD hedged_return = local_return");
  // EU_EQ: spot moved 1.10 -> 1.122 (+2%), local = +5%, carry = +0.2%
  closeTo(byPos["EU_EQ"]!["fx_rate"], 1.122, 1e-12, "EUR backward ASOF fx_rate");
  closeTo(byPos["EU_EQ"]!["mv_usd"], 1050 * 1.122, 1e-10, "EUR converted mv_usd");
  closeTo(byPos["EU_EQ"]!["local_return"], 0.05, 1e-12, "EUR local_return");
  closeTo(byPos["EU_EQ"]!["fx_return"], 0.02, 1e-12, "EUR fx_return = 1.122/1.10 - 1");
  closeTo(byPos["EU_EQ"]!["unhedged_return"], 1.05 * 1.02 - 1, 1e-12, "EUR unhedged_return = (1+r_loc)*(1+r_fx)-1");
  closeTo(byPos["EU_EQ"]!["hedged_return"], 0.05 + 0.002, 1e-12, "EUR hedged_return = local + carry");

  // 3. Forward-implied carry mode (`forward: "fwd"`) + `by: "pos"` holding-period FX return
  const convFwd = convertCurrency(pos, fx, {
    value: "mv",
    baseCurrency: "USD",
    asOf: "date",
    time: "quote_date",
    spot: "spot",
    forward: "fwd",
    localReturn: "local_ret",
    by: "pos",
    prefix: "usd_",
  });
  const fwdRows = db.run(convFwd.filter((r) => r.date.eq("2025-01-03").and(r.pos.eq("EUR".replace("EUR", "EU_EQ")))));
  // forward/spot - 1 = 1.124244 / 1.122 - 1 = 0.002
  closeTo(fwdRows[0]!["usd_hedged_return"], 0.05 + 0.002, 1e-10, "forward-implied hedged_return matches carry");
  closeTo(fwdRows[0]!["usd_fx_return"], 0.02, 1e-12, "by-position holding-period fx_return");

  // 4. Converted additive flow PnL sums globally across ALL dates and currencies without E-ROLE
  const convPnl = convertCurrency(pos, fx, {
    value: "pnl",
    baseCurrency: "USD",
    asOf: "date",
    time: "quote_date",
    spot: "spot",
  });
  const globalPnl = db.run(convPnl.agg((r) => ({ total_pnl_usd: r.pnl_usd.sum() })));
  const expectedPnl = 50 + 40 * 1.1 + 2000 * 0.0065 + 20 + 50 * 1.122 + 1000 * 0.00663;
  closeTo(globalPnl[0]!["total_pnl_usd"], expectedPnl, 1e-10, "global additive USD PnL sum succeeds after role transition");

  // 5. Validation & takes() guards
  assert.equal(codeOf(() => convertCurrency(pos, fx, { value: "mv", baseCurrency: "USD", direction: "forward" as never })), "E-TYPE");
  assert.equal(codeOf(() => convertCurrency(pos, fx, { value: "mv", baseCurrency: "USD", carryRate: "carry", forward: "fwd" })), "E-TYPE");
  assert.equal(codeOf(() => convertCurrency(pos, fx, { value: "missing_col", baseCurrency: "USD" })), "E-NAME");
  assert.equal(codeOf(() => convertCurrency(pos, fx, { value: "currency", baseCurrency: "USD" })), "E-TYPE");
  assert.equal(codeOf(() => convertCurrency(pos, fx, { value: "mv", baseCurrency: "USD", bogusOpt: 1 } as never)), "E-TYPE");
});

test("§5.6 [fixture]: packs/macro validates Frame arguments (#412), balanceSheetRoles arrays/elements, and non-string prefix", () => {
  const expectTypeErr = (fn: () => unknown, pattern?: RegExp): void => {
    assert.throws(fn, (err: unknown) => {
      assert.ok(err instanceof ChdfError, `expected ChdfError, got ${String(err)}`);
      assert.equal(err.code, "E-TYPE", `expected E-TYPE, got ${err.code}: ${err.message}`);
      if (pattern) assert.match(err.message, pattern);
      return true;
    });
  };

  const base = tableRef(DB, "macro_val_base", {
    date: t.Date,
    published_at: t.Date,
    period_date: t.Date,
    currency: t.String,
    value: t.Float64,
    spot: t.Float64,
  });
  const badFrames: unknown[] = [undefined, null, 123, "base", {}, []];

  // 1. Direct Frame-taking exports reject non-Frame args with E-TYPE (#412, decision 0190)
  for (const bad of badFrames) {
    expectTypeErr(() => vintageAsOf(bad as never, base), /Frame/);
    if (bad !== undefined && !(typeof bad === "object" && bad !== null && !Array.isArray(bad))) {
      expectTypeErr(() => vintageAsOf(base, bad as never), /Frame/);
    }
    expectTypeErr(() => vintageAsOf(base, bad as never, {}), /Frame/);
    expectTypeErr(() => convertCurrency(bad as never, base, { value: "value", baseCurrency: "USD" }), /Frame/);
    expectTypeErr(() => convertCurrency(base, bad as never, { value: "value", baseCurrency: "USD" }), /Frame/);
  }

  // 2. FrameFn closures (including curried vintageAsOf) reject non-Frame args with E-TYPE (#412, decision 0190)
  const frameFns: readonly ((frame: unknown) => unknown)[] = [
    vintageAsOf(base) as never,
    vintageAsOf(base, {}) as never,
    macroSurprise({ actual: "value", orderBy: "date" } as never) as never,
    regimeAttribution({ regime: "currency", returns: "value" } as never) as never,
    maturityWall({ bucket: "currency", principal: "value", coupon: "spot" } as never) as never,
  ];
  for (const fn of frameFns) {
    for (const bad of badFrames) {
      expectTypeErr(() => fn(bad), /Frame/);
    }
  }

  // 3. balanceSheetRoles validates Array.isArray and string element types for stocks, flows, ratios, nonAdditive
  for (const badArr of [123, "debt", {}, true, null]) {
    expectTypeErr(() => balanceSheetRoles({ stocks: badArr as never }), /stocks/);
    expectTypeErr(() => balanceSheetRoles({ flows: badArr as never }), /flows/);
    expectTypeErr(() => balanceSheetRoles({ ratios: badArr as never }), /ratios/);
    expectTypeErr(() => balanceSheetRoles({ nonAdditive: badArr as never }), /nonAdditive/);
  }
  expectTypeErr(() => balanceSheetRoles({ stocks: [123 as never] }), /stocks/);
  expectTypeErr(() => balanceSheetRoles({ flows: [null as never] }), /flows/);
  expectTypeErr(() => balanceSheetRoles({ nonAdditive: [{} as never] }), /nonAdditive/);
  expectTypeErr(() => balanceSheetRoles({ ratios: [{ column: 1 as never, numerator: "a", denominator: "b" }] }), /ratios/);

  // 4. Non-string prefix rejected across macroSurprise, regimeAttribution, convertCurrency
  for (const badPrefix of [123, null, true, {}]) {
    expectTypeErr(() => macroSurprise({ actual: "value", prefix: badPrefix as never } as never), /prefix/);
    expectTypeErr(() => regimeAttribution({ regime: "currency", returns: "value", prefix: badPrefix as never } as never), /prefix/);
    expectTypeErr(() => convertCurrency(base, base, { value: "value", baseCurrency: "USD", prefix: badPrefix as never }), /prefix/);
  }
});

test("§5.6 [fixture]: macro.regimeAttribution minPeriods alias matches minObs and rejects passing both (#459)", () => {
  const reg = tableRef(DB, "reg_alias", { regime: t.String, ret: t.Float64 });
  const pMinPeriods = reg.pipe(regimeAttribution({ regime: "regime", returns: "ret", annualize: 12, minPeriods: 3 }));
  const pMinObs = reg.pipe(regimeAttribution({ regime: "regime", returns: "ret", annualize: 12, minObs: 3 }));
  assert.equal(planHash(pMinPeriods.toIR()), planHash(pMinObs.toIR()));
  assert.throws(
    () => reg.pipe(regimeAttribution({ regime: "regime", returns: "ret", minPeriods: 3, minObs: 3 } as never)),
    (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE",
  );
});

function assertMacroParity(remoteTbl: Table, localTbl: Table, label: string): void {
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

test("§5.6, §5.7, L9 [fixture]: macro.vintageAsOf and macro.convertCurrency produce identical results on toLocal() and ClickHouse", async () => {
  const conn = await connect({ url: "http://127.0.0.1:8123", transport: db.transport() });
  try {
    const mkt = tableRef(DB, "market_panel", { id: t.UInt8, country: t.String, date: t.Date, spy_px: t.Float64 });
    const vint = tableRef(DB, "gdp_vintages", { country: t.String, period_date: t.Date, published_at: t.Date, gdp_yoy: t.Float64 });
    const [mktTbl, vintTbl] = await Promise.all([conn.attach(mkt).collect(), conn.attach(vint).collect()]);

    const remVint = await conn
      .attach(vintageAsOf(mkt, vint, { by: "country", periodDate: "period_date" }).sortBy("id"))
      .collect();
    const locVint = vintageAsOf(toLocal(mktTbl), toLocal(vintTbl), {
      by: "country",
      periodDate: "period_date",
    })
      .sortBy("id")
      .collect() as unknown as Table;
    assertMacroParity(remVint, locVint, "macro.vintageAsOf(latestPeriod)");

    const remStrict = await conn
      .attach(vintageAsOf(mkt, vint, { by: "country", periodDate: "period_date", strictBefore: true }).sortBy("id"))
      .collect();
    const locStrict = vintageAsOf(toLocal(mktTbl), toLocal(vintTbl), {
      by: "country",
      periodDate: "period_date",
      strictBefore: true,
    })
      .sortBy("id")
      .collect() as unknown as Table;
    assertMacroParity(remStrict, locStrict, "macro.vintageAsOf(strictBefore)");

    db.exec(`DROP TABLE IF EXISTS ${DB}.macro_loc_fx_pos`);
    db.exec(`DROP TABLE IF EXISTS ${DB}.macro_loc_fx_rates`);
    db.exec(`CREATE TABLE ${DB}.macro_loc_fx_pos (pos String, date Date, currency String, mv Float64, pnl Float64, local_ret Float64) ENGINE = Memory`);
    db.exec(`INSERT INTO ${DB}.macro_loc_fx_pos VALUES
      ('US_EQ', '2025-01-01', 'USD', 1000.0, 50.0, 0.05),
      ('EU_EQ', '2025-01-01', 'EUR', 1000.0, 40.0, 0.04),
      ('JP_EQ', '2025-01-01', 'JPY', 100000.0, 2000.0, 0.02),
      ('US_EQ', '2025-01-03', 'USD', 1020.0, 20.0, 0.02),
      ('EU_EQ', '2025-01-03', 'EUR', 1050.0, 50.0, 0.05),
      ('JP_EQ', '2025-01-03', 'JPY', 101000.0, 1000.0, 0.01)`);
    db.exec(`CREATE TABLE ${DB}.macro_loc_fx_rates (currency String, quote_date Date, spot Float64, fwd Float64, carry Float64) ENGINE = Memory`);
    db.exec(`INSERT INTO ${DB}.macro_loc_fx_rates VALUES
      ('EUR', '2025-01-01', 1.1000, 1.1011, 0.0010),
      ('EUR', '2025-01-02', 1.1220, 1.124244, 0.0020),
      ('JPY', '2025-01-01', 0.0065, 0.006513, 0.0020),
      ('JPY', '2025-01-02', 0.00663, 0.00664326, 0.0020)`);
    const pos = tableRef(DB, "macro_loc_fx_pos", {
      pos: t.String,
      date: t.Date,
      currency: t.String,
      mv: t.Float64,
      pnl: t.Float64,
      local_ret: t.Float64,
    });
    const fx = tableRef(DB, "macro_loc_fx_rates", {
      currency: t.String,
      quote_date: t.Date,
      spot: t.Float64,
      fwd: t.Float64,
      carry: t.Float64,
    });
    const [posTbl, fxTbl] = await Promise.all([conn.attach(pos).collect(), conn.attach(fx).collect()]);

    const fxOpts = {
      value: "mv" as const,
      baseCurrency: "USD",
      asOf: "date" as const,
      time: "quote_date" as const,
      spot: "spot" as const,
      localReturn: "local_ret" as const,
      carryRate: "carry" as const,
    };
    const remFx = await conn.attach(convertCurrency(pos, fx, fxOpts).sortBy("pos", "date")).collect();
    const locFx = convertCurrency(toLocal(posTbl), toLocal(fxTbl), fxOpts)
      .sortBy("pos", "date")
      .collect() as unknown as Table;
    assertMacroParity(remFx as never, locFx, "macro.convertCurrency");
  } finally {
    await conn.disconnect();
    db.exec(`DROP TABLE IF EXISTS ${DB}.macro_loc_fx_pos`);
    db.exec(`DROP TABLE IF EXISTS ${DB}.macro_loc_fx_rates`);
  }
});

test("§5.6, §8.2, L9, L11, L12 [fixture]: #537 macro dual-clock recordedAt/recordedAsOf/vintagePolicy, periodEndSnapshot (#510), and uniform measure roles", async () => {
  // 1. vintageRoles & balanceSheetRoles wire dual-clock recordedAt
  const vr = vintageRoles({ publishedAt: "published_at", recordedAt: "recorded_at", entityKeys: "series_id", value: "val" });
  assert.deepEqual(vr.recordedAt, { column: "recorded_at" });
  const bsr = balanceSheetRoles({ eventTime: "dt", recordedAt: "ingested_at", entityKeys: ["issuer"], stocks: ["debt"], flows: ["ebitda"] });
  assert.deepEqual(bsr.recordedAt, { column: "ingested_at" });

  // 2. vintageAsOf dual-clock: strict blocks post-recordedAsOf backfills, allowBackfill permits them
  db.exec(`DROP TABLE IF EXISTS ${DB}.macro_dc_base`);
  db.exec(`DROP TABLE IF EXISTS ${DB}.macro_dc_vint`);
  db.exec(`CREATE TABLE ${DB}.macro_dc_base (series_id String, dt Date, rec_as_of Date) ENGINE = Memory`);
  db.exec(`INSERT INTO ${DB}.macro_dc_base VALUES ('GDP', '2025-03-15', '2025-03-20'), ('GDP', '2025-03-15', '2025-06-01')`);
  db.exec(`CREATE TABLE ${DB}.macro_dc_vint (series_id String, period_date Date, published_at Date, recorded_at Date, val Float64) ENGINE = Memory`);
  // Initial 2024-Q4 print published 2025-02-01, recorded 2025-02-01 (val = 2.0)
  // Backfilled 2024-Q4 revision with published_at = 2025-03-01 but recorded_at = 2025-05-01 (val = 2.5)
  db.exec(`INSERT INTO ${DB}.macro_dc_vint VALUES
    ('GDP', '2024-12-31', '2025-02-01', '2025-02-01', 2.0),
    ('GDP', '2024-12-31', '2025-03-01', '2025-05-01', 2.5)`);

  const dcBase = tableRef(DB, "macro_dc_base", { series_id: t.String, dt: t.Date, rec_as_of: t.Date });
  const dcVint = tableRef(DB, "macro_dc_vint", {
    series_id: t.String,
    period_date: t.Date,
    published_at: t.Date,
    recorded_at: t.Date,
    val: t.Float64,
  }).withRoles(vintageRoles({ publishedAt: "published_at", recordedAt: "recorded_at", entityKeys: "series_id", value: "val" }));

  const qStrict = vintageAsOf(dcBase, dcVint, {
    asOf: "dt",
    publishedAt: "published_at",
    recordedAt: "recorded_at",
    recordedAsOf: "rec_as_of",
    by: "series_id",
  }).sortBy("rec_as_of");
  assert.equal(qStrict.checkCausal().ok, true, "strict dual-clock vintageAsOf must pass checkCausal()");
  assert.equal(planHash(loadPlan(canonicalize(qStrict.toIR()), { mode: "safe" })), planHash(qStrict.toIR()));
  const strictRows = db.run(qStrict);
  assert.equal(strictRows.length, 2);
  closeTo(strictRows[0]!.val, 2.0, 1e-12, "rec_as_of 2025-03-20 excludes 2025-05-01 backfill");
  closeTo(strictRows[1]!.val, 2.5, 1e-12, "rec_as_of 2025-06-01 sees 2025-05-01 backfill");

  // Static cutoff recordedAsOf
  const qCutoff = vintageAsOf(dcBase, dcVint, {
    asOf: "dt",
    publishedAt: "published_at",
    recordedAt: "recorded_at",
    recordedAsOf: lit("2025-04-01", t.Date),
    by: "series_id",
  });
  assert.equal(qCutoff.checkCausal().ok, true);
  for (const r of db.run(qCutoff)) closeTo(r.val, 2.0, 1e-12, "static cutoff 2025-04-01 blocks 2025-05-01 backfill");

  // allowBackfill permits historical backfill while still enforcing publishedAt <= asOf
  const qBackfill = vintageAsOf(dcBase, dcVint, {
    asOf: "dt",
    publishedAt: "published_at",
    recordedAt: "recorded_at",
    vintagePolicy: "allowBackfill",
    by: "series_id",
  });
  assert.equal(qBackfill.checkCausal({ vintagePolicy: "allowBackfill" }).ok, true);
  for (const r of db.run(qBackfill)) closeTo(r.val, 2.5, 1e-12, "allowBackfill includes 2025-05-01 backfill");

  // 3. periodEndSnapshot() month & quarter (last trading bar vs exact calendar end, including leap-year Feb 29)
  db.exec(`DROP TABLE IF EXISTS ${DB}.macro_daily_pe`);
  db.exec(`CREATE TABLE ${DB}.macro_daily_pe (country String, dt Date, px Float64) ENGINE = Memory`);
  db.exec(`INSERT INTO ${DB}.macro_daily_pe VALUES
    ('US', '2024-02-28', 100.0),
    ('US', '2024-02-29', 101.0),
    ('US', '2024-03-28', 105.0),
    ('US', '2024-04-15', 107.0),
    ('US', '2024-06-28', 112.0),
    ('US', '2024-06-30', 113.0)`);
  const dailyTbl = tableRef(DB, "macro_daily_pe", { country: t.String, dt: t.Date, px: t.Float64 });

  const qMonthLast = dailyTbl.pipe(periodEndSnapshot({ time: "dt", by: "country", period: "month" }));
  assert.equal(planHash(loadPlan(canonicalize(qMonthLast.toIR()), { mode: "safe" })), planHash(qMonthLast.toIR()));
  const monthRows = db.run(qMonthLast);
  assert.deepEqual(
    monthRows.map((r) => [r.period_end, Number(r.px)]),
    [
      ["2024-02-29", 101],
      ["2024-03-31", 105],
      ["2024-04-30", 107],
      ["2024-06-30", 113],
    ],
  );

  const qQtrLast = dailyTbl.pipe(periodEndSnapshot({ time: "dt", by: "country", period: "quarter" }));
  const qtrRows = db.run(qQtrLast);
  assert.deepEqual(
    qtrRows.map((r) => [r.period_end, Number(r.px)]),
    [
      ["2024-03-31", 105],
      ["2024-06-30", 113],
    ],
  );

  const qMonthExact = dailyTbl.pipe(periodEndSnapshot({ time: "dt", by: "country", period: "month", mode: "exact" }));
  const exactMonthRows = db.run(qMonthExact);
  assert.deepEqual(
    exactMonthRows.map((r) => [r.dt, Number(r.px)]),
    [
      ["2024-02-29", 101],
      ["2024-06-30", 113],
    ],
  );

  const qQtrExact = dailyTbl.pipe(periodEndSnapshot({ time: "dt", by: "country", period: "quarter", mode: "exact" }));
  const exactQtrRows = db.run(qQtrExact);
  assert.deepEqual(
    exactQtrRows.map((r) => [r.dt, Number(r.px)]),
    [["2024-06-30", 113]],
  );

  // LocalFrame parity for periodEndSnapshot
  const conn = await connect({ url: "http://127.0.0.1:8123", transport: db.transport() });
  try {
    const dailyData = await conn.attach(dailyTbl).collect();
    const dailyLoc = toLocal(dailyData) as never as typeof dailyTbl;
    assertMacroParity(
      await conn.attach(qMonthLast).collect(),
      dailyLoc.pipe(periodEndSnapshot({ time: "dt", by: "country", period: "month" })).collect() as unknown as Table,
      "macro.periodEndSnapshot(month,last)",
    );
    assertMacroParity(
      await conn.attach(qQtrLast).collect(),
      dailyLoc.pipe(periodEndSnapshot({ time: "dt", by: "country", period: "quarter" })).collect() as unknown as Table,
      "macro.periodEndSnapshot(quarter,last)",
    );
    assertMacroParity(
      await conn.attach(qQtrExact).collect(),
      dailyLoc.pipe(periodEndSnapshot({ time: "dt", by: "country", period: "quarter", mode: "exact" })).collect() as unknown as Table,
      "macro.periodEndSnapshot(quarter,exact)",
    );
  } finally {
    await conn.disconnect();
    db.exec(`DROP TABLE IF EXISTS ${DB}.macro_dc_base`);
    db.exec(`DROP TABLE IF EXISTS ${DB}.macro_dc_vint`);
    db.exec(`DROP TABLE IF EXISTS ${DB}.macro_daily_pe`);
  }

  // 4. Uniform derived output measure roles block unsafe naive rollup/averaging (L12)
  const mwFrame = tableRef(DB, "macro_debt_sched", {
    issuer: t.String,
    bucket: t.String,
    principal: t.Float64,
    coupon: t.Float64,
  }).pipe(maturityWall({ bucket: "bucket", principal: "principal", coupon: "coupon", by: "issuer", refiRate: 0.06 }));
  assert.throws(() => mwFrame.pipe(rollup({ by: [], columns: ["weighted_avg_coupon"] })), /E-ROLE/);
  assert.throws(() => mwFrame.agg((r) => ({ bad: r.share_of_total.mean() })), /E-ROLE/);
  assert.match(mwFrame.pipe(rollup({ by: [], columns: ["maturing_principal", "rate_reset_shock"] })).sql().sql, /\bsum(?:OrNull)?\(/i);

  const regFrame = tableRef(DB, "macro_reg_ret", { regime: t.String, ret: t.Float64 }).pipe(
    regimeAttribution({ regime: "regime", returns: "ret" }),
  );
  assert.throws(() => regFrame.pipe(rollup({ by: [], columns: ["sharpe"] })), /E-ROLE/);
  assert.throws(() => regFrame.pipe(rollup({ by: [], columns: ["ann_vol"] })), /E-ROLE/);
  assert.throws(() => regFrame.agg((r) => ({ bad: r.cagr.mean() })), /E-ROLE/);
  assert.match(regFrame.pipe(rollup({ by: [], columns: ["obs"] })).sql().sql, /\bsum(?:OrNull)?\(/i);

  const surpFrame = tableRef(DB, "macro_surp_t", { dt: t.Date, act: t.Float64, cons: t.Float64 })
    .withRoles({ eventTime: "dt", uniqueOrder: true })
    .pipe(macroSurprise({ actual: "act", expected: "cons", on: "dt", rows: 4 }));
  assert.throws(() => surpFrame.agg((r) => ({ bad: r.surprise_z.mean() })), /E-ROLE/);
  assert.equal(macro.periodEndSnapshot, periodEndSnapshot);
});

test("§5.6, L9, L11, L12 [fixture]: (decision 0190, #573) macro curried vintageAsOf, role defaults (entityKeys/eventTime/by:[]), and uniform on alias", async () => {
  db.exec(`DROP TABLE IF EXISTS ${DB}.m573_base`);
  db.exec(`DROP TABLE IF EXISTS ${DB}.m573_vint`);
  db.exec(`DROP TABLE IF EXISTS ${DB}.m573_reg`);
  db.exec(`DROP TABLE IF EXISTS ${DB}.m573_mw`);
  db.exec(`CREATE TABLE ${DB}.m573_base (country String, dt Date, px Float64) ENGINE = Memory`);
  db.exec(`INSERT INTO ${DB}.m573_base VALUES
    ('US', '2025-01-15', 100.0), ('US', '2025-01-31', 102.0), ('US', '2025-02-28', 105.0),
    ('EU', '2025-01-15', 200.0), ('EU', '2025-01-31', 204.0)`);
  db.exec(`CREATE TABLE ${DB}.m573_vint (country String, period_date Date, pub Date, val Float64) ENGINE = Memory`);
  db.exec(`INSERT INTO ${DB}.m573_vint VALUES
    ('US', '2024-12-31', '2025-01-10', 2.5), ('US', '2024-12-31', '2025-01-25', 2.8),
    ('EU', '2024-12-31', '2025-01-12', 1.4)`);
  db.exec(`CREATE TABLE ${DB}.m573_reg (desk String, regime String, ret Float64) ENGINE = Memory`);
  db.exec(`INSERT INTO ${DB}.m573_reg VALUES
    ('D1', 'Goldilocks', 0.01), ('D1', 'Goldilocks', 0.02),
    ('D2', 'Goldilocks', -0.01), ('D2', 'Goldilocks', -0.02)`);
  db.exec(`CREATE TABLE ${DB}.m573_mw (issuer String, bucket String, principal Float64, coupon Float64) ENGINE = Memory`);
  db.exec(`INSERT INTO ${DB}.m573_mw VALUES
    ('A', '2026', 100, 0.04), ('A', '2027', 300, 0.05),
    ('B', '2026', 200, 0.06)`);

  try {
    const baseTbl = tableRef(DB, "m573_base", { country: t.String, dt: t.Date, px: t.Float64 }).withRoles({
      entityKeys: ["country"],
      eventTime: "dt",
      uniqueOrder: true,
    });
    const vintTbl = tableRef(DB, "m573_vint", { country: t.String, period_date: t.Date, pub: t.Date, val: t.Float64 }).withRoles({
      entityKeys: ["country"],
      knownAt: { column: "pub" },
    });

    // 1. Curried vintageAsOf(vintTbl, opts?) + role defaults (asOf <- eventTime, publishedAt <- knownAt, by <- shared entityKeys)
    const directExplicit = vintageAsOf(baseTbl, vintTbl, {
      by: "country",
      asOf: "dt",
      publishedAt: "pub",
      periodDate: "period_date",
    }).sortBy("country", "dt");
    const pipedRoles = baseTbl.pipe(vintageAsOf(vintTbl)).sortBy("country", "dt");
    const pipedOn = baseTbl
      .pipe(vintageAsOf(vintTbl, { on: "dt", publishedAt: "pub", by: "country" }))
      .sortBy("country", "dt");
    assert.equal(planHash(pipedRoles.toIR()), planHash(directExplicit.toIR()));
    assert.equal(planHash(pipedOn.toIR()), planHash(directExplicit.toIR()));
    assert.equal(pipedRoles.checkCausal().ok, true);
    const rowsVint = db.run(pipedRoles);
    assert.equal(rowsVint.length, 5);
    const usJan15 = rowsVint.find((r) => r.country === "US" && r.dt === "2025-01-15")!;
    const usJan31 = rowsVint.find((r) => r.country === "US" && r.dt === "2025-01-31")!;
    closeTo(usJan15.val, 2.5);
    closeTo(usJan31.val, 2.8);

    // Eager validation on curried vintageAsOf + mutual exclusion of on/asOf
    assert.throws(
      () => vintageAsOf(vintTbl, { bogus: 1 } as never),
      (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE",
    );
    assert.throws(
      () => vintageAsOf(baseTbl, vintTbl, { on: "dt", asOf: "dt" } as never),
      (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE",
    );
    assert.throws(
      () => vintageAsOf(vintTbl, { on: "dt", asOf: "dt" } as Record<string, unknown>),
      (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE",
    );

    // LocalFrame parity for curried and direct vintageAsOf without casts (H-37, decision 0223)
    const conn = await connect({ url: "http://127.0.0.1:8123", transport: db.transport() });
    try {
      const [bData, vData] = await Promise.all([conn.attach(baseTbl).collect(), conn.attach(vintTbl).collect()]);
      const bLoc = toLocal(bData);
      const vLoc = toLocal(vData);
      const locPiped = bLoc.pipe(vintageAsOf(vLoc, { by: "country", on: "dt", publishedAt: "pub", periodDate: "period_date" })).sortBy("country", "dt");
      const locDirect = vintageAsOf(bLoc, vLoc, { by: "country", on: "dt", publishedAt: "pub", periodDate: "period_date" }).sortBy("country", "dt");
      const _checkVintPiped: LocalFrame<any> = locPiped;
      const _checkVintDirect: LocalFrame<any> = locDirect;
      void _checkVintPiped;
      void _checkVintDirect;
      assert.equal(locPiped.collect().numRows, 5);
      assert.deepEqual(locDirect.collect().toObjects(), locPiped.collect().toObjects());
    } finally {
      await conn.disconnect();
    }

    // 2. periodEndSnapshot: `on` alias + `entityKeys` role default + explicit `by: []` ungrouped
    const peRole = baseTbl.pipe(periodEndSnapshot({ period: "month" }));
    const peExplicit = baseTbl.pipe(periodEndSnapshot({ time: "dt", by: "country", period: "month" }));
    const peOn = baseTbl.pipe(periodEndSnapshot({ on: "dt", by: "country", period: "month" }));
    assert.equal(planHash(peRole.toIR()), planHash(peExplicit.toIR()));
    assert.equal(planHash(peOn.toIR()), planHash(peExplicit.toIR()));
    const peUngrouped = db.run(baseTbl.pipe(periodEndSnapshot({ on: "dt", by: [], period: "month" })));
    assert.equal(peUngrouped.length, 2, "explicit by: [] collapses across countries to 1 row per month");
    assert.throws(
      () => baseTbl.pipe(periodEndSnapshot({ on: "dt", time: "dt", period: "month" } as never)),
      (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE",
    );

    // 3. regimeAttribution & maturityWall: `entityKeys` default vs explicit `by: []`
    const regTbl = tableRef(DB, "m573_reg", { desk: t.String, regime: t.String, ret: t.Float64 }).withRoles({
      entityKeys: ["desk"],
    });
    assert.equal(db.run(regTbl.pipe(regimeAttribution({ regime: "regime", returns: "ret" }))).length, 2);
    assert.equal(db.run(regTbl.pipe(regimeAttribution({ regime: "regime", returns: "ret", by: [] }))).length, 1);

    const mwTbl = tableRef(DB, "m573_mw", { issuer: t.String, bucket: t.String, principal: t.Float64, coupon: t.Float64 }).withRoles({
      entityKeys: ["issuer"],
    });
    const mwRoleRows = db.run(mwTbl.pipe(maturityWall({ bucket: "bucket", principal: "principal", coupon: "coupon" })));
    assert.equal(mwRoleRows.length, 3, "defaults by from entityKeys ['issuer'] -> (A,2026), (A,2027), (B,2026)");
    const mwGlobalRows = db.run(mwTbl.pipe(maturityWall({ bucket: "bucket", principal: "principal", coupon: "coupon", by: [] })));
    assert.equal(mwGlobalRows.length, 2, "explicit by: [] aggregates across issuers -> 2026, 2027");

    // 4. convertCurrency rejects simultaneous `on` + `asOf`
    assert.throws(
      () => convertCurrency(baseTbl, vintTbl, { value: "px", baseCurrency: "USD", on: "dt", asOf: "dt" } as never),
      (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE",
    );
  } finally {
    db.exec(`DROP TABLE IF EXISTS ${DB}.m573_base`);
    db.exec(`DROP TABLE IF EXISTS ${DB}.m573_vint`);
    db.exec(`DROP TABLE IF EXISTS ${DB}.m573_reg`);
    db.exec(`DROP TABLE IF EXISTS ${DB}.m573_mw`);
  }
});

test("§5.6, L1, L10 [fixture]: dual-mode macro transforms match pipe SQL, preserve Frame/LocalFrame types, and reject invalid arguments (#628, decision 0220)", () => {
  const peFrame = tableRef(DB, "m628_pe", {
    country: t.String,
    date: t.Date,
    val: t.Float64,
  }).withRoles({ eventTime: "date", entityKeys: ["country"], uniqueOrder: true });

  const surpFrame = tableRef(DB, "m628_surp", {
    series: t.String,
    date: t.Date,
    actual: t.Float64,
    expected: t.Float64,
  }).withRoles({ eventTime: "date", entityKeys: ["series"], uniqueOrder: true });

  const regFrame = tableRef(DB, "m628_reg", {
    desk: t.String,
    regime: t.String,
    ret: t.Float64,
  }).withRoles({ entityKeys: ["desk"] });

  const mwFrame = tableRef(DB, "m628_mw", {
    issuer: t.String,
    bucket: t.String,
    principal: t.Float64,
    coupon: t.Float64,
  }).withRoles({ entityKeys: ["issuer"] });

  const peOpts = { period: "month", on: "date", by: "country" } as const;
  const surpOpts = { actual: "actual", expected: "expected", on: "date", by: "series", rows: 3, minPeriods: 2 } as const;
  const regOpts = { regime: "regime", returns: "ret", by: "desk" } as const;
  const mwOpts = { bucket: "bucket", principal: "principal", coupon: "coupon", by: "issuer" } as const;

  const pairs = [
    [periodEndSnapshot(peFrame), peFrame.pipe(periodEndSnapshot())],
    [periodEndSnapshot(peFrame, peOpts), peFrame.pipe(periodEndSnapshot(peOpts))],
    [macroSurprise(surpFrame, surpOpts), surpFrame.pipe(macroSurprise(surpOpts))],
    [regimeAttribution(regFrame, regOpts), regFrame.pipe(regimeAttribution(regOpts))],
    [maturityWall(mwFrame, mwOpts), mwFrame.pipe(maturityWall(mwOpts))],
  ] as const;

  for (const [direct, piped] of pairs) {
    assert.deepEqual(direct.sql(), piped.sql());
    assert.equal(planHash(direct.toIR()), planHash(piped.toIR()));
  }

  // LocalFrame preservation & execution parity across all 4 transforms
  const locPe = toLocal(
    fromRows(
      [
        { country: "US", date: "2026-01-10", val: 10 },
        { country: "US", date: "2026-01-31", val: 12 },
        { country: "US", date: "2026-02-28", val: 15 },
      ],
      { columns: { country: t.String, date: t.Date, val: t.Float64 } },
    ),
  ).withRoles({ eventTime: "date", entityKeys: ["country"], uniqueOrder: true });

  const locSurp = toLocal(
    fromRows(
      [
        { series: "CPI", date: "2026-01-01", actual: 3.1, expected: 3.0 },
        { series: "CPI", date: "2026-02-01", actual: 2.8, expected: 3.0 },
        { series: "CPI", date: "2026-03-01", actual: 3.3, expected: 3.0 },
      ],
      { columns: { series: t.String, date: t.Date, actual: t.Float64, expected: t.Float64 } },
    ),
  ).withRoles({ eventTime: "date", entityKeys: ["series"], uniqueOrder: true });

  const locReg = toLocal(
    fromRows(
      [
        { desk: "rates", regime: "goldilocks", ret: 0.02 },
        { desk: "rates", regime: "goldilocks", ret: 0.01 },
        { desk: "rates", regime: "stagflation", ret: -0.01 },
      ],
      { columns: { desk: t.String, regime: t.String, ret: t.Float64 } },
    ),
  );

  const locMw = toLocal(
    fromRows(
      [
        { issuer: "ACME", bucket: "2026", principal: 100, coupon: 0.05 },
        { issuer: "ACME", bucket: "2027", principal: 200, coupon: 0.06 },
      ],
      { columns: { issuer: t.String, bucket: t.String, principal: t.Float64, coupon: t.Float64 } },
    ),
  );

  const lPe: LocalFrame<any> = periodEndSnapshot(locPe);
  const lSurp: LocalFrame<any> = macroSurprise(locSurp, surpOpts);
  const lReg: LocalFrame<any> = regimeAttribution(locReg, regOpts);
  const lMw: LocalFrame<any> = maturityWall(locMw, mwOpts);

  assert.deepEqual(lPe.collect().toObjects(), locPe.pipe(periodEndSnapshot()).collect().toObjects());
  assert.deepEqual(lSurp.collect().toObjects(), locSurp.pipe(macroSurprise(surpOpts)).collect().toObjects());
  assert.deepEqual(lReg.collect().toObjects(), locReg.pipe(regimeAttribution(regOpts)).collect().toObjects());
  assert.deepEqual(lMw.collect().toObjects(), locMw.pipe(maturityWall(mwOpts)).collect().toObjects());

  // Invalid arguments reject cleanly with E-TYPE
  for (const fn of [periodEndSnapshot, macroSurprise, regimeAttribution, maturityWall] as const) {
    assert.equal(codeOf(() => (fn as (...a: unknown[]) => unknown)(42, {})), "E-TYPE");
    assert.equal(codeOf(() => (fn as (...a: unknown[]) => unknown)(peFrame, { bogus: 1 })), "E-TYPE");
    assert.equal(codeOf(() => (fn as (...a: unknown[]) => unknown)(peFrame, {}, "extra")), "E-TYPE");
  }
  assert.equal(codeOf(() => (macroSurprise as (...a: unknown[]) => unknown)(surpFrame)), "E-TYPE");
  assert.equal(codeOf(() => (regimeAttribution as (...a: unknown[]) => unknown)(regFrame)), "E-TYPE");
  assert.equal(codeOf(() => (maturityWall as (...a: unknown[]) => unknown)(mwFrame)), "E-TYPE");
});

test("§5.6, §5.7, L1 [fixture]: (#669, decision 0223) macro.vintageAsOf and macro.convertCurrency accept LocalFrame pairs, preserve LocalFrame types, and reject mixed Frame/LocalFrame (H-37)", () => {
  const srvBase = tableRef(DB, "m669_base", { country: t.String, date: t.Date, currency: t.String, nav: t.Float64 });
  const srvVint = tableRef(DB, "m669_vint", { country: t.String, published_at: t.Date, period_date: t.Date, cpi: t.Float64 });
  const srvFx = tableRef(DB, "m669_fx", { currency: t.String, date: t.Date, spot: t.Float64 });

  const locBase = toLocal(
    fromRows(
      [
        { country: "US", date: "2026-01-15", currency: "USD", nav: 100 },
        { country: "DE", date: "2026-01-15", currency: "EUR", nav: 100 },
      ],
      { columns: { country: t.String, date: t.Date, currency: t.String, nav: t.Float64 } },
    ),
  );
  const locVint = toLocal(
    fromRows(
      [
        { country: "US", published_at: "2026-01-10", period_date: "2025-12-01", cpi: 3.1 },
        { country: "DE", published_at: "2026-01-10", period_date: "2025-12-01", cpi: 2.4 },
      ],
      { columns: { country: t.String, published_at: t.Date, period_date: t.Date, cpi: t.Float64 } },
    ),
  );
  const locFx = toLocal(
    fromRows(
      [{ currency: "EUR", date: "2026-01-10", spot: 1.1 }],
      { columns: { currency: t.String, date: t.Date, spot: t.Float64 } },
    ),
  );

  const locVDirect = vintageAsOf(locBase, locVint, { by: "country", on: "date" });
  const locVPiped = locBase.pipe(vintageAsOf(locVint, { by: "country", on: "date" }));
  const locFxConv = convertCurrency(locBase, locFx, { value: "nav", baseCurrency: "USD" });

  const _checkVDirect: LocalFrame<any> = locVDirect;
  const _checkVPiped: LocalFrame<any> = locVPiped;
  const _checkFxConv: LocalFrame<any> = locFxConv;
  void _checkVDirect;
  void _checkVPiped;
  void _checkFxConv;

  assert.equal(locVDirect.collect().numRows, 2);
  assert.deepEqual(locVDirect.sortBy("country").collect().toObjects(), locVPiped.sortBy("country").collect().toObjects());
  const fxRows = locFxConv.sortBy("country").collect().toObjects();
  assert.ok(Math.abs(Number(fxRows[0]!.nav_usd) - 110) < 1e-12); // DE EUR 100 * 1.1
  assert.ok(Math.abs(Number(fxRows[1]!.nav_usd) - 100) < 1e-12); // US USD 100 * 1.0

  // @ts-expect-error cannot mix server Frame base with LocalFrame macroSeries
  const _badVintMix1 = (): unknown => vintageAsOf(srvBase, locVint, { by: "country" });
  // @ts-expect-error cannot mix LocalFrame base with server Frame macroSeries
  const _badVintMix2 = (): unknown => vintageAsOf(locBase, srvVint, { by: "country" });
  // @ts-expect-error cannot pipe server Frame base into LocalFrame curried vintageAsOf
  const _badVintMix3 = (): unknown => srvBase.pipe(vintageAsOf(locVint, { by: "country" }));
  // @ts-expect-error cannot mix server Frame base with LocalFrame fxRates
  const _badFxMix1 = (): unknown => convertCurrency(srvBase, locFx, { value: "nav", baseCurrency: "USD" });
  // @ts-expect-error cannot mix LocalFrame base with server Frame fxRates
  const _badFxMix2 = (): unknown => convertCurrency(locBase, srvFx, { value: "nav", baseCurrency: "USD" });
  assert.equal(typeof _badVintMix1, "function");
  assert.equal(typeof _badVintMix2, "function");
  assert.equal(typeof _badVintMix3, "function");
  assert.equal(typeof _badFxMix1, "function");
  assert.equal(typeof _badFxMix2, "function");
});

test("§5.6, L1, L10 [fixture]: (#676, decision 0228) macro.convertCurrency supports curried base.pipe(convertCurrency(fxRates, opts)) on Frame and LocalFrame", () => {
  const srvBase = tableRef(DB, "m676_base", { country: t.String, date: t.Date, currency: t.String, nav: t.Float64 });
  const srvFx = tableRef(DB, "m676_fx", { currency: t.String, date: t.Date, spot: t.Float64 });
  const opts = { value: "nav", baseCurrency: "USD" } as const;

  const directSrv = convertCurrency(srvBase, srvFx, opts);
  const pipedSrv = srvBase.pipe(convertCurrency(srvFx, opts));
  assert.deepEqual(directSrv.sql(), pipedSrv.sql());
  assert.equal(planHash(directSrv.toIR()), planHash(pipedSrv.toIR()));

  const locBase = toLocal(
    fromRows(
      [
        { country: "US", date: "2026-01-15", currency: "USD", nav: 100 },
        { country: "DE", date: "2026-01-15", currency: "EUR", nav: 100 },
      ],
      { columns: { country: t.String, date: t.Date, currency: t.String, nav: t.Float64 } },
    ),
  );
  const locFx = toLocal(
    fromRows([{ currency: "EUR", date: "2026-01-10", spot: 1.1 }], {
      columns: { currency: t.String, date: t.Date, spot: t.Float64 },
    }),
  );

  const locDirect = convertCurrency(locBase, locFx, opts);
  const locPiped = locBase.pipe(convertCurrency(locFx, opts));
  const _checkLocPiped: LocalFrame<any> = locPiped;
  void _checkLocPiped;
  assert.deepEqual(locDirect.sortBy("country").collect().toObjects(), locPiped.sortBy("country").collect().toObjects());

  // @ts-expect-error cannot pipe server Frame base into LocalFrame curried convertCurrency
  const _badCurriedMix = (): unknown => srvBase.pipe(convertCurrency(locFx, opts));
  assert.equal(typeof _badCurriedMix, "function");

  // Runtime validation in curried mode: missing opts, non-Frame, unknown options, bad options, extra args
  assert.equal(codeOf(() => (convertCurrency as (...a: unknown[]) => unknown)()), "E-TYPE");
  assert.equal(codeOf(() => (convertCurrency as (...a: unknown[]) => unknown)(srvFx)), "E-TYPE");
  assert.equal(codeOf(() => (convertCurrency as (...a: unknown[]) => unknown)(srvBase, srvFx)), "E-TYPE");
  assert.equal(codeOf(() => (convertCurrency as (...a: unknown[]) => unknown)(srvFx, undefined)), "E-TYPE");
  assert.equal(codeOf(() => (convertCurrency as (...a: unknown[]) => unknown)(42, opts)), "E-TYPE");
  assert.equal(codeOf(() => (convertCurrency as (...a: unknown[]) => unknown)(srvFx, { ...opts, bogus: 1 })), "E-TYPE");
  assert.equal(codeOf(() => (convertCurrency as (...a: unknown[]) => unknown)(srvFx, { value: "nav", baseCurrency: "" })), "E-TYPE");
  assert.equal(codeOf(() => (convertCurrency as (...a: unknown[]) => unknown)(srvFx, { ...opts, carryRate: "c", forward: "f" })), "E-TYPE");
  assert.equal(codeOf(() => (convertCurrency as (...a: unknown[]) => unknown)(srvBase, srvFx, opts, "extra")), "E-TYPE");
  assert.equal(codeOf(() => (convertCurrency(srvFx, opts) as (...a: unknown[]) => unknown)(42)), "E-TYPE");
});





test("L12 [fixture]: (Wave E2, #735) macro role-defaulted transforms preserve entityKeys statically when by is omitted and drop them on by: []", () => {
  db.exec(`DROP TABLE IF EXISTS ${DB}.m735_reg`);
  db.exec(`DROP TABLE IF EXISTS ${DB}.m735_mw`);
  db.exec(`CREATE TABLE ${DB}.m735_reg (desk String, book String, regime String, ret Float64) ENGINE = Memory`);
  db.exec(`INSERT INTO ${DB}.m735_reg VALUES
    ('D1', 'B1', 'Goldilocks', 0.01), ('D1', 'B1', 'Goldilocks', 0.02),
    ('D2', 'B2', 'Goldilocks', -0.01), ('D2', 'B2', 'Goldilocks', -0.02)`);
  db.exec(`CREATE TABLE ${DB}.m735_mw (issuer String, desk String, bucket String, principal Float64, coupon Float64) ENGINE = Memory`);
  db.exec(`INSERT INTO ${DB}.m735_mw VALUES
    ('A', 'D1', '2026', 100, 0.04), ('A', 'D1', '2027', 300, 0.05),
    ('B', 'D2', '2026', 200, 0.06)`);

  try {
    // 1. macro.regimeAttribution: omitted by inherits entityKeys; by: [] drops it; explicit by overrides; plain frame stays ungrouped
    const regPlain = tableRef(DB, "m735_reg", { desk: t.String, book: t.String, regime: t.String, ret: t.Float64 });
    const regRoled = regPlain.withRoles({ entityKeys: ["desk"] });

    const regRole = regimeAttribution(regRoled, { regime: "regime", returns: "ret" })
      .select("desk", "regime", "sharpe")
      .sortBy("desk", "regime");
    assert.equal(db.run(regRole).length, 2);
    assert.equal(
      planHash(regimeAttribution(regRoled, { regime: "regime", returns: "ret" }).toIR()),
      planHash(regimeAttribution(regRoled, { regime: "regime", returns: "ret", by: "desk" }).toIR()),
    );
    const regEmpty = regimeAttribution(regRoled, { regime: "regime", returns: "ret", by: [] });
    // @ts-expect-error explicit by: [] drops entityKeys column 'desk'
    assert.throws(() => regEmpty.sortBy("desk"), /E-NAME/);
    assert.equal(db.run(regEmpty).length, 1);
    const regBook = regimeAttribution(regRoled, { regime: "regime", returns: "ret", by: "book" }).sortBy("book", "regime");
    // @ts-expect-error explicit by: 'book' replaces entityKeys column 'desk'
    assert.throws(() => regBook.sortBy("desk"), /E-NAME/);
    assert.equal(db.run(regBook).length, 2);
    const regPlainOut = regimeAttribution(regPlain, { regime: "regime", returns: "ret" });
    // @ts-expect-error unannotated frame remains ungrouped by desk when by is omitted
    assert.throws(() => regPlainOut.sortBy("desk"), /E-NAME/);
    assert.equal(db.run(regPlainOut).length, 1);

    // 2. macro.maturityWall: omitted by inherits entityKeys; by: [] drops it; explicit by overrides; plain frame stays ungrouped
    const mwPlain = tableRef(DB, "m735_mw", {
      issuer: t.String,
      desk: t.String,
      bucket: t.String,
      principal: t.Float64,
      coupon: t.Float64,
    });
    const mwRoled = mwPlain.withRoles({ entityKeys: ["issuer"] });

    const mwRole = maturityWall(mwRoled, { bucket: "bucket", principal: "principal", coupon: "coupon" })
      .select("issuer", "bucket", "maturing_principal")
      .sortBy("issuer", "bucket");
    assert.equal(db.run(mwRole).length, 3);
    assert.equal(
      planHash(maturityWall(mwRoled, { bucket: "bucket", principal: "principal", coupon: "coupon" }).toIR()),
      planHash(maturityWall(mwRoled, { bucket: "bucket", principal: "principal", coupon: "coupon", by: "issuer" }).toIR()),
    );
    const mwEmpty = maturityWall(mwRoled, { bucket: "bucket", principal: "principal", coupon: "coupon", by: [] });
    // @ts-expect-error explicit by: [] drops entityKeys column 'issuer'
    assert.throws(() => mwEmpty.sortBy("issuer"), /E-NAME/);
    assert.equal(db.run(mwEmpty).length, 2);
    const mwDesk = maturityWall(mwRoled, { bucket: "bucket", principal: "principal", coupon: "coupon", by: "desk" }).sortBy("desk", "bucket");
    // @ts-expect-error explicit by: 'desk' replaces entityKeys column 'issuer'
    assert.throws(() => mwDesk.sortBy("issuer"), /E-NAME/);
    assert.equal(db.run(mwDesk).length, 3);
    const mwPlainOut = maturityWall(mwPlain, { bucket: "bucket", principal: "principal", coupon: "coupon" });
    // @ts-expect-error unannotated frame remains ungrouped by issuer when by is omitted
    assert.throws(() => mwPlainOut.sortBy("issuer"), /E-NAME/);
    assert.equal(db.run(mwPlainOut).length, 2);

    // 3. macro.vintageAsOf: shared entityKeys deduplicate join column statically; explicit by: [] keeps _right suffix
    const baseTbl = tableRef(DB, "m735_base", { country: t.String, dt: t.Date, px: t.Float64 })
      .withRoles({ entityKeys: ["country"], eventTime: "dt", uniqueOrder: true });
    const vintTbl = tableRef(DB, "m735_vint", { country: t.String, period_date: t.Date, pub: t.Date, val: t.Float64 })
      .withRoles({ entityKeys: ["country"], knownAt: { column: "pub" } });
    const vRole = vintageAsOf(baseTbl, vintTbl).select("country", "dt", "val");
    // @ts-expect-error inherited join key 'country' is deduplicated, so 'country_right' is not emitted
    assert.throws(() => vintageAsOf(baseTbl, vintTbl).select("country_right"), /E-NAME/);
    assert.equal(
      planHash(vintageAsOf(baseTbl, vintTbl).toIR()),
      planHash(vintageAsOf(baseTbl, vintTbl, { by: "country" }).toIR()),
    );
    const vUngrouped = vintageAsOf(baseTbl, vintTbl, { by: [] }).select("country", "country_right", "val");
    assert.equal(vRole.checkCausal().ok, true);
    assert.ok(vRole.sql().sql.includes("AS `country`"));
    assert.ok(vUngrouped.sql().sql.includes("country_right"));
  } finally {
    db.exec(`DROP TABLE IF EXISTS ${DB}.m735_reg`);
    db.exec(`DROP TABLE IF EXISTS ${DB}.m735_mw`);
  }
});
