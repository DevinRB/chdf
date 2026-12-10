// SYN3 (#267, #168, decision 0082): declarative semantic model (`chdf/model`),
// named measures, derived dimensions, declared m:1 relations with §8.4 fan-out
// refusal, role-driven rollup(), validated JSON AnalyticalRequest (L8, L11),
// snapshot/d.ts round-trip, and live ClickHouse execution.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import * as core from "../src/index.ts";
import {
  ChdfError,
  canonicalize,
  catalog,
  connect,
  count,
  desc,
  expr,
  law,
  loadPlan,
  planHash,
  t,
  tableRef,
  where,
  type CatalogSnapshot,
} from "../src/index.ts";
import * as modelEntry from "../src/model.ts";
import { createModel, fromRequest, rollup, semanticOverlay, summarize, validateRequest } from "../src/model.ts";
import { snapshotOf, typesOf } from "../src/pull.ts";
import { balanceSheetRoles, vintageRoles } from "../src/packs/macro.ts";
import { Engine } from "../dogfood/engine.ts";
import { db as dogfoodDb, sdb as dogfoodSdb, semantic as dogfoodSemantic } from "../dogfood/model.ts";
import { bundleEntry } from "../tools/budgets.ts";

const codeOf = (fn: () => unknown): string => {
  try {
    fn();
    return "no error";
  } catch (error) {
    if (error instanceof ChdfError) return error.code;
    throw error;
  }
};

// ---- 1. Entry point & bundle isolation (§3.2) ---------------------------------------------

test("§3.2: semantic model functions are exported from core chdf, ./model subpath is removed, and chdf/sealed carries zero bytes of src/model.ts", async () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { exports: Record<string, { types: string; import: string }> };
  assert.equal(pkg.exports["./model"], undefined, "./model subpath was folded into core chdf (decision 0097)");
  assert.deepEqual(Object.keys(modelEntry).sort(), ["createModel", "fromRequest", "rollup", "semanticOverlay", "summarize", "validateRequest"]);
  for (const name of Object.keys(modelEntry)) {
    assert.equal((core as Record<string, unknown>)[name], (modelEntry as Record<string, unknown>)[name], `${name} must be exported from core chdf`);
  }
  const { metafile: sealedMeta } = await bundleEntry("sealed");
  assert.ok(!Object.keys(sealedMeta.inputs).some((path) => path.endsWith("src/model.ts")), "chdf/sealed bundle must not include src/model.ts");
});

// ---- 2. Snapshot serialization, pull, typesOf & validation (L8, L11, L14) -----------------

test("§4.3, L11 [fixture]: semanticOverlay -> snapshotOf -> typesOf -> catalog -> createModel round-trips cleanly and refuses raw/invalid snapshot semantics", () => {
  const orders = tableRef("shop", "orders", {
    id: t.UInt32,
    cust_id: t.UInt32,
    amount: t.Float64,
    status: t.String,
    ts: t.DateTime("UTC"),
  });
  const customers = tableRef("shop", "customers", {
    id: t.UInt32,
    region: t.String,
  });

  const overlays = semanticOverlay(
    { shop: { orders, customers } },
    {
      shop: {
        orders: {
          measures: {
            revenue: expr`sum(amount)`,
            orders: count(),
            paid: count().where(where`status = 'paid'`),
          },
          dimensions: (r) => ({
            hour: r.ts.dt.hour(),
          }),
          relations: {
            customer: { to: { table: "customers" }, on: { cust_id: "id" }, expect: "m:1" },
          },
        },
      },
    },
  );
  assert.equal(overlays.length, 1);

  const baseInput = {
    serverVersion: "26.8.0",
    pulledAt: "2026-11-30T00:00:00Z",
    tables: [
      { database: "shop", name: "orders", engine: "Memory", comment: "" },
      { database: "shop", name: "customers", engine: "Memory", comment: "" },
    ],
    columns: [
      { database: "shop", table: "orders", name: "id", type: "UInt32", comment: "", position: "1" },
      { database: "shop", table: "orders", name: "cust_id", type: "UInt32", comment: "", position: "2" },
      { database: "shop", table: "orders", name: "amount", type: "Float64", comment: "", position: "3" },
      { database: "shop", table: "orders", name: "status", type: "String", comment: "", position: "4" },
      { database: "shop", table: "orders", name: "ts", type: "DateTime('UTC')", comment: "", position: "5" },
      { database: "shop", table: "customers", name: "id", type: "UInt32", comment: "", position: "1" },
      { database: "shop", table: "customers", name: "region", type: "String", comment: "", position: "2" },
    ],
  };

  // Without semantics: typesOf emits no Semantics type (zero diff on existing snapshots).
  const plainSnap = snapshotOf(baseInput);
  assert.ok(!typesOf(plainSnap, "Shop", "../src/index.ts").includes("ShopSemantics"));

  // With semantics: snapshotOf embeds them, typesOf emits ShopSemantics, and catalog() -> createModel() replays them.
  const snap = snapshotOf({ ...baseInput, semantics: overlays });
  const dts = typesOf(snap, "Shop", "../src/index.ts");
  assert.match(dts, /export type ShopSemantics = \{/);
  assert.match(dts, /readonly measures: "revenue" \| "orders" \| "paid";/);
  assert.match(dts, /readonly dimensions: "hour";/);
  assert.match(dts, /readonly relations: \{ readonly customer: "shop\.customers" \};/);

  const cat = catalog(JSON.parse(JSON.stringify(snap)) as CatalogSnapshot);
  const m = createModel(cat, { shop: { customers: { unique: ["id"] } } });
  assert.deepEqual(m.db["shop"]!["orders"]!.measures, ["revenue", "orders", "paid"]);
  assert.deepEqual(m.db["shop"]!["orders"]!.dimensions, ["hour"]);
  assert.deepEqual(m.db["shop"]!["orders"]!.relations, ["customer"]);

  const viaModel = m.db["shop"]!["orders"]!.summarize({
    by: ["customer.region", "hour"],
    measures: ["revenue", "orders", "paid"],
  });
  const plan = viaModel.toIR();
  const loaded = loadPlan(canonicalize(plan), { mode: "safe" });
  assert.equal(planHash(loaded), planHash(plan));

  // Snapshot validation refuses raw SQL fragments, duplicate names, unknown relation targets/columns, and m:m relations.
  const clone = (): any => JSON.parse(JSON.stringify(snap));

  const withRaw = clone();
  withRaw.tables[0].measures[0].expr = { kind: "raw", parts: ["sum(amount)"], args: [] };
  assert.equal(codeOf(() => catalog(withRaw)), "E-IR");

  const withDupMeasure = clone();
  withDupMeasure.tables[0].measures.push({ ...withDupMeasure.tables[0].measures[0] });
  assert.equal(codeOf(() => catalog(withDupMeasure)), "E-IR");

  const withBadTarget = clone();
  withBadTarget.tables[0].relations[0].to = { table: "ghost" };
  assert.equal(codeOf(() => catalog(withBadTarget)), "E-IR");

  const withBadRightCol = clone();
  withBadRightCol.tables[0].relations[0].on = [["cust_id", "missing_id"]];
  assert.equal(codeOf(() => catalog(withBadRightCol)), "E-IR");

  const withFanout = clone();
  withFanout.tables[0].relations[0].expect = "m:m";
  assert.equal(codeOf(() => catalog(withFanout)), "E-IR");
});

// ---- 3. Dogfood semantic model parity (§3.1 rule 7) ---------------------------------------

test("§3.1 rule 7 [fixture]: dogfood semantic model summarize() expands to identical core plans as hand-written chains", () => {
  const { runs, pulls, laws } = dogfoodDb.chdf;

  const ciRatesHand = runs
    .groupBy("workflow")
    .agg({
      runs: count(),
      fail_rate: expr`round(${count().where(where`conclusion = 'failure'`)} / count(), 4)`,
      range_ratio: expr`round((max(duration_s) - min(duration_s)) / mean(duration_s), 4)`,
    })
    .sortBy("workflow");
  const ciRatesSem = dogfoodSdb.chdf.runs.summarize({ by: "workflow", measures: ["runs", "fail_rate", "range_ratio"] });
  assert.equal(planHash(ciRatesSem.toIR()), planHash(ciRatesHand.toIR()));
  assert.equal(canonicalize(ciRatesSem.toIR()), canonicalize(ciRatesHand.toIR()));

  const reviewHand = pulls
    .filter({ state: "merged" })
    .agg((r) => ({ merged: count(), median_hours: r.merged_at.dt.diff(r.created_at, "h").median().round(2), slowest_hours: r.merged_at.dt.diff(r.created_at, "h").max().round(2) }));
  const reviewSem = dogfoodSdb.chdf.pulls.summarize({ where: { state: "merged" }, measures: ["merged", "median_hours", "slowest_hours"] });
  assert.equal(planHash(reviewSem.toIR()), planHash(reviewHand.toIR()));

  const lawsHand = laws
    .groupBy("due")
    .agg((r) => ({ checked: count().where(r.checked), rows: count() }))
    .sortBy("due");
  const lawsSem = dogfoodSdb.chdf.laws.summarize({ by: "due", measures: ["checked", "rows"] });
  assert.equal(planHash(lawsSem.toIR()), planHash(lawsHand.toIR()));

  // Direct summarize(frame, spec) and pipeable frame.pipe(summarize(spec)) yield identical plans.
  const direct = summarize(runs, { by: "workflow", measures: { n: count() } });
  const piped = runs.pipe(summarize({ by: "workflow", measures: { n: count() } }));
  assert.equal(planHash(direct.toIR()), planHash(piped.toIR()));

  // describe() surfaces tables, measures, dimensions, and relations cleanly.
  const descInfo = dogfoodSemantic.describe();
  const runsInfo = descInfo.tables.find((tb) => tb.table === "runs")!;
  assert.ok(runsInfo.measures.some((m) => m.name === "fail_rate"));
  assert.ok(runsInfo.dimensions.some((d) => d.name === "hour"));
  const pullsInfo = descInfo.tables.find((tb) => tb.table === "pulls")!;
  assert.deepEqual(pullsInfo.relations, [
    { name: "issue", to: "chdf.issues", expect: "m:1" },
    { name: "latest_run", to: "chdf.runs", kind: "asof" },
  ]);
});

// ---- 4. Live ClickHouse fixture: Finance + Real Estate ------------------------------------

const DB = "syn3_model";
const eng = new Engine();
eng.create(DB);

eng.exec(`CREATE TABLE ${DB}.countries (id UInt32, region String, currency String) ENGINE = Memory`);
eng.exec(`CREATE TABLE ${DB}.instruments (ticker String, sector String, country_id UInt32) ENGINE = Memory`);
eng.exec(
  `CREATE TABLE ${DB}.trades (id UInt32, sym String, venue String, ts DateTime('UTC'), px Float64, qty UInt32, stock_ret Float64, mkt_ret Float64, note Nullable(String)) ENGINE = Memory`,
);
eng.exec(
  `CREATE TABLE ${DB}.positions (ts DateTime('UTC'), seq UInt32, acct String, sym String, balance Float64) ENGINE = Memory`,
);
eng.exec(`CREATE TABLE ${DB}.markets (id UInt32, metro String, state String) ENGINE = Memory`);
eng.exec(
  `CREATE TABLE ${DB}.properties (prop_id UInt32, market_id UInt32, noi Float64, valuation Float64, cap_rate Float64, occupied_units UInt32, total_units UInt32, occupancy Float64, sale_price Float64, sqft Float64, price_per_sqft Float64) ENGINE = Memory`,
);

eng.load(`${DB}.countries`, [
  { id: 1, region: "AMER", currency: "USD" },
  { id: 2, region: "EMEA", currency: "EUR" },
]);
eng.load(`${DB}.instruments`, [
  { ticker: "AAPL", sector: "Tech", country_id: 1 },
  { ticker: "MSFT", sector: "Tech", country_id: 1 },
  { ticker: "SAP", sector: "Tech", country_id: 2 },
  { ticker: "XOM", sector: "Energy", country_id: 1 },
]);
eng.load(`${DB}.trades`, [
  // AAPL: VWAP = (100*10 + 110*30) / 40 = 4300 / 40 = 107.5
  { id: 1, sym: "AAPL", venue: "NYSE", ts: "2026-11-25 14:15:00", px: 100, qty: 10, stock_ret: 0.02, mkt_ret: 0.01, note: "open" },
  { id: 2, sym: "AAPL", venue: "NASDAQ", ts: "2026-11-25 15:30:00", px: 110, qty: 30, stock_ret: 0.04, mkt_ret: 0.02, note: null },
  // MSFT: VWAP = (200*20) / 20 = 200
  { id: 3, sym: "MSFT", venue: "NASDAQ", ts: "2026-11-25 14:45:00", px: 200, qty: 20, stock_ret: -0.02, mkt_ret: -0.01, note: "block" },
  // SAP (EMEA): VWAP = (150*40) / 40 = 150
  { id: 4, sym: "SAP", venue: "XETRA", ts: "2026-11-25 14:10:00", px: 150, qty: 40, stock_ret: 0.01, mkt_ret: 0.01, note: "eu" },
  // XOM (Energy): VWAP = (80*50) / 50 = 80
  { id: 5, sym: "XOM", venue: "NYSE", ts: "2026-11-25 15:00:00", px: 80, qty: 50, stock_ret: 0.03, mkt_ret: 0.02, note: null },
]);
eng.load(`${DB}.positions`, [
  { ts: "2026-11-25 10:00:00", seq: 1, acct: "A1", sym: "AAPL", balance: 100 },
  { ts: "2026-11-25 11:00:00", seq: 2, acct: "A1", sym: "AAPL", balance: 250 },
  { ts: "2026-11-25 10:00:00", seq: 1, acct: "A2", sym: "AAPL", balance: 500 },
  { ts: "2026-11-25 11:00:00", seq: 2, acct: "A2", sym: "AAPL", balance: 400 },
]);
eng.load(`${DB}.markets`, [
  { id: 10, metro: "Austin", state: "TX" },
  { id: 20, metro: "Denver", state: "CO" },
]);
eng.load(`${DB}.properties`, [
  // Austin:
  //   Prop 1: NOI 50, Val 1000 (cap 5%), occ 90/100 (90%), price 1000 / 100 sqft ($10/sqft)
  //   Prop 2: NOI 300, Val 3000 (cap 10%), occ 300/300 (100%), price 6000 / 300 sqft ($20/sqft)
  //   Weighted roll-up for Austin:
  //     NOI = 350, Val = 4000, cap_rate = 350/4000*100 = 8.75 (NOT naive mean 7.5!)
  //     occupancy = 390/400*100 = 97.5 (NOT naive mean 95!)
  //     price_per_sqft = 7000/400 = 17.5 (NOT naive mean 15!)
  { prop_id: 1, market_id: 10, noi: 50, valuation: 1000, cap_rate: 5, occupied_units: 90, total_units: 100, occupancy: 90, sale_price: 1000, sqft: 100, price_per_sqft: 10 },
  { prop_id: 2, market_id: 10, noi: 300, valuation: 3000, cap_rate: 10, occupied_units: 300, total_units: 300, occupancy: 100, sale_price: 6000, sqft: 300, price_per_sqft: 20 },
  // Denver:
  //   Prop 3: NOI 120, Val 2000 (cap 6%), occ 80/100 (80%), price 2500 / 200 sqft ($12.5/sqft)
  { prop_id: 3, market_id: 20, noi: 120, valuation: 2000, cap_rate: 6, occupied_units: 80, total_units: 100, occupancy: 80, sale_price: 2500, sqft: 200, price_per_sqft: 12.5 },
]);

const countriesF = tableRef(DB, "countries", { id: t.UInt32, region: t.String, currency: t.String });
const instrumentsF = tableRef(DB, "instruments", { ticker: t.String, sector: t.String, country_id: t.UInt32 });
const tradesF = tableRef(DB, "trades", {
  id: t.UInt32,
  sym: t.String,
  venue: t.String,
  ts: t.DateTime("UTC"),
  px: t.Float64,
  qty: t.UInt32,
  stock_ret: t.Float64,
  mkt_ret: t.Float64,
  note: t.Nullable(t.String),
});
const positionsF = tableRef(DB, "positions", {
  ts: t.DateTime("UTC"),
  seq: t.UInt32,
  acct: t.String,
  sym: t.String,
  balance: t.Float64,
}).withRoles({
  eventTime: "ts",
  tieBreakSeq: "seq",
  entityKeys: ["acct", "sym"],
  measures: [["balance", { kind: "snapshot", entityKey: ["acct", "sym"] }]],
});
const marketsF = tableRef(DB, "markets", { id: t.UInt32, metro: t.String, state: t.String });
const propertiesF = tableRef(DB, "properties", {
  prop_id: t.UInt32,
  market_id: t.UInt32,
  noi: t.Float64,
  valuation: t.Float64,
  cap_rate: t.Float64,
  occupied_units: t.UInt32,
  total_units: t.UInt32,
  occupancy: t.Float64,
  sale_price: t.Float64,
  sqft: t.Float64,
  price_per_sqft: t.Float64,
}).withRoles({
  measures: [
    ["noi", { kind: "additive", unit: "USD" }],
    ["valuation", { kind: "additive", unit: "USD" }],
    ["cap_rate", { kind: "ratio", numerator: "noi", denominator: "valuation", scale: 100 }],
    ["occupancy", { kind: "ratio", numerator: "occupied_units", denominator: "total_units", scale: 100 }],
    ["price_per_sqft", { kind: "ratio", numerator: "sale_price", denominator: "sqft" }],
  ],
});

const domainModel = createModel(
  {
    [DB]: {
      countries: countriesF,
      instruments: instrumentsF,
      trades: tradesF,
      positions: positionsF,
      markets: marketsF,
      properties: propertiesF,
    },
  },
  {
    [DB]: {
      countries: { unique: ["id"] },
      instruments: {
        unique: ["ticker"],
        relations: {
          country: { to: { table: "countries" }, on: { country_id: "id" }, expect: "m:1" },
        },
      },
      trades: {
        measures: {
          trades: count(),
          volume: expr`sum(qty)`,
          notional: expr`sum(px * qty)`,
          vwap: expr`sum(px * qty) / sum(qty)`,
          beta: expr`cov(stock_ret, mkt_ret) / var(mkt_ret)`,
        },
        dimensions: (r) => ({
          px_bucket: r.px.floordiv(100),
          hour: r.ts.dt.hour(),
        }),
        relations: {
          instrument: { to: { table: "instruments" }, on: { sym: "ticker" }, expect: "m:1" },
        },
      },
      markets: { unique: ["id"] },
      properties: {
        measures: {
          props: count(),
          total_noi: expr`sum(noi)`,
          total_val: expr`sum(valuation)`,
          cap_rate: expr`sum(noi) / sum(valuation) * 100`,
          occupancy: expr`sum(occupied_units) / sum(total_units) * 100`,
          price_per_sqft: expr`sum(sale_price) / sum(sqft)`,
        },
        relations: {
          market: { to: { table: "markets" }, on: { market_id: "id" }, expect: "m:1" },
        },
      },
    },
  },
);

const run = (frame: Parameters<typeof eng.run>[0]): Record<string, string | null>[] => eng.run(frame);

test("§4.3 [fixture]: finance summarize() executes VWAP, notional, beta, single-hop and multi-hop m:1 relations on ClickHouse", () => {
  // VWAP and notional by symbol
  const bySym = run(domainModel.db[DB].trades.summarize({ by: "sym", measures: ["trades", "volume", "notional", "vwap"] }));
  assert.deepEqual(bySym, [
    { sym: "AAPL", trades: "2", volume: "40", notional: "4300", vwap: "107.5" },
    { sym: "MSFT", trades: "1", volume: "20", notional: "4000", vwap: "200" },
    { sym: "SAP", trades: "1", volume: "40", notional: "6000", vwap: "150" },
    { sym: "XOM", trades: "1", volume: "50", notional: "4000", vwap: "80" },
  ]);

  // Single-hop m:1 relation (`instrument.sector`)
  // Tech: AAPL (4300, 40) + MSFT (4000, 20) + SAP (6000, 40) = 14300 / 100 = 143
  // Energy: XOM (4000, 50) = 80
  const bySector = run(domainModel.db[DB].trades.summarize({ by: "instrument.sector", measures: ["trades", "notional", "vwap"] }));
  assert.deepEqual(bySector, [
    { "instrument.sector": "Energy", trades: "1", notional: "4000", vwap: "80" },
    { "instrument.sector": "Tech", trades: "4", notional: "14300", vwap: "143" },
  ]);

  // Multi-hop m:1 relation (`instrument.country.region`) + filter on multi-hop column (`instrument.country.currency`)
  // AMER (USD): AAPL (4300, 40) + MSFT (4000, 20) + XOM (4000, 50) = 12300 / 110
  // EMEA (EUR): SAP (6000, 40) = 150
  const byRegion = run(domainModel.db[DB].trades.summarize({ by: "instrument.country.region", measures: ["trades", "notional"] }));
  assert.deepEqual(byRegion, [
    { "instrument.country.region": "AMER", trades: "4", notional: "12300" },
    { "instrument.country.region": "EMEA", trades: "1", notional: "6000" },
  ]);

  const usdTech = run(
    domainModel.db[DB].trades.summarize({
      where: { "instrument.country.currency": "USD", "instrument.sector": "Tech" },
      by: "sym",
      measures: ["vwap"],
      orderBy: desc("vwap"),
      limit: 1,
    }),
  );
  assert.deepEqual(usdTech, [{ sym: "MSFT", vwap: "200" }]);

  // Derived dimension `px_bucket` + inline measure override (px 80 -> 0; 100,110,150 -> 1; 200 -> 2)
  const byBucket = run(domainModel.db[DB].trades.summarize({ by: "px_bucket", measures: ["trades", { max_px: expr`max(px)` }] }));
  assert.deepEqual(byBucket, [
    { px_bucket: "0", trades: "1", max_px: "80" },
    { px_bucket: "1", trades: "3", max_px: "150" },
    { px_bucket: "2", trades: "1", max_px: "200" },
  ]);
  // Derived temporal dimension `hour` also builds a valid safe-mode plan cleanly.
  const hourPlan = domainModel.db[DB].trades.summarize({ by: "hour", measures: ["trades"] }).toIR();
  assert.equal(planHash(loadPlan(canonicalize(hourPlan), { mode: "safe" })), planHash(hourPlan));

  // Beta across AAPL + MSFT (exact slope 2.0: stock_ret = 2 * mkt_ret for AAPL and MSFT!)
  const betaRows = run(
    domainModel.db[DB].trades.summarize({
      where: { sym: ["AAPL", "MSFT"] },
      measures: ["beta"],
    }),
  );
  assert.ok(Math.abs(Number(betaRows[0]!["beta"]) - 2) < 1e-9, `expected beta ~2, got ${betaRows[0]!["beta"]}`);
});

test("§8.1, §4.3 [fixture]: role-driven rollup() computes ratio measures by Σnum/Σden (never mean of ratios), supports snapshot, and refuses unsafe roll-ups with E-ROLE", () => {
  // Real estate roll-up by related market.metro: cap_rate, occupancy, price_per_sqft MUST be weighted ratios, never averages!
  const byMetro = run(domainModel.db[DB].properties.rollup({ by: "market.metro" }));
  assert.deepEqual(byMetro, [
    { "market.metro": "Austin", noi: "350", valuation: "4000", cap_rate: "8.75", occupancy: "97.5", price_per_sqft: "17.5" },
    { "market.metro": "Denver", noi: "120", valuation: "2000", cap_rate: "6", occupancy: "80", price_per_sqft: "12.5" },
  ]);

  // Whole-portfolio roll-up via standalone rollup(frame) and pipeable frame.pipe(rollup()):
  // NOI = 470, Val = 6000, cap_rate = 470/6000*100 = 7.833333..., occ = 470/500*100 = 94, $/sqft = 9500/600 = 15.833333...
  const directRoll = rollup(propertiesF, { columns: ["noi", "valuation", "cap_rate", "occupancy"] });
  const pipedRoll = propertiesF.pipe(rollup({ columns: ["noi", "valuation", "cap_rate", "occupancy"] }));
  assert.equal(planHash(directRoll.toIR()), planHash(pipedRoll.toIR()));
  const portfolio = run(directRoll);
  assert.equal(portfolio[0]!["noi"], "470");
  assert.equal(portfolio[0]!["valuation"], "6000");
  assert.ok(Math.abs(Number(portfolio[0]!["cap_rate"]) - (470 / 6000) * 100) < 1e-9);
  assert.equal(portfolio[0]!["occupancy"], "94");

  // Snapshot roll-up succeeds when entityKey is covered by `by` (returns last balance per acct+sym).
  const closing = run(domainModel.db[DB].positions.rollup({ by: ["acct", "sym"] }));
  assert.deepEqual(closing, [
    { acct: "A1", sym: "AAPL", balance: "250" },
    { acct: "A2", sym: "AAPL", balance: "400" },
  ]);

  // Safety refusals (E-ROLE):
  // 1. Snapshot roll-up missing entityKey column (`acct`) -> E-ROLE (cannot collapse across entities with last())
  assert.equal(codeOf(() => domainModel.db[DB].positions.rollup({ by: ["sym"] })), "E-ROLE");
  // 2. Frame with no measure roles -> E-ROLE
  assert.equal(codeOf(() => rollup(tradesF, { by: "sym" })), "E-ROLE");
  // 3. Explicit unroled column in columns -> E-ROLE
  assert.equal(codeOf(() => rollup(propertiesF, { columns: ["prop_id"] })), "E-ROLE");
  // 4. Dropping numerator/denominator via select() drops the ratio role (§8.1) -> rollup refuses with E-ROLE!
  const droppedNum = propertiesF.select("market_id", "valuation", "cap_rate");
  assert.equal(codeOf(() => rollup(droppedNum, { by: "market_id", columns: ["cap_rate"] })), "E-ROLE");
  const droppedBoth = propertiesF.select("market_id", "cap_rate");
  assert.equal(codeOf(() => rollup(droppedBoth, { by: "market_id" })), "E-ROLE");
});

// ---- 5. §8.4 fan-out refusal on declared relations ----------------------------------------

test("§8.4 [fixture]: summarize() refuses declared relation joins lacking uniqueness evidence with E-LAW instead of silently multiplying measures", () => {
  // Model where `instruments` has NO uniqueness declaration or proof -> A-FANOUT must become E-LAW!
  const unproved = createModel(
    { [DB]: { trades: tradesF, instruments: instrumentsF } },
    {
      [DB]: {
        trades: {
          measures: { notional: expr`sum(px * qty)` },
          relations: { instrument: { to: { table: "instruments" }, on: { sym: "ticker" }, expect: "m:1" } },
        },
      },
    },
  );
  // Query not touching the relation succeeds.
  assert.equal(codeOf(() => unproved.db[DB].trades.summarize({ by: "sym", measures: ["notional"] })), "no error");
  // Query touching the unproved relation REFUSES with E-LAW!
  assert.equal(codeOf(() => unproved.db[DB].trades.summarize({ by: "instrument.sector", measures: ["notional"] })), "E-LAW");
  assert.equal(codeOf(() => unproved.db[DB].trades.summarize({ where: { "instrument.sector": "Tech" }, measures: ["notional"] })), "E-LAW");

  // Proving uniqueness on the target frame directly with law.unique() resolves E-LAW!
  const provedViaLaw = createModel(
    { [DB]: { trades: tradesF, instruments: instrumentsF.expect(law.unique("ticker"), { assume: true }) } },
    {
      [DB]: {
        trades: {
          measures: { notional: expr`sum(px * qty)` },
          relations: { instrument: { to: { table: "instruments" }, on: { sym: "ticker" }, expect: "m:1" } },
        },
      },
    },
  );
  assert.equal(codeOf(() => provedViaLaw.db[DB].trades.summarize({ by: "instrument.sector", measures: ["notional"] })), "no error");

  // Non-m:1 expect ("m:m" / "1:m") refused eagerly at model creation with E-ROLE.
  assert.equal(
    codeOf(() =>
      createModel(
        { [DB]: { trades: tradesF, instruments: instrumentsF } },
        { [DB]: { trades: { relations: { bad: { to: { table: "instruments" }, on: { sym: "ticker" }, expect: "m:m" as never } } } } },
      ),
    ),
    "E-ROLE",
  );
});

// ---- 6. Validated JSON AnalyticalRequest & RequestPolicy (L8, L11) ------------------------

test("L8, L11 [fixture]: validateRequest & fromRequest execute closed-op JSON requests on ClickHouse, bind hostile strings as parameters, and enforce RequestPolicy", () => {
  // Full multi-op JSON request across multi-hop relations
  const req = {
    from: "trades",
    by: ["instrument.country.region", "sym"],
    measures: ["trades", "notional", "vwap"],
    where: [
      { col: "px", op: "between", low: 90, high: 210 },
      { col: "venue", op: "in", values: ["NYSE", "NASDAQ"] },
      { col: "sym", op: "ne", value: "XOM" },
      { col: "note", op: "notNull" },
      { col: "note", op: "startsWith", value: "o" },
    ],
    orderBy: [{ by: "notional", dir: "desc" }],
    limit: 5,
  };
  const clean = validateRequest(domainModel, req);
  assert.equal(clean.from, `${DB}.trades`);
  const frame = fromRequest(domainModel, clean);
  // Every plan from fromRequest() is a safe-mode permalink (L11).
  const loaded = loadPlan(canonicalize(frame.toIR()), { mode: "safe" });
  assert.equal(planHash(loaded), planHash(frame.toIR()));
  assert.deepEqual(run(frame), [{ "instrument.country.region": "AMER", sym: "AAPL", trades: "1", notional: "1000", vwap: "100" }]);

  // isNull + lt/lte/gt/gte + contains operators
  const nullNotes = run(
    domainModel.request({
      from: "trades",
      by: ["sym"],
      measures: ["trades"],
      where: [
        { col: "note", op: "isNull" },
        { col: "qty", op: "gte", value: 30 },
        { col: "px", op: "lt", value: 120 },
      ],
    }),
  );
  assert.deepEqual(nullNotes, [
    { sym: "AAPL", trades: "1" },
    { sym: "XOM", trades: "1" },
  ]);

  const containsVenue = run(
    domainModel.request({
      from: "trades",
      by: ["venue"],
      measures: ["trades"],
      where: [{ col: "venue", op: "contains", value: "ASD" }],
    }),
  );
  assert.deepEqual(containsVenue, [{ venue: "NASDAQ", trades: "2" }]);

  // Rollup via JSON request on ClickHouse
  const rollReq = run(
    domainModel.request({
      from: "properties",
      by: ["market.metro"],
      rollup: ["noi", "cap_rate"],
      orderBy: ["market.metro"],
    }),
  );
  assert.deepEqual(rollReq, [
    { "market.metro": "Austin", noi: "350", cap_rate: "8.75" },
    { "market.metro": "Denver", noi: "120", cap_rate: "6" },
  ]);

  // L8: Hostile SQL injection string in filter value is bound as a parameter, never spliced into SQL.
  const hostileValue = "'; DROP TABLE trades; --";
  const hostileFrame = fromRequest(domainModel, {
    from: "trades",
    measures: ["trades"],
    where: [{ col: "sym", op: "eq", value: hostileValue }],
  });
  const compiled = hostileFrame.sql();
  assert.ok(!compiled.sql.includes("DROP TABLE"), "SQL injection payload must never appear in SQL text (L8)");
  assert.ok(compiled.params.some((p) => p.value === hostileValue), "hostile string must travel as a bound parameter (L8)");
  assert.deepEqual(run(hostileFrame), [{ trades: "0" }]);

  // L8 / L11: Hostile payloads, prototype pollution, unknown keys/ops/names are refused.
  const protoPayload = JSON.parse('{"from":"trades","measures":["trades"],"__proto__":{"polluted":true}}');
  assert.equal(codeOf(() => validateRequest(domainModel, protoPayload)), "E-IR");
  assert.equal(codeOf(() => validateRequest(domainModel, { from: "trades; DROP TABLE trades", measures: ["trades"] })), "E-NAME");
  assert.equal(codeOf(() => validateRequest(domainModel, { from: "trades", measures: ["trades"], extra: 1 })), "E-IR");
  assert.equal(codeOf(() => validateRequest(domainModel, { from: "trades", measures: ["trades"], rollup: true })), "E-IR");
  assert.equal(codeOf(() => validateRequest(domainModel, { from: "trades" })), "E-IR");
  assert.equal(codeOf(() => validateRequest(domainModel, { from: "trades", measures: ["trades"], where: [{ col: "sym", op: "raw", value: "1=1" }] })), "E-IR");
  assert.equal(codeOf(() => validateRequest(domainModel, { from: "trades", measures: ["trades"], offset: 5 })), "E-IR");
  assert.equal(codeOf(() => validateRequest(domainModel, { from: "trades", measures: ["trades"], limit: -1 })), "E-IR");
  assert.equal(codeOf(() => validateRequest(domainModel, { from: "trades", measures: ["trades"], where: [{ col: "sym", op: "isNull", value: 1 }] })), "E-IR");
  assert.equal(codeOf(() => validateRequest(domainModel, { from: "trades", measures: ["trades"], where: [{ col: "sym", op: "between", low: 1 }] })), "E-IR");

  // RequestPolicy sealing (ready for M4 endpoints):
  const policy = {
    allowTables: [`${DB}.trades`],
    allowMeasures: ["trades", "vwap"],
    allowDimensions: ["sym", "instrument.sector"],
    allowRelations: ["instrument"],
    maxLimit: 2,
  };
  assert.equal(codeOf(() => fromRequest(domainModel, { from: "properties", measures: ["props"] }, policy)), "E-IR");
  assert.equal(codeOf(() => fromRequest(domainModel, { from: "trades", measures: ["notional"] }, policy)), "E-IR");
  assert.equal(codeOf(() => fromRequest(domainModel, { from: "trades", by: ["venue"], measures: ["trades"] }, policy)), "E-IR");
  assert.equal(codeOf(() => fromRequest(domainModel, { from: "trades", by: ["instrument.country.region"], measures: ["trades"] }, policy)), "E-IR");
  assert.equal(codeOf(() => fromRequest(domainModel, { from: "trades", by: ["sym"], measures: ["trades"], limit: 10 }, policy)), "E-BUDGET");

  // Policy auto-caps an unbounded request to maxLimit: 2!
  const capped = run(fromRequest(domainModel, { from: "trades", by: ["sym"], measures: ["trades"] }, policy));
  assert.equal(capped.length, 2);
});

test("§4.3 [fixture]: connect() + attach() executes semantic summarize() frames natively via collect()", async () => {
  const conn = await connect({ url: "http://embedded.invalid", transport: eng.transport() });
  try {
    const q = domainModel.db[DB].properties.rollup({ by: "market.metro" });
    const table = await conn.attach(q).collect();
    assert.equal(table.numRows, 2);
    assert.deepEqual(
      [...table.rows()].map((row) => ({ metro: row["market.metro"], cap_rate: row["cap_rate"], occupancy: row["occupancy"] })),
      [
        { metro: "Austin", cap_rate: 8.75, occupancy: 97.5 },
        { metro: "Denver", cap_rate: 6, occupancy: 80 },
      ],
    );
  } finally {
    await conn.disconnect();
  }
});

test("#312, CORE 0015 [fixture]: NoInfer overlay inference and rollup() nonAdditive & companion guards", () => {
  // #312: callback-free overlay preserves exact catalog table/column types without widening C.
  const cat = catalog(
    snapshotOf({
      serverVersion: "26.11.0.0",
      pulledAt: "2026-12-02T00:00:00Z",
      tables: [
        { database: "m", name: "ledger", engine: "MergeTree", sorting_key: "entity, ts", primary_key: "entity", partition_key: "", sampling_key: "", definition: "CREATE TABLE m.ledger (`entity` String, `ts` DateTime64(3, 'UTC'), `ccy` String, `amt` Float64, `yield_bps` Float64) ENGINE = MergeTree ORDER BY (entity, ts)" },
      ],
      columns: [
        { database: "m", table: "ledger", name: "entity", ordinal: "1", type: "String", comment: "", default_kind: "", sorting: "1", primary: "1", partition: "0", sampling: "0", compressed: "0" },
        { database: "m", table: "ledger", name: "ts", ordinal: "2", type: "DateTime64(3, 'UTC')", comment: "", default_kind: "", sorting: "1", primary: "0", partition: "0", sampling: "0", compressed: "0" },
        { database: "m", table: "ledger", name: "ccy", ordinal: "3", type: "String", comment: "", default_kind: "", sorting: "0", primary: "0", partition: "0", sampling: "0", compressed: "0" },
        { database: "m", table: "ledger", name: "amt", ordinal: "4", type: "Float64", comment: "", default_kind: "", sorting: "0", primary: "0", partition: "0", sampling: "0", compressed: "0" },
        { database: "m", table: "ledger", name: "yield_bps", ordinal: "5", type: "Float64", comment: "", default_kind: "", sorting: "0", primary: "0", partition: "0", sampling: "0", compressed: "0" },
      ],
      annotations: [
        {
          database: "m",
          table: "ledger",
          roles: {
            entityKeys: ["entity"],
            eventTime: "ts",
            measures: [
              ["amt", { kind: "additive", currencyColumn: "ccy" }],
              ["yield_bps", { kind: "nonAdditive", reason: "credit yield" }],
            ],
          },
        },
      ],
    }),
  );

  const ledger = cat.db["m"]!["ledger"]!;
  const sem = createModel(
    cat,
    {
      m: {
        ledger: {
          measures: { rows: count() },
          dimensions: { ccy: ledger.c["ccy"]! },
        },
      },
    },
  );
  assert.equal(sem.describe().tables[0]!.measures[0]!.name, "rows");
  const ov = semanticOverlay(cat, { m: { ledger: { measures: { rows: count() } } } });
  assert.equal(ov[0]!.measures![0]!.name, "rows");

  // rollup() refuses nonAdditive with E-ROLE and clear suggestion.
  assert.equal(codeOf(() => rollup(ledger, { by: "ccy", columns: ["yield_bps"] })), "E-ROLE");
  try {
    rollup(ledger, { by: "ccy", columns: ["yield_bps"] });
  } catch (err) {
    assert.ok(err instanceof ChdfError);
    assert.match(err.message, /Non-additive measure "yield_bps"/);
    assert.match(err.suggestion ?? "", /summarize\(\)/);
  }

  // rollup() refuses ungrouped & unpinned currencyColumn on amt, and allows grouped or where-pinned.
  assert.equal(codeOf(() => rollup(ledger, { by: "entity", columns: ["amt"] })), "E-ROLE");
  assert.doesNotThrow(() => rollup(ledger, { by: ["entity", "ccy"], columns: ["amt"] }).sql());
  assert.doesNotThrow(() => rollup(ledger, { by: "entity", columns: ["amt"], where: { ccy: "USD" } }).sql());
});

test("§4.3, §8.1, L11, L12 [fixture]: Decision 0131 (#396) rollup() single-date cross-entity snapshot sums, createModel() roles overlay, and governed asof relations on ClickHouse", () => {
  // 1. Institutional balance-sheet & bitemporal macro/FX tables on embedded ClickHouse
  eng.exec(`CREATE TABLE ${DB}.sovereigns (
    date Date,
    entity String,
    ccy String,
    public_debt Float64,
    gdp Float64,
    debt_to_gdp Float64,
    deficit Float64
  ) ENGINE = Memory`);
  eng.load(`${DB}.sovereigns`, [
    { date: "2025-12-31", entity: "US", ccy: "USD", public_debt: 35000, gdp: 28000, debt_to_gdp: 125.0, deficit: 1800 },
    { date: "2025-12-31", entity: "CA", ccy: "USD", public_debt: 2000, gdp: 2200, debt_to_gdp: 90.909, deficit: 100 },
    { date: "2025-12-31", entity: "DE", ccy: "EUR", public_debt: 2500, gdp: 4000, debt_to_gdp: 62.5, deficit: 80 },
    { date: "2026-03-31", entity: "US", ccy: "USD", public_debt: 36000, gdp: 29000, debt_to_gdp: 124.138, deficit: 500 },
    { date: "2026-03-31", entity: "CA", ccy: "USD", public_debt: 2100, gdp: 2300, debt_to_gdp: 91.304, deficit: 40 },
  ]);

  eng.exec(`CREATE TABLE ${DB}.fx_rates (
    ccy String,
    rate_date Date,
    usd_per_ccy Float64
  ) ENGINE = Memory`);
  eng.load(`${DB}.fx_rates`, [
    { ccy: "USD", rate_date: "2025-01-01", usd_per_ccy: 1.0 },
    { ccy: "EUR", rate_date: "2025-12-01", usd_per_ccy: 1.08 },
    { ccy: "EUR", rate_date: "2026-01-15", usd_per_ccy: 1.12 },
  ]);

  eng.exec(`CREATE TABLE ${DB}.macro_vintages (
    published_at Date,
    series_id String,
    regime String,
    policy_rate Float64
  ) ENGINE = Memory`);
  eng.load(`${DB}.macro_vintages`, [
    { published_at: "2025-11-01", series_id: "GLOBAL", regime: "Goldilocks", policy_rate: 0.04 },
    { published_at: "2026-02-01", series_id: "GLOBAL", regime: "Stagflation", policy_rate: 0.05 },
  ]);

  const sovF = tableRef(DB, "sovereigns", {
    date: t.Date,
    entity: t.String,
    ccy: t.String,
    public_debt: t.Float64,
    gdp: t.Float64,
    debt_to_gdp: t.Float64,
    deficit: t.Float64,
  });
  const fxF = tableRef(DB, "fx_rates", { ccy: t.String, rate_date: t.Date, usd_per_ccy: t.Float64 });
  const macroF = tableRef(DB, "macro_vintages", {
    published_at: t.Date,
    series_id: t.String,
    regime: t.String,
    policy_rate: t.Float64,
  });

  // 2. Plug macro.balanceSheetRoles() and macro.vintageRoles() + asof relations straight into createModel()!
  const instModel = createModel(
    { [DB]: { sovereigns: sovF, fx_rates: fxF, macro_vintages: macroF } },
    {
      [DB]: {
        sovereigns: {
          roles: balanceSheetRoles({
            eventTime: "date",
            entityKeys: ["entity"],
            stocks: ["public_debt", "gdp"],
            flows: ["deficit"],
            ratios: [{ column: "debt_to_gdp", numerator: "public_debt", denominator: "gdp", scale: 100 }],
            currencyColumn: "ccy",
          }),
          measures: {
            total_deficit: expr`sum(deficit)`,
            total_debt: expr`sum(public_debt)`,
          },
          relations: {
            fx: {
              kind: "asof",
              to: { table: "fx_rates" },
              on: ["ccy"],
              time: ["date", "rate_date"],
              direction: "backward",
              tolerance: "400d",
              allowExact: true,
            },
            macro: {
              kind: "asof",
              to: { table: "macro_vintages" },
              time: ["date", "published_at"],
              direction: "backward",
              allowExact: true,
            },
          },
        },
        macro_vintages: {
          roles: vintageRoles({ publishedAt: "published_at", entityKeys: ["series_id"], value: "policy_rate" }),
        },
      },
    },
  );

  // Roles attached to semantic table frame and serialized cleanly in toOverlay().
  assert.equal(instModel.db[DB].sovereigns.frame.roles().roles.eventTime, "date");
  assert.equal(instModel.db[DB].macro_vintages.frame.roles().roles.knownAt?.column, "published_at");
  const overlays = instModel.toOverlay();
  const sovOv = overlays.find((o) => o.table === "sovereigns")!;
  assert.equal(sovOv.roles?.eventTime, "date");
  assert.equal(sovOv.relations?.length, 2);
  assert.equal(sovOv.relations?.[0]?.kind, "asof");

  // describe() surfaces kind: "asof" cleanly.
  const desc = instModel.describe();
  const sovDesc = desc.tables.find((tb) => tb.table === "sovereigns")!;
  assert.deepEqual(sovDesc.relations, [
    { name: "fx", to: `${DB}.fx_rates`, kind: "asof" },
    { name: "macro", to: `${DB}.macro_vintages`, kind: "asof" },
  ]);

  // 3. Single-date cross-entity snapshot sums in rollup():
  // (a) eventTime ("date") in `by` + currencyColumn ("ccy") in `by` -> ALLOWED, sums stocks across entities per date+ccy!
  const byDateCcy = run(instModel.db[DB].sovereigns.rollup({ by: ["date", "ccy"], columns: ["public_debt", "gdp", "debt_to_gdp"] }));
  assert.deepEqual(byDateCcy, [
    { date: "2025-12-31", ccy: "EUR", public_debt: "2500", gdp: "4000", debt_to_gdp: "62.5" },
    { date: "2025-12-31", ccy: "USD", public_debt: "37000", gdp: "30200", debt_to_gdp: String((37000 / 30200) * 100) },
    { date: "2026-03-31", ccy: "USD", public_debt: "38100", gdp: "31300", debt_to_gdp: String((38100 / 31300) * 100) },
  ]);

  // (b) eventTime pinned via `where` + currencyColumn pinned via `where` -> ALLOWED, sums across entities at that single date!
  const pinnedDate = run(
    instModel.db[DB].sovereigns.rollup({
      where: { date: "2025-12-31", ccy: "USD" },
      columns: ["public_debt"],
    }),
  );
  assert.deepEqual(pinnedDate, [{ public_debt: "37000" }]);

  // (c) eventTime pinned via upstream `.filter()` -> ALLOWED!
  const preFiltered = run(
    rollup(
      instModel.db[DB].sovereigns.frame.filter({ date: "2026-03-31", ccy: "USD" }),
      { columns: ["public_debt"] },
    ),
  );
  assert.deepEqual(preFiltered, [{ public_debt: "38100" }]);

  // (d) Safety refusals preserved (E-ROLE):
  // - Multi-period snapshot sum (neither entityKey nor eventTime in `by` or pinned) -> E-ROLE!
  assert.equal(codeOf(() => instModel.db[DB].sovereigns.rollup({ by: ["ccy"], columns: ["public_debt"] })), "E-ROLE");
  // - Single-date snapshot sum WITHOUT currencyColumn in `by` or pinned (mixed USD + EUR!) -> E-ROLE!
  assert.equal(codeOf(() => instModel.db[DB].sovereigns.rollup({ by: ["date"], columns: ["public_debt"] })), "E-ROLE");
  assert.equal(codeOf(() => instModel.db[DB].sovereigns.rollup({ where: { date: "2025-12-31" }, columns: ["public_debt"] })), "E-ROLE");

  // 4. Governed `asof` relation resolution through summarize() and fromRequest() on ClickHouse!
  const viaSummarize = run(
    instModel.db[DB].sovereigns.summarize({
      by: ["date", "ccy", "fx.usd_per_ccy", "macro.regime"],
      measures: ["total_debt"],
    }),
  );
  assert.deepEqual(viaSummarize, [
    { date: "2025-12-31", ccy: "EUR", "fx.usd_per_ccy": "1.08", "macro.regime": "Goldilocks", total_debt: "2500" },
    { date: "2025-12-31", ccy: "USD", "fx.usd_per_ccy": "1", "macro.regime": "Goldilocks", total_debt: "37000" },
    // USD rate_date 2025-01-01 is 454d before 2026-03-31 (> 400d tolerance), verifying tolerance enforcement on ClickHouse.
    { date: "2026-03-31", ccy: "USD", "fx.usd_per_ccy": null, "macro.regime": "Stagflation", total_debt: "38100" },
  ]);

  const reqFrame = fromRequest(instModel, {
    from: "sovereigns",
    by: ["date", "ccy", "macro.regime"],
    rollup: ["public_debt"],
    where: [{ col: "macro.regime", op: "eq", value: "Goldilocks" }],
    orderBy: ["ccy"],
  });
  // Safe-mode IR round-trip succeeds!
  assert.equal(planHash(loadPlan(canonicalize(reqFrame.toIR()), { mode: "safe" })), planHash(reqFrame.toIR()));
  assert.deepEqual(run(reqFrame), [
    { date: "2025-12-31", ccy: "EUR", "macro.regime": "Goldilocks", public_debt: "2500" },
    { date: "2025-12-31", ccy: "USD", "macro.regime": "Goldilocks", public_debt: "37000" },
  ]);

  // 5. Snapshot round-trip of `roles` + `asof` relations via snapshotOf -> catalog -> createModel!
  const snap = snapshotOf({
    serverVersion: "26.8.0",
    pulledAt: "2026-12-09T00:00:00Z",
    tables: [
      { database: DB, name: "sovereigns", engine: "Memory", comment: "" },
      { database: DB, name: "fx_rates", engine: "Memory", comment: "" },
      { database: DB, name: "macro_vintages", engine: "Memory", comment: "" },
    ],
    columns: [
      { database: DB, table: "sovereigns", name: "date", type: "Date", comment: "", position: "1" },
      { database: DB, table: "sovereigns", name: "entity", type: "String", comment: "", position: "2" },
      { database: DB, table: "sovereigns", name: "ccy", type: "String", comment: "", position: "3" },
      { database: DB, table: "sovereigns", name: "public_debt", type: "Float64", comment: "", position: "4" },
      { database: DB, table: "sovereigns", name: "gdp", type: "Float64", comment: "", position: "5" },
      { database: DB, table: "sovereigns", name: "debt_to_gdp", type: "Float64", comment: "", position: "6" },
      { database: DB, table: "sovereigns", name: "deficit", type: "Float64", comment: "", position: "7" },
      { database: DB, table: "fx_rates", name: "ccy", type: "String", comment: "", position: "1" },
      { database: DB, table: "fx_rates", name: "rate_date", type: "Date", comment: "", position: "2" },
      { database: DB, table: "fx_rates", name: "usd_per_ccy", type: "Float64", comment: "", position: "3" },
      { database: DB, table: "macro_vintages", name: "published_at", type: "Date", comment: "", position: "1" },
      { database: DB, table: "macro_vintages", name: "series_id", type: "String", comment: "", position: "2" },
      { database: DB, table: "macro_vintages", name: "regime", type: "String", comment: "", position: "3" },
      { database: DB, table: "macro_vintages", name: "policy_rate", type: "Float64", comment: "", position: "4" },
    ],
    semantics: overlays,
  });
  const roundCat = catalog(JSON.parse(JSON.stringify(snap)) as CatalogSnapshot);
  const roundModel = createModel(roundCat);
  assert.equal(roundModel.db[DB]!["sovereigns"]!.frame.roles().roles.eventTime, "date");
  assert.deepEqual(
    roundModel.describe().tables.find((tb) => tb.table === "sovereigns")!.relations,
    [
      { name: "fx", to: `${DB}.fx_rates`, kind: "asof" },
      { name: "macro", to: `${DB}.macro_vintages`, kind: "asof" },
    ],
  );
  assert.equal(
    codeOf(() => roundModel.db[DB]!["sovereigns"]!.summarize({ by: ["date", "fx.usd_per_ccy"], measures: ["total_debt"] })),
    "E-ROLE",
  );
  assert.doesNotThrow(() => roundModel.db[DB]!["sovereigns"]!.summarize({ by: ["date", "ccy", "fx.usd_per_ccy"], measures: ["total_debt"] }).sql());
});

