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
  asc,
  canonicalize,
  catalog,
  coalesce,
  concatWs,
  connect,
  count,
  cumeDist,
  denseRank,
  desc,
  expr,
  greatest,
  law,
  least,
  lit,
  loadPlan,
  nthValue,
  ntile,
  param,
  percentRank,
  planHash,
  rank,
  rowNumber,
  subquery,
  t,
  tableRef,
  when,
  where,
  type CatalogSnapshot,
  type RequestPolicy,
} from "../src/index.ts";
import { BUILTINS } from "../src/builtins.ts";
import { KERNELS } from "../src/expr.ts";
import * as modelEntry from "../src/model.ts";
import { createModel, fromRequest, rollup, safeValidateRequest, semanticOverlay, summarize, validateRequest } from "../src/model.ts";
import { toJsonSchema } from "../src/io.ts";
import { snapshotOf, typesDirOf, typesOf } from "../src/pull.ts";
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
  assert.deepEqual(Object.keys(modelEntry).sort(), ["createModel", "fromRequest", "rollup", "safeValidateRequest", "semanticOverlay", "summarize", "validateRequest"]);
  for (const name of Object.keys(modelEntry)) {
    assert.equal((core as Record<string, unknown>)[name], (modelEntry as Record<string, unknown>)[name], `${name} must be exported from core chdf`);
  }
  const { metafile: sealedMeta } = await bundleEntry("sealed");
  assert.ok(!Object.keys(sealedMeta.inputs).some((path) => path.endsWith("src/model.ts")), "chdf/sealed bundle must not include src/model.ts");
  assert.ok(!Object.keys(sealedMeta.inputs).some((path) => path.endsWith("src/jsonschema.ts")), "chdf/sealed bundle must not include src/jsonschema.ts");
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

// ---- 5. Wave C1 (#421, decision 0137): Semantic Layer v2 & Safe Agentic BI ----------------

test("§4.3, §8.1, §8.4, L8, L11 [fixture]: Wave C1 (#421) cross-relation & derived measures, role propagation, unique toOverlay round-trip, having, nested WhereExpr, RLS RequestPolicy, cursor pagination, ratio-safe totals, and period-over-period compare on ClickHouse", () => {
  eng.exec(`CREATE TABLE ${DB}.c1_customers (
    id UInt32,
    region String,
    tier_mult Float64
  ) ENGINE = Memory`);
  eng.load(`${DB}.c1_customers`, [
    { id: 1, region: "AMER", tier_mult: 1.0 },
    { id: 2, region: "EMEA", tier_mult: 1.5 },
    { id: 3, region: "APAC", tier_mult: 2.0 },
  ]);

  eng.exec(`CREATE TABLE ${DB}.c1_fx (
    ccy String,
    rate_date Date,
    usd_per_ccy Float64
  ) ENGINE = Memory`);
  eng.load(`${DB}.c1_fx`, [
    { ccy: "USD", rate_date: "2026-01-01", usd_per_ccy: 1.0 },
    { ccy: "EUR", rate_date: "2026-01-01", usd_per_ccy: 1.1 },
    { ccy: "EUR", rate_date: "2026-01-03", usd_per_ccy: 1.2 },
  ]);

  eng.exec(`CREATE TABLE ${DB}.c1_sales (
    id UInt32,
    tenant_id String,
    user_id String,
    cust_id UInt32,
    day Date,
    ccy String,
    category String,
    note String,
    amount Float64,
    cost Float64
  ) ENGINE = Memory`);
  eng.load(`${DB}.c1_sales`, [
    // Tenant t1
    { id: 1, tenant_id: "t1", user_id: "u1", cust_id: 1, day: "2026-01-01", ccy: "USD", category: "Software", note: "Priority renewal", amount: 100, cost: 40 },
    { id: 2, tenant_id: "t1", user_id: "u2", cust_id: 1, day: "2026-01-02", ccy: "USD", category: "Software", note: "standard", amount: 150, cost: 60 },
    { id: 3, tenant_id: "t1", user_id: "u1", cust_id: 2, day: "2026-01-02", ccy: "EUR", category: "Hardware", note: "PRIORITY rush", amount: 200, cost: 100 },
    { id: 4, tenant_id: "t1", user_id: "u3", cust_id: 2, day: "2026-01-03", ccy: "EUR", category: "Software", note: "expansion", amount: 300, cost: 90 },
    { id: 5, tenant_id: "t1", user_id: "u2", cust_id: 3, day: "2026-01-03", ccy: "USD", category: "Services", note: "consulting", amount: 250, cost: 150 },
    // Tenant t2 (must NEVER leak when RLS pins tenant_id = 't1')
    { id: 6, tenant_id: "t2", user_id: "u9", cust_id: 1, day: "2026-01-02", ccy: "USD", category: "Software", note: "Secret t2 deal", amount: 9000, cost: 100 },
  ]);

  const customersF = tableRef(DB, "c1_customers", { id: t.UInt32, region: t.String, tier_mult: t.Float64 });
  const fxF = tableRef(DB, "c1_fx", { ccy: t.String, rate_date: t.Date, usd_per_ccy: t.Float64 });
  const salesF = tableRef(DB, "c1_sales", {
    id: t.UInt32,
    tenant_id: t.String,
    user_id: t.String,
    cust_id: t.UInt32,
    day: t.Date,
    ccy: t.String,
    category: t.String,
    note: t.String,
    amount: t.Float64,
    cost: t.Float64,
  });

  const c1Model = createModel(
    { [DB]: { c1_customers: customersF, c1_fx: fxF, c1_sales: salesF } },
    {
      [DB]: {
        c1_customers: { unique: ["id"] },
        c1_sales: {
          roles: { eventTime: "day" },
          relations: {
            customer: { to: { table: "c1_customers" }, on: { cust_id: "id" }, expect: "m:1" },
            fx: { kind: "asof", to: { table: "c1_fx" }, on: ["ccy"], time: ["day", "rate_date"], direction: "backward", allowExact: true },
          },
          dimensions: (r) => ({
            cust_region: r["customer.region"],
          }),
          measures: (r) => ({
            revenue: { expr: r.amount.sum(), description: "Gross revenue", unit: "ccy", role: { kind: "additive", currencyColumn: "ccy" } },
            revenue_raw: { expr: r.amount.sum(), role: { kind: "additive" } },
            cost: { expr: r.cost.sum(), role: { kind: "additive" } },
            orders: count(),
            // Cross-relation asof measure: automatically joins `fx` before aggregating!
            revenue_usd: r.amount.mul(r["fx.usd_per_ccy"]).sum(),
            // Cross-relation equi m:1 measure: automatically joins `customer` with fan-out safety!
            weighted_rev: r.amount.mul(r["customer.tier_mult"]).sum(),
            // Derived (measure-over-measure) measures evaluated post-aggregation!
            gross_profit: { kind: "derived", expr: (m) => m.revenue_raw.sub(m.cost), role: { kind: "additive" } },
            margin: { kind: "derived", expr: (m) => m.gross_profit.div(m.revenue_raw) },
            margin_pct: { kind: "derived", expr: (m) => m.gross_profit.div(m.revenue_raw).mul(100) },
          }),
        },
      },
    },
  );

  // 1a. Cross-relation asof & equi measures + cross-relation dimension on ClickHouse
  const fxSummary = run(
    c1Model.db[DB].c1_sales.summarize({
      where: { tenant_id: "t1" },
      by: ["cust_region"],
      measures: ["revenue_usd", "weighted_rev", "orders"],
      orderBy: ["cust_region"],
    }),
  );
  // AMER: (100*1 + 150*1)=250, weighted=(100+150)*1=250
  // APAC: 250*1=250, weighted=250*2=500
  // EMEA: 200*1.1 + 300*1.2 = 220 + 360 = 580, weighted=(200+300)*1.5=750
  assert.deepEqual(fxSummary, [
    { cust_region: "AMER", revenue_usd: "250", weighted_rev: "250", orders: "2" },
    { cust_region: "APAC", revenue_usd: "250", weighted_rev: "500", orders: "1" },
    { cust_region: "EMEA", revenue_usd: "580", weighted_rev: "750", orders: "2" },
  ]);

  // 1b. Cross-relation measure fan-out safety (E-LAW when target lacks unique evidence)
  const unsafeModel = createModel(
    { [DB]: { c1_customers: customersF, c1_sales: salesF } },
    {
      [DB]: {
        c1_sales: {
          relations: { customer: { to: { table: "c1_customers" }, on: { cust_id: "id" }, expect: "m:1" } },
          measures: (r) => ({ weighted_rev: r.amount.mul(r["customer.tier_mult"]).sum() }),
        },
      },
    },
  );
  assert.equal(codeOf(() => unsafeModel.db[DB].c1_sales.summarize({ by: ["ccy"], measures: ["weighted_rev"] })), "E-LAW");

  // 1c. Derived (measure-over-measure) measures: requesting ONLY `margin` computes hidden deps and returns exact ratios!
  const marginOnly = run(
    c1Model.db[DB].c1_sales.summarize({
      where: { tenant_id: "t1" },
      by: ["cust_region"],
      measures: ["margin"],
      orderBy: ["cust_region"],
    }),
  );
  // AMER: (250-100)/250 = 0.6; APAC: (250-150)/250 = 0.4; EMEA: (500-190)/500 = 0.62
  assert.deepEqual(marginOnly, [
    { cust_region: "AMER", margin: "0.6" },
    { cust_region: "APAC", margin: "0.4" },
    { cust_region: "EMEA", margin: "0.62" },
  ]);

  // 1d. Derived cycle detection (E-TYPE)
  assert.equal(
    codeOf(() =>
      createModel(
        { [DB]: { c1_sales: salesF } },
        {
          [DB]: {
            c1_sales: {
              measures: {
                a: { kind: "derived", expr: (m) => m.b.add(1) },
                b: { kind: "derived", expr: (m) => m.a.add(1) },
              },
            },
          },
        },
      ),
    ),
    "E-TYPE",
  );
  assert.equal(
    codeOf(() =>
      createModel(
        { [DB]: { c1_sales: salesF } },
        {
          [DB]: {
            c1_sales: {
              measures: {
                self_loop: { kind: "derived", expr: (m) => m.self_loop.mul(2) },
              },
            },
          },
        },
      ),
    ),
    "E-TYPE",
  );

  // 1e. Measure role propagation onto summarize() -> pipe(rollup())!
  // With numerator & denominator present: `margin` gets ratio role and rollup() recomputes Σgross_profit / Σrevenue_raw!
  const rolledMargin = run(
    c1Model.db[DB].c1_sales
      .summarize({ where: { tenant_id: "t1" }, by: ["cust_region"], measures: ["gross_profit", "revenue_raw", "margin"] })
      .pipe(rollup({ columns: ["gross_profit", "revenue_raw", "margin"] })),
  );
  // Total gross_profit = 150 + 100 + 310 = 560; Total revenue_raw = 250 + 250 + 500 = 1000; ratio = 0.56 (NOT mean(0.6,0.4,0.62)=0.54!)
  assert.deepEqual(rolledMargin, [{ gross_profit: "560", revenue_raw: "1000", margin: "0.56" }]);

  // Without numerator/denominator: `margin` degrades to nonAdditive so rollup() refuses with E-ROLE!
  assert.equal(
    codeOf(() =>
      c1Model.db[DB].c1_sales
        .summarize({ where: { tenant_id: "t1" }, by: ["cust_region"], measures: ["margin"] })
        .pipe(rollup({ columns: ["margin"] })),
    ),
    "E-ROLE",
  );

  // Currency-companion role propagates: grouped by ["cust_region", "ccy"] -> rollup by ["ccy"] succeeds, rollup by ["cust_region"] refuses E-ROLE!
  const sumByRegionCcy = c1Model.db[DB].c1_sales.summarize({ where: { tenant_id: "t1" }, by: ["cust_region", "ccy"], measures: ["revenue"] });
  assert.equal(codeOf(() => sumByRegionCcy.pipe(rollup({ by: ["cust_region"] }))), "E-ROLE");
  assert.deepEqual(run(sumByRegionCcy.pipe(rollup({ by: ["ccy"] }))), [
    { ccy: "EUR", revenue: "500" },
    { ccy: "USD", revenue: "500" },
  ]);

  // 1f. toOverlay() preserves `unique`, derived measures (kind/deps), and measure `role` across snapshotOf -> catalog -> createModel!
  const ov = c1Model.toOverlay();
  const custOv = ov.find((o) => o.table === "c1_customers")!;
  assert.deepEqual(custOv.unique, [["id"]]);
  const salesOv = ov.find((o) => o.table === "c1_sales")!;
  const marginOv = salesOv.measures!.find((m) => m.name === "margin")!;
  assert.equal(marginOv.kind, "derived");
  assert.deepEqual([...(marginOv.deps ?? [])].sort(), ["gross_profit", "revenue_raw"]);
  const revOv = salesOv.measures!.find((m) => m.name === "revenue")!;
  assert.deepEqual(revOv.role, { kind: "additive", currencyColumn: "ccy" });

  const c1Snap = snapshotOf({
    serverVersion: "26.8.0",
    pulledAt: "2026-12-10T00:00:00Z",
    tables: [
      { database: DB, name: "c1_customers", engine: "Memory", comment: "" },
      { database: DB, name: "c1_fx", engine: "Memory", comment: "" },
      { database: DB, name: "c1_sales", engine: "Memory", comment: "" },
    ],
    columns: [
      { database: DB, table: "c1_customers", name: "id", type: "UInt32", comment: "", position: "1" },
      { database: DB, table: "c1_customers", name: "region", type: "String", comment: "", position: "2" },
      { database: DB, table: "c1_customers", name: "tier_mult", type: "Float64", comment: "", position: "3" },
      { database: DB, table: "c1_fx", name: "ccy", type: "String", comment: "", position: "1" },
      { database: DB, table: "c1_fx", name: "rate_date", type: "Date", comment: "", position: "2" },
      { database: DB, table: "c1_fx", name: "usd_per_ccy", type: "Float64", comment: "", position: "3" },
      { database: DB, table: "c1_sales", name: "id", type: "UInt32", comment: "", position: "1" },
      { database: DB, table: "c1_sales", name: "tenant_id", type: "String", comment: "", position: "2" },
      { database: DB, table: "c1_sales", name: "user_id", type: "String", comment: "", position: "3" },
      { database: DB, table: "c1_sales", name: "cust_id", type: "UInt32", comment: "", position: "4" },
      { database: DB, table: "c1_sales", name: "day", type: "Date", comment: "", position: "5" },
      { database: DB, table: "c1_sales", name: "ccy", type: "String", comment: "", position: "6" },
      { database: DB, table: "c1_sales", name: "category", type: "String", comment: "", position: "7" },
      { database: DB, table: "c1_sales", name: "note", type: "String", comment: "", position: "8" },
      { database: DB, table: "c1_sales", name: "amount", type: "Float64", comment: "", position: "9" },
      { database: DB, table: "c1_sales", name: "cost", type: "Float64", comment: "", position: "10" },
    ],
    semantics: ov,
  });
  const roundC1 = createModel(catalog(JSON.parse(JSON.stringify(c1Snap)) as CatalogSnapshot));
  // Round-tripped model retains `unique: [["id"]]` (no E-LAW on m:1 join!) AND derived `margin`!
  assert.deepEqual(
    run(roundC1.db[DB]!["c1_sales"]!.summarize({ where: { tenant_id: "t1" }, by: ["cust_region"], measures: ["weighted_rev", "margin"], orderBy: ["cust_region"] })),
    [
      { cust_region: "AMER", weighted_rev: "250", margin: "0.6" },
      { cust_region: "APAC", weighted_rev: "500", margin: "0.4" },
      { cust_region: "EMEA", weighted_rev: "750", margin: "0.62" },
    ],
  );

  // 2. `having` post-aggregation filters + nested `and`/`or`/`not` + `notIn` + `icontains` + stronger `validateRequest()`
  const havingViaSummarize = run(
    c1Model.db[DB].c1_sales.summarize({
      where: { tenant_id: "t1" },
      by: ["cust_region"],
      measures: ["revenue_raw", "margin"],
      having: (r) => r.margin.gt(0.5),
      orderBy: ["cust_region"],
    }),
  );
  assert.deepEqual(havingViaSummarize, [
    { cust_region: "AMER", revenue_raw: "250", margin: "0.6" },
    { cust_region: "EMEA", revenue_raw: "500", margin: "0.62" },
  ]);

  const nestedReq = fromRequest(c1Model, {
    from: "c1_sales",
    by: ["category"],
    measures: ["revenue_raw", "orders"],
    where: [
      { col: "tenant_id", op: "eq", value: "t1" },
      {
        or: [
          { col: "note", op: "icontains", value: "priority" },
          { not: { col: "category", op: "notIn", values: ["Services"] } },
        ],
      },
    ],
    having: [{ or: [{ col: "revenue_raw", op: "gte", value: 250 }, { col: "orders", op: "eq", value: 1 }] }],
    orderBy: [{ by: "revenue_raw", dir: "desc" }],
  });
  assert.equal(planHash(loadPlan(canonicalize(nestedReq.toIR()), { mode: "safe" })), planHash(nestedReq.toIR()));
  // Matching t1 rows: id=1 (Software, 100, Priority), id=3 (Hardware, 200, PRIORITY), id=5 (Services, 250)
  assert.deepEqual(run(nestedReq), [
    { category: "Services", revenue_raw: "250", orders: "1" },
    { category: "Hardware", revenue_raw: "200", orders: "1" },
    { category: "Software", revenue_raw: "100", orders: "1" },
  ]);

  // L8 parameterization on icontains
  const hostileIcontains = fromRequest(c1Model, {
    from: "c1_sales",
    measures: ["orders"],
    where: [{ col: "note", op: "icontains", value: "'; DROP TABLE c1_sales; --" }],
  });
  const icSql = hostileIcontains.sql();
  assert.ok(!icSql.sql.includes("DROP TABLE"));
  assert.match(icSql.sql, /positionCaseInsensitiveUTF8\(/);
  assert.doesNotMatch(icSql.sql, /lowerUTF8\(/);
  assert.ok(icSql.params.some((p) => p.value === "'; DROP TABLE c1_sales; --"));
  assert.deepEqual(run(hostileIcontains), [{ orders: "0" }]);

  // Stronger validateRequest() upfront errors:
  assert.equal(codeOf(() => validateRequest(c1Model, { from: "c1_sales", measures: ["orders"], where: [{ col: "amount", op: "gt", value: "not-a-number" }] })), "E-TYPE");
  assert.equal(codeOf(() => validateRequest(c1Model, { from: "c1_sales", measures: ["orders"], where: [{ col: "note", op: "icontains", value: 123 }] })), "E-TYPE");
  assert.equal(codeOf(() => validateRequest(c1Model, { from: "c1_sales", by: ["category"], measures: ["orders"], orderBy: ["revenue_raw"] })), "E-NAME");
  assert.equal(codeOf(() => validateRequest(c1Model, { from: "c1_sales", by: ["category"], measures: ["orders"], having: [{ col: "revenue_raw", op: "gt", value: 10 }] })), "E-NAME");

  // 3. Enterprise Multi-Tenant RequestPolicy (L11): RLS requiredFilters, requireTimeRange/maxWindow, split filter/group perms, complexity caps
  const tenantPolicy: RequestPolicy = {
    allowTables: [`${DB}.c1_sales`],
    allowMeasures: ["revenue_raw", "orders", "margin", "revenue_usd"],
    allowFilterDimensions: ["user_id", "category", "customer.region", "day", "note"],
    allowGroupDimensions: ["category", "customer.region", "day"],
    allowRelations: ["customer", "fx"],
    requiredFilters: {
      [`${DB}.c1_sales`]: [{ col: "tenant_id", op: "eq", value: "t1" }],
    },
    requireTimeRange: true,
    maxWindow: "7d",
    maxGroupBy: 2,
    maxHops: 1,
    maxWhereClauses: 3,
    maxLimit: 50,
  };

  // RLS cannot be bypassed even when user supplies an OR trying to match t2 or filter on user_id
  const rlsBypassAttempt = fromRequest(
    c1Model,
    {
      from: "c1_sales",
      by: ["category"],
      measures: ["revenue_raw"],
      timeRange: { from: "2026-01-01", to: "2026-01-05" },
      where: [{ or: [{ col: "user_id", op: "eq", value: "u9" }, { col: "category", op: "eq", value: "Software" }] }],
      orderBy: ["category"],
    },
    tenantPolicy,
  );
  // Only t1 Software rows (100 + 150 + 300 = 550); t2's 9000 is blocked by server-injected tenant_id='t1'!
  assert.deepEqual(run(rlsBypassAttempt), [{ category: "Software", revenue_raw: "550" }]);

  // Split permissions: user_id allowed in `where`, refused in `by`!
  assert.equal(
    codeOf(() =>
      validateRequest(c1Model, { from: "c1_sales", by: ["user_id"], measures: ["orders"], timeRange: { from: "2026-01-01", to: "2026-01-03" } }, tenantPolicy),
    ),
    "E-IR",
  );
  // requireTimeRange & maxWindow enforcement:
  assert.equal(codeOf(() => validateRequest(c1Model, { from: "c1_sales", by: ["category"], measures: ["orders"] }, tenantPolicy)), "E-BUDGET");
  assert.equal(
    codeOf(() => validateRequest(c1Model, { from: "c1_sales", by: ["category"], measures: ["orders"], timeRange: { from: "2026-01-01", to: "2026-01-20" } }, tenantPolicy)),
    "E-BUDGET",
  );
  assert.equal(
    codeOf(() => validateRequest(c1Model, { from: "c1_sales", by: ["category"], measures: ["orders"], last: "30d" }, tenantPolicy)),
    "E-BUDGET",
  );
  // Bounded top-level `where` on `day` satisfies requireTimeRange, whereas `or` does NOT!
  assert.doesNotThrow(() =>
    validateRequest(
      c1Model,
      { from: "c1_sales", by: ["category"], measures: ["orders"], where: [{ col: "day", op: "between", low: "2026-01-01", high: "2026-01-03" }] },
      tenantPolicy,
    ),
  );
  assert.equal(
    codeOf(() =>
      validateRequest(
        c1Model,
        {
          from: "c1_sales",
          by: ["category"],
          measures: ["orders"],
          where: [{ or: [{ col: "day", op: "between", low: "2026-01-01", high: "2026-01-03" }, { col: "category", op: "eq", value: "Software" }] }],
        },
        tenantPolicy,
      ),
    ),
    "E-BUDGET",
  );
  // maxGroupBy, maxWhereClauses, maxHops enforcement:
  assert.equal(
    codeOf(() =>
      validateRequest(
        c1Model,
        { from: "c1_sales", by: ["category", "customer.region", "day"], measures: ["orders"], timeRange: { from: "2026-01-01", to: "2026-01-03" } },
        tenantPolicy,
      ),
    ),
    "E-BUDGET",
  );
  assert.equal(
    codeOf(() =>
      validateRequest(
        c1Model,
        {
          from: "c1_sales",
          measures: ["orders"],
          timeRange: { from: "2026-01-01", to: "2026-01-03" },
          where: [
            { col: "category", op: "eq", value: "Software" },
            { or: [{ col: "note", op: "contains", value: "a" }, { col: "note", op: "contains", value: "b" }, { col: "note", op: "contains", value: "c" }] },
          ],
        },
        tenantPolicy,
      ),
    ),
    "E-BUDGET",
  );
  // maxHops: 0 rejects both direct `customer.region` AND implicit cross-relation measure `revenue_usd`!
  const zeroHopPolicy: RequestPolicy = { maxHops: 0 };
  assert.equal(codeOf(() => validateRequest(c1Model, { from: "c1_sales", by: ["customer.region"], measures: ["orders"] }, zeroHopPolicy)), "E-BUDGET");
  assert.equal(codeOf(() => validateRequest(c1Model, { from: "c1_sales", measures: ["revenue_usd"] }, zeroHopPolicy)), "E-BUDGET");

  // 4a. Keyset cursor pagination on ClickHouse (composite sort: [desc("revenue_raw"), asc("cust_region")])
  // AMER=250, APAC=250, EMEA=500 -> sorted desc(revenue_raw), asc(cust_region): EMEA(500), AMER(250), APAC(250)
  const page1 = run(
    c1Model.db[DB].c1_sales.summarize({
      where: { tenant_id: "t1" },
      by: ["cust_region"],
      measures: ["revenue_raw"],
      orderBy: [desc("revenue_raw"), asc("cust_region")],
      limit: 2,
    }),
  );
  assert.deepEqual(page1, [
    { cust_region: "EMEA", revenue_raw: "500" },
    { cust_region: "AMER", revenue_raw: "250" },
  ]);
  const page2Frame = c1Model.db[DB].c1_sales.summarize({
    where: { tenant_id: "t1" },
    by: ["cust_region"],
    measures: ["revenue_raw"],
    orderBy: [desc("revenue_raw"), asc("cust_region")],
    cursor: { revenue_raw: 250, cust_region: "AMER" },
    limit: 2,
  });
  assert.equal(planHash(loadPlan(canonicalize(page2Frame.toIR()), { mode: "safe" })), planHash(page2Frame.toIR()));
  assert.deepEqual(run(page2Frame), [{ cust_region: "APAC", revenue_raw: "250" }]);
  // Also works through fromRequest() JSON + rejects invalid cursor payloads!
  const reqPage2 = run(
    fromRequest(c1Model, {
      from: "c1_sales",
      where: [{ col: "tenant_id", op: "eq", value: "t1" }],
      by: ["cust_region"],
      measures: ["revenue_raw"],
      orderBy: [{ by: "revenue_raw", dir: "desc" }, { by: "cust_region", dir: "asc" }],
      cursor: { revenue_raw: 250, cust_region: "AMER" },
      limit: 2,
    }),
  );
  assert.deepEqual(reqPage2, [{ cust_region: "APAC", revenue_raw: "250" }]);
  assert.equal(codeOf(() => c1Model.db[DB].c1_sales.summarize({ by: ["cust_region"], measures: ["revenue_raw"], cursor: { revenue_raw: 250 } })), "E-TYPE");
  assert.equal(codeOf(() => c1Model.db[DB].c1_sales.summarize({ by: ["cust_region"], measures: ["revenue_raw"], orderBy: [desc("revenue_raw"), asc("cust_region")], cursor: { revenue_raw: 250 } })), "E-TYPE");

  // 4b. Ratio-safe `totals: true` via pure `union()` on ClickHouse (detail rows first, grand total last with exact ratio!)
  const withTotalsFrame = c1Model.db[DB].c1_sales.summarize({
    where: { tenant_id: "t1" },
    by: ["cust_region"],
    measures: ["revenue_raw", "gross_profit", "margin"],
    orderBy: [desc("revenue_raw"), asc("cust_region")],
    totals: true,
  });
  assert.equal(planHash(loadPlan(canonicalize(withTotalsFrame.toIR()), { mode: "safe" })), planHash(withTotalsFrame.toIR()));
  assert.deepEqual(run(withTotalsFrame), [
    { cust_region: "EMEA", revenue_raw: "500", gross_profit: "310", margin: "0.62" },
    { cust_region: "AMER", revenue_raw: "250", gross_profit: "150", margin: "0.6" },
    { cust_region: "APAC", revenue_raw: "250", gross_profit: "100", margin: "0.4" },
    // Grand total row: NULL group key + exact ratio 560/1000 = 0.56 (NOT mean of group margins!)
    { cust_region: null, revenue_raw: "1000", gross_profit: "560", margin: "0.56" },
  ]);

  // 4c. Period-over-Period (`compare`) on ClickHouse (daily buckets, shift: "1d", including UInt64 count() and timeRange crossing window boundary!)
  // t1 daily revenue_raw: 2026-01-01 = 100 (1 order), 2026-01-02 = 350 (2 orders), 2026-01-03 = 550 (2 orders)
  const popFrame = c1Model.db[DB].c1_sales.summarize({
    where: { tenant_id: "t1" },
    every: "1d",
    measures: ["revenue_raw", "orders"],
    compare: { shift: "1d" },
  });
  assert.equal(planHash(loadPlan(canonicalize(popFrame.toIR()), { mode: "safe" })), planHash(popFrame.toIR()));
  const popRows = run(popFrame);
  assert.deepEqual(popRows, [
    { day: "2026-01-01 00:00:00", revenue_raw: "100", orders: "1", revenue_raw_prev: null, orders_prev: null, revenue_raw_delta: null, revenue_raw_pct: null, orders_delta: null, orders_pct: null },
    { day: "2026-01-02 00:00:00", revenue_raw: "350", orders: "2", revenue_raw_prev: "100", orders_prev: "1", revenue_raw_delta: "250", revenue_raw_pct: "2.5", orders_delta: "1", orders_pct: "1" },
    { day: "2026-01-03 00:00:00", revenue_raw: "550", orders: "2", revenue_raw_prev: "350", orders_prev: "2", revenue_raw_delta: "200", revenue_raw_pct: String(200 / 350), orders_delta: "0", orders_pct: "0" },
  ]);

  // With `timeRange` [2026-01-02, 2026-01-03] + custom suffix via fromRequest(), 2026-01-02 STILL sees prior day 2026-01-01 = 100!
  const popWindowed = run(
    fromRequest(
      c1Model,
      {
        from: "c1_sales",
        every: "1d",
        timeRange: { from: "2026-01-02", to: "2026-01-03" },
        measures: ["revenue_raw"],
        compare: { shift: "1d", suffix: "_yday" },
      },
      { requiredFilters: [{ col: "tenant_id", op: "eq", value: "t1" }] },
    ),
  );
  assert.deepEqual(popWindowed, [
    { day: "2026-01-02 00:00:00", revenue_raw: "350", revenue_raw_yday: "100", revenue_raw_delta: "250", revenue_raw_pct: "2.5" },
    { day: "2026-01-03 00:00:00", revenue_raw: "550", revenue_raw_yday: "350", revenue_raw_delta: "200", revenue_raw_pct: String(200 / 350) },
  ]);

  // compare without every is refused with E-TYPE
  assert.equal(codeOf(() => c1Model.db[DB].c1_sales.summarize({ by: ["cust_region"], measures: ["revenue_raw"], compare: { shift: "1d" } })), "E-TYPE");
});

test("§4.3, §8.1, L8, L11, S8, S15, S19 [fixture]: H2 Semantic Layer v2 RLS policy bypass closures (P0-3..6), replayNode jsonPath/tupleAt/collate, totals+compare, month-end compare fan-out, derived-on-derived, cross-relation dims, and cursor null checks on ClickHouse (#437)", () => {
  const H2_DB = "h2_model_db";
  eng.exec(`DROP DATABASE IF EXISTS ${H2_DB}`);
  eng.exec(`CREATE DATABASE ${H2_DB}`);
  eng.exec(`CREATE TABLE ${H2_DB}.orgs (
    org_id String,
    tier String,
    parent_id String
  ) ENGINE = Memory`);
  eng.exec(`CREATE TABLE ${H2_DB}.customers (
    cust_id String,
    org_id String,
    region String
  ) ENGINE = Memory`);
  eng.exec(`CREATE TABLE ${H2_DB}.orders (
    id UInt32,
    cust_id String,
    day Date,
    updated_at DateTime('UTC'),
    naive_ts DateTime,
    category String,
    note String,
    amount Decimal(18, 2),
    cost Decimal(18, 2),
    tags Array(String),
    pair Tuple(String, Int64),
    doc JSON,
    __chdf_is_total UInt8
  ) ENGINE = Memory`);

  eng.load(`${H2_DB}.orgs`, [
    { org_id: "o1", tier: "enterprise", parent_id: "o2" },
    { org_id: "o2", tier: "holding", parent_id: "o2" },
  ]);
  eng.load(`${H2_DB}.customers`, [
    { cust_id: "c1", org_id: "o1", region: "AMER" },
    { cust_id: "c2", org_id: "o2", region: "EMEA" },
  ]);
  // Includes Jan 29, Jan 30, Jan 31 (all clamping to Feb 28 under +1mo!) + Feb 28 for month-end fan-out test,
  // plus recent dates for Date+last, naive DateTime+tz+1mo, and Decimal compare tests.
  eng.load(`${H2_DB}.orders`, [
    { id: 1, cust_id: "c1", day: "2026-01-29", updated_at: "2026-01-29 10:00:00", naive_ts: "2026-01-29 10:00:00", category: "SaaS", note: "a", amount: "10.00", cost: "4.00", tags: ["x"], pair: ["p1", 10], doc: { k: "alpha" }, __chdf_is_total: 7 },
    { id: 2, cust_id: "c1", day: "2026-01-30", updated_at: "2026-01-30 10:00:00", naive_ts: "2026-01-30 10:00:00", category: "SaaS", note: "b", amount: "20.00", cost: "10.00", tags: ["x"], pair: ["p2", 20], doc: { k: "beta" }, __chdf_is_total: 7 },
    { id: 3, cust_id: "c1", day: "2026-01-31", updated_at: "2026-01-31 10:00:00", naive_ts: "2026-01-31 10:00:00", category: "SaaS", note: "c", amount: "30.00", cost: "16.00", tags: ["y"], pair: ["p3", 30], doc: { k: "gamma" }, __chdf_is_total: 8 },
    { id: 4, cust_id: "c2", day: "2026-02-28", updated_at: "2026-02-28 10:00:00", naive_ts: "2026-02-28 10:00:00", category: "SaaS", note: "d", amount: "100.00", cost: "20.00", tags: ["y"], pair: ["p4", 40], doc: { k: "delta" }, __chdf_is_total: 8 },
    { id: 5, cust_id: "c2", day: "2026-03-01", updated_at: "2026-03-01 10:00:00", naive_ts: "2026-03-01 10:00:00", category: "HW", note: "e", amount: "200.00", cost: "50.00", tags: ["z"], pair: ["p5", 50], doc: { k: "eps" }, __chdf_is_total: 9 },
  ]);

  const orgsF = tableRef(H2_DB, "orgs", { org_id: t.String, tier: t.String, parent_id: t.String });
  const customersF = tableRef(H2_DB, "customers", { cust_id: t.String, org_id: t.String, region: t.String });
  const ordersF = tableRef(H2_DB, "orders", {
    id: t.UInt32,
    cust_id: t.String,
    day: t.Date,
    updated_at: t.DateTime("UTC"),
    naive_ts: t.DateTime(),
    category: t.String,
    note: t.String,
    amount: t.Decimal(18, 2),
    cost: t.Decimal(18, 2),
    tags: t.Array(t.String),
    pair: t.Tuple(t.String, t.Int64),
    doc: t.JSON,
    __chdf_is_total: t.UInt8,
  });

  const h2Model = createModel(
    { [H2_DB]: { orgs: orgsF, customers: customersF, orders: ordersF } },
    {
      [H2_DB]: {
        orgs: {
          unique: [["org_id"]],
          relations: {
            parent: { to: "orgs", on: { parent_id: "org_id" }, expect: "m:1" },
          },
        },
        customers: {
          unique: [["cust_id"]],
          relations: {
            org: { to: "orgs", on: "org_id", expect: "m:1" },
          },
          // Cross-relation derived dimension on a related table!
          dimensions: (r: any) => ({
            org_tier: r["org.tier"].str.upper(),
          }),
        },
        orders: {
          roles: {
            eventTime: "day",
            measures: [
              ["amount", { kind: "additive" }],
              ["cost", { kind: "additive" }],
            ],
          },
          relations: {
            customer: { to: "customers", on: "cust_id", expect: "m:1" },
          },
          dimensions: (r: any) => ({
            doc_k: r.doc.jsonPath("k", t.String),
            pair_lbl: r.pair.tupleAt(1),
            pair_num: r.pair.tupleAt(2),
          }),
          measures: (r: any) => ({
            rev: r.amount.sum(),
            cost_sum: r.cost.sum(),
            orders: count(),
            pair_total: r.pair.tupleAt(2).sum(),
            doc_nonnull: r.doc.jsonPath("k", t.String).count(),
            // Derived-on-derived non-float measures (declared in reverse dependency order too!):
            tier_shout: { kind: "derived", expr: (m: any) => m.tier_label.str.upper() },
            tier_label: { kind: "derived", expr: (m: any) => core.when([[m.is_big, "big"]], "small") },
            is_big: { kind: "derived", expr: (m: any) => m.gross_profit.gt("50.00") },
            is_not_big: { kind: "derived", expr: (m: any) => m.is_big.not() },
            gross_profit: { kind: "derived", expr: (m: any) => m.rev.sub(m.cost_sum) },
            gp_plus_one: { kind: "derived", expr: (m: any) => m.gross_profit.add("1.00") },
            margin: { kind: "derived", expr: (m: any) => m.gross_profit.div(m.rev) },
            // Window measure using S19 collate to verify replayNode preserves k.collate!
            top_cat_ok: r.amount.sum(),
          }),
        },
      },
    },
  );

  // ---- P0-3: rollup: true must enforce policy.allowMeasures ----
  const rollupPolicy: RequestPolicy = { allowMeasures: ["amount"] };
  assert.equal(codeOf(() => validateRequest(h2Model, { from: "orders", by: ["category"], rollup: true }, rollupPolicy)), "E-IR");
  assert.equal(codeOf(() => fromRequest(h2Model, { from: "orders", by: ["category"], rollup: true }, rollupPolicy)), "E-IR");
  // Allowed when all rolled-up measures are permitted (or disallowed column is in `by` or excluded via explicit rollup list)
  assert.doesNotThrow(() => validateRequest(h2Model, { from: "orders", by: ["category"], rollup: ["amount"] }, rollupPolicy));
  assert.doesNotThrow(() => validateRequest(h2Model, { from: "orders", by: ["category"], rollup: true }, { allowMeasures: ["amount", "cost"] }));

  // ---- P0-4: policy.maxWhereClauses enforced across where AND having combined ----
  const clausePolicy: RequestPolicy = { maxWhereClauses: 3 };
  assert.doesNotThrow(() =>
    validateRequest(
      h2Model,
      {
        from: "orders",
        by: ["category"],
        measures: ["rev", "orders"],
        where: [{ col: "category", op: "eq", value: "SaaS" }, { col: "note", op: "ne", value: "z" }],
        having: [{ col: "orders", op: "gt", value: 0 }],
      },
      clausePolicy,
    ),
  );
  assert.equal(
    codeOf(() =>
      validateRequest(
        h2Model,
        {
          from: "orders",
          by: ["category"],
          measures: ["rev", "orders"],
          where: [{ col: "category", op: "eq", value: "SaaS" }, { col: "note", op: "ne", value: "z" }],
          having: [{ col: "orders", op: "gt", value: 0 }, { col: "rev", op: "gt", value: "1.00" }],
        },
        clausePolicy,
      ),
    ),
    "E-BUDGET",
  );
  // Also caught when `where` is omitted and `having` alone exceeds maxWhereClauses!
  assert.equal(
    codeOf(() =>
      validateRequest(
        h2Model,
        {
          from: "orders",
          by: ["category"],
          measures: ["orders"],
          having: [
            { col: "orders", op: "gt", value: 0 },
            { col: "orders", op: "lt", value: 10 },
            { col: "orders", op: "ne", value: 5 },
            { col: "orders", op: "gte", value: 1 },
          ],
        },
        clausePolicy,
      ),
    ),
    "E-BUDGET",
  );

  // ---- P0-5 (updated by decision 0216, #625): having on by/every grouping columns enforces allowFilterDimensions & allowDimensions ----
  const cmpPolicy: RequestPolicy = { allowFilterDimensions: ["day"] };
  // Attempting to filter on `by` column `category` (NOT in allowFilterDimensions) via `having` MUST fail E-IR (no policy bypass)!
  assert.equal(
    codeOf(() =>
      validateRequest(
        h2Model,
        {
          from: "orders",
          by: ["category"],
          every: "1d",
          measures: ["rev"],
          compare: { shift: "1d" },
          having: [{ col: "category", op: "eq", value: "SaaS" }],
        },
        cmpPolicy,
      ),
    ),
    "E-IR",
  );
  // Attempting to filter on `every` bucket `day` when `day` is NOT in allowFilterDimensions MUST also fail E-IR!
  assert.equal(
    codeOf(() =>
      validateRequest(
        h2Model,
        {
          from: "orders",
          every: "1d",
          measures: ["rev"],
          compare: { shift: "1d" },
          having: [{ col: "day", op: "gte", value: "2026-01-01T00:00:00Z" }],
        },
        { allowFilterDimensions: ["category"] },
      ),
    ),
    "E-IR",
  );
  // Ungrouped dimension `note` in `having` still fails E-NAME!
  assert.equal(
    codeOf(() =>
      validateRequest(
        h2Model,
        {
          from: "orders",
          every: "1d",
          measures: ["rev"],
          compare: { shift: "1d" },
          having: [{ col: "note", op: "eq", value: "a" }],
        },
      ),
    ),
    "E-NAME",
  );
  // Permitted `every` time bucket `day` in `having` enforces bucketed DateTime type (rejects bare Date string with E-TYPE, accepts ISO timestamp)!
  assert.equal(
    codeOf(() =>
      validateRequest(
        h2Model,
        {
          from: "orders",
          every: "1d",
          measures: ["rev"],
          compare: { shift: "1d" },
          having: [{ col: "day", op: "gte", value: "2026-01-01" }],
        },
        cmpPolicy,
      ),
    ),
    "E-TYPE",
  );
  assert.doesNotThrow(() =>
    validateRequest(
      h2Model,
      {
        from: "orders",
        every: "1d",
        measures: ["rev"],
        compare: { shift: "1d" },
        having: [{ col: "day", op: "gte", value: "2026-01-01T00:00:00Z" }],
      },
      cmpPolicy,
    ),
  );
  // Legitimate compare-derived measure columns (`rev_prev`, `rev_delta`, `rev_pct`) ARE allowed in `having`, with exact Decimal typing!
  const decCmpReq = fromRequest(h2Model, {
    from: "orders",
    every: "1d",
    measures: ["rev"],
    compare: { shift: "1d" },
    having: [{ col: "rev_delta", op: "gt", value: "5.00" }],
  });
  assert.ok(decCmpReq.sql().sql.length > 0);
  // Decimal compare delta rejects invalid non-decimal string in validateRequest (agreement with fromRequest!)
  assert.equal(
    codeOf(() =>
      validateRequest(h2Model, {
        from: "orders",
        every: "1d",
        measures: ["rev"],
        compare: { shift: "1d" },
        having: [{ col: "rev_delta", op: "gt", value: "not-a-decimal" }],
      }),
    ),
    "E-TYPE",
  );

  // ---- P0-6: req.on enforces policy, requires time/date type, and cannot bypass eventTime under requireTimeRange/maxWindow ----
  // Arbitrary String column `note` in `on` rejected with E-TYPE
  assert.equal(
    codeOf(() =>
      validateRequest(
        h2Model,
        { from: "orders", on: "note", timeRange: { from: "2026-01-01", to: "2026-01-02" }, measures: ["orders"] },
        { requireTimeRange: true, maxWindow: "7d" },
      ),
    ),
    "E-TYPE",
  );
  // Unlisted time column `updated_at` cannot override `eventTime` (`day`) under requireTimeRange/maxWindow
  assert.equal(
    codeOf(() =>
      validateRequest(
        h2Model,
        { from: "orders", on: "updated_at", timeRange: { from: "2026-01-01T00:00:00Z", to: "2026-01-02T00:00:00Z" }, measures: ["orders"] },
        { requireTimeRange: true, maxWindow: "7d" },
      ),
    ),
    "E-IR",
  );
  // Policy allowDimensions blocks unlisted `on` even without requireTimeRange
  assert.equal(
    codeOf(() =>
      validateRequest(
        h2Model,
        { from: "orders", on: "updated_at", every: "1d", measures: ["orders"] },
        { allowDimensions: ["category", "day"] },
      ),
    ),
    "E-IR",
  );
  // Explicitly listing `updated_at` in allowDimensions allows using it in `on`!
  assert.doesNotThrow(() =>
    validateRequest(
      h2Model,
      { from: "orders", on: "updated_at", timeRange: { from: "2026-01-01T00:00:00Z", to: "2026-01-02T00:00:00Z" }, measures: ["orders"] },
      { allowDimensions: ["updated_at", "category"], requireTimeRange: true, maxWindow: "7d" },
    ),
  );

  // ---- P1: maxGroupBy counts `every` bucket column ----
  assert.equal(
    codeOf(() =>
      validateRequest(
        h2Model,
        { from: "orders", by: ["category", "note"], every: "1d", measures: ["orders"] },
        { maxGroupBy: 2 },
      ),
    ),
    "E-BUDGET",
  );
  assert.equal(
    codeOf(() =>
      validateRequest(
        h2Model,
        { from: "orders", every: "1d", measures: ["orders"] },
        { maxGroupBy: 0 },
      ),
    ),
    "E-BUDGET",
  );
  assert.doesNotThrow(() =>
    validateRequest(
      h2Model,
      { from: "orders", by: ["category"], every: "1d", measures: ["orders"] },
      { maxGroupBy: 2 },
    ),
  );

  // ---- P1: allowRelations multi-hop must NOT authorize "parent.parent" when only "parent" is listed ----
  const orgModel = createModel(
    { [H2_DB]: { orgs: orgsF } },
    {
      [H2_DB]: {
        orgs: {
          unique: [["org_id"]],
          relations: { parent: { to: "orgs", on: { parent_id: "org_id" }, expect: "m:1" } },
          measures: () => ({ cnt: count() }),
        },
      },
    },
  );
  assert.doesNotThrow(() => validateRequest(orgModel, { from: "orgs", by: ["parent.tier"], measures: ["cnt"] }, { allowRelations: ["parent"] }));
  assert.equal(
    codeOf(() => validateRequest(orgModel, { from: "orgs", by: ["parent.parent.tier"], measures: ["cnt"] }, { allowRelations: ["parent"] })),
    "E-IR",
  );
  assert.doesNotThrow(() =>
    validateRequest(orgModel, { from: "orgs", by: ["parent.parent.tier"], measures: ["cnt"] }, { allowRelations: ["parent", "parent.parent"] }),
  );

  // ---- P1: replayNode preserves k.collate in order-spec replay (and totals outerSort preserves collate) ----
  const h2Orders = h2Model.db[H2_DB]!.orders!;
  const collateModel = createModel(
    { [H2_DB]: { orders: ordersF.withRoles({ entityKeys: ["id"], uniqueKeys: true }) } },
    {
      [H2_DB]: {
        orders: {
          dimensions: (r: any) => ({
            cat_rank: core.rowNumber({ orderBy: [{ by: r.category, dir: "asc", nulls: "last", collate: "en" }, r.id] }).over({ by: [] }),
          }),
          measures: () => ({ cnt: count() }),
        },
      },
    },
  );
  const collateSql = collateModel.db[H2_DB]!.orders!.summarize({ where: [{ col: "cat_rank", op: "lte", value: 3 }], measures: ["cnt"] }).sql().sql;
  assert.match(collateSql, /COLLATE 'en'/);
  const totalsCollateSql = h2Orders
    .summarize({ by: ["category"], measures: ["orders"], orderBy: [{ by: "category", collate: "en" }], totals: true })
    .sql().sql;
  assert.match(totalsCollateSql, /COLLATE 'en'/);

  // ---- P1: Cross-relation derived dimensions (orders -> customer.org_tier -> customer.org.tier) ----
  // Policy enforces maxHops and allowRelations transitively on `customer.org_tier`!
  assert.equal(
    codeOf(() => validateRequest(h2Model, { from: "orders", by: ["customer.org_tier"], measures: ["orders"] }, { maxHops: 1 })),
    "E-BUDGET",
  );
  assert.equal(
    codeOf(() => validateRequest(h2Model, { from: "orders", by: ["customer.org_tier"], measures: ["orders"] }, { allowRelations: ["customer"] })),
    "E-IR",
  );
  assert.doesNotThrow(() =>
    validateRequest(h2Model, { from: "orders", by: ["customer.org_tier"], measures: ["orders"] }, { allowRelations: ["customer", "customer.org"], maxHops: 2 }),
  );
  // Executes cleanly on ClickHouse!
  assert.deepEqual(
    run(fromRequest(h2Model, { from: "orders", by: ["customer.org_tier"], measures: ["orders"], orderBy: ["customer.org_tier"] })),
    [
      { "customer.org_tier": "ENTERPRISE", orders: "3" },
      { "customer.org_tier": "HOLDING", orders: "2" },
    ],
  );

  // ---- P1: replayNode jsonPath & tupleAt in model dimensions & measures on ClickHouse (+ toOverlay round-trip) ----
  assert.deepEqual(
    run(h2Orders.summarize({ by: ["doc_k", "pair_lbl"], measures: ["pair_total", "doc_nonnull"], orderBy: ["pair_lbl"] })),
    [
      { doc_k: "alpha", pair_lbl: "p1", pair_total: "10", doc_nonnull: "1" },
      { doc_k: "beta", pair_lbl: "p2", pair_total: "20", doc_nonnull: "1" },
      { doc_k: "gamma", pair_lbl: "p3", pair_total: "30", doc_nonnull: "1" },
      { doc_k: "delta", pair_lbl: "p4", pair_total: "40", doc_nonnull: "1" },
      { doc_k: "eps", pair_lbl: "p5", pair_total: "50", doc_nonnull: "1" },
    ],
  );
  // Derived-on-derived non-float measures (String, Bool, Decimal) execute cleanly on ClickHouse!
  assert.deepEqual(
    run(h2Orders.summarize({ by: ["category"], measures: ["gp_plus_one", "is_big", "is_not_big", "tier_shout"], orderBy: ["category"] })),
    [
      { category: "HW", gp_plus_one: "151", is_big: "true", is_not_big: "false", tier_shout: "BIG" },
      { category: "SaaS", gp_plus_one: "111", is_big: "true", is_not_big: "false", tier_shout: "BIG" },
    ],
  );

  // ---- P1: compare month-end addMonths fan-out (Jan 29/30/31 -> Feb 28) MUST NOT produce 3x duplicate rows! ----
  const monthEndFrame = h2Orders.summarize({
    where: { category: "SaaS" },
    every: "1d",
    measures: ["rev", "gross_profit", "margin"],
    compare: { shift: "1mo" },
  });
  assert.equal(planHash(loadPlan(canonicalize(monthEndFrame.toIR()), { mode: "safe" })), planHash(monthEndFrame.toIR()));
  const monthEndRows = run(monthEndFrame);
  // 4 distinct days: Jan 29, Jan 30, Jan 31, and ONE single Feb 28 row (NOT 3!) whose _prev aggregates Jan 29+30+31 = 60 rev, 30 gp, 0.5 margin!
  assert.equal(monthEndRows.length, 4);
  const feb28 = monthEndRows.find((r) => r["day"] === "2026-02-28 00:00:00")!;
  assert.deepEqual(feb28, {
    day: "2026-02-28 00:00:00",
    rev: "100",
    gross_profit: "80",
    margin: "0.8",
    rev_prev: "60",
    gross_profit_prev: "30",
    margin_prev: "0.5",
    rev_delta: "40",
    rev_pct: String(40 / 60),
    gross_profit_delta: "50",
    gross_profit_pct: String(50 / 30),
    margin_delta: "0.3",
    margin_pct: "0.6",
  });

  // ---- P1: totals: true + compare computes prior-period grand totals (both windowed and unbounded) ----
  const totCmpWindow = run(
    h2Orders.summarize({
      every: "1d",
      timeRange: { from: "2026-02-28", to: "2026-03-01" },
      measures: ["rev", "gross_profit", "margin"],
      compare: { shift: "1d" },
      totals: true,
    }),
  );
  // Current window [Feb 28, Mar 1]: rev = 100 + 200 = 300, gp = 80 + 150 = 230
  // Prior window [Feb 27, Feb 28]: only Feb 28 exists -> rev_prev = 100, gp_prev = 80, margin_prev = 0.8
  // Grand total row: rev=300, rev_prev=100, rev_delta=200, rev_pct=2
  assert.equal(totCmpWindow.length, 3);
  const gtWin = totCmpWindow[2]!;
  assert.equal(gtWin["day"], null);
  assert.equal(gtWin["rev"], "300");
  assert.equal(gtWin["rev_prev"], "100");
  assert.equal(gtWin["rev_delta"], "200");
  assert.equal(gtWin["rev_pct"], "2");
  assert.equal(gtWin["gross_profit"], "230");
  assert.equal(gtWin["gross_profit_prev"], "80");
  assert.equal(gtWin["margin_prev"], "0.8");

  // Unbounded totals + compare: only rows whose shifted bucket matches a current bucket contribute to prior grand total!
  const totCmpUnbounded = run(
    h2Orders.summarize({
      where: { category: "SaaS" },
      every: "1d",
      measures: ["rev"],
      compare: { shift: "1d" },
      totals: true,
    }),
  );
  // SaaS days: Jan 29 (10), Jan 30 (20, prev=10), Jan 31 (30, prev=20), Feb 28 (100, prev=null)
  // Grand total: rev = 160, matched prior = 10 + 20 = 30, rev_delta = 130!
  const gtUnb = totCmpUnbounded[totCmpUnbounded.length - 1]!;
  assert.equal(gtUnb["day"], null);
  assert.equal(gtUnb["rev"], "160");
  assert.equal(gtUnb["rev_prev"], "30");
  assert.equal(gtUnb["rev_delta"], "130");

  // ---- P1: totals: true rejects non-scalar `by` cleanly with E-TYPE & disambiguates `__chdf_is_total` ----
  assert.equal(codeOf(() => h2Orders.summarize({ by: ["tags"], measures: ["orders"], totals: true })), "E-TYPE");
  assert.equal(codeOf(() => h2Orders.summarize({ by: ["pair"], measures: ["orders"], totals: true })), "E-TYPE");
  const flagCollisionRows = run(
    h2Orders.summarize({ by: ["__chdf_is_total"], measures: ["orders"], orderBy: ["__chdf_is_total"], totals: true }),
  );
  assert.deepEqual(flagCollisionRows, [
    { __chdf_is_total: "7", orders: "2" },
    { __chdf_is_total: "8", orders: "2" },
    { __chdf_is_total: "9", orders: "1" },
    { __chdf_is_total: null, orders: "5" },
  ]);

  // ---- P1: compare with Date + last AND tz-less DateTime + spec.tz + calendar shift ----
  const dateLastCmp = h2Orders.summarize({
    on: "day",
    every: "1d",
    last: "2d",
    measures: ["orders"],
    compare: { shift: "1d" },
  });
  const dateLastCompiled = dateLastCmp.sql({ now: "2026-03-02T00:00:00Z" });
  const dateLastRows = eng.query(dateLastCompiled.sql, core.wireParams(dateLastCompiled));
  // [2026-02-28, 2026-03-02): Feb 28 (1 order, prev=null), Mar 1 (1 order, prev=1 order on Feb 28)
  assert.deepEqual(dateLastRows, [
    { day: "2026-02-28 00:00:00", orders: "1", orders_prev: null, orders_delta: null, orders_pct: null },
    { day: "2026-03-01 00:00:00", orders: "1", orders_prev: "1", orders_delta: "0", orders_pct: "0" },
  ]);

  const naiveTzCmp = h2Orders.summarize({
    where: { category: "SaaS" },
    on: "naive_ts",
    every: "1d",
    tz: "UTC",
    measures: ["rev"],
    compare: { shift: "1mo" },
  });
  assert.equal(planHash(loadPlan(canonicalize(naiveTzCmp.toIR()), { mode: "safe" })), planHash(naiveTzCmp.toIR()));
  const naiveRows = run(naiveTzCmp);
  assert.equal(naiveRows.length, 4);
  assert.equal(naiveRows.find((r) => r["naive_ts"] === "2026-02-28 00:00:00")?.["rev_prev"], "60");

  // ---- P2: cursor null rejected on non-nullable orderBy columns (both validateRequest & summarize), allowed on nullable ----
  assert.equal(
    codeOf(() => validateRequest(h2Model, { from: "orders", by: ["category"], measures: ["orders"], orderBy: ["category"], cursor: { category: null } })),
    "E-TYPE",
  );
  assert.equal(
    codeOf(() => h2Orders.summarize({ by: ["category"], measures: ["orders"], orderBy: ["category"], cursor: { category: null } })),
    "E-TYPE",
  );
  // Left-joined relation column `customer.region` IS nullable, so cursor `{ "customer.region": null }` IS accepted!
  assert.doesNotThrow(() =>
    fromRequest(h2Model, { from: "orders", by: ["customer.region"], measures: ["orders"], orderBy: ["customer.region"], cursor: { "customer.region": null } }),
  );
});

// ---- #522: Exhaustive replayNode() coverage (101 builtins, 29 kernels, subquery) ------------

test("L8, L11, S1, S4, S11, S15, S19 [fixture]: replayNode exhaustively round-trips all 101 builtins, all 29 kernels, and subquery across snapshotOf -> catalog -> createModel -> summarize/fromRequest -> SQL (#522)", () => {
  const eventsCols = {
    id: t.UInt32,
    ts: t.DateTime("UTC"),
    ts3: t.DateTime64(3, "UTC"),
    day: t.Date,
    day32: t.Date32,
    name: t.String,
    opt_name: t.Nullable(t.String),
    date_str: t.String,
    amount: t.Float64,
    weight: t.Float64,
    qty: t.Int64,
    opt_qty: t.Nullable(t.Int64),
    dec: t.Decimal(18, 2),
    tags: t.Array(t.String),
    nums: t.Array(t.Int64),
    day_arr: t.Array(t.Date),
    nested: t.Array(t.Array(t.Int64)),
    meta: t.Map(t.String, t.String),
    map_i: t.Map(t.Int64, t.String),
    pair: t.Tuple({ k: t.String, v: t.Int64 }),
    doc: t.JSON,
  };
  const cfgCols = {
    k: t.String,
    max_qty: t.Int64,
  };
  const events = tableRef("m522", "events", eventsCols);
  const cfg = tableRef("m522", "cfg", cfgCols);

  const overlays = semanticOverlay(
    { m522: { events, cfg } },
    {
      m522: {
        events: {
          roles: {
            eventTime: "ts",
            tieBreakSeq: "id",
          },
          unique: [["id"]],
          dimensions: (r) => ({
            // String (25)
            s_len: r.name.str.len(),
            s_lower: r.name.str.lower(),
            s_upper: r.name.str.upper(),
            s_slice1: r.name.str.slice(2),
            s_slice2: r.name.str.slice(1, 3),
            s_contains_lit: r.name.str.contains("foo"),
            s_contains_param: r.name.str.contains(param("p_sub")),
            s_icontains: r.name.str.icontains("FOO"),
            s_starts: r.name.str.startsWith("a"),
            s_ends: r.name.str.endsWith("z"),
            s_like: r.name.str.like("%x%"),
            s_ilike: r.name.str.ilike("%X%"),
            s_concat: r.name.str.concat("-", r.date_str),
            s_concat_ws: concatWs("-", r.name, r.date_str),
            s_replace: r.name.str.replace("a", "b"),
            s_replace1: r.name.str.replaceOne("a", "b"),
            s_trim: r.name.str.trim(),
            s_triml: r.name.str.trimLeft(),
            s_trimr: r.name.str.trimRight(),
            s_split: r.name.str.split(","),
            s_match: r.name.str.match("^a"),
            s_extract: r.name.str.extract("([0-9]+)"),
            s_extract_all: r.name.str.extractAll("([0-9]+)"),
            s_reprep: r.name.str.replaceRegex("[0-9]+", "n"),
            s_padl1: r.name.str.padLeft(5),
            s_padl2: r.name.str.padLeft(5, "0"),
            s_padr1: r.name.str.padRight(5),
            s_padr2: r.name.str.padRight(5, "_"),
            s_pos: r.name.str.position("x"),
            s_unbrand: r.name.unbrand(),
            // Bytes (2)
            b_len: r.name.bytes.len(),
            b_slice1: r.name.bytes.slice(1),
            b_slice2: r.name.bytes.slice(1, 2),
            // DateTime (15)
            d_floor_fixed: r.ts.dt.floor("1h"),
            d_floor_tz: r.ts.dt.floor("1d", { tz: "America/New_York" }),
            d_floor_date: r.day.dt.floorDate("1mo"),
            d_diff: r.ts.dt.diff(lit("2026-01-01T00:00:00Z", t.DateTime("UTC")), "h"),
            d_year_date: r.day.dt.year(),
            d_month_date: r.day.dt.month(),
            d_day_date: r.day.dt.day(),
            d_dow_date: r.day.dt.dayOfWeek(),
            d_week_date: r.day.dt.week(),
            d_quarter_date: r.day.dt.quarter(),
            d_year_tz: r.ts.dt.year({ tz: "America/New_York" }),
            d_hour_tz: r.ts.dt.hour({ tz: "America/New_York" }),
            d_minute: r.ts.dt.minute(),
            d_second: r.ts.dt.second(),
            d_fmt_date: r.day.dt.format("%Y-%m-%d"),
            d_fmt_tz: r.ts.dt.format(param("p_fmt"), { tz: "America/New_York" }),
            d_parse_default: r.date_str.dt.parse(),
            d_parse_opts: r.date_str.dt.parse({ format: "%Y-%m-%d %H:%M:%S", tz: "America/New_York", type: t.DateTime("America/New_York") }),
            d_unix_ts: r.ts.dt.toUnixTimestamp("ms"),
            // Array (17)
            a_len: r.tags.arr.len(),
            a_at: r.tags.arr.at(1),
            a_contains_str: r.tags.arr.contains("hot"),
            a_contains_date: r.day_arr.arr.contains("2026-01-01"),
            a_map: r.tags.arr.map((s) => s.str.upper()),
            a_map_nested: r.nested.arr.map((xs) => xs.arr.exists((n) => n.gt(0))),
            a_filter: r.tags.arr.filter((s) => s.str.len().gt(1)),
            a_exists: r.tags.arr.exists((s) => s.eq("hot")),
            a_all: r.tags.arr.all((s) => s.str.len().gt(0)),
            a_distinct: r.tags.arr.distinct(),
            a_sort: r.tags.arr.sort(),
            a_sort_desc: r.tags.arr.sort({ dir: "desc" }),
            a_flatten: r.nested.arr.flatten(),
            a_sum: r.nums.arr.sum(),
            a_join0: r.tags.arr.join(),
            a_join1: r.tags.arr.join(","),
            a_reverse: r.nums.arr.reverse(),
            a_slice1: r.nums.arr.slice(1),
            a_slice2: r.nums.arr.slice(1, 2),
            a_index_of: r.nums.arr.indexOf(1),
            a_min: r.nums.arr.min(),
            a_max: r.nums.arr.max(),
            // Bare / collection / temporal / math / multi-arg (33)
            j_path: r.doc.jsonPath("k", t.String),
            j_has: r.doc.jsonHas("k"),
            j_keys0: r.doc.jsonKeys(),
            j_keys1: r.doc.jsonKeys("sub"),
            t_at: r.pair.tupleAt(2),
            t_field: r.pair.tupleField("k"),
            m_keys: r.meta.keys(),
            m_values: r.meta.map.values(),
            m_contains: r.meta.map.contains("k"),
            m_len: r.meta.map.len(),
            m_at_str: r.meta.at("k"),
            m_at_expr: r.meta.map.at(r.name),
            m_at_i64: r.map_i.at(9007199254740993n),
            s_null_if: r.qty.nullIf(0),
            s_clamp: r.amount.clamp(0, 100),
            s_try_cast: r.name.tryCast(t.Float64),
            s_eq_null_safe: r.opt_name.eqNullSafe("a"),
            s_is_finite: r.amount.isFinite(),
            s_is_inf: r.amount.isInfinite(),
            s_fin_null: r.amount.finiteOrNull(),
            t_plus: r.ts.plus("1h"),
            t_minus: r.day.minus("1mo"),
            t_ldom_date: r.day.lastDayOfMonth(),
            t_ldom_tz: r.ts.lastDayOfMonth({ tz: "America/New_York" }),
            t_ieom_date: r.day.isEndOfMonth(),
            t_ieom_tz: r.ts.isEndOfMonth({ tz: "America/New_York" }),
            t_add_mo: r.day.addMonths(2),
            t_add_mo_tz: r.ts.addMonths(2, { tz: "America/New_York" }),
            t_add_days: r.day32.addDays(-3),
            t_add_days_tz: r.ts.addDays(-3, { tz: "America/New_York" }),
            t_add_yr: r.day.addYears(1),
            t_add_yr_tz: r.ts.addYears(1, { tz: "America/New_York" }),
            t_add_wk: r.day32.addWeeks(2),
            t_add_wk_tz: r.ts.addWeeks(2, { tz: "America/New_York" }),
            t_sow_date: r.day.startOfWeek(),
            t_sow_tz: r.ts.startOfWeek({ tz: "America/New_York" }),
            t_eow_date: r.day.endOfWeek(),
            t_eow_tz: r.ts.endOfWeek({ tz: "America/New_York" }),
            t_som_date: r.day.startOfMonth(),
            t_som_tz: r.ts.startOfMonth({ tz: "America/New_York" }),
            t_soq_date: r.day.startOfQuarter(),
            t_soq_tz: r.ts.startOfQuarter({ tz: "America/New_York" }),
            t_soy_date: r.day.startOfYear(),
            t_soy_tz: r.ts.startOfYear({ tz: "America/New_York" }),
            t_eoq_date: r.day.endOfQuarter(),
            t_eoq_tz: r.ts.endOfQuarter({ tz: "America/New_York" }),
            t_eoy_date: r.day.endOfYear(),
            t_eoy_tz: r.ts.endOfYear({ tz: "America/New_York" }),
            t_diff_cal: r.day.dt.diff(lit("2026-01-01", t.Date), "mo"),
            t_diff_cal_tz: r.ts.dt.diff(lit("2026-01-01T00:00:00Z", t.DateTime64(3, "UTC")), "q", { tz: "America/New_York" }),
            m_round0: r.amount.round(),
            m_round2: r.amount.round(2),
            m_floor: r.amount.floor(),
            m_ceil: r.amount.ceil(),
            m_sign: r.amount.sign(),
            m_ln: r.amount.ln(),
            m_log2: r.amount.log2(),
            m_log10: r.amount.log10(),
            m_exp: r.amount.exp(),
            m_sqrt: r.amount.sqrt(),
            m_erf: r.amount.erf(),
            m_erfc: r.amount.erfc(),
            g_coal_row: coalesce(null, r.opt_name, "fallback"),
            g_great_row: greatest(r.qty, 10),
            g_least_row: least(100, r.qty),
            g_fill_row: r.opt_name.fillNull("none"),
            g_in_date: r.day.isIn(["2026-01-01", "2026-01-02"]),
            g_when: when([[r.qty.gt(10), "big"], [r.qty.gt(0), "small"]], "zero"),
            // Ranking kernels in window scopes (7)
            k_rownum: rowNumber({ orderBy: [asc(r.ts), asc(r.id)] }).over({ by: r.name }),
            k_rank: rank({ orderBy: [desc(r.amount)] }).over({ by: r.name }),
            k_dense: denseRank({ orderBy: [desc(r.amount)] }).over({ by: r.name }),
            k_ntile_ord: ntile(4, { orderBy: [asc(r.amount), asc(r.id)] }).over({ by: r.name }),
            k_ntile_def: ntile(3).over({ by: r.name }),
            k_prank: percentRank({ orderBy: [asc(r.amount)] }).over({ by: r.name }),
            k_cdist: cumeDist({ orderBy: [asc(r.amount)] }).over({ by: r.name }),
            k_nth: nthValue(r.amount, 2, { orderBy: [asc(r.amount), asc(r.id)] }).over({ by: r.name }),
            // Uncorrelated scalar subquery in dimension and isIn(frame) semi-subquery
            sub_gt: r.qty.gt(subquery(cfg.agg((c) => ({ m: c.max_qty.max() })))),
            in_sub: r.name.isIn(cfg.select("k")),
          }),
          measures: (r: any) => ({
            n_rows: count(),
            n_col: r.opt_qty.count().distinct().where(r.qty.gt(0)),
            m_sum: r.qty.sum(),
            m_sum_min: r.qty.sum({ minCount: 2 }).where(r.qty.gt(0)),
            m_mean: r.amount.mean(),
            m_min: r.amount.min(),
            m_max: r.amount.max(),
            m_uniq: r.name.nunique(),
            m_uniq_appx: r.name.nunique({ approx: true }),
            m_std: r.amount.std(),
            m_std0: r.amount.std({ ddof: 0 }),
            m_var: r.amount.var(),
            m_var0: r.amount.var({ ddof: 0 }),
            m_cov: r.amount.cov(r.weight),
            m_cov0: r.amount.cov(r.weight, { ddof: 0 }),
            m_corr: r.amount.corr(r.weight),
            m_q50: r.amount.quantile(0.5),
            m_q95_appx: r.amount.quantile(0.95, { approx: true }),
            m_qs: r.amount.quantiles([0.25, 0.75]),
            m_qs_appx: r.amount.quantiles([0.5, 0.9], { approx: true }),
            m_topk: r.name.topK(3, { loadFactor: 4 }),
            m_wf: core.windowFunnel({ window: "1h", on: r.ts, conditions: [r.amount.gt(0), r.qty.gt(1)], mode: "strict_once" }),
            m_wavg: r.amount.wavg(r.weight),
            m_first_def: r.name.first(),
            m_first_ord: r.name.first({ orderBy: [desc(r.amount), asc(r.id)] }),
            m_last: r.name.last({ orderBy: [asc(r.ts), asc(r.id)] }),
            m_argmax_1: r.name.argMax(r.amount),
            m_argmax_n: r.name.argMax([r.amount, r.qty]),
            m_argmax_s: r.name.argMax(r.amount.desc(), r.qty.asc()),
            m_argmin_1: r.name.argMin(r.amount),
            m_argmin_n: r.name.argMin([r.amount, r.qty]),
            m_argmin_s: r.name.argMin(r.amount.asc(), r.qty.desc()),
            m_ga: r.name.groupArray(),
            m_gua: r.name.groupUniqArray(),
            m_sa: r.name.stringAgg(",").distinct(),
            m_any: r.name.any(),
            m_any_last: r.name.anyLast(),
            m_ewm_dur: r.amount.ewm({ halflife: "1d", orderBy: [asc(r.ts), asc(r.id)] }),
            m_ewm_rows: r.amount.ewm({ halflife: { rows: 3 }, orderBy: [asc(r.ts), asc(r.id)] }),
            m_coal_agg: coalesce(0, r.opt_qty.sumOrNull()),
            m_great_agg: greatest(0, r.qty.sum()),
            m_least_agg: least(100, r.qty.sum()),
            m_fill_agg: r.opt_qty.sumOrNull().fillNull(0),
            m_sub_where: count().where(r.qty.gt(subquery(cfg.agg((c) => ({ m: c.max_qty.max() }))))),
            m_derived_sub: {
              kind: "derived",
              expr: (m: any) => m.m_sum.add(subquery(cfg.agg((c) => ({ m: c.max_qty.max() }))).fillNull(0n)),
            },
            d_rank: { kind: "derived", expr: (m: any) => rank({ orderBy: [desc(m.m_sum)] }).over({}) },
            d_dense: { kind: "derived", expr: (m: any) => denseRank({ orderBy: [desc(m.m_sum)] }).over({}) },
            d_prank: { kind: "derived", expr: (m: any) => percentRank({ orderBy: [asc(m.m_sum)] }).over({}) },
            d_cdist: { kind: "derived", expr: (m: any) => cumeDist({ orderBy: [asc(m.m_sum)] }).over({}) },
          }),
        },
      },
    },
  );

  const toSnapCols = (db: string, tbl: string, specMap: Record<string, { readonly text: string }>) =>
    Object.entries(specMap).map(([name, sp], i) => ({ database: db, table: tbl, name, type: sp.text, comment: "", position: String(i + 1) }));

  const snap = snapshotOf({
    serverVersion: "26.8.0",
    pulledAt: "2026-12-01T00:00:00Z",
    tables: [
      { database: "m522", name: "events", engine: "Memory", comment: "" },
      { database: "m522", name: "cfg", engine: "Memory", comment: "" },
    ],
    columns: [
      ...toSnapCols("m522", "events", eventsCols),
      ...toSnapCols("m522", "cfg", cfgCols),
    ],
    semantics: overlays,
  });

  // Walk serialized snapshot ASTs and prove 100% coverage of all 79 builtins, all 29 kernels, subquery, and inSubquery.
  const seenBuiltins = new Set<string>();
  const seenKernels = new Set<string>();
  const seenKinds = new Set<string>();
  const visitAst = (root: unknown): void => {
    const stack: unknown[] = [root];
    while (stack.length) {
      const cur = stack.pop();
      if (!cur || typeof cur !== "object") continue;
      if (Array.isArray(cur)) {
        for (const x of cur) stack.push(x);
        continue;
      }
      const obj = cur as Record<string, unknown>;
      if (typeof obj["kind"] === "string") seenKinds.add(obj["kind"]);
      if (obj["kind"] === "builtin" && typeof obj["name"] === "string") seenBuiltins.add(obj["name"]);
      if (obj["kind"] === "agg" && typeof obj["kernel"] === "string") seenKernels.add(obj["kernel"]);
      for (const v of Object.values(obj)) stack.push(v);
    }
  };
  visitAst(snap.tables);

  for (const b of Object.keys(BUILTINS)) {
    assert.ok(seenBuiltins.has(b), `Exhaustive test must serialize builtin ${JSON.stringify(b)}`);
  }
  for (const k of Object.keys(KERNELS)) {
    assert.ok(seenKernels.has(k), `Exhaustive test must serialize kernel ${JSON.stringify(k)}`);
  }
  for (const k of ["subquery", "inSubquery", "lambda", "var", "case", "in", "at"]) {
    assert.ok(seenKinds.has(k), `Exhaustive test must serialize ExprNode kind ${JSON.stringify(k)}`);
  }

  // Inject synthetic LHS untyped param comparison + stringTest node to also verify those replay paths cleanly.
  const snapClone = JSON.parse(JSON.stringify(snap)) as any;
  const evSem = snapClone.tables[0];
  evSem.dimensions.push(
    {
      name: "syn_lhs_param_eq",
      expr: { kind: "bin", op: "EQ", lhs: { kind: "param", name: "p_lhs_eq" }, rhs: { kind: "col", name: "name" } },
    },
    {
      name: "syn_lhs_param_lt",
      expr: { kind: "bin", op: "LT", lhs: { kind: "param", name: "p_lhs_lt" }, rhs: { kind: "col", name: "qty" } },
    },
    {
      name: "syn_lower_contains",
      expr: {
        kind: "builtin",
        name: "str.contains",
        args: [
          { kind: "col", name: "name" },
          { kind: "builtin", name: "str.lower", args: [{ kind: "lit", type: "String", value: "needle" }], options: {} },
        ],
        options: {},
      },
    },
  );

  // Full JSON round-trip through catalog() -> createModel().
  const cat = catalog(snapClone as CatalogSnapshot);
  const replayed = createModel(cat);
  const tbl = replayed.db["m522"]!["events"]!;

  // Compile every dimension (window dims via `where`, all others via `by`) and every measure through summarize() -> safe-mode loadPlan -> sql()!
  for (const dimName of tbl.dimensions) {
    const q = dimName.startsWith("k_")
      ? tbl.summarize({
          where: { [dimName]: 1 },
          by: ["name"],
          measures: ["n_rows"],
        })
      : tbl.summarize({
          by: [dimName],
          measures: ["n_rows"],
        });
    const ir = canonicalize(q.toIR());
    const reloaded = loadPlan(ir, { mode: "safe" });
    assert.equal(planHash(reloaded), planHash(q.toIR()), `safe round-trip mismatch on dimension ${dimName}`);
    assert.ok(q.sql().sql.length > 0, `SQL must compile for dimension ${dimName}`);
  }

  for (const mName of tbl.measures) {
    const q = tbl.summarize({
      by: ["name"],
      measures: [mName],
    });
    const ir = canonicalize(q.toIR());
    const reloaded = loadPlan(ir, { mode: "safe" });
    assert.equal(planHash(reloaded), planHash(q.toIR()), `safe round-trip mismatch on measure ${mName}`);
    assert.ok(q.sql().sql.length > 0, `SQL must compile for measure ${mName}`);
  }

  // Verify fillNull on nullable agg preserves non-nullable return type & allows downstream integer division / arithmetic.
  const aggFillPlan = tbl.summarize({ measures: ["m_fill_agg"] });
  const aggFillCol = (aggFillPlan as unknown as { cols: readonly { readonly name: string; readonly rt: { readonly text: string; readonly nullable: boolean } }[] }).cols.find((c) => c.name === "m_fill_agg");
  assert.equal(aggFillCol?.rt.text, "Int64");
  assert.equal(aggFillCol?.rt.nullable, false);

  // Verify direct fromRequest also replays ranking filters/measures, argMax/argMin, bare builtins, and subquery cleanly.
  const reqFrame = fromRequest(replayed, {
    from: "events",
    where: [{ col: "k_ntile_ord", op: "eq", value: 1 }],
    by: ["t_ldom_date", "d_parse_opts", "sub_gt"],
    measures: ["m_argmax_1", "m_argmin_n", "m_derived_sub", "d_prank"],
    orderBy: ["t_ldom_date"],
  });
  const reqSql = reqFrame.sql();
  assert.ok(reqSql.sql.includes("ntile("), "ntile() must appear in generated SQL, never count()");
  assert.ok(Object.values(core.wireParams(reqSql)).includes("4"), "ntile(4) parameter must carry n=4");
  assert.ok(reqSql.sql.includes("argMaxOrNull("));
  assert.ok(reqSql.sql.includes("argMinOrNull("));

  // Verify L8/L11 refusal: rawQuery embedded inside a subquery.plan in a snapshot must be rejected with E-IR.
  const rawSubSnap = JSON.parse(JSON.stringify(snap)) as any;
  const subDim = rawSubSnap.tables[0].dimensions.find((d: any) => d.name === "sub_gt");
  const walkAndCorrupt = (node: any): boolean => {
    if (!node || typeof node !== "object") return false;
    if (node.kind === "subquery") {
      node.plan = { kind: "rawQuery", sql: "SELECT 1", columns: [{ name: "v", type: "Int64" }], params: [] };
      return true;
    }
    for (const v of Object.values(node)) if (walkAndCorrupt(v)) return true;
    return false;
  };
  assert.ok(walkAndCorrupt(subDim.expr));
  assert.equal(codeOf(() => catalog(rawSubSnap)), "E-IR");
});

test("§4.3, §5.1, §5.3, L11, S1, S4, S15 [fixture]: live ClickHouse execution of replayed ranking kernels, argMax/argMin, bare math/date builtins, dt.floorDate, dt.parse, lambdas, and subquery via snapshot -> createModel (#522)", () => {
  const M522_DB = "m522_live_db";
  eng.exec(`DROP DATABASE IF EXISTS ${M522_DB}`);
  eng.exec(`CREATE DATABASE ${M522_DB}`);
  eng.exec(`CREATE TABLE ${M522_DB}.events (
    id UInt32,
    grp String,
    ts DateTime('UTC'),
    day Date,
    day_str String,
    amount Float64,
    opt Nullable(Int64),
    tags Array(String)
  ) ENGINE = Memory`);
  eng.exec(`CREATE TABLE ${M522_DB}.thresholds (
    k String,
    min_amt Float64
  ) ENGINE = Memory`);

  eng.load(`${M522_DB}.events`, [
    { id: 1, grp: "A", ts: "2026-01-15 08:00:00", day: "2026-01-15", day_str: "2026-01-15", amount: 10, opt: null, tags: ["alpha", "hot"] },
    { id: 2, grp: "A", ts: "2026-01-31 12:00:00", day: "2026-01-31", day_str: "2026-01-31", amount: 20, opt: 5, tags: ["ab", "cold"] },
    { id: 3, grp: "A", ts: "2026-02-10 09:00:00", day: "2026-02-10", day_str: "2026-02-10", amount: 30, opt: null, tags: ["abc", "hot"] },
    { id: 4, grp: "A", ts: "2026-03-05 18:00:00", day: "2026-03-05", day_str: "2026-03-05", amount: 40, opt: 15, tags: ["a", "x"] },
  ]);
  eng.load(`${M522_DB}.thresholds`, [
    { k: "floor", min_amt: 15 },
  ]);

  const evCols = {
    id: t.UInt32,
    grp: t.String,
    ts: t.DateTime("UTC"),
    day: t.Date,
    day_str: t.String,
    amount: t.Float64,
    opt: t.Nullable(t.Int64),
    tags: t.Array(t.String),
  };
  const thCols = { k: t.String, min_amt: t.Float64 };
  const eventsRef = tableRef(M522_DB, "events", evCols);
  const thresholdsRef = tableRef(M522_DB, "thresholds", thCols);

  const overlays = semanticOverlay(
    { [M522_DB]: { events: eventsRef, thresholds: thresholdsRef } },
    {
      [M522_DB]: {
        events: {
          roles: { eventTime: "ts", tieBreakSeq: "id" },
          unique: [["id"]],
          dimensions: (r) => ({
            bucket_def: ntile(2).over({ by: r.grp }),
            bucket2_ord: ntile(2, { orderBy: [asc(r.amount), asc(r.id)] }).over({ by: r.grp }),
            rownum_desc: rowNumber({ orderBy: [desc(r.amount), asc(r.id)] }).over({ by: r.grp }),
            nth_2nd: nthValue(r.amount, 2, { orderBy: [asc(r.amount), asc(r.id)] }).over({ by: r.grp }),
            ldom: r.day.lastDayOfMonth(),
            ieom: r.day.isEndOfMonth(),
            qtr: r.day.startOfQuarter(),
            mo_next: r.day.addMonths(1),
            day_next: r.day.addDays(1),
            mo_floor: r.day.dt.floorDate("1mo"),
            parsed_d: r.day_str.dt.parse({ format: "%Y-%m-%d", type: t.Date }),
            parsed_ny: r.ts.dt.format("%Y-%m-%d %H:%i:%S", { tz: "America/New_York" }).dt.parse({ tz: "America/New_York", type: t.DateTime("America/New_York") }),
            math_combo: r.amount.floor().add(r.amount.ceil()).add(r.amount.sign()).add(r.amount.log2().round(2)).add(r.amount.log10().round(2)),
            coal_opt: coalesce(r.opt, 99),
            great_50: greatest(r.amount, 25),
            least_25: least(r.amount, 25),
            tag_chars: r.tags.arr.map((s) => s.str.len().cast(t.Int64)).arr.sum(),
            a_pref_cnt: r.tags.arr.filter((s) => s.str.startsWith("a")).arr.len(),
            has_hot: r.tags.arr.exists((s) => s.eq("hot")),
            all_nonempty: r.tags.arr.all((s) => s.str.len().gt(0)),
            above_thresh: r.amount.gt(subquery(thresholdsRef.agg((c) => ({ v: c.min_amt.min() })))),
          }),
          measures: (r: any) => ({
            n: count(),
            amt_sum: r.amount.sum(),
            top_id: r.id.argMax(r.amount),
            bottom_id: r.id.argMin([r.amount, r.id]),
            pos_sum: r.amount.sum({ minCount: 1 }).where(r.amount.gt(15)),
            opt_sum: coalesce(0, r.opt.sumOrNull()),
            coal_null_agg: coalesce(null, r.opt.sumOrNull(), 99),
            coal_agg: r.opt.sumOrNull().fillNull(0),
            derived_sub: {
              kind: "derived",
              expr: (m: any) => m.pos_sum.add(subquery(thresholdsRef.agg((c) => ({ v: c.min_amt.min() }))).fillNull(0)),
            },
            d_prank: { kind: "derived", expr: (m: any) => percentRank({ orderBy: [asc(m.amt_sum)] }).over({}) },
            d_cdist: { kind: "derived", expr: (m: any) => cumeDist({ orderBy: [asc(m.amt_sum)] }).over({}) },
            d_rank: { kind: "derived", expr: (m: any) => rank({ orderBy: [asc(m.amt_sum)] }).over({}) },
            d_dense: { kind: "derived", expr: (m: any) => denseRank({ orderBy: [asc(m.amt_sum)] }).over({}) },
          }),
        },
      },
    },
  );

  const toSnapCols = (db: string, tbl: string, specMap: Record<string, { readonly text: string }>) =>
    Object.entries(specMap).map(([name, sp], i) => ({ database: db, table: tbl, name, type: sp.text, comment: "", position: String(i + 1) }));

  const snap = snapshotOf({
    serverVersion: "26.8.0",
    pulledAt: "2026-12-01T00:00:00Z",
    tables: [
      { database: M522_DB, name: "events", engine: "Memory", comment: "" },
      { database: M522_DB, name: "thresholds", engine: "Memory", comment: "" },
    ],
    columns: [...toSnapCols(M522_DB, "events", evCols), ...toSnapCols(M522_DB, "thresholds", thCols)],
    semantics: overlays,
  });

  // JSON snapshot round-trip model -> ClickHouse execution!
  const snapModel = createModel(catalog(JSON.parse(JSON.stringify(snap)) as CatalogSnapshot));
  const run = (f: core.Frame<any>) => {
    const c = f.sql();
    return eng.query(c.sql, core.wireParams(c));
  };

  // 1a. ntile(2) window filter dimension (default eventTime+tieBreakSeq order) + argMax/argMin + agg-grain coalesce/fillNull + derived subquery
  const bucket1Rows = run(
    snapModel.db[M522_DB]!["events"]!.summarize({
      where: { bucket_def: 1 },
      by: ["grp"],
      measures: ["n", "top_id", "bottom_id", "pos_sum", "opt_sum", "coal_null_agg", "coal_agg", "derived_sub"],
    }),
  );
  assert.deepEqual(bucket1Rows, [
    { grp: "A", n: "2", top_id: "2", bottom_id: "1", pos_sum: "20", opt_sum: "0", coal_null_agg: "5", coal_agg: "5", derived_sub: "35" },
  ]);

  // 1b. Explicit-order ntile(2) + rowNumber + nthValue filtered live via ClickHouse
  const bucket2Row3 = run(
    snapModel.db[M522_DB]!["events"]!.summarize({
      where: { bucket2_ord: 2, rownum_desc: 2, nth_2nd: 20 },
      by: ["grp"],
      measures: ["n", "top_id", "pos_sum"],
    }),
  );
  assert.deepEqual(bucket2Row3, [
    { grp: "A", n: "1", top_id: "3", pos_sum: "30" },
  ]);

  // 2. Derived ranking kernels (percentRank, cumeDist, rank, denseRank), bare builtins, dt.floorDate, dt.parse, lambdas, subquery
  const rowDimRows = run(
    fromRequest(snapModel, {
      from: "events",
      by: ["id", "ldom", "ieom", "qtr", "mo_next", "day_next", "mo_floor", "parsed_d", "parsed_ny", "coal_opt", "great_50", "least_25", "tag_chars", "a_pref_cnt", "has_hot", "all_nonempty", "above_thresh"],
      measures: ["n", "amt_sum", "d_prank", "d_cdist", "d_rank", "d_dense"],
      orderBy: ["id"],
    }),
  );
  assert.equal(rowDimRows.length, 4);
  const r1 = rowDimRows[0]!;
  assert.equal(r1["d_prank"], "0");
  assert.equal(r1["d_cdist"], "0.25");
  assert.equal(r1["d_rank"], "1");
  assert.equal(r1["d_dense"], "1");
  assert.equal(r1["ldom"], "2026-01-31");
  assert.equal(r1["ieom"], "false");
  assert.equal(r1["qtr"], "2026-01-01");
  assert.equal(r1["mo_next"], "2026-02-15");
  assert.equal(r1["day_next"], "2026-01-16");
  assert.equal(r1["mo_floor"], "2026-01-01");
  assert.equal(r1["parsed_d"], "2026-01-15");
  assert.equal(r1["parsed_ny"], "2026-01-15 03:00:00");
  assert.equal(r1["coal_opt"], "99");
  assert.equal(r1["great_50"], "25");
  assert.equal(r1["least_25"], "10");
  assert.equal(r1["tag_chars"], "8");
  assert.equal(r1["a_pref_cnt"], "1");
  assert.equal(r1["has_hot"], "true");
  assert.equal(r1["all_nonempty"], "true");
  assert.equal(r1["above_thresh"], "false");

  const r2 = rowDimRows[1]!;
  assert.equal(r2["ieom"], "true");
  assert.equal(r2["coal_opt"], "5");
  assert.equal(r2["has_hot"], "false");
  assert.equal(r2["above_thresh"], "true");

  const r4 = rowDimRows[3]!;
  assert.equal(r4["d_prank"], "1");
  assert.equal(r4["d_cdist"], "1");
  assert.equal(r4["d_rank"], "4");
  assert.equal(r4["d_dense"], "4");
  assert.equal(r4["ldom"], "2026-03-31");
  assert.equal(r4["great_50"], "40");
  assert.equal(r4["least_25"], "25");

  // 3. Direct math_combo execution verifies bare floor/ceil/sign/log2/log10/round replay numerically on ClickHouse.
  const mathRows = run(
    snapModel.db[M522_DB]!["events"]!.summarize({
      where: { id: 1 },
      by: ["math_combo"],
      measures: ["n"],
    }),
  );
  // 10 + 10 + 1 + 3.32 + 1 = 25.32
  assert.equal(mathRows.length, 1);
  assert.ok(Math.abs(Number(mathRows[0]!["math_combo"]) - 25.32) < 1e-6);

  eng.exec(`DROP DATABASE IF EXISTS ${M522_DB}`);
});

test("L8, L10, L11, S1, S15 [fixture]: (§4.3) model.describe() enrichment, matches/like/ilike WhereOp, governed drill-through select, and dual-clock asof recordedAt (#538)", () => {
  const M538_DB = "m538_sem_db";
  eng.exec(`DROP DATABASE IF EXISTS ${M538_DB}`);
  eng.exec(`CREATE DATABASE ${M538_DB}`);
  eng.exec(`CREATE TABLE ${M538_DB}.trades (
    id UInt32,
    tenant String,
    sym String,
    note String,
    ts DateTime('UTC'),
    px Float64,
    qty UInt32
  ) ENGINE = Memory`);
  eng.exec(`CREATE TABLE ${M538_DB}.quotes (
    sym String,
    ts DateTime('UTC'),
    recorded_at DateTime('UTC'),
    bid Float64
  ) ENGINE = Memory`);
  eng.load(`${M538_DB}.trades`, [
    { id: 1, tenant: "t1", sym: "AAPL", note: "Tech-Growth", ts: "2026-01-10 10:00:00", px: 100, qty: 10 },
    { id: 2, tenant: "t1", sym: "MSFT", note: "cloud-infra", ts: "2026-01-10 11:00:00", px: 200, qty: 5 },
    { id: 3, tenant: "t2", sym: "AAPL", note: "TECH-VALUE", ts: "2026-01-10 12:00:00", px: 105, qty: 2 },
  ]);
  eng.load(`${M538_DB}.quotes`, [
    { sym: "AAPL", ts: "2026-01-10 09:55:00", recorded_at: "2026-01-10 09:56:00", bid: 99.5 },
    { sym: "AAPL", ts: "2026-01-10 09:59:00", recorded_at: "2026-01-10 10:05:00", bid: 101.0 },
    { sym: "MSFT", ts: "2026-01-10 10:50:00", recorded_at: "2026-01-10 10:51:00", bid: 198.0 },
  ]);

  const tradesRef = tableRef(M538_DB, "trades", {
    id: t.UInt32,
    tenant: t.String,
    sym: t.String,
    note: t.String,
    ts: t.DateTime("UTC"),
    px: t.Float64,
    qty: t.UInt32,
  }).withRoles({
    entityKeys: ["sym"],
    eventTime: "ts",
    measures: [
      ["qty", { kind: "additive" }],
      ["px", { kind: "snapshot", entityKey: ["sym"] }],
    ],
  });
  const quotesRef = tableRef(M538_DB, "quotes", {
    sym: t.String,
    ts: t.DateTime("UTC"),
    recorded_at: t.DateTime("UTC"),
    bid: t.Float64,
  }).withRoles({
    entityKeys: ["sym"],
    eventTime: "ts",
    recordedAt: { column: "recorded_at" },
  });

  const model = createModel(
    { [M538_DB]: { trades: tradesRef, quotes: quotesRef } },
    {
      [M538_DB]: {
        trades: {
          relations: {
            quote: {
              kind: "asof",
              to: "quotes",
              on: ["sym"],
              time: ["ts", "ts"],
              direction: "backward",
              recordedAt: { right: "recorded_at" },
            },
          },
          dimensions: (r) => ({ sym_lo: r.sym.str.lower() }),
          measures: (r) => ({
            total_qty: r.qty.sum(),
            avg_px: r.px.mean(),
            notional: { kind: "derived", expr: (m) => m.total_qty.mul(m.avg_px) },
          }),
        },
      },
    },
  );

  // 1. Enriched model.describe(): backward-compatible columns[] + columnMeta + measure kind/role
  const desc = model.describe();
  const tDesc = desc.tables.find((tb) => tb.table === "trades")!;
  assert.deepEqual(tDesc.columns, ["id", "tenant", "sym", "note", "ts", "px", "qty"]);
  assert.ok(tDesc.columnMeta && tDesc.columnMeta.length === 7);
  const qtyMeta = tDesc.columnMeta.find((c) => c.name === "qty")!;
  assert.equal(qtyMeta.typeText, "UInt32");
  assert.equal(qtyMeta.nullable, false);
  assert.ok(qtyMeta.roles?.includes("measure"));
  const mTotal = tDesc.measures.find((m) => m.name === "total_qty")!;
  assert.equal(mTotal.kind, "base");
  assert.deepEqual(mTotal.role, { kind: "additive" });
  const mAvg = tDesc.measures.find((m) => m.name === "avg_px")!;
  assert.equal(mAvg.kind, "base");
  assert.deepEqual(mAvg.role, { kind: "snapshot", entityKey: ["sym"] });
  const mNotional = tDesc.measures.find((m) => m.name === "notional")!;
  assert.equal(mNotional.kind, "derived");

  // Also check catalog-backed describe() surfaces viewKind & rmvSourceView when present
  const rmvSnap = snapshotOf({
    serverVersion: "26.8.0",
    pulledAt: "2026-12-01T00:00:00Z",
    tables: [
      { database: "dw", name: "src", engine: "MergeTree", comment: "", sorting_key: "id", primary_key: "id", definition: "CREATE TABLE dw.src (id UInt64) ENGINE = MergeTree ORDER BY id" },
      { database: "dw", name: "v_src", engine: "View", comment: "", definition: "CREATE VIEW dw.v_src (id UInt64) AS SELECT id FROM dw.src" },
      { database: "dw", name: "rmv_job", engine: "MaterializedView", comment: "", definition: "CREATE MATERIALIZED VIEW dw.rmv_job REFRESH EVERY 1 HOUR APPEND TO dw.rmv_dst (id UInt64) AS SELECT id FROM dw.src" },
      { database: "dw", name: "rmv_dst", engine: "MergeTree", comment: "", sorting_key: "id", primary_key: "id", definition: "CREATE TABLE dw.rmv_dst (id UInt64) ENGINE = MergeTree ORDER BY id" },
    ],
    columns: [
      { database: "dw", table: "src", name: "id", ordinal: "1", type: "UInt64", comment: "", sorting: "1", primary: "1", partition: "0", sampling: "0", compressed: "0" },
      { database: "dw", table: "v_src", name: "id", ordinal: "1", type: "UInt64", comment: "", sorting: "0", primary: "0", partition: "0", sampling: "0", compressed: "0" },
      { database: "dw", table: "rmv_job", name: "id", ordinal: "1", type: "UInt64", comment: "", sorting: "0", primary: "0", partition: "0", sampling: "0", compressed: "0" },
      { database: "dw", table: "rmv_dst", name: "id", ordinal: "1", type: "UInt64", comment: "", sorting: "1", primary: "1", partition: "0", sampling: "0", compressed: "0" },
    ],
  });
  const rmvModel = createModel(catalog(rmvSnap));
  const rmvDesc = rmvModel.describe();
  const vDesc = rmvDesc.tables.find((tb) => tb.table === "v_src")!;
  assert.equal(vDesc.isView, true);
  assert.equal(vDesc.viewKind, "view");
  const dstDesc = rmvDesc.tables.find((tb) => tb.table === "rmv_dst")!;
  assert.equal(dstDesc.rmvSourceView?.view, "rmv_job");
  assert.equal(dstDesc.rmvSourceView?.cadence, "EVERY 1 HOUR");

  const run = (f: core.Frame<any>) => {
    const c = f.sql();
    return eng.query(c.sql, core.wireParams(c));
  };

  // 2. WhereOp: matches, like, ilike (L8 parameterized + ClickHouse verified)
  const matchesFrame = fromRequest(model, {
    from: "trades",
    where: [{ col: "note", op: "matches", value: "^Tech-" }],
    by: ["sym"],
    measures: ["total_qty"],
  });
  assert.match(matchesFrame.sql().sql, /match\(/);
  assert.deepEqual(run(matchesFrame), [{ sym: "AAPL", total_qty: "10" }]);

  const likeFrame = fromRequest(model, {
    from: "trades",
    where: [{ col: "note", op: "like", value: "%Growth" }],
    by: ["sym"],
    measures: ["total_qty"],
  });
  assert.match(likeFrame.sql().sql, /like\(/);
  assert.deepEqual(run(likeFrame), [{ sym: "AAPL", total_qty: "10" }]);

  const ilikeFrame = fromRequest(model, {
    from: "trades",
    where: [{ col: "note", op: "ilike", value: "tech-%" }],
    by: ["sym"],
    measures: ["total_qty"],
  });
  assert.deepEqual(run(ilikeFrame), [{ sym: "AAPL", total_qty: "12" }]);

  // Non-string column rejects matches/like/ilike cleanly
  assert.equal(
    codeOf(() => fromRequest(model, { from: "trades", where: [{ col: "qty", op: "ilike", value: "10%" }], measures: ["total_qty"] })),
    "E-TYPE",
  );

  // 3. Governed drill-through detail AnalyticalRequest (`select` without `measures`/`rollup`)
  const drillPolicy: core.RequestPolicy = {
    requiredFilters: [{ col: "tenant", op: "eq", value: "t1" }],
    allowDimensions: ["id", "sym", "sym_lo", "note", "px", "quote.bid"],
    maxLimit: 10,
  };
  const drillFrame = fromRequest(
    model,
    {
      from: "trades",
      select: ["id", "sym", "sym_lo", "note", "px"],
      where: [{ col: "note", op: "ilike", value: "%tech%" }],
      orderBy: ["id"],
      limit: 5,
    },
    drillPolicy,
  );
  // RLS requiredFilters restricts to tenant='t1' (excludes id=3 from t2!)
  assert.deepEqual(run(drillFrame), [
    { id: "1", sym: "AAPL", sym_lo: "aapl", note: "Tech-Growth", px: "100" },
  ]);

  // Policy enforcement on drill-through: forbidden column in select, over maxLimit, combining select with measures/by/having
  assert.equal(
    codeOf(() => validateRequest(model, { from: "trades", select: ["id", "qty"], limit: 5 }, drillPolicy)),
    "E-IR",
  );
  assert.equal(
    codeOf(() => validateRequest(model, { from: "trades", select: ["id"], limit: 50 }, drillPolicy)),
    "E-BUDGET",
  );
  assert.equal(
    codeOf(() => validateRequest(model, { from: "trades", select: ["id"], measures: ["total_qty"] })),
    "E-IR",
  );
  assert.equal(
    codeOf(() => validateRequest(model, { from: "trades", select: ["id"], by: ["sym"] })),
    "E-IR",
  );

  // 4. Dual-clock recordedAt cutoffs on AsofRelationDef + summarize() + fromRequest() + overlay round-trip
  // At cutoff 10:00:00Z, only the 09:56 quote (bid=99.5) was recorded; the 10:05 late-arriving quote (bid=101.0) is excluded!
  const earlyRows = run(
    fromRequest(model, {
      from: "trades",
      where: [{ col: "id", op: "eq", value: 1 }],
      select: ["id", "sym", "quote.bid"],
      recordedAt: "2026-01-10T10:00:00Z",
    }),
  );
  assert.deepEqual(earlyRows, [{ id: "1", sym: "AAPL", "quote.bid": "99.5" }]);

  // At cutoff 10:10:00Z, the 09:59 quote (recorded at 10:05, bid=101.0) is visible!
  const lateRows = run(
    model.db[M538_DB]!["trades"]!.summarize({
      where: [{ col: "id", op: "eq", value: 1 }],
      by: ["sym", "quote.bid"],
      measures: ["total_qty"],
      recordedAt: { cutoff: "2026-01-10T10:10:00Z" },
    }),
  );
  assert.deepEqual(lateRows, [{ sym: "AAPL", "quote.bid": "101", total_qty: "10" }]);

  // Overlay round-trip preserves asof relation recordedAt metadata
  const overlay = model.toOverlay();
  const tradeOverlay = overlay.find((o) => o.table === "trades")!;
  const quoteRel = tradeOverlay.relations?.find((rel) => rel.name === "quote");
  assert.deepEqual(quoteRel && "recordedAt" in quoteRel ? quoteRel.recordedAt : undefined, { right: "recorded_at" });

  eng.exec(`DROP DATABASE IF EXISTS ${M538_DB}`);
});

test("L11 [fixture]: createModel replays groupArray, groupUniqArray, stringAgg, any, anyLast, and isIn(frame) cleanly (§4.3, §5.1, §5.3, #531)", () => {
  const dbName = "m531_model";
  eng.exec(`DROP DATABASE IF EXISTS ${dbName}`);
  eng.create(dbName);
  eng.exec(`CREATE TABLE ${dbName}.items (grp String, tag Nullable(String), amt Int64) ENGINE = Memory`);
  eng.exec(`CREATE TABLE ${dbName}.allowed (grp String) ENGINE = Memory`);
  eng.exec(`INSERT INTO ${dbName}.items VALUES ('A', 'x', 10), ('A', 'x', 20), ('A', 'y', 30), ('B', 'z', 5)`);
  eng.exec(`INSERT INTO ${dbName}.allowed VALUES ('A')`);
  const itemsCols = { grp: t.String, tag: t.Nullable(t.String), amt: t.Int64 };
  const allowedCols = { grp: t.String };
  const items = tableRef(dbName, "items", itemsCols);
  const allowed = tableRef(dbName, "allowed", allowedCols);
  const overlays = semanticOverlay(
    { [dbName]: { items, allowed } },
    {
      [dbName]: {
        items: {
          dimensions: (r: any) => ({
            grp: r.grp,
            is_allowed: r.grp.isIn(allowed.select("grp")),
          }),
          measures: (r: any) => ({
            ga: r.tag.groupArray(),
            gua: r.tag.groupUniqArray(),
            sa: r.tag.stringAgg(",").distinct(),
            a1: r.tag.any(),
            a2: r.tag.anyLast(),
          }),
        },
      },
    },
  );
  const toSnapCols = (tbl: string, specMap: Record<string, { readonly text: string }>) =>
    Object.entries(specMap).map(([name, sp], i) => ({ database: dbName, table: tbl, name, type: sp.text, comment: "", position: String(i + 1) }));
  const snap = snapshotOf({
    serverVersion: "26.8.0",
    pulledAt: "2026-12-01T00:00:00Z",
    tables: [
      { database: dbName, name: "items", engine: "Memory", comment: "" },
      { database: dbName, name: "allowed", engine: "Memory", comment: "" },
    ],
    columns: [
      ...toSnapCols("items", itemsCols),
      ...toSnapCols("allowed", allowedCols),
    ],
    semantics: overlays,
  });
  const model = createModel(catalog(snap));
  const q = model.db[dbName]!["items"]!.summarize({ by: ["grp", "is_allowed"], measures: ["ga", "gua", "sa", "a1", "a2"] }).sortBy("grp");
  const rows = eng.run(q);
  assert.equal(rows.length, 2);
  assert.equal(rows[0]!["grp"], "A");
  assert.equal(rows[0]!["is_allowed"], "true");
  assert.equal(rows[1]!["grp"], "B");
  assert.equal(rows[1]!["is_allowed"], "false");
  assert.equal(rows[1]!["sa"], "z");
  assert.equal(rows[1]!["a1"], "z");
  assert.equal(rows[1]!["a2"], "z");
  eng.exec(`DROP DATABASE IF EXISTS ${dbName}`);
});

test("decision 0182 (§4.3, #570) [fixture]: standalone summarize() and rollup() accept SemanticTable directly with identical plans", () => {
  const orders = core
    .tableRef("shop", "orders", {
      sym: t.String,
      qty: t.UInt32,
      px: t.Float64,
    })
    .withRoles({
      measures: [
        ["qty", { kind: "additive" }],
        ["px", { kind: "nonAdditive", reason: "unit price" }],
      ],
    });
  const m = core.createModel(
    { shop: { orders } },
    {
      shop: {
        orders: {
          measures: (r) => ({
            total_qty: r.qty.sum(),
            n: count(),
          }),
        },
      },
    },
  );
  const sDirect = core.summarize(m.db.shop.orders, { by: "sym", measures: ["total_qty", "n"] });
  const sMethod = m.db.shop.orders.summarize({ by: "sym", measures: ["total_qty", "n"] });
  assert.equal(core.planHash(sDirect.toIR()), core.planHash(sMethod.toIR()));

  const rDirect = core.rollup(m.db.shop.orders, { by: "sym", columns: ["qty"] });
  const rMethod = m.db.shop.orders.rollup({ by: "sym", columns: ["qty"] });
  assert.equal(core.planHash(rDirect.toIR()), core.planHash(rMethod.toIR()));

  assert.throws(() => core.rollup(m.db.shop.orders), /E-ROLE/);
  assert.throws(() => m.db.shop.orders.rollup(), /E-ROLE/);

  const ledger = core
    .tableRef("shop", "ledger", { sym: t.String, qty: t.UInt32 })
    .withRoles({ measures: [["qty", { kind: "additive" }]] });
  const m2 = core.createModel({ shop: { ledger } });
  assert.equal(core.planHash(core.rollup(m2.db.shop.ledger).toIR()), core.planHash(m2.db.shop.ledger.rollup().toIR()));
});

// ---- 12. Issue #578 (decision 0192): Semantic Model Authoring & Request Ergonomics --------

test("L1, L2, L10 [fixture]: (decision 0192, #578) createModel(baseModel, overlay), inline { expr, description } dimensions, string/callback dimensions, per-measure callbacks, and pull measureTypes/dimensionTypes", () => {
  const dbName = "m578_layer";
  eng.exec(`DROP DATABASE IF EXISTS ${dbName}`);
  eng.exec(`CREATE DATABASE ${dbName}`);
  eng.exec(`CREATE TABLE ${dbName}.customers (cid UInt32, region String) ENGINE = Memory`);
  eng.exec(`INSERT INTO ${dbName}.customers VALUES (1, 'US'), (2, 'EU')`);
  eng.exec(`CREATE TABLE ${dbName}.orders (id UInt32, cid UInt32, status String, amount Float64) ENGINE = Memory`);
  eng.exec(`INSERT INTO ${dbName}.orders VALUES (10, 1, 'paid', 100), (11, 1, 'paid', 200), (12, 2, 'refunded', 50)`);

  const customers = tableRef(dbName, "customers", { cid: t.UInt32, region: t.String });
  const orders = tableRef(dbName, "orders", { id: t.UInt32, cid: t.UInt32, status: t.String, amount: t.Float64 });

  const base = createModel(
    { [dbName]: { orders, customers } },
    {
      [dbName]: {
        customers: { unique: ["cid"] },
        orders: {
          unique: ["id"],
          relations: { cust: { to: `${dbName}.customers`, on: "cid", expect: "m:1" } },
          dimensions: {
            status_alias: "status",
            cust_region: { expr: "cust.region", description: "Customer geographic region" },
            upper_status: { expr: (r) => r.status.str.upper(), description: "Uppercase order status" },
            raw_cb: (r) => r.status.str.lower(),
          },
          measures: {
            orders: count(),
            revenue: (r) => r.amount.sum(),
          },
        },
      },
    },
  );

  // Extending a base model layers derived measures without mutating base (L1, L2).
  const extended = createModel(base, {
    [dbName]: {
      orders: {
        measures: {
          aov: {
            kind: "derived",
            expr: (m) => m.revenue.div(m.orders.cast(t.Float64)),
            description: "Average order value",
          },
        },
      },
    },
  });

  assert.deepEqual([...base.db[dbName]!.orders!.measures].sort(), ["orders", "revenue"]);
  assert.deepEqual([...extended.db[dbName]!.orders!.measures].sort(), ["aov", "orders", "revenue"]);

  // describe() preserves inline dimension descriptions, and toOverlay() round-trips them.
  const desc = extended.describe();
  const orderDesc = desc.tables.find((tb) => tb.table === "orders")!;
  assert.equal(orderDesc.dimensions.find((d) => d.name === "cust_region")?.description, "Customer geographic region");
  assert.equal(orderDesc.dimensions.find((d) => d.name === "upper_status")?.description, "Uppercase order status");
  const overlays = extended.toOverlay();
  const orderOv = overlays.find((ov) => ov.table === "orders")!;
  assert.equal(orderOv.dimensions?.find((d) => d.name === "upper_status")?.description, "Uppercase order status");

  // Live ClickHouse execution of layered model + inline dimensions + derived measure.
  const q = extended.db[dbName]!.orders!
    .summarize({ by: ["cust_region", "upper_status"], measures: ["orders", "revenue", "aov"] })
    .sortBy("cust_region", "upper_status");
  const rows = eng.run(q);
  assert.deepEqual(rows, [
    { cust_region: "EU", upper_status: "REFUNDED", orders: "1", revenue: "50", aov: "50" },
    { cust_region: "US", upper_status: "PAID", orders: "2", revenue: "300", aov: "150" },
  ]);

  // typesOf() and typesDirOf() emit static measureTypes and dimensionTypes in <Name>Semantics.
  const snap = snapshotOf({
    serverVersion: "26.8.1.1",
    pulledAt: "2026-12-22T00:00:00Z",
    tables: [
      { database: dbName, name: "customers", engine: "Memory", comment: "", sorting_key: "", primary_key: "", partition_key: "", sampling_key: "", rows: "", bytes: "", definition: `CREATE TABLE ${dbName}.customers (cid UInt32, region String) ENGINE = Memory` },
      { database: dbName, name: "orders", engine: "Memory", comment: "", sorting_key: "", primary_key: "", partition_key: "", sampling_key: "", rows: "", bytes: "", definition: `CREATE TABLE ${dbName}.orders (id UInt32, cid UInt32, status String, amount Float64) ENGINE = Memory` },
    ],
    columns: [
      { database: dbName, table: "customers", name: "cid", ordinal: "1", type: "UInt32", comment: "", default_kind: "", sorting: "0", primary: "0", partition: "0", sampling: "0", compressed: "0" },
      { database: dbName, table: "customers", name: "region", ordinal: "2", type: "String", comment: "", default_kind: "", sorting: "0", primary: "0", partition: "0", sampling: "0", compressed: "0" },
      { database: dbName, table: "orders", name: "id", ordinal: "1", type: "UInt32", comment: "", default_kind: "", sorting: "0", primary: "0", partition: "0", sampling: "0", compressed: "0" },
      { database: dbName, table: "orders", name: "cid", ordinal: "2", type: "UInt32", comment: "", default_kind: "", sorting: "0", primary: "0", partition: "0", sampling: "0", compressed: "0" },
      { database: dbName, table: "orders", name: "status", ordinal: "3", type: "String", comment: "", default_kind: "", sorting: "0", primary: "0", partition: "0", sampling: "0", compressed: "0" },
      { database: dbName, table: "orders", name: "amount", ordinal: "4", type: "Float64", comment: "", default_kind: "", sorting: "0", primary: "0", partition: "0", sampling: "0", compressed: "0" },
    ],
    semantics: overlays,
  });
  const dts = typesOf(snap, "Shop", "@chdf/chdf");
  assert.match(dts, /readonly measureTypes: \{[^}]*readonly orders: ColType<TInt<64, false>, false>/);
  assert.match(dts, /readonly revenue: ColType<TFloat, false>/);
  assert.match(dts, /readonly aov: ColType<TFloat, false>/);
  assert.match(dts, /readonly dimensionTypes: \{[^}]*readonly upper_status: ColType<TStr, false>/);
  assert.match(dts, /readonly cust_region: ColType<TStr, true>/);

  const dirFiles = typesDirOf(snap, "Shop", "@chdf/chdf");
  const dbFile = dirFiles[`${dbName}.d.ts`]!;
  assert.match(dbFile, /readonly measureTypes: \{[^}]*readonly aov: ColType<TFloat, false>/);
  assert.match(dbFile, /readonly dimensionTypes: \{[^}]*readonly upper_status: ColType<TStr, false>/);

  eng.exec(`DROP DATABASE IF EXISTS ${dbName}`);
});

test("L1, L2, L8, L10 [fixture]: (decision 0192, #578) SemanticTable.select() typed drill-through with relation expansion, §8.4 E-LAW fan-out refusal, and core plan execution", () => {
  const dbName = "m578_select";
  eng.exec(`DROP DATABASE IF EXISTS ${dbName}`);
  eng.exec(`CREATE DATABASE ${dbName}`);
  eng.exec(`CREATE TABLE ${dbName}.countries (code String, bloc String) ENGINE = Memory`);
  eng.exec(`INSERT INTO ${dbName}.countries VALUES ('US', 'NA'), ('DE', 'EU')`);
  eng.exec(`CREATE TABLE ${dbName}.customers (cid UInt32, country String, tier String) ENGINE = Memory`);
  eng.exec(`INSERT INTO ${dbName}.customers VALUES (1, 'US', 'gold'), (2, 'DE', 'silver')`);
  eng.exec(`CREATE TABLE ${dbName}.dup_tags (cid UInt32, tag String) ENGINE = Memory`);
  eng.exec(`INSERT INTO ${dbName}.dup_tags VALUES (1, 'vip'), (1, 'early')`);
  eng.exec(`CREATE TABLE ${dbName}.orders (id UInt32, cid UInt32, amount Float64) ENGINE = Memory`);
  eng.exec(`INSERT INTO ${dbName}.orders VALUES (10, 1, 120), (11, 2, 80), (12, 99, 50)`);

  const countries = tableRef(dbName, "countries", { code: t.String, bloc: t.String });
  const customers = tableRef(dbName, "customers", { cid: t.UInt32, country: t.String, tier: t.String });
  const dupTags = tableRef(dbName, "dup_tags", { cid: t.UInt32, tag: t.String });
  const orders = tableRef(dbName, "orders", { id: t.UInt32, cid: t.UInt32, amount: t.Float64 });

  const model = createModel(
    { [dbName]: { orders, customers, countries, dup_tags: dupTags } },
    {
      [dbName]: {
        countries: { unique: ["code"] },
        customers: {
          unique: ["cid"],
          relations: { geo: { to: "countries", on: { country: "code" }, expect: "m:1" } },
        },
        orders: {
          unique: ["id"],
          dimensions: {
            doubled: { expr: (r) => r.amount.mul(2), description: "2x amount" },
          },
          relations: {
            cust: { to: "customers", on: "cid", expect: "m:1" },
            unsafe_tags: { to: "dup_tags", on: "cid", expect: "m:1" },
          },
        },
      },
    },
  );

  const st = model.db[dbName]!.orders!;

  // 1. Variadic form (base col + derived dim + 1-hop & 2-hop relation path)
  const varFrame = st.select("id", "doubled", "cust.tier", "cust.geo.bloc").sortBy("id");
  assert.deepEqual(eng.run(varFrame), [
    { id: "10", doubled: "240", "cust.tier": "gold", "cust.geo.bloc": "NA" },
    { id: "11", doubled: "160", "cust.tier": "silver", "cust.geo.bloc": "EU" },
    { id: "12", doubled: "100", "cust.tier": null, "cust.geo.bloc": null },
  ]);

  // 2. Alias record form (string col/dim/rel path + Expr)
  const recFrame = st
    .select({
      oid: "id",
      tier: "cust.tier",
      bloc: "cust.geo.bloc",
      half: orders.c.amount.div(2),
    })
    .sortBy("oid");
  assert.deepEqual(eng.run(recFrame), [
    { oid: "10", tier: "gold", bloc: "NA", half: "60" },
    { oid: "11", tier: "silver", bloc: "EU", half: "40" },
    { oid: "12", tier: null, bloc: null, half: "25" },
  ]);

  // 3. Callback form (r exposes base cols, derived dims, and relation paths)
  const cbFrame = st
    .select((r) => ({
      oid: r.id,
      doubled: r.doubled,
      tier: r["cust.tier"].fillNull("guest"),
    }))
    .sortBy("oid");
  assert.deepEqual(eng.run(cbFrame), [
    { oid: "10", doubled: "240", tier: "gold" },
    { oid: "11", doubled: "160", tier: "silver" },
    { oid: "12", doubled: "100", tier: "guest" },
  ]);

  // 4. §3.1 rule 7: expands strictly to core plan nodes (round-trips through canonicalize + loadPlan).
  const loaded = loadPlan(canonicalize(varFrame.toIR()), { mode: "safe" });
  assert.equal(planHash(loaded), planHash(varFrame.toIR()));

  // 5. §8.4 fan-out safety: target without unique key throws E-LAW.
  assert.equal(codeOf(() => st.select("id", "unsafe_tags.tag")), "E-LAW");

  // 6. Error handling: empty selection, duplicate name, unknown column/relation.
  assert.equal(codeOf(() => (st.select as (...a: unknown[]) => unknown)()), "E-TYPE");
  assert.equal(codeOf(() => st.select({} as never)), "E-TYPE");
  assert.equal(codeOf(() => st.select("id", "id" as never)), "E-DUPCOL");
  assert.equal(codeOf(() => st.select("does_not_exist" as never)), "E-NAME");
  assert.equal(codeOf(() => st.select("no_rel.col" as never)), "E-NAME");

  eng.exec(`DROP DATABASE IF EXISTS ${dbName}`);
});

test("L8, L11 [fixture]: (decision 0192, #578) safeValidateRequest() collects all independent validation errors in one pass and matches validateRequest()", () => {
  const orders = tableRef("shop", "orders", {
    id: t.UInt32,
    region: t.String,
    status: t.String,
    amount: t.Float64,
    ts: t.DateTime("UTC"),
  }).withRoles({ eventTime: "ts" });

  const model = createModel(
    { shop: { orders } },
    {
      shop: {
        orders: {
          measures: (r) => ({
            revenue: r.amount.sum(),
            orders: count(),
          }),
          dimensions: {
            reg_lo: { expr: (r) => r.region.str.lower(), description: "Lowercase region" },
          },
        },
      },
    },
  );

  // 1. Valid request matches validateRequest() identically and is frozen.
  const okRaw = { from: "shop.orders", by: ["region"], measures: ["revenue"], limit: 10 };
  const safeOk = safeValidateRequest(model, okRaw);
  const methodOk = model.safeValidateRequest(okRaw);
  const directOk = validateRequest(model, okRaw);
  assert.equal(safeOk.ok, true);
  assert.equal(methodOk.ok, true);
  if (safeOk.ok && methodOk.ok) {
    assert.deepEqual(safeOk.value, directOk);
    assert.deepEqual(methodOk.value, directOk);
    assert.ok(Object.isFrozen(safeOk));
    assert.ok(Object.isFrozen(safeOk.value));
  }

  // 2. Non-object payloads return structured E-IR issue without throwing.
  for (const bad of [null, undefined, "str", 42, []]) {
    const res = safeValidateRequest(model, bad);
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.errors.length, 1);
      assert.equal(res.errors[0]!.code, "E-IR");
      assert.equal(res.errors[0]!.path, "");
      assert.ok(Object.isFrozen(res.errors));
    }
  }

  // 3. Multiple simultaneous issues across fields + policy are ALL collected in a single pass.
  const policy: RequestPolicy = {
    allowTables: ["shop.orders"],
    allowMeasures: ["revenue"],
    allowGroupDimensions: ["region"],
    allowFilterDimensions: ["status"],
    requireTimeRange: true,
    maxLimit: 50,
    maxGroupBy: 1,
    maxWhereClauses: 1,
  };
  const badReq = {
    from: "shop.orders",
    bogusKey: 123,
    by: ["region", "status", "not_a_dim"],
    measures: ["revnue_typo", "orders"],
    where: { region: "US", status: 999 },
    having: [{ col: "missing_measure", op: "gt", value: 10 }],
    orderBy: ["not_selected"],
    limit: 500,
    offset: -5,
  };
  const res = safeValidateRequest(model, badReq, policy);
  assert.equal(res.ok, false);
  assert.throws(() => validateRequest(model, badReq, policy), ChdfError);
  if (!res.ok) {
    assert.ok(Object.isFrozen(res));
    assert.ok(Object.isFrozen(res.errors));
    const paths = res.errors.map((e) => e.path);
    assert.ok(paths.includes("bogusKey"), `expected bogusKey error in ${JSON.stringify(paths)}`);
    assert.ok(paths.includes("by"), `expected by maxGroupBy error in ${JSON.stringify(paths)}`);
    assert.ok(paths.includes("by[1]"), `expected disallowed group dimension by[1] in ${JSON.stringify(paths)}`);
    assert.ok(paths.includes("by[2]"), `expected unknown dimension by[2] in ${JSON.stringify(paths)}`);
    assert.ok(paths.includes("measures[0]"), `expected unknown measure measures[0] in ${JSON.stringify(paths)}`);
    assert.ok(paths.includes("measures[1]"), `expected disallowed measure measures[1] in ${JSON.stringify(paths)}`);
    assert.ok(paths.includes("where"), `expected maxWhereClauses error in ${JSON.stringify(paths)}`);
    assert.ok(paths.includes("where.region"), `expected disallowed filter where.region in ${JSON.stringify(paths)}`);
    assert.ok(paths.includes("where.status"), `expected bad dtype where.status in ${JSON.stringify(paths)}`);
    assert.ok(paths.includes("having[0]"), `expected invalid having[0] in ${JSON.stringify(paths)}`);
    assert.ok(paths.includes("orderBy[0]"), `expected invalid orderBy[0] in ${JSON.stringify(paths)}`);
    assert.ok(paths.includes("limit"), `expected maxLimit error in ${JSON.stringify(paths)}`);
    assert.ok(paths.includes("offset"), `expected invalid offset error in ${JSON.stringify(paths)}`);
    assert.ok(paths.includes("timeRange"), `expected requireTimeRange error in ${JSON.stringify(paths)}`);
    const typoIssue = res.errors.find((e) => e.path === "measures[0]");
    assert.equal(typoIssue?.code, "E-NAME");
    assert.match(typoIssue?.message ?? "", /revnue_typo/);
  }
});

test("L8, L11 [fixture]: (decision 0192, #578) AnalyticalRequest.where equality-map shorthand normalization, bare-clause guard, RLS policy, and ClickHouse execution", () => {
  const dbName = "m578_wheremap";
  eng.exec(`DROP DATABASE IF EXISTS ${dbName}`);
  eng.exec(`CREATE DATABASE ${dbName}`);
  eng.exec(`CREATE TABLE ${dbName}.orders (id UInt32, region String, status String, note Nullable(String), amount Float64) ENGINE = Memory`);
  eng.exec(`INSERT INTO ${dbName}.orders VALUES (1, 'US', 'paid', NULL, 100), (2, 'US', 'shipped', NULL, 150), (3, 'US', 'paid', 'rush', 200), (4, 'EU', 'paid', NULL, 90)`);

  const orders = tableRef(dbName, "orders", {
    id: t.UInt32,
    region: t.String,
    status: t.String,
    note: t.Nullable(t.String),
    amount: t.Float64,
  });
  const model = createModel(
    { [dbName]: { orders } },
    {
      [dbName]: {
        orders: {
          measures: (r) => ({ n: count(), total: r.amount.sum() }),
        },
      },
    },
  );

  // 1. Equality map normalizes scalar -> eq, array -> in, null -> isNull, undefined -> skipped.
  const mapReq = {
    from: `${dbName}.orders`,
    where: {
      region: "US",
      status: ["paid", "shipped"],
      note: null,
      ignored: undefined,
    },
    by: ["status"],
    measures: ["n", "total"],
    orderBy: ["status"],
  };
  const arrayReq = {
    from: `${dbName}.orders`,
    where: [
      { col: "region", op: "eq", value: "US" },
      { col: "status", op: "in", values: ["paid", "shipped"] },
      { col: "note", op: "isNull" },
    ],
    by: ["status"],
    measures: ["n", "total"],
    orderBy: ["status"],
  };

  const vMap = validateRequest(model, mapReq);
  const vArr = validateRequest(model, arrayReq);
  assert.deepEqual(vMap.where, vArr.where);

  // Plans and ClickHouse results are byte-for-byte identical.
  const fMap = fromRequest(model, mapReq);
  const fArr = fromRequest(model, arrayReq);
  assert.equal(planHash(fMap.toIR()), planHash(fArr.toIR()));
  assert.deepEqual(eng.run(fMap), [
    { status: "paid", n: "1", total: "100" },
    { status: "shipped", n: "1", total: "150" },
  ]);

  // 2. Policy governance applies identically to equality maps (allowFilterDimensions, maxWhereClauses, requiredFilters RLS).
  const rlsPolicy: RequestPolicy = {
    allowTables: [`${dbName}.orders`],
    allowFilterDimensions: ["region", "status", "note"],
    maxWhereClauses: 3,
    requiredFilters: [{ col: "status", op: "eq", value: "paid" }],
  };
  assert.deepEqual(eng.run(fromRequest(model, mapReq, rlsPolicy)), [
    { status: "paid", n: "1", total: "100" },
  ]);
  assert.equal(
    codeOf(() => validateRequest(model, { from: `${dbName}.orders`, where: { region: "US", status: "paid" }, measures: ["n"] }, { maxWhereClauses: 1 })),
    "E-BUDGET",
  );
  assert.equal(
    codeOf(() => validateRequest(model, { from: `${dbName}.orders`, where: { region: "US" }, measures: ["n"] }, { allowFilterDimensions: ["status"] })),
    "E-IR",
  );

  // 3. Bare WhereExpr objects without array wrapper are rejected with E-IR + suggestion.
  for (const bare of [
    { col: "region", op: "eq", value: "US" },
    { and: [{ col: "region", op: "eq", value: "US" }] },
    { or: [{ col: "region", op: "eq", value: "US" }] },
    { not: { col: "region", op: "eq", value: "US" } },
  ]) {
    const r = safeValidateRequest(model, { from: `${dbName}.orders`, where: bare, measures: ["n"] });
    assert.equal(r.ok, false);
    if (!r.ok) {
      assert.equal(r.errors[0]!.code, "E-IR");
      assert.match(r.errors[0]!.suggestion ?? "", /Wrap clause objects/);
    }
  }

  // 4. Edge case: if a table genuinely has a column named `col`, `{ col: "x" }` is treated as an equality map.
  const colTbl = tableRef(dbName, "col_named", { col: t.String });
  const colModel = createModel({ [dbName]: { col_named: colTbl } }, { [dbName]: { col_named: { measures: { n: count() } } } });
  const colVal = validateRequest(colModel, { from: `${dbName}.col_named`, where: { col: "x" }, measures: ["n"] });
  assert.deepEqual(colVal.where, [{ col: "col", op: "eq", value: "x" }]);

  eng.exec(`DROP DATABASE IF EXISTS ${dbName}`);
});

test("L2, L5, L10 [fixture]: (decision 0192, #578) SemanticModel.toJsonSchema() matches toJsonSchema(model, opts), is deeply frozen, and deterministic", () => {
  const orders = tableRef("shop", "orders", {
    id: t.UInt32,
    region: t.String,
    amount: t.Float64,
  });
  const model = createModel(
    { shop: { orders } },
    {
      shop: {
        orders: {
          measures: (r) => ({ n: count(), total: r.amount.sum() }),
          dimensions: { reg_up: { expr: (r) => r.region.str.upper(), description: "Uppercase region" } },
        },
      },
    },
  );
  const opts = {
    draft: "draft-07" as const,
    table: "shop.orders",
    policy: {
      allowTables: ["shop.orders"],
      allowMeasures: ["n", "total"],
      allowFilterDimensions: ["region", "reg_up"],
      maxWhereClauses: 3,
      maxLimit: 100,
    },
  };
  const a = model.toJsonSchema(opts);
  const b = model.toJsonSchema(opts);
  const c = toJsonSchema(model, opts);
  assert.deepEqual(a, b);
  assert.deepEqual(a, c);
  assert.ok(Object.isFrozen(a));
  assert.ok(Object.isFrozen(a.parameters));
  assert.ok(Object.isFrozen(a.row));
});

// ---- 13. Issue #599 (decision 0198): rollup() A-ROLLUP-DROPPED advisory & error wording ----

test("L12 [fixture]: (decision 0198, #599) rollup() emits A-ROLLUP-DROPPED for omitted unroled numeric columns, preserves it across chains and collect(), suppresses it for explicit columns, and excludes non-measure roles", async () => {
  const dbName = "m599_rollup";
  eng.exec(`DROP DATABASE IF EXISTS ${dbName}`);
  eng.exec(`CREATE DATABASE ${dbName}`);
  eng.exec(`CREATE TABLE ${dbName}.orders (region String, day Date, qty UInt32, amount Float64) ENGINE = Memory`);
  eng.exec(`INSERT INTO ${dbName}.orders VALUES ('US', '2026-01-01', 2, 20), ('US', '2026-01-02', 3, 35), ('EU', '2026-01-01', 5, 50)`);

  try {
    const orders = tableRef(dbName, "orders", {
      region: t.String,
      day: t.Date,
      qty: t.UInt32,
      amount: t.Float64,
    }).withRoles({ measures: [["qty", { kind: "additive" }]] });

    const byDay = summarize(orders, {
      by: ["region", "day"],
      measures: { orders: expr`count()`, units: expr`sum(qty)`, revenue: expr`sum(amount)`, avg_amount: expr`mean(amount)` },
    });

    // ADR 0230: orders (count) and revenue (sum of unannotated amount) synthesize inferred additive roles;
    // units preserves its declared additive role; avg_amount (mean) stays unroled and triggers A-ROLLUP-DROPPED.
    const rolled = rollup(byDay, { by: ["region"] });
    const adv = rolled.advise();
    const dropped = adv.filter((a) => a.code === "A-ROLLUP-DROPPED");
    assert.equal(dropped.length, 1);
    assert.match(dropped[0]!.message, /"avg_amount"/);
    assert.doesNotMatch(dropped[0]!.message, /"orders"/);
    assert.doesNotMatch(dropped[0]!.message, /"revenue"/);
    assert.doesNotMatch(dropped[0]!.message, /"region"/);
    assert.doesNotMatch(dropped[0]!.message, /"day"/);
    assert.doesNotMatch(dropped[0]!.message, /"units"/);
    assert.ok(dropped[0]!.suggestion && dropped[0]!.suggestion.length > 0);
    assert.deepEqual(rolled.info().fields.map((c) => c.name), ["region", "orders", "units", "revenue"]);

    // Chained verbs preserve the advisory (emitted once).
    const chainedAdv = rolled.sortBy("region").advise().filter((a) => a.code === "A-ROLLUP-DROPPED");
    assert.equal(chainedAdv.length, 1);
    assert.equal(chainedAdv[0]!.message, dropped[0]!.message);

    // Explicit columns: does not emit A-ROLLUP-DROPPED.
    const explicitAdv = rollup(byDay, { by: ["region"], columns: ["units"] })
      .advise()
      .filter((a) => a.code === "A-ROLLUP-DROPPED");
    assert.deepEqual(explicitAdv, []);

    // Live collect() surfaces A-ROLLUP-DROPPED in meta.advice.
    const conn = await connect({ url: "http://embedded.invalid", transport: eng.transport() });
    try {
      const table = await conn.attach(rolled).collect();
      assert.equal(table.numRows, 2);
      const metaDropped = table.meta.advice.filter((a) => a.code === "A-ROLLUP-DROPPED");
      assert.equal(metaDropped.length, 1);
      assert.match(metaDropped[0]!.message, /"avg_amount"/);
    } finally {
      await conn.disconnect();
    }

    // Numeric columns carrying non-measure roles (entityKeys, tieBreakSeq, dimensions, identifiers, knownAt, recordedAt) are excluded.
    const rich = tableRef(dbName, "rich", {
      region: t.String,
      ts: t.DateTime64(3, "UTC"),
      seq: t.UInt64,
      acct_id: t.UInt32,
      bucket_code: t.UInt16,
      ext_id: t.UInt64,
      disabled_dim: t.UInt16,
      qty: t.UInt32,
      free_num: t.Float64,
      note: t.String,
    }).withRoles({
      eventTime: "ts",
      tieBreakSeq: "seq",
      entityKeys: ["acct_id"],
      dimensions: [
        ["bucket_code", { values: ["1", "2"] }],
        ["disabled_dim", { enabled: false }],
      ],
      identifiers: [["ext_id", { scheme: "INTERNAL" }]],
      measures: [["qty", { kind: "additive" }]],
    });
    const richAdv = rollup(rich, { by: ["region"] }).advise().filter((a) => a.code === "A-ROLLUP-DROPPED");
    assert.equal(richAdv.length, 1);
    assert.match(richAdv[0]!.message, /"free_num"/);
    assert.match(richAdv[0]!.message, /"disabled_dim"/);
    for (const excluded of ["region", "ts", "seq", "acct_id", "bucket_code", "ext_id", "qty", "note"]) {
      assert.doesNotMatch(richAdv[0]!.message, new RegExp(`"${excluded}"`));
    }

    // No-roles error names the columns lacking a role and does NOT send the user back to summarize().
    const noRoleSummary = summarize(
      tableRef(dbName, "orders", { region: t.String, day: t.Date, qty: t.UInt32, amount: t.Float64 }),
      {
        by: ["region", "day"],
        measures: { avg_amount: expr`mean(amount)`, max_qty: expr`max(qty)` },
      },
    );
    let caught: ChdfError | undefined;
    try {
      rollup(noRoleSummary, { by: ["region"] });
    } catch (err) {
      caught = err as ChdfError;
    }
    assert.ok(caught instanceof ChdfError);
    assert.equal(caught.code, "E-ROLE");
    assert.match(caught.message, /"avg_amount"/);
    assert.match(caught.message, /"max_qty"/);
    assert.doesNotMatch(caught.message, /summarize\(\)/);
    assert.doesNotMatch(caught.suggestion ?? "", /summarize\(\)/);
  } finally {
    eng.exec(`DROP DATABASE IF EXISTS ${dbName}`);
  }
});

// ---- 14. Issue #617 (decision 0205): where combinators/column names, rollup wherePinsEt/aliased by, compare Decimal _pct ----

test("L8, L11 [fixture]: (decision 0205, #617) summarize() and rollup() where/having handle columns named and/or/not/col/op and reject malformed combinators with ChdfError", () => {
  const dbName = "issue617_where_db";
  eng.exec(`DROP DATABASE IF EXISTS ${dbName}`);
  eng.exec(`CREATE DATABASE ${dbName}`);
  eng.exec(`CREATE TABLE ${dbName}.plain_t (region String, rev Decimal(18, 2)) ENGINE = Memory`);
  eng.exec(`INSERT INTO ${dbName}.plain_t VALUES ('US', 100.00), ('EU', 200.00)`);
  eng.exec(`CREATE TABLE ${dbName}.kw_t (\`and\` String, \`or\` String, \`not\` String, col String, op String, ts Date, rev Float64) ENGINE = Memory`);
  eng.exec(`INSERT INTO ${dbName}.kw_t VALUES ('a', 'hello', 'keep', 'c1', 'insert', '2025-12-31', 10), ('b', 'world', 'skip', 'c2', 'update', '2025-12-31', 25), ('a', 'other', 'keep', 'c1', 'eq', '2025-12-30', 40)`);

  try {
    const plainF = tableRef(dbName, "plain_t", { region: t.String, rev: t.Decimal(18, 2) });
    const plainModel = createModel(
      { [dbName]: { plain_t: plainF } },
      {
        [dbName]: {
          plain_t: {
            measures: (r) => ({ rev: r.rev.sum(), n: count() }),
            dimensions: { or_dim: "region" },
          },
        },
      },
    );

    // 1. Exact #617 repro & malformed combinators throw structured E-IR (never raw TypeError).
    const malformedWhere: unknown[] = [
      { or: "hello" },
      { and: 123 },
      { not: "bad" },
      { not: null },
      { not: 42 },
      { and: ["bad"] },
      { or: [123] },
      { and: [] },
      { or: [] },
      { or: [{ col: "region", op: "eq", value: "US" }, "bad"] },
      { or: [{ col: 123, op: "eq", value: "US" }] },
      { or: [{ col: "region", op: "bogus", value: "US" }] },
      { col: "region", op: "eq" },
      { col: "region", op: "in", values: "not-array" },
      { col: "region", op: "between", low: "A" },
    ];
    for (const bad of malformedWhere) {
      assert.equal(
        codeOf(() => plainModel.summarize(`${dbName}.plain_t`, { where: bad as any, measures: ["rev"] })),
        "E-IR",
        `Expected E-IR for where=${JSON.stringify(bad)}`,
      );
      assert.equal(
        codeOf(() => summarize(plainF, { where: bad as any, measures: { rev: plainF.c.rev.sum() } })),
        "E-IR",
        `Expected E-IR for standalone summarize where=${JSON.stringify(bad)}`,
      );
    }
    // Multi-key plain record with non-existent `or` column throws structured E-NAME (not TypeError).
    assert.equal(
      codeOf(() => plainModel.summarize(`${dbName}.plain_t`, { where: { or: "hello", region: "US" }, measures: ["rev"] })),
      "E-NAME",
    );
    // Malformed combinators in `having` also throw E-IR (never raw TypeError).
    for (const bad of [{ or: "hello" }, { and: ["bad"] }, { not: "bad" }, { or: [123] }]) {
      assert.equal(
        codeOf(() => plainModel.summarize(`${dbName}.plain_t`, { by: ["region"], measures: ["rev"], having: bad as any })),
        "E-IR",
        `Expected E-IR for having=${JSON.stringify(bad)}`,
      );
    }
    // validateRequest rejects bare `{ or: "hello" }` when table has no `or` column with E-IR.
    assert.equal(
      codeOf(() => validateRequest(plainModel, { from: `${dbName}.plain_t`, where: { or: "hello" }, measures: ["rev"] })),
      "E-IR",
    );

    // 2. Table with actual columns named `and`, `or`, `not`, `col`, `op` filters cleanly on ClickHouse!
    const kwF = tableRef(dbName, "kw_t", {
      and: t.String,
      or: t.String,
      not: t.String,
      col: t.String,
      op: t.String,
      ts: t.Date,
      rev: t.Float64,
    }).withRoles({
      eventTime: "ts",
      measures: [["rev", { kind: "additive" }]],
    });
    const kwModel = createModel(
      { [dbName]: { kw_t: kwF } },
      {
        [dbName]: {
          kw_t: {
            measures: (r) => ({ total: r.rev.sum(), or: r.rev.sum() }),
          },
        },
      },
    );

    assert.deepEqual(eng.run(kwModel.summarize(`${dbName}.kw_t`, { where: { or: "hello" }, measures: ["total"] })), [{ total: "10" }]);
    assert.deepEqual(eng.run(kwModel.summarize(`${dbName}.kw_t`, { where: { or: ["hello", "world"] }, measures: ["total"] })), [{ total: "35" }]);
    assert.deepEqual(eng.run(kwModel.summarize(`${dbName}.kw_t`, { where: { and: "a", or: "hello", not: "keep" }, measures: ["total"] })), [{ total: "10" }]);
    assert.deepEqual(eng.run(kwModel.summarize(`${dbName}.kw_t`, { where: { not: "keep" }, measures: ["total"] })), [{ total: "50" }]);
    assert.deepEqual(eng.run(kwModel.summarize(`${dbName}.kw_t`, { where: { col: "c1", op: "insert" }, measures: ["total"] })), [{ total: "10" }]);
    assert.deepEqual(eng.run(kwModel.summarize(`${dbName}.kw_t`, { where: { col: "c1", op: "eq" }, measures: ["total"] })), [{ total: "40" }]);
    // Valid WhereExpr combinators STILL work on a table that also has columns named `or`/`and`/`not`!
    assert.deepEqual(
      eng.run(
        kwModel.summarize(`${dbName}.kw_t`, {
          where: { or: [{ col: "or", op: "eq", value: "hello" }, { col: "and", op: "eq", value: "b" }] },
          measures: ["total"],
        }),
      ),
      [{ total: "35" }],
    );
    assert.deepEqual(
      eng.run(
        kwModel.summarize(`${dbName}.kw_t`, {
          where: { not: { col: "not", op: "eq", value: "skip" } },
          measures: ["total"],
        }),
      ),
      [{ total: "50" }],
    );
    // `having` on a measure literally named `or` works as a filter map too!
    assert.deepEqual(
      eng.run(kwModel.summarize(`${dbName}.kw_t`, { by: ["and"], measures: ["or"], having: { or: 50 } as any })),
      [{ and: "a", or: "50" }],
    );
    // `validateRequest` / `fromRequest` equality map on table with `or` column works seamlessly.
    assert.deepEqual(
      eng.run(fromRequest(kwModel, { from: `${dbName}.kw_t`, where: { or: "hello" }, measures: ["total"] })),
      [{ total: "10" }],
    );
    assert.deepEqual(
      eng.run(fromRequest(kwModel, { from: `${dbName}.kw_t`, where: { or: ["hello", "world"] }, measures: ["total"] })),
      [{ total: "35" }],
    );
    // Derived dimension named `or` on a table without a physical `or` column also works as a filter map!
    const dimOrModel = createModel(
      { [dbName]: { plain_t: plainF } },
      {
        [dbName]: {
          plain_t: {
            dimensions: { or: (r) => r.region.str.lower() },
            measures: (r) => ({ rev: r.rev.sum() }),
          },
        },
      },
    );
    assert.deepEqual(
      eng.run(dimOrModel.summarize(`${dbName}.plain_t`, { where: { or: "us" }, measures: ["rev"] })),
      [{ rev: "100" }],
    );
    // rollup() with column named `or` filters cleanly; malformed combinator on table without `or` fails E-IR (not TypeError).
    assert.deepEqual(eng.run(kwModel.rollup(`${dbName}.kw_t`, { where: { or: "hello" } })), [{ rev: "10" }]);
    const plainAdditive = plainF.withRoles({ measures: [["rev", { kind: "additive" }]] });
    assert.equal(codeOf(() => rollup(plainAdditive, { where: { or: "hello" } })), "E-IR");
  } finally {
    eng.exec(`DROP DATABASE IF EXISTS ${dbName}`);
  }
});

test("§4.3, §8.1 [fixture]: (decision 0205, #617) rollup() wherePinsEt recognizes WhereExpr predicates and aliased by keys for snapshot measures on ClickHouse", () => {
  const dbName = "issue617_rollup_db";
  eng.exec(`DROP DATABASE IF EXISTS ${dbName}`);
  eng.exec(`CREATE DATABASE ${dbName}`);
  eng.exec(`CREATE TABLE ${dbName}.entities (entity String, tier String) ENGINE = Memory`);
  eng.exec(`INSERT INTO ${dbName}.entities VALUES ('e1', 'core'), ('e2', 'core'), ('e3', 'growth')`);
  eng.exec(`CREATE TABLE ${dbName}.balances (ts Date, entity String, ccy String, bal Decimal(18, 2)) ENGINE = Memory`);
  eng.exec(
    `INSERT INTO ${dbName}.balances VALUES
      ('2025-12-30', 'e1', 'USD', 100.00),
      ('2025-12-31', 'e1', 'USD', 120.00),
      ('2025-12-31', 'e2', 'USD', 80.00),
      ('2025-12-31', 'e3', 'EUR', 50.00)`,
  );

  try {
    const entitiesF = tableRef(dbName, "entities", { entity: t.String, tier: t.String });
    const balancesF = tableRef(dbName, "balances", {
      ts: t.Date,
      entity: t.String,
      ccy: t.String,
      bal: t.Decimal(18, 2),
    })
      .withRoles({
        eventTime: "ts",
        measures: [["bal", { kind: "snapshot", entityKey: ["entity"], currencyColumn: "ccy" }]],
      })
      .expect(law.unique("ts", "entity"), { assume: true });

    const m = createModel(
      { [dbName]: { entities: entitiesF, balances: balancesF } },
      {
        [dbName]: {
          entities: { unique: [["entity"]] },
          balances: {
            relations: { ent: { to: "entities", on: "entity", expect: "m:1" } },
            dimensions: {
              report_date: "ts",
              ccy_alias: "ccy",
            },
          },
        },
      },
    );

    // 1. Structured WhereExpr equality predicate pins eventTime (matching equality map `{ ts: "2025-12-31" }`).
    const byMap = eng.run(m.rollup(`${dbName}.balances`, { by: ["ccy"], where: { ts: "2025-12-31" }, orderBy: ["ccy"] }));
    const byExprArr = eng.run(
      m.rollup(`${dbName}.balances`, {
        by: ["ccy"],
        where: [{ col: "ts", op: "eq", value: "2025-12-31" }],
        orderBy: ["ccy"],
      }),
    );
    const byExprBare = eng.run(
      m.rollup(`${dbName}.balances`, {
        by: ["ccy"],
        where: { col: "ts", op: "eq", value: "2025-12-31" },
        orderBy: ["ccy"],
      }),
    );
    assert.deepEqual(byExprArr, byMap);
    assert.deepEqual(byExprBare, byMap);
    assert.deepEqual(byExprArr, [
      { ccy: "EUR", bal: "50" },
      { ccy: "USD", bal: "200" },
    ]);

    // 2. Nested `and` WhereExpr pinning both `ts` and companion `ccy` (and even with a cross-relation sibling!).
    const byAnd = eng.run(
      m.rollup(`${dbName}.balances`, {
        where: {
          and: [
            { col: "ent.tier", op: "eq", value: "core" },
            { and: [{ col: "ts", op: "eq", value: "2025-12-31" }, { col: "ccy", op: "eq", value: "USD" }] },
          ],
        },
      }),
    );
    assert.deepEqual(byAnd, [{ bal: "200" }]);

    // 3. Single-element `in` pins `ts`; 2-element `in`, `or`, `not`, `gte`, and optional param MUST fail E-ROLE.
    const byInOne = eng.run(
      m.rollup(`${dbName}.balances`, {
        by: ["ccy"],
        where: [{ col: "ts", op: "in", values: ["2025-12-31"] }],
        orderBy: ["ccy"],
      }),
    );
    assert.deepEqual(byInOne, byMap);

    for (const unpinned of [
      [{ col: "ts", op: "in", values: ["2025-12-30", "2025-12-31"] }],
      [{ or: [{ col: "ts", op: "eq", value: "2025-12-31" }, { col: "ts", op: "eq", value: "2025-12-30" }] }],
      [{ not: { col: "ts", op: "eq", value: "2025-12-30" } }],
      [{ col: "ts", op: "gte", value: "2025-12-31" }],
      [{ col: "ts", op: "eq", value: param.optional("asof") }],
    ]) {
      assert.equal(
        codeOf(() => m.rollup(`${dbName}.balances`, { by: ["ccy"], where: unpinned as any })),
        "E-ROLE",
        `Expected E-ROLE for unpinned where=${JSON.stringify(unpinned)}`,
      );
    }

    // 4. Aliased `by` record keys referencing eventTime, companion currencyColumn, and entityKey.
    const byAliasedEtAndCcy = eng.run(
      rollup(balancesF, {
        by: [{ report_date: balancesF.c.ts }, { currency: balancesF.c.ccy }],
        columns: ["bal"],
        orderBy: ["report_date", "currency"],
      }),
    );
    assert.deepEqual(byAliasedEtAndCcy, [
      { report_date: "2025-12-30", currency: "USD", bal: "100" },
      { report_date: "2025-12-31", currency: "EUR", bal: "50" },
      { report_date: "2025-12-31", currency: "USD", bal: "200" },
    ]);

    // Aliased entityKey takes `last()` across time per entity.
    const byAliasedEntity = eng.run(
      rollup(balancesF, {
        by: [{ entity_id: balancesF.c.entity }, { currency: balancesF.c.ccy }],
        columns: ["bal"],
        orderBy: ["entity_id"],
      }),
    );
    assert.deepEqual(byAliasedEntity, [
      { entity_id: "e1", currency: "USD", bal: "120" },
      { entity_id: "e2", currency: "USD", bal: "80" },
      { entity_id: "e3", currency: "EUR", bal: "50" },
    ]);

    // Derived-dimension aliases of eventTime and companion column work in both `by` and `where`.
    const byDerivedDim = eng.run(
      m.rollup(`${dbName}.balances`, {
        by: ["report_date", "ccy_alias"],
        columns: ["bal"],
        orderBy: ["report_date", "ccy_alias"],
      }),
    );
    assert.deepEqual(byDerivedDim, [
      { report_date: "2025-12-30", ccy_alias: "USD", bal: "100" },
      { report_date: "2025-12-31", ccy_alias: "EUR", bal: "50" },
      { report_date: "2025-12-31", ccy_alias: "USD", bal: "200" },
    ]);
    const pinnedByDerivedDim = eng.run(
      m.rollup(`${dbName}.balances`, {
        by: ["ccy"],
        where: [{ col: "report_date", op: "eq", value: "2025-12-31" }],
        orderBy: ["ccy"],
      }),
    );
    assert.deepEqual(pinnedByDerivedDim, byMap);

    // Negative guards: spoofing alias name `"ts"` with another column or bucketing `ts` MUST still fail E-ROLE!
    assert.equal(
      codeOf(() => rollup(balancesF, { by: [{ ts: balancesF.c.ccy }, "ccy"], columns: ["bal"] })),
      "E-ROLE",
    );
    assert.equal(
      codeOf(() => rollup(balancesF, { by: [{ day_bucket: balancesF.c.ts.dt.floor("1mo") }, "ccy"], columns: ["bal"] })),
      "E-ROLE",
    );
  } finally {
    eng.exec(`DROP DATABASE IF EXISTS ${dbName}`);
  }
});

test("§4.3, L8, L11, S13, S14 [fixture]: (decision 0205, #617) compare _pct computes in Float64 for Decimal measures without truncation and guards compare.suffix collisions on ClickHouse", () => {
  const dbName = "issue617_compare_db";
  eng.exec(`DROP DATABASE IF EXISTS ${dbName}`);
  eng.exec(`CREATE DATABASE ${dbName}`);
  eng.exec(`CREATE TABLE ${dbName}.sales (day Date, rev Decimal(18, 2)) ENGINE = Memory`);
  eng.exec(
    `INSERT INTO ${dbName}.sales VALUES
      ('2026-01-01', 1000.00),
      ('2026-01-02', 1004.00),
      ('2026-01-03', 0.00),
      ('2026-01-04', 50.00)`,
  );

  try {
    const salesF = tableRef(dbName, "sales", { day: t.Date, rev: t.Decimal(18, 2) }).withRoles({ eventTime: "day" });
    const m = createModel(
      { [dbName]: { sales: salesF } },
      {
        [dbName]: {
          sales: {
            measures: (r) => ({
              rev: r.rev.sum(),
              rev_prev: r.rev.sum(),
            }),
          },
        },
      },
    );

    // 1. Exact #617 repro: +0.4% (4.00 / 1000.00) on Decimal(18, 2) returns Float64 0.004 (NOT truncated 0.00!),
    //    and prior = 0.00 returns NULL (never division by zero or Inf).
    const cmpFrame = m.summarize(`${dbName}.sales`, {
      every: "1d",
      measures: ["rev"],
      compare: { shift: "1d" },
    });
    assert.equal(planHash(loadPlan(canonicalize(cmpFrame.toIR()), { mode: "safe" })), planHash(cmpFrame.toIR()));
    const cmpInfo = new Map(cmpFrame.info().fields.map((c) => [c.name, c]));
    assert.equal(cmpInfo.get("rev_delta")?.typeText, "Nullable(Decimal(38, 2))");
    assert.equal(cmpInfo.get("rev_pct")?.typeText, "Nullable(Float64)");

    assert.deepEqual(eng.run(cmpFrame), [
      { day: "2026-01-01 00:00:00", rev: "1000", rev_prev: null, rev_delta: null, rev_pct: null },
      { day: "2026-01-02 00:00:00", rev: "1004", rev_prev: "1000", rev_delta: "4", rev_pct: "0.004" },
      { day: "2026-01-03 00:00:00", rev: "0", rev_prev: "1004", rev_delta: "-1004", rev_pct: "-1" },
      { day: "2026-01-04 00:00:00", rev: "50", rev_prev: "0", rev_delta: "50", rev_pct: null },
    ]);

    // 2. Custom compare.suffix (`_yoy`) applies to prior-period column (`rev_yoy`) while keeping `rev_delta` & Float64 `rev_pct`.
    const yoyFrame = m.summarize(`${dbName}.sales`, {
      every: "1d",
      timeRange: { from: "2026-01-02", to: "2026-01-02" },
      measures: ["rev"],
      compare: { shift: "1d", suffix: "_yoy" },
    });
    assert.deepEqual(eng.run(yoyFrame), [
      { day: "2026-01-02 00:00:00", rev: "1004", rev_yoy: "1000", rev_delta: "4", rev_pct: "0.004" },
    ]);

    // 3. totals: true + compare on Decimal(18, 2) keeps Float64 _pct on both detail and grand-total rows.
    const totRows = eng.run(
      m.summarize(`${dbName}.sales`, {
        every: "1d",
        timeRange: { from: "2026-01-02", to: "2026-01-02" },
        measures: ["rev"],
        compare: { shift: "1d" },
        totals: true,
      }),
    );
    assert.deepEqual(totRows, [
      { day: "2026-01-02 00:00:00", rev: "1004", rev_prev: "1000", rev_delta: "4", rev_pct: "0.004" },
      { day: null, rev: "1004", rev_prev: "1000", rev_delta: "4", rev_pct: "0.004" },
    ]);

    // 4. validateRequest & fromRequest agree on Float64 typing for `rev_pct` and exact Decimal typing for `rev_delta`.
    const pctHavingRows = eng.run(
      fromRequest(m, {
        from: `${dbName}.sales`,
        every: "1d",
        measures: ["rev"],
        compare: { shift: "1d" },
        having: [{ col: "rev_pct", op: "gt", value: 0.003 }],
      }),
    );
    assert.deepEqual(pctHavingRows, [
      { day: "2026-01-02 00:00:00", rev: "1004", rev_prev: "1000", rev_delta: "4", rev_pct: "0.004" },
    ]);
    assert.equal(
      codeOf(() =>
        validateRequest(m, {
          from: `${dbName}.sales`,
          every: "1d",
          measures: ["rev"],
          compare: { shift: "1d" },
          having: [{ col: "rev_pct", op: "gt", value: "not-a-float" }],
        }),
      ),
      "E-TYPE",
    );
    assert.doesNotThrow(() =>
      validateRequest(m, {
        from: `${dbName}.sales`,
        every: "1d",
        measures: ["rev"],
        compare: { shift: "1d" },
        having: [{ col: "rev_delta", op: "gt", value: "3.50" }],
      }),
    );

    // 5. compare.suffix collisions (`_delta`, `_pct`, or existing measure/output column) fail cleanly with E-DUPCOL.
    for (const badSuffix of ["_delta", "_pct"]) {
      assert.equal(
        codeOf(() => m.summarize(`${dbName}.sales`, { every: "1d", measures: ["rev"], compare: { shift: "1d", suffix: badSuffix } })),
        "E-DUPCOL",
      );
      assert.equal(
        codeOf(() =>
          validateRequest(m, { from: `${dbName}.sales`, every: "1d", measures: ["rev"], compare: { shift: "1d", suffix: badSuffix } }),
        ),
        "E-DUPCOL",
      );
    }
    assert.equal(
      codeOf(() => m.summarize(`${dbName}.sales`, { every: "1d", measures: ["rev", "rev_prev"], compare: { shift: "1d" } })),
      "E-DUPCOL",
    );
    assert.equal(
      codeOf(() =>
        validateRequest(m, { from: `${dbName}.sales`, every: "1d", measures: ["rev", "rev_prev"], compare: { shift: "1d" } }),
      ),
      "E-DUPCOL",
    );
  } finally {
    eng.exec(`DROP DATABASE IF EXISTS ${dbName}`);
  }
});

// ---- 15. Issue #625 (decision 0216): self-ref buildModelNamespace, native icontains/ilike, having grouping cols, S3 null hints ----

test("L8, L11, S3 [fixture]: self-referential & mutual relations in buildModelNamespace, native icontains/ilike SQL, having grouping columns, and S3 where/having null hints on ClickHouse (#625, decision 0216)", () => {
  const dbName = "issue_625_live";
  eng.exec(`DROP DATABASE IF EXISTS ${dbName}`);
  eng.exec(`CREATE DATABASE ${dbName}`);
  eng.exec(`CREATE TABLE ${dbName}.employees (
    id UInt32,
    name String,
    dept String,
    note Nullable(String),
    manager_id Nullable(UInt32),
    salary Float64,
    hired_day Date
  ) ENGINE = Memory`);
  eng.exec(`INSERT INTO ${dbName}.employees VALUES
    (1, 'Alice CEO',   'Exec', 'Board-Priority', NULL, 300, '2026-01-01'),
    (2, 'Bob VP',      'Eng',  'tech-lead',      1,    200, '2026-01-01'),
    (3, 'Carol Lead',  'Eng',  'TECH-infra',     2,    150, '2026-01-02'),
    (4, 'Dave Staff',  'Eng',  NULL,             3,    220, '2026-01-02'),
    (5, 'Eve Sales',   'Sales','VIP-Account',    1,    180, '2026-01-02')`);

  eng.exec(`CREATE TABLE ${dbName}.departments (
    dept_name String,
    head_id UInt32
  ) ENGINE = Memory`);
  eng.exec(`INSERT INTO ${dbName}.departments VALUES ('Exec', 1), ('Eng', 2), ('Sales', 5)`);

  try {
    const empF = tableRef(dbName, "employees", {
      id: t.UInt32,
      name: t.String,
      dept: t.String,
      note: t.Nullable(t.String),
      manager_id: t.Nullable(t.UInt32),
      salary: t.Float64,
      hired_day: t.Date,
    }).withRoles({
      eventTime: "hired_day",
      measures: [["salary", { kind: "additive" }]],
    });
    const deptF = tableRef(dbName, "departments", {
      dept_name: t.String,
      head_id: t.UInt32,
    });

    const m = createModel(
      { [dbName]: { employees: empF, departments: deptF } },
      {
        [dbName]: {
          departments: {
            unique: ["dept_name"],
            relations: {
              head: { to: "employees", on: { head_id: "id" }, expect: "m:1" },
            },
          },
          employees: {
            unique: ["id"],
            relations: {
              manager: { to: "employees", on: { manager_id: "id" }, expect: "m:1" },
              department: { to: "departments", on: { dept: "dept_name" }, expect: "m:1" },
            },
            dimensions: (r) => ({
              // 1-hop & 2-hop self-referential derived dimensions (previously evaluated to undefined!)
              mgr_name: r["manager.name"],
              mgr_label: r["manager.name"].fillNull("TOP"),
              skip_mgr_label: r["manager.manager.name"].fillNull("NONE"),
              // Mutual cycle (employees -> department -> head -> employees)
              dept_head_name: r["department.head.name"],
            }),
            measures: (r) => ({
              headcount: count(),
              total_salary: r.salary.sum(),
              // Cross-relation measure referencing self-referential relation!
              avg_mgr_salary: r["manager.salary"].mean(),
              outranks_mgr_pay: count().where(r.salary.gt(r["manager.salary"])),
            }),
          },
        },
      },
    );

    // Also test string-shortcut dimension targeting self-referential relation on a layered model
    const mLayered = createModel(m, {
      [dbName]: {
        employees: {
          dimensions: {
            direct_mgr: "manager.name",
          },
        },
      },
    });

    // 1. Self-referential derived dimensions & measures execute accurately on ClickHouse
    const selfRefRows = eng.run(
      m.db[dbName].employees.summarize({
        by: ["mgr_label", "skip_mgr_label"],
        measures: ["headcount", "avg_mgr_salary", "outranks_mgr_pay"],
        orderBy: ["mgr_label", "skip_mgr_label"],
      }),
    );
    assert.deepEqual(selfRefRows, [
      { mgr_label: "Alice CEO", skip_mgr_label: "NONE", headcount: "2", avg_mgr_salary: "300", outranks_mgr_pay: "0" },
      { mgr_label: "Bob VP", skip_mgr_label: "Alice CEO", headcount: "1", avg_mgr_salary: "200", outranks_mgr_pay: "0" },
      { mgr_label: "Carol Lead", skip_mgr_label: "Bob VP", headcount: "1", avg_mgr_salary: "150", outranks_mgr_pay: "1" },
      { mgr_label: "TOP", skip_mgr_label: "NONE", headcount: "1", avg_mgr_salary: null, outranks_mgr_pay: "0" },
    ]);

    // Mutual cycle dimension (`employees -> department -> head -> employees.name`) & string shortcut + select()
    const selectSelfRef = eng.run(
      mLayered.db[dbName].employees
        .select((r) => ({
          emp: r.name,
          mgr: r["manager.name"],
          skip_mgr: r["manager.manager.name"],
          dept_head: r["department.head.name"],
        }))
        .sortBy("emp"),
    );
    assert.deepEqual(selectSelfRef, [
      { emp: "Alice CEO", mgr: null, skip_mgr: null, dept_head: "Alice CEO" },
      { emp: "Bob VP", mgr: "Alice CEO", skip_mgr: null, dept_head: "Bob VP" },
      { emp: "Carol Lead", mgr: "Bob VP", skip_mgr: "Alice CEO", dept_head: "Bob VP" },
      { emp: "Dave Staff", mgr: "Carol Lead", skip_mgr: "Bob VP", dept_head: "Bob VP" },
      { emp: "Eve Sales", mgr: "Alice CEO", skip_mgr: null, dept_head: "Eve Sales" },
    ]);
    assert.deepEqual(
      eng.run(mLayered.db[dbName].employees.summarize({ by: ["direct_mgr"], measures: ["headcount"], orderBy: [{ by: "direct_mgr", nulls: "last" }] })),
      [
        { direct_mgr: "Alice CEO", headcount: "2" },
        { direct_mgr: "Bob VP", headcount: "1" },
        { direct_mgr: "Carol Lead", headcount: "1" },
        { direct_mgr: null, headcount: "1" },
      ],
    );

    // 2. Native col.str.icontains() / col.str.ilike() in buildWhereClause (no lowerUTF8 wrapper!)
    const icontainsFrame = fromRequest(m, {
      from: `${dbName}.employees`,
      select: ["name"],
      where: [{ col: "note", op: "icontains", value: "TeCh" }],
      orderBy: ["name"],
    });
    const icCompiled = icontainsFrame.sql();
    assert.match(icCompiled.sql, /positionCaseInsensitiveUTF8\(/);
    assert.doesNotMatch(icCompiled.sql, /lowerUTF8\(/);
    assert.ok(icCompiled.params.some((p) => p.value === "TeCh"), "icontains must preserve parameter case");
    assert.deepEqual(eng.run(icontainsFrame), [{ name: "Bob VP" }, { name: "Carol Lead" }]);

    const ilikeFrame = fromRequest(m, {
      from: `${dbName}.employees`,
      select: ["name"],
      where: [{ col: "note", op: "ilike", value: "TECH-%" }],
      orderBy: ["name"],
    });
    const ilCompiled = ilikeFrame.sql();
    assert.match(ilCompiled.sql, /\bilike\(/);
    assert.doesNotMatch(ilCompiled.sql, /lowerUTF8\(/);
    assert.ok(ilCompiled.params.some((p) => p.value === "TECH-%"), "ilike must preserve pattern case");
    assert.deepEqual(eng.run(ilikeFrame), [{ name: "Bob VP" }, { name: "Carol Lead" }]);

    // 3. validateRequest / fromRequest `having` accepts `by` and `every` grouping columns (enforcing RequestPolicy)
    const havingByOrMeasure = fromRequest(m, {
      from: `${dbName}.employees`,
      by: ["dept"],
      measures: ["total_salary"],
      having: [{ or: [{ col: "dept", op: "eq", value: "Sales" }, { col: "total_salary", op: "gt", value: 400 }] }],
      orderBy: ["dept"],
    });
    assert.deepEqual(eng.run(havingByOrMeasure), [
      { dept: "Eng", total_salary: "570" },
      { dept: "Sales", total_salary: "180" },
    ]);

    const havingEveryCompare = fromRequest(m, {
      from: `${dbName}.employees`,
      every: "1d",
      measures: ["headcount"],
      compare: { shift: "1d" },
      having: [{ col: "hired_day", op: "gte", value: "2026-01-02T00:00:00Z" }],
      orderBy: ["hired_day"],
    });
    assert.deepEqual(eng.run(havingEveryCompare), [
      { hired_day: "2026-01-02 00:00:00", headcount: "3", headcount_prev: "2", headcount_delta: "1", headcount_pct: "0.5" },
    ]);

    // Policy still prevents bypassing allowFilterDimensions / allowDimensions via having on by/every columns
    assert.equal(
      codeOf(() =>
        validateRequest(
          m,
          { from: `${dbName}.employees`, by: ["dept"], measures: ["headcount"], having: [{ col: "dept", op: "eq", value: "Eng" }] },
          { allowFilterDimensions: ["hired_day"] },
        ),
      ),
      "E-IR",
    );
    assert.equal(
      codeOf(() =>
        validateRequest(
          m,
          { from: `${dbName}.employees`, by: ["dept"], measures: ["headcount"], having: [{ col: "name", op: "eq", value: "Bob VP" }] },
        ),
      ),
      "E-NAME",
    );

    // 4. Actionable S3 hints for null in summarize/rollup where/having filter maps & WhereClause eq/ne
    assert.throws(
      () => m.db[dbName].employees.summarize({ where: { note: null }, measures: ["headcount"] }),
      (err) => {
        assert.ok(err instanceof ChdfError);
        assert.equal(err.code, "E-TYPE");
        assert.match(err.message, /NULL is tested with isNull\(\), never compared/);
        assert.equal(
          err.suggestion,
          'Use a structured WhereExpr { col: "note", op: "isNull" } or a callback predicate (r) => r.note.isNull().',
        );
        return true;
      },
    );
    assert.throws(
      () => m.db[dbName].employees.rollup({ where: { note: null }, by: ["dept"] }),
      (err) => err instanceof ChdfError && err.code === "E-TYPE" && err.suggestion?.includes('{ col: "note", op: "isNull" }'),
    );
    assert.throws(
      () => m.db[dbName].employees.summarize({ by: ["dept"], measures: ["avg_mgr_salary"], having: { avg_mgr_salary: null } as any }),
      (err) => err instanceof ChdfError && err.code === "E-TYPE" && err.suggestion?.includes('{ col: "avg_mgr_salary", op: "isNull" }'),
    );
    assert.throws(
      () => validateRequest(m, { from: `${dbName}.employees`, measures: ["headcount"], where: [{ col: "note", op: "eq", value: null }] }),
      (err) => err instanceof ChdfError && err.code === "E-TYPE" && err.suggestion === 'Use { col: "note", op: "isNull" } instead.',
    );
    assert.throws(
      () => validateRequest(m, { from: `${dbName}.employees`, measures: ["headcount"], where: [{ col: "note", op: "ne", value: null }] }),
      (err) => err instanceof ChdfError && err.code === "E-TYPE" && err.suggestion === 'Use { col: "note", op: "notNull" } instead.',
    );
    // Unknown column still fails E-NAME before S3 null check
    assert.equal(
      codeOf(() => m.db[dbName].employees.summarize({ where: { missing_col: null }, measures: ["headcount"] })),
      "E-NAME",
    );
    // ADR 0192 JSON AnalyticalRequest.where equality-map shorthand still normalizes null -> isNull
    const jsonNullReq = validateRequest(m, { from: `${dbName}.employees`, where: { note: null }, measures: ["headcount"] });
    assert.deepEqual(jsonNullReq.where, [{ col: "note", op: "isNull" }]);
    assert.deepEqual(eng.run(fromRequest(m, jsonNullReq)), [{ headcount: "1" }]);
  } finally {
    eng.exec(`DROP DATABASE IF EXISTS ${dbName}`);
  }
});

test("L12 [fixture]: normalizeRelation() rejects unknown keys, createModel()/semanticOverlay() diagnose flat overlays, and missing eventTime throws E-ROLE (#623)", () => {
  const orders = tableRef("analytics", "orders", {
    id: t.UInt64,
    cust_id: t.UInt64,
    ts: t.DateTime("UTC"),
    amount: t.Float64,
  });
  const customers = tableRef("analytics", "customers", {
    id: t.UInt64,
    region: t.String,
  });
  const src = { analytics: { orders, customers } };

  // Item 8a: normalizeRelation() rejects unknown keys on equi & asof relations, and hints kind: "asof" when as-of options appear on equi relations.
  assert.throws(
    () =>
      createModel(src, {
        analytics: {
          orders: {
            relations: {
              customer: { to: "customers", on: { cust_id: "id" }, expect: "m:1", typoKey: true } as never,
            },
          },
        },
      }),
    (err) => {
      assert.ok(err instanceof ChdfError);
      assert.equal(err.code, "E-TYPE");
      assert.match(err.message, /takes no option "typoKey"/);
      assert.match(err.suggestion, /supported options: kind, to, on, expect, cardinality, how/i);
      return true;
    },
  );
  assert.throws(
    () =>
      createModel(src, {
        analytics: {
          orders: {
            relations: {
              customer: { to: "customers", on: { cust_id: "id" }, time: ["ts", "ts"], expect: "m:1" } as never,
            },
          },
        },
      }),
    (err) => {
      assert.ok(err instanceof ChdfError);
      assert.equal(err.code, "E-TYPE");
      assert.match(err.message, /as-of option "time" without kind: "asof"/);
      assert.match(err.suggestion, /Add kind: "asof"/);
      return true;
    },
  );
  assert.throws(
    () =>
      createModel(src, {
        analytics: {
          orders: {
            relations: {
              customer: { to: "customers", on: { cust_id: "id" } } as never,
            },
          },
        },
      }),
    (err) => {
      assert.ok(err instanceof ChdfError);
      assert.equal(err.code, "E-ROLE");
      assert.match(err.message, /missing required "expect"/);
      assert.match(err.suggestion, /expect: "m:1"/);
      return true;
    },
  );
  assert.throws(
    () =>
      createModel(src, {
        analytics: {
          orders: {
            relations: {
              customer: { on: { cust_id: "id" }, expect: "m:1" } as never,
            },
          },
        },
      }),
    (err) => {
      assert.ok(err instanceof ChdfError);
      assert.equal(err.code, "E-TYPE");
      assert.match(err.message, /requires a target table in "to"/);
      return true;
    },
  );

  // Item 8b: ADR 0233 (#708) accepts bare createModel(orders) as single-table default.table; flat source map and flat/table-level/dotted overlays still diagnose clearly.
  assert.equal(createModel(orders).db.default.table.table, "table");
  assert.match(createModel(orders).db.default.table.frame.sql().sql, /`orders`/);
  assert.throws(
    () => createModel({ orders } as never),
    (err) => {
      assert.ok(err instanceof ChdfError);
      assert.equal(err.code, "E-TYPE");
      assert.match(err.message, /is a Frame directly/);
      assert.match(err.suggestion, /Wrap tables under a database key/);
      return true;
    },
  );
  for (const fnCall of [
    (ov: unknown) => createModel(src, ov as never),
    (ov: unknown) => semanticOverlay(src, ov as never),
  ]) {
    // Completely flat TableSemanticDef at top level
    assert.throws(
      () => fnCall({ measures: { rev: (r: any) => r.amount.sum() } }),
      (err) => {
        assert.ok(err instanceof ChdfError);
        assert.equal(err.code, "E-TYPE");
        assert.match(err.message, /not a flat overlay with top-level key "measures"/);
        assert.match(err.suggestion, /"analytics": \{ "orders": \{ measures:/);
        return true;
      },
    );
    // Table-level flat overlay omitting database wrapper
    assert.throws(
      () => fnCall({ orders: { measures: { rev: (r: any) => r.amount.sum() } } }),
      (err) => {
        assert.ok(err instanceof ChdfError);
        assert.equal(err.code, "E-TYPE");
        assert.match(err.message, /top-level key "orders" is a table in database "analytics"/);
        assert.match(err.suggestion, /"analytics": \{ "orders":/);
        return true;
      },
    );
    // Dotted "db.table" key at top level
    assert.throws(
      () => fnCall({ "analytics.orders": { measures: { rev: (r: any) => r.amount.sum() } } }),
      (err) => {
        assert.ok(err instanceof ChdfError);
        assert.equal(err.code, "E-TYPE");
        assert.match(err.message, /dotted "database\.table" syntax/);
        assert.match(err.suggestion, /"analytics": \{ "orders":/);
        return true;
      },
    );
  }
  // A legitimate database literally named "measures" is NOT rejected as a flat overlay.
  const dbNamedMeasures = createModel(
    { measures: { orders } },
    { measures: { orders: { measures: { rev: (r) => r.amount.sum() } } } },
  );
  assert.deepEqual(dbNamedMeasures.db.measures.orders.measures, ["rev"]);

  // Item 5: summarize({ timeRange | every }) and AnalyticalRequest.timeRange without eventTime throw E-ROLE.
  const noTimeModel = createModel(src, {
    analytics: {
      orders: { measures: { rev: (r) => r.amount.sum() } },
    },
  });
  for (const [label, run] of [
    ["summarize timeRange", () => noTimeModel.db.analytics.orders.summarize({ measures: ["rev"], timeRange: { from: "2025-01-01T00:00:00Z", to: "2025-01-02T00:00:00Z" } })],
    ["summarize every", () => noTimeModel.db.analytics.orders.summarize({ measures: ["rev"], every: "1d" })],
    ["validateRequest timeRange", () => validateRequest(noTimeModel, { from: "orders", measures: ["rev"], timeRange: { from: "2025-01-01T00:00:00Z", to: "2025-01-02T00:00:00Z" } })],
  ] as const) {
    assert.throws(
      run,
      (err) => {
        assert.ok(err instanceof ChdfError, label);
        assert.equal(err.code, "E-ROLE", label);
        assert.match(err.suggestion, /withRoles\(\{ eventTime: column \}\)/, label);
        return true;
      },
      label,
    );
  }
});

// ---- Wave 3-D (#664): H-25, H-26, M-16, M-17, L-06 ----

test("L8, L11 [fixture]: (#664 H-25) AnalyticalRequest.on enforces allowGroupDimensions and allowFilterDimensions alongside allowDimensions", () => {
  const orders = tableRef("w3d", "orders", {
    id: t.UInt32,
    day: t.Date,
    updated_at: t.DateTime64(3, "UTC"),
    region: t.String,
    amount: t.Float64,
  }).withRoles({ eventTime: "day" });

  const model = createModel(
    { w3d: { orders } },
    { w3d: { orders: { measures: (r) => ({ rev: r.amount.sum(), n: count() }) } } },
  );

  // 1. Split allow-list: day permitted only for grouping, updated_at permitted only for filtering.
  const splitPolicy: RequestPolicy = {
    allowGroupDimensions: ["day", "region"],
    allowFilterDimensions: ["updated_at", "region"],
  };
  // Grouping on allowed group time col `day` succeeds; grouping on filter-only `updated_at` fails E-IR.
  assert.doesNotThrow(() =>
    validateRequest(model, { from: "w3d.orders", on: "day", every: "1d", measures: ["rev"] }, splitPolicy),
  );
  assert.equal(
    codeOf(() => validateRequest(model, { from: "w3d.orders", on: "updated_at", every: "1d", measures: ["rev"] }, splitPolicy)),
    "E-IR",
  );
  const safeGroupFail = safeValidateRequest(
    model,
    { from: "w3d.orders", on: "updated_at", every: "1d", measures: ["rev"] },
    splitPolicy,
  );
  assert.equal(safeGroupFail.ok, false);
  if (!safeGroupFail.ok) {
    assert.ok(safeGroupFail.errors.some((e) => e.path === "on" && e.code === "E-IR"));
  }

  // Filtering via timeRange or last on allowed filter time col `updated_at` succeeds; on group-only `day` fails E-IR.
  assert.doesNotThrow(() =>
    validateRequest(
      model,
      { from: "w3d.orders", on: "updated_at", timeRange: { from: "2026-01-01T00:00:00Z", to: "2026-01-02T00:00:00Z" }, measures: ["rev"] },
      splitPolicy,
    ),
  );
  assert.doesNotThrow(() =>
    validateRequest(model, { from: "w3d.orders", on: "updated_at", last: "7d", measures: ["rev"] }, splitPolicy),
  );
  assert.equal(
    codeOf(() =>
      validateRequest(
        model,
        { from: "w3d.orders", on: "day", timeRange: { from: "2026-01-01", to: "2026-01-02" }, measures: ["rev"] },
        splitPolicy,
      ),
    ),
    "E-IR",
  );
  assert.equal(
    codeOf(() => validateRequest(model, { from: "w3d.orders", on: "day", last: "7d", measures: ["rev"] }, splitPolicy)),
    "E-IR",
  );
  // compare uses `on` for both grouping (every) and prior-period filtering: requires BOTH allowGroupDimensions AND allowFilterDimensions.
  assert.equal(
    codeOf(() =>
      validateRequest(
        model,
        { from: "w3d.orders", on: "day", every: "1d", compare: { shift: "7d" }, measures: ["rev"] },
        splitPolicy,
      ),
    ),
    "E-IR",
  );
  assert.doesNotThrow(() =>
    validateRequest(
      model,
      { from: "w3d.orders", on: "day", every: "1d", compare: { shift: "7d" }, measures: ["rev"] },
      { allowGroupDimensions: ["day"], allowFilterDimensions: ["day"] },
    ),
  );

  // 2. ANDed with allowDimensions: even if in allowGroupDimensions/allowFilterDimensions, missing from allowDimensions fails E-IR.
  assert.equal(
    codeOf(() =>
      validateRequest(
        model,
        { from: "w3d.orders", on: "updated_at", last: "7d", measures: ["rev"] },
        { allowDimensions: ["day"], allowFilterDimensions: ["updated_at"] },
      ),
    ),
    "E-IR",
  );
});

test("L8, L11, L12, S8 [fixture]: (#664 H-26) validateRequest() and safeValidateRequest() reject every invalid request upfront with full fromRequest() parity", () => {
  const customers = tableRef("w3d", "customers", {
    cust_id: t.UInt32,
    created_at: t.DateTime64(0, "UTC"),
    tier: t.String,
  });
  const facts = tableRef("w3d", "facts", {
    acct_id: t.UInt32,
    cust_id: t.UInt32,
    day: t.Date,
    naive_ts: t.DateTime(),
    region: t.String,
    currency: t.String,
    tags: t.Array(t.String),
    amount: t.Float64,
    cost: t.Float64,
    unit_price: t.Float64,
    balance: t.Float64,
    rate: t.Float64,
    rev: t.String,
  }).withRoles({
    eventTime: "day",
    measures: [
      ["amount", { kind: "additive", currencyColumn: "currency" }],
      ["cost", { kind: "additive" }],
      ["unit_price", { kind: "nonAdditive", reason: "price per unit" }],
      ["balance", { kind: "snapshot", entityKey: ["acct_id"] }],
      ["rate", { kind: "ratio", numerator: "amount", denominator: "cost" }],
    ],
  });
  const plain = tableRef("w3d", "plain", {
    id: t.UInt32,
    label: t.String,
  });

  const model = createModel(
    { w3d: { customers, facts, plain } },
    {
      w3d: {
        customers: { unique: ["cust_id"] },
        facts: {
          unique: [["acct_id", "day"]],
          relations: {
            customer: { to: "customers", on: "cust_id", expect: "m:1" },
          },
          dimensions: {
            day_pass: { expr: "day", description: "Direct day pass-through" },
            day: { expr: "day", description: "Same-name pass-through" },
            order_month: (r) => r.day.dt.floor("1mo"),
          },
          measures: {
            rev: (r) => r.amount.sum(),
            cost_sum: (r) => r.cost.sum(),
            day: () => count(),
            margin: { kind: "derived", expr: (m: any) => m.rev.sub(m.cost_sum) },
            n: () => count(),
          },
        },
        plain: {
          measures: { n: () => count() },
        },
      },
    },
  );

  const expectRejected = (label: string, req: Record<string, unknown>, expectedCode: string, policy?: RequestPolicy): void => {
    const safe = safeValidateRequest(model, req, policy);
    assert.equal(safe.ok, false, `${label}: safeValidateRequest must fail`);
    if (!safe.ok) {
      assert.ok(
        safe.errors.some((e) => e.code === expectedCode),
        `${label}: expected ${expectedCode} in safeValidateRequest, got ${JSON.stringify(safe.errors)}`,
      );
    }
    assert.equal(codeOf(() => validateRequest(model, req, policy)), expectedCode, `${label}: validateRequest code`);
    assert.equal(codeOf(() => fromRequest(model, req, policy)), expectedCode, `${label}: fromRequest code`);
  };

  // 1. Dotted and derived `on` rejected upfront; pass-through same-name column allowed.
  expectRejected("dotted on", { from: "w3d.facts", on: "customer.created_at", every: "1d", measures: ["n"] }, "E-TYPE");
  expectRejected("derived on", { from: "w3d.facts", on: "order_month", every: "1d", measures: ["n"] }, "E-TYPE");
  expectRejected("alias dimension on", { from: "w3d.facts", on: "day_pass", every: "1d", measures: ["n"] }, "E-TYPE");
  assert.doesNotThrow(() => fromRequest(model, { from: "w3d.facts", on: "day", every: "1d", measures: ["n"] }).sql());

  // 2. Missing time column for every / last, unzoned >=1d resample without tz, and invalid tz.
  expectRejected("every without eventTime", { from: "w3d.plain", every: "1d", measures: ["n"] }, "E-ROLE");
  expectRejected("last without eventTime", { from: "w3d.plain", last: "7d", measures: ["n"] }, "E-ROLE");
  expectRejected("unzoned DateTime every 1d without tz", { from: "w3d.facts", on: "naive_ts", every: "1d", measures: ["n"] }, "E-TYPE");
  expectRejected("invalid tz on every", { from: "w3d.facts", every: "1d", tz: "Bad Zone!;", measures: ["n"] }, "E-TYPE");
  assert.doesNotThrow(() => fromRequest(model, { from: "w3d.facts", on: "naive_ts", every: "1d", tz: "UTC", measures: ["n"] }).sql());

  // 3. Invalid rollup measure roles (no roles, unroled column, nonAdditive, ungrouped snapshot, missing companion).
  expectRejected("rollup: true with no measure roles", { from: "w3d.plain", rollup: true }, "E-ROLE");
  expectRejected("rollup explicit unroled column", { from: "w3d.facts", rollup: ["region"] }, "E-ROLE");
  expectRejected("rollup explicit nonAdditive", { from: "w3d.facts", rollup: ["unit_price"] }, "E-ROLE");
  expectRejected("rollup: true including nonAdditive", { from: "w3d.facts", by: ["currency", "acct_id"], rollup: true }, "E-ROLE");
  expectRejected("rollup snapshot without entityKey or pinned eventTime", { from: "w3d.facts", by: ["region"], rollup: ["balance"] }, "E-ROLE");
  expectRejected(
    "rollup snapshot with every even when eventTime pinned",
    { from: "w3d.facts", every: "1d", where: [{ col: "day", op: "eq", value: "2026-01-01" }], rollup: ["balance"] },
    "E-ROLE",
  );
  expectRejected("rollup additive missing companion currencyColumn", { from: "w3d.facts", by: ["region"], rollup: ["amount"] }, "E-ROLE");

  // Valid rollups accepted by BOTH validateRequest() and fromRequest()!
  for (const validReq of [
    { from: "w3d.facts", by: ["acct_id"], rollup: ["balance"] },
    { from: "w3d.facts", by: ["day"], rollup: ["balance"] },
    { from: "w3d.facts", where: [{ col: "day", op: "eq", value: "2026-01-01" }], rollup: ["balance"] },
    { from: "w3d.facts", by: ["currency"], rollup: ["amount"] },
    { from: "w3d.facts", where: { currency: "USD" }, rollup: ["amount"] },
    { from: "w3d.facts", by: ["currency", "acct_id", "unit_price"], rollup: true },
  ]) {
    assert.doesNotThrow(() => validateRequest(model, validReq));
    assert.doesNotThrow(() => fromRequest(model, validReq).sql());
  }
  // Companion pinned via server RLS requiredFilters also passes both!
  const rlsCurrencyPolicy: RequestPolicy = { requiredFilters: [{ col: "currency", op: "eq", value: "USD" }] };
  assert.doesNotThrow(() => validateRequest(model, { from: "w3d.facts", by: ["region"], rollup: ["amount"] }, rlsCurrencyPolicy));
  assert.doesNotThrow(() => fromRequest(model, { from: "w3d.facts", by: ["region"], rollup: ["amount"] }, rlsCurrencyPolicy).sql());

  // 4. Duplicate and colliding output names across by, every, measures, and rollup.
  expectRejected("duplicate by", { from: "w3d.facts", by: ["region", "region"], measures: ["n"] }, "E-DUPCOL");
  expectRejected("duplicate measures", { from: "w3d.facts", measures: ["n", "n"] }, "E-DUPCOL");
  expectRejected("duplicate rollup", { from: "w3d.facts", rollup: ["cost", "cost"] }, "E-DUPCOL");
  expectRejected("by collides with every bucket", { from: "w3d.facts", by: ["day"], every: "1d", measures: ["n"] }, "E-DUPCOL");
  expectRejected("measure collides with by", { from: "w3d.facts", by: ["rev"], measures: ["rev"] }, "E-DUPCOL");
  expectRejected("measure collides with every bucket", { from: "w3d.facts", every: "1d", measures: ["day"] }, "E-DUPCOL");
  expectRejected("derived measure hidden base collides with by", { from: "w3d.facts", by: ["rev"], measures: ["margin"] }, "E-DUPCOL");
  expectRejected("rollup collides with by", { from: "w3d.facts", by: ["cost"], rollup: ["cost"] }, "E-DUPCOL");

  // 5. totals: true with non-scalar Array group key rejected upfront (S8).
  expectRejected("totals with Array group key", { from: "w3d.facts", by: ["tags"], measures: ["n"], totals: true }, "E-TYPE");
});

test("L8, L11 [fixture]: (#664 M-16) replayNode() replays composite lit() in arr.contains, arr.indexOf, and map.contains across snapshot round-trip on ClickHouse", () => {
  const dbName = "m664_composite_lit";
  eng.exec(`DROP DATABASE IF EXISTS ${dbName}`);
  eng.exec(`CREATE DATABASE ${dbName}`);
  eng.exec(
    `CREATE TABLE ${dbName}.items (
      id UInt32,
      nested Array(Array(Int32)),
      pairs Array(Tuple(String, Int32)),
      maps Array(Map(String, Int32)),
      pair_map Map(Tuple(String, Int32), Int32)
    ) ENGINE = Memory`,
  );
  eng.exec(
    `INSERT INTO ${dbName}.items VALUES
      (1, [[1, 2], [3, 4]], [('a', 1), ('b', 2)], [map('k', 10)], map(('a', 1), 100)),
      (2, [[5, 6]], [('c', 3)], [map('z', 99)], map(('c', 3), 200))`,
  );

  try {
    const itemsRef = tableRef(dbName, "items", {
      id: t.UInt32,
      nested: t.Array(t.Array(t.Int32)),
      pairs: t.Array(t.Tuple(t.String, t.Int32)),
      maps: t.Array(t.Map(t.String, t.Int32)),
      pair_map: t.Map(t.Tuple(t.String, t.Int32), t.Int32),
    });

    const liveModel = createModel(
      { [dbName]: { items: itemsRef } },
      {
        [dbName]: {
          items: {
            dimensions: (r) => ({
              has_arr: r.nested.arr.contains(lit([1, 2], t.Array(t.Int32))),
              arr_idx: r.nested.arr.indexOf(lit([3, 4], t.Array(t.Int32))),
              has_tuple: r.pairs.arr.contains(lit(["b", 2], t.Tuple(t.String, t.Int32))),
              tuple_idx: r.pairs.arr.indexOf(lit(["b", 2], t.Tuple(t.String, t.Int32))),
              has_map_el: r.maps.arr.contains(lit({ k: 10 }, t.Map(t.String, t.Int32))),
              has_tuple_key: r.pair_map.map.contains(lit(["a", 1], t.Tuple(t.String, t.Int32))),
              tuple_val: r.pair_map.map.at(lit(["a", 1], t.Tuple(t.String, t.Int32))),
            }),
            measures: (r) => ({
              matched_arr: count().where(r.nested.arr.contains(lit([1, 2], t.Array(t.Int32)))),
              matched_map_key: count().where(r.pair_map.map.contains(lit(["a", 1], t.Tuple(t.String, t.Int32)))),
            }),
          },
        },
      },
    );

    // Round-trip through toOverlay() -> snapshotOf() -> catalog() -> createModel() so replayNode() executes on JSON IR!
    const snap: CatalogSnapshot = snapshotOf({
      serverVersion: "26.8.1.1",
      pulledAt: "2026-01-15T00:00:00Z",
      tables: [
        { database: dbName, name: "items", engine: "Memory", sorting_key: "", primary_key: "", partition_key: "", sampling_key: "", definition: "" },
      ],
      columns: [
        { database: dbName, table: "items", name: "id", ordinal: "1", type: "UInt32", comment: "", default_kind: "", sorting: "0", primary: "0", partition: "0", sampling: "0", compressed: "0" },
        { database: dbName, table: "items", name: "nested", ordinal: "2", type: "Array(Array(Int32))", comment: "", default_kind: "", sorting: "0", primary: "0", partition: "0", sampling: "0", compressed: "0" },
        { database: dbName, table: "items", name: "pairs", ordinal: "3", type: "Array(Tuple(String, Int32))", comment: "", default_kind: "", sorting: "0", primary: "0", partition: "0", sampling: "0", compressed: "0" },
        { database: dbName, table: "items", name: "maps", ordinal: "4", type: "Array(Map(String, Int32))", comment: "", default_kind: "", sorting: "0", primary: "0", partition: "0", sampling: "0", compressed: "0" },
        { database: dbName, table: "items", name: "pair_map", ordinal: "5", type: "Map(Tuple(String, Int32), Int32)", comment: "", default_kind: "", sorting: "0", primary: "0", partition: "0", sampling: "0", compressed: "0" },
      ],
      semantics: liveModel.toOverlay(),
    });
    const replayedModel = createModel(catalog(JSON.parse(JSON.stringify(snap)) as CatalogSnapshot));

    const liveSel = liveModel.db[dbName]!["items"]!.select("id", "has_arr", "arr_idx", "has_tuple", "tuple_idx", "has_map_el", "has_tuple_key", "tuple_val").sortBy("id");
    const repSel = replayedModel.db[dbName]!["items"]!.select("id", "has_arr", "arr_idx", "has_tuple", "tuple_idx", "has_map_el", "has_tuple_key", "tuple_val").sortBy("id");
    assert.equal(planHash(repSel.toIR()), planHash(liveSel.toIR()));
    assert.deepEqual(eng.run(repSel), [
      { id: "1", has_arr: "true", arr_idx: "2", has_tuple: "true", tuple_idx: "2", has_map_el: "true", has_tuple_key: "true", tuple_val: "100" },
      { id: "2", has_arr: "false", arr_idx: "0", has_tuple: "false", tuple_idx: "0", has_map_el: "false", has_tuple_key: "false", tuple_val: null },
    ]);

    const repAgg = fromRequest(replayedModel, {
      from: `${dbName}.items`,
      measures: ["matched_arr", "matched_map_key"],
    });
    assert.deepEqual(eng.run(repAgg), [{ matched_arr: "1", matched_map_key: "1" }]);
  } finally {
    eng.exec(`DROP DATABASE IF EXISTS ${dbName}`);
  }
});

test("L11, L12 [fixture]: (#664 M-17) layered createModel(baseModel, overlay).toOverlay() preserves and merges baseModel roles", () => {
  const orders = tableRef("lay", "orders", {
    id: t.UInt32,
    ts: t.DateTime64(3, "UTC"),
    ts2: t.DateTime64(3, "UTC"),
    seq: t.UInt64,
    region: t.String,
    amount: t.Float64,
    qty: t.UInt32,
  });

  const baseModel = createModel(
    { lay: { orders } },
    {
      lay: {
        orders: {
          roles: {
            eventTime: "ts",
            tieBreakSeq: "seq",
            entityKeys: ["id"],
            measures: [["amount", { kind: "additive" }]],
            dimensions: [["region", { enabled: true }]],
            assumptions: ["base claim"],
          },
          measures: (r) => ({ rev: r.amount.sum() }),
        },
      },
    },
  );

  // Layer 2 adds qty measure role, appendOnly, and a second assumption without repeating base roles: toOverlay() MUST keep base roles!
  const layer2 = createModel(baseModel, {
    lay: {
      orders: {
        roles: {
          appendOnly: true,
          measures: [["qty", { kind: "additive" }]],
          assumptions: ["layer2 claim"],
        },
      },
    },
  });
  const ov2 = layer2.toOverlay();
  const o2 = ov2.find((tb) => tb.table === "orders")!;
  assert.equal(o2.roles?.eventTime, "ts");
  assert.equal(o2.roles?.tieBreakSeq, "seq");
  assert.deepEqual(o2.roles?.entityKeys, ["id"]);
  assert.equal(o2.roles?.appendOnly, true);
  assert.deepEqual(o2.roles?.measures, [
    ["amount", { kind: "additive" }],
    ["qty", { kind: "additive" }],
  ]);
  assert.deepEqual(o2.roles?.dimensions, [["region", { enabled: true }]]);
  assert.deepEqual(o2.roles?.assumptions, ["base claim", "layer2 claim"]);

  // Round-trip layer2.toOverlay() through snapshotOf -> catalog -> createModel preserves identical Frame roles!
  const snap2: CatalogSnapshot = snapshotOf({
    serverVersion: "26.8.1.1",
    pulledAt: "2026-01-15T00:00:00Z",
    tables: [
      { database: "lay", name: "orders", engine: "Memory", sorting_key: "", primary_key: "", partition_key: "", sampling_key: "", definition: "" },
    ],
    columns: [
      { database: "lay", table: "orders", name: "id", ordinal: "1", type: "UInt32", comment: "", default_kind: "", sorting: "0", primary: "0", partition: "0", sampling: "0", compressed: "0" },
      { database: "lay", table: "orders", name: "ts", ordinal: "2", type: "DateTime64(3, 'UTC')", comment: "", default_kind: "", sorting: "0", primary: "0", partition: "0", sampling: "0", compressed: "0" },
      { database: "lay", table: "orders", name: "ts2", ordinal: "3", type: "DateTime64(3, 'UTC')", comment: "", default_kind: "", sorting: "0", primary: "0", partition: "0", sampling: "0", compressed: "0" },
      { database: "lay", table: "orders", name: "seq", ordinal: "4", type: "UInt64", comment: "", default_kind: "", sorting: "0", primary: "0", partition: "0", sampling: "0", compressed: "0" },
      { database: "lay", table: "orders", name: "region", ordinal: "5", type: "String", comment: "", default_kind: "", sorting: "0", primary: "0", partition: "0", sampling: "0", compressed: "0" },
      { database: "lay", table: "orders", name: "amount", ordinal: "6", type: "Float64", comment: "", default_kind: "", sorting: "0", primary: "0", partition: "0", sampling: "0", compressed: "0" },
      { database: "lay", table: "orders", name: "qty", ordinal: "7", type: "UInt32", comment: "", default_kind: "", sorting: "0", primary: "0", partition: "0", sampling: "0", compressed: "0" },
    ],
    semantics: ov2,
  });
  const restored2 = createModel(catalog(JSON.parse(JSON.stringify(snap2)) as CatalogSnapshot));
  assert.deepEqual(restored2.db["lay"]!["orders"]!.frame.roles().roles, layer2.db.lay.orders.frame.roles().roles);

  // Layer 3 replacing eventTime drops stale timed tieBreakSeq in merged overlay (matching roles.ts declare semantics).
  const layer3 = createModel(layer2, {
    lay: {
      orders: {
        roles: {
          eventTime: "ts2",
          measures: [["amount", { kind: "nonAdditive", reason: "overridden" }]],
        },
      },
    },
  });
  const o3 = layer3.toOverlay().find((tb) => tb.table === "orders")!;
  assert.equal(o3.roles?.eventTime, "ts2");
  assert.equal(o3.roles?.tieBreakSeq, undefined);
  assert.deepEqual(o3.roles?.entityKeys, ["id"]);
  assert.equal(o3.roles?.appendOnly, true);
  assert.deepEqual(o3.roles?.measures, [
    ["amount", { kind: "nonAdditive", reason: "overridden" }],
    ["qty", { kind: "additive" }],
  ]);
  assert.deepEqual(o3.roles?.assumptions, ["base claim", "layer2 claim"]);
});

test("L8, L11 [fixture]: (#664 L-06) validateRequest() rejects nonexistent relation keys and missing recordedAt columns in recordedAt map", () => {
  const fx = tableRef("l06", "fx", {
    ccy: t.String,
    ts: t.DateTime64(0, "UTC"),
    recorded_at: t.DateTime64(0, "UTC"),
    rate: t.Float64,
  });
  const quotesNoRec = tableRef("l06", "quotes_no_rec", {
    sym: t.String,
    ts: t.DateTime64(0, "UTC"),
    bid: t.Float64,
  });
  const accounts = tableRef("l06", "accounts", {
    acct_id: t.UInt32,
    ccy: t.String,
    ts: t.DateTime64(0, "UTC"),
  });
  const trades = tableRef("l06", "trades", {
    id: t.UInt32,
    acct_id: t.UInt32,
    sym: t.String,
    ts: t.DateTime64(0, "UTC"),
    qty: t.Float64,
  });

  const model = createModel(
    { l06: { fx, quotes_no_rec: quotesNoRec, accounts, trades } },
    {
      l06: {
        accounts: {
          unique: ["acct_id"],
          relations: {
            fx: {
              kind: "asof",
              to: "fx",
              on: ["ccy"],
              time: ["ts", "ts"],
              recordedAt: { right: "recorded_at" },
            },
          },
        },
        trades: {
          relations: {
            acct: { to: "accounts", on: "acct_id", expect: "m:1" },
            quote: { kind: "asof", to: "quotes_no_rec", on: ["sym"], time: ["ts", "ts"] },
          },
          measures: (r) => ({ total_qty: r.qty.sum() }),
        },
      },
    },
  );

  // Nonexistent relation key fails E-NAME (with near-match suggestion!) in both validateRequest and safeValidateRequest.
  assert.equal(
    codeOf(() => validateRequest(model, { from: "l06.trades", measures: ["total_qty"], recordedAt: { qoute: "2026-01-10T10:00:00Z" } })),
    "E-NAME",
  );
  const safeBad = safeValidateRequest(model, {
    from: "l06.trades",
    measures: ["total_qty"],
    recordedAt: { ghost: "2026-01-10T10:00:00Z", "acct.missing": "2026-01-10T10:00:00Z", ".acct": "2026-01-10T10:00:00Z" },
  });
  assert.equal(safeBad.ok, false);
  if (!safeBad.ok) {
    assert.equal(safeBad.errors.length, 3);
    assert.ok(safeBad.errors.every((e) => e.code === "E-NAME"));
  }

  // Valid 1-hop and multi-hop relation keys pass, and enforce maxHops & cumulative allowRelations.
  assert.doesNotThrow(() =>
    validateRequest(model, { from: "l06.trades", measures: ["total_qty"], recordedAt: { "acct.fx": "2026-01-10T10:00:00Z" } }),
  );
  assert.equal(
    codeOf(() =>
      validateRequest(
        model,
        { from: "l06.trades", measures: ["total_qty"], recordedAt: { "acct.fx": "2026-01-10T10:00:00Z" } },
        { maxHops: 1 },
      ),
    ),
    "E-BUDGET",
  );
  assert.equal(
    codeOf(() =>
      validateRequest(
        model,
        { from: "l06.trades", measures: ["total_qty"], recordedAt: { "acct.fx": "2026-01-10T10:00:00Z" } },
        { allowRelations: ["acct"] },
      ),
    ),
    "E-IR",
  );

  // Referenced as-of relation without a recordedAt column fails E-ROLE upfront (parity with fromRequest).
  assert.equal(
    codeOf(() =>
      validateRequest(model, {
        from: "l06.trades",
        select: ["id", "quote.bid"],
        recordedAt: { quote: "2026-01-10T10:00:00Z" },
      }),
    ),
    "E-ROLE",
  );
});

test("L12, S13 [fixture]: rollup() excludes ratio numerator/denominator from A-ROLLUP-DROPPED and summarize({ every, by: ['rel.col'], totals: true }) avoids false A-CTE-RESCAN (#663, M-20)", () => {
  // 1. M-20 (#1): ratio numerator & denominator are consumed by rollup() and must not fire A-ROLLUP-DROPPED.
  const ads = tableRef("m663", "ads", {
    region: t.String,
    clicks: t.UInt64,
    impressions: t.UInt64,
    ctr: t.Float64,
  }).withRoles({
    measures: [["ctr", { kind: "ratio", numerator: "clicks", denominator: "impressions" }]],
  });
  const rolledRatio = rollup(ads, { by: ["region"] });
  assert.deepEqual(
    rolledRatio.advise().filter((a) => a.code === "A-ROLLUP-DROPPED"),
    [],
    "ratio numerator/denominator consumed by rollup() must not emit A-ROLLUP-DROPPED",
  );

  // An unrelated unroled numeric column alongside the ratio still triggers A-ROLLUP-DROPPED naming ONLY that column.
  const adsWithExtra = tableRef("m663", "ads_extra", {
    region: t.String,
    clicks: t.UInt64,
    impressions: t.UInt64,
    ctr: t.Float64,
    untracked_score: t.Float64,
  }).withRoles({
    measures: [["ctr", { kind: "ratio", numerator: "clicks", denominator: "impressions" }]],
  });
  const droppedExtra = rollup(adsWithExtra, { by: ["region"] })
    .advise()
    .filter((a) => a.code === "A-ROLLUP-DROPPED");
  assert.equal(droppedExtra.length, 1);
  assert.match(droppedExtra[0]!.message, /"untracked_score"/);
  assert.doesNotMatch(droppedExtra[0]!.message, /"clicks"/);
  assert.doesNotMatch(droppedExtra[0]!.message, /"impressions"/);

  // 2. M-20 (#2): summarize({ every, by: ["rel.col"], totals: true }) must not emit false A-CTE-RESCAN.
  const orders = tableRef("m663", "orders", {
    acct_id: t.UInt32,
    ts: t.DateTime("UTC"),
    amount: t.Float64,
    code: t.String,
  }).withRoles({ eventTime: "ts" });
  const accounts = tableRef("m663", "accounts", {
    acct_id: t.UInt32,
    region: t.String,
  }).withRoles({ entityKeys: ["acct_id"], uniqueKeys: true });

  const mdl = createModel(
    { m663: { orders, accounts } },
    {
      m663: {
        orders: {
          measures: { rev: (r) => r.amount.sum() },
          dimensions: { region_dim: (r: any) => r["accounts.region"], code_upper: (r) => r.code.str.upper() },
          relations: { accounts: { to: "m663.accounts", on: "acct_id", expect: "m:1" } },
        },
      },
    },
  );

  for (const [label, frame] of [
    ["every + by: ['accounts.region'] + totals", mdl.db.m663.orders.summarize({ every: "1d", by: ["accounts.region"], measures: ["rev"], totals: true })],
    ["every + by: ['region_dim'] + totals", mdl.db.m663.orders.summarize({ every: "1d", by: ["region_dim"], measures: ["rev"], totals: true })],
    ["every + by: ['code_upper'] + totals", mdl.db.m663.orders.summarize({ every: "1d", by: ["code_upper"], measures: ["rev"], totals: true })],
    ["every + computed inline by + totals", mdl.db.m663.orders.summarize({ every: "1d", by: [{ c: expr`str.upper(code)` }], measures: ["rev"], totals: true })],
  ] as const) {
    assert.deepEqual(
      frame.advise().filter((a) => a.code === "A-CTE-RESCAN"),
      [],
      `${label} must not emit false A-CTE-RESCAN`,
    );
  }

  // Negative control: genuine self-join before summarize({ every, totals: true }) still emits A-CTE-RESCAN.
  const selfJoined = orders.join(orders.select("acct_id", "amount"), { on: "acct_id", suffix: "_r" });
  const selfSummary = summarize(selfJoined, {
    every: "1d",
    on: "ts",
    by: [{ k: expr`str.upper(code)` }],
    measures: { rev: expr`sum(amount)` },
    totals: true,
  });
  assert.ok(
    selfSummary.advise().some((a) => a.code === "A-CTE-RESCAN"),
    "genuine self-join under summarize({ every, totals: true }) must still emit A-CTE-RESCAN",
  );
});

test("§4.3, §8.1, L12 [fixture]: (#661) inferDerivedRole recognizes divOrNull/divOrZero ratios (L-05) and summarize({ totals: true }) drops additive roles & enforces pinned companions (H-22)", () => {
  const sales = tableRef("m661", "sales", {
    region: t.String,
    ccy: t.String,
    revenue: t.Float64,
    profit: t.Float64,
    dec_rev: t.Decimal(18, 2),
    dec_profit: t.Decimal(18, 2),
  }).withRoles({
    measures: [
      ["revenue", { kind: "additive" }],
      ["profit", { kind: "additive" }],
    ],
  });

  const model = createModel(
    { m661: { sales } },
    {
      m661: {
        sales: {
          measures: {
            rev: { expr: sales.c.revenue.sum(), role: { kind: "additive" } },
            gp: { expr: sales.c.profit.sum(), role: { kind: "additive" } },
            dec_rev_sum: { expr: sales.c.dec_rev.sum(), role: { kind: "additive" } },
            dec_gp_sum: { expr: sales.c.dec_profit.sum(), role: { kind: "additive" } },
            ccy_rev: { expr: sales.c.revenue.sum(), role: { kind: "additive", currencyColumn: "ccy" } },
            margin_null: { kind: "derived", expr: (m) => m.gp.divOrNull(m.rev) },
            margin_zero: { kind: "derived", expr: (m) => m.gp.divOrZero(m.rev) },
            margin_null_pct: { kind: "derived", expr: (m) => m.gp.divOrNull(m.rev).mul(100) },
            margin_zero_pct: { kind: "derived", expr: (m) => m.gp.divOrZero(m.rev).mul(100) },
            margin_scaled_num: { kind: "derived", expr: (m) => m.gp.mul(100).divOrZero(m.rev) },
            margin_formula_null: { kind: "derived", expr: expr`divOrNull(gp, rev)` },
            margin_formula_zero_pct: { kind: "derived", expr: expr`divOrZero(gp, rev) * 100` },
            dec_margin_null: { kind: "derived", expr: (m) => m.dec_gp_sum.divOrNull(m.dec_rev_sum) },
            dec_margin_zero: { kind: "derived", expr: (m) => m.dec_gp_sum.divOrZero(m.dec_rev_sum) },
            margin_fill_one: { kind: "derived", expr: (m) => m.gp.divOrNull(m.rev).fillNull(1) },
            margin_plus_one: { kind: "derived", expr: (m) => m.gp.divOrZero(m.rev).add(1) },
          },
        },
      },
    },
  );

  // 1. L-05: divOrNull() and divOrZero() derived measures infer `ratio` roles when numerator & denominator are present.
  const salesSem = model.db.m661!.sales!;
  const summarized = salesSem.summarize({
    by: ["region"],
    measures: [
      "rev",
      "gp",
      "dec_rev_sum",
      "dec_gp_sum",
      "margin_null",
      "margin_zero",
      "margin_null_pct",
      "margin_zero_pct",
      "margin_scaled_num",
      "margin_formula_null",
      "margin_formula_zero_pct",
      "dec_margin_null",
      "dec_margin_zero",
      "margin_fill_one",
      "margin_plus_one",
    ],
  });
  const roleMap = new Map(summarized.roles().roles.measures ?? []);
  assert.deepEqual(roleMap.get("margin_null"), { kind: "ratio", numerator: "gp", denominator: "rev" });
  assert.deepEqual(roleMap.get("margin_zero"), { kind: "ratio", numerator: "gp", denominator: "rev" });
  assert.deepEqual(roleMap.get("margin_null_pct"), { kind: "ratio", numerator: "gp", denominator: "rev", scale: 100 });
  assert.deepEqual(roleMap.get("margin_zero_pct"), { kind: "ratio", numerator: "gp", denominator: "rev", scale: 100 });
  assert.deepEqual(roleMap.get("margin_scaled_num"), { kind: "ratio", numerator: "gp", denominator: "rev", scale: 100 });
  assert.deepEqual(roleMap.get("margin_formula_null"), { kind: "ratio", numerator: "gp", denominator: "rev" });
  assert.deepEqual(roleMap.get("margin_formula_zero_pct"), { kind: "ratio", numerator: "gp", denominator: "rev", scale: 100 });
  assert.deepEqual(roleMap.get("dec_margin_null"), { kind: "ratio", numerator: "dec_gp_sum", denominator: "dec_rev_sum" });
  assert.deepEqual(roleMap.get("dec_margin_zero"), { kind: "ratio", numerator: "dec_gp_sum", denominator: "dec_rev_sum" });
  // Non-zero fallback or offset expressions stay nonAdditive.
  assert.deepEqual(roleMap.get("margin_fill_one"), { kind: "nonAdditive", reason: "derived measure" });
  assert.deepEqual(roleMap.get("margin_plus_one"), { kind: "nonAdditive", reason: "derived measure" });

  // Downstream rollup() recomputes divOrNull/divOrZero ratios cleanly instead of throwing E-ROLE!
  assert.doesNotThrow(() =>
    summarized.pipe(rollup({ columns: ["rev", "gp", "margin_null", "margin_zero", "margin_zero_pct"] })).sql(),
  );

  // Without numerator/denominator in output columns, divOrNull/divOrZero safely degrades to nonAdditive.
  const withoutComponents = salesSem.summarize({ by: ["region"], measures: ["margin_null", "margin_zero"] });
  const degradedMap = new Map(withoutComponents.roles().roles.measures ?? []);
  assert.deepEqual(degradedMap.get("margin_null"), { kind: "nonAdditive", reason: "derived measure" });
  assert.deepEqual(degradedMap.get("margin_zero"), { kind: "nonAdditive", reason: "derived measure" });
  assert.equal(codeOf(() => withoutComponents.pipe(rollup({ columns: ["margin_zero"] }))), "E-ROLE");

  // 2. H-22: summarize({ totals: true }) drops additive roles (with RoleDrop) so downstream rollup() cannot double-count.
  const withTot = salesSem.summarize({ by: ["region"], measures: ["rev", "gp"], totals: true });
  assert.equal(withTot.roles().roles.measures, undefined, "summarize({ totals: true }) must drop additive measure roles");
  assert.ok(withTot.roles().dropped.some((d) => d.role === "measures" && d.column === "rev"));
  assert.ok(withTot.roles().dropped.some((d) => d.role === "measures" && d.column === "gp"));
  assert.equal(codeOf(() => withTot.pipe(rollup())), "E-ROLE", "rollup() over summarize({ totals: true }) must refuse to double-count");
  // Serialized IR round-trip matches builder roles identically (L11/L15).
  const snap = snapshotOf({
    serverVersion: "26.8.0",
    pulledAt: "2026-12-27T00:00:00Z",
    tables: [{ database: "m661", name: "sales", engine: "Memory", comment: "" }],
    columns: [
      { database: "m661", table: "sales", name: "region", type: "String", comment: "", position: "1" },
      { database: "m661", table: "sales", name: "ccy", type: "String", comment: "", position: "2" },
      { database: "m661", table: "sales", name: "revenue", type: "Float64", comment: "", position: "3" },
      { database: "m661", table: "sales", name: "profit", type: "Float64", comment: "", position: "4" },
      { database: "m661", table: "sales", name: "dec_rev", type: "Decimal(18, 2)", comment: "", position: "5" },
      { database: "m661", table: "sales", name: "dec_profit", type: "Decimal(18, 2)", comment: "", position: "6" },
    ],
  });
  const reloaded = (catalog(snap) as any).frame(loadPlan(canonicalize(withTot.toIR()), { mode: "safe" }));
  assert.deepEqual(reloaded.roles(), withTot.roles());

  // 3. H-22: companion-guarded model measure under totals: true requires upstream pinning (not merely grouping by companion).
  assert.equal(
    codeOf(() => salesSem.summarize({ by: ["region", "ccy"], measures: ["ccy_rev"], totals: true })),
    "E-ROLE",
  );
  const pinnedTot = salesSem.summarize({ where: { ccy: "USD" }, by: ["region"], measures: ["ccy_rev"], totals: true });
  assert.equal(pinnedTot.roles().roles.measures, undefined);
});

// ---- Issue #674 (decision 0226): clean safeValidateRequest, RoleDrop diagnostics, SemanticTable.select options, ModelDescription dtype/roles ----

test("L8, L11 [fixture]: safeValidateRequest(), validateRequest(), and fromRequest() emit crisp messages without E-IR snapshot boilerplate or duplicated suggestions (#674, decision 0226)", () => {
  const orders = tableRef("m674", "orders", {
    id: t.UInt32,
    region: t.String,
    ts: t.DateTime("UTC"),
    amount: t.Float64,
  }).withRoles({
    eventTime: "ts",
    measures: [["amount", { kind: "additive" }]],
  });
  const m = createModel(
    { m674: { orders } },
    {
      m674: {
        orders: {
          measures: {
            rev: (r) => r.amount.sum(),
            n: () => count(),
          },
        },
      },
    },
  );

  // 1. Unknown top-level field & malformed where/orderBy: no E-IR snapshot boilerplate, no "E-IR: " prefix, no duplicated suggestion.
  const bad = safeValidateRequest(m, {
    from: "m674.orders",
    measures: ["rev"],
    bogusField: 123,
    orderBy: "not-an-array",
  });
  assert.equal(bad.ok, false);
  assert.ok(bad.errors.length >= 2);
  for (const issue of bad.errors) {
    assert.doesNotMatch(issue.message, /^E-[A-Z-]+:/, `issue.message must not repeat code prefix: ${issue.message}`);
    assert.doesNotMatch(issue.message, /Load a supported plan or catalog snapshot/, `issue.message must not include snapshot boilerplate: ${issue.message}`);
    assert.doesNotMatch(issue.suggestion ?? "", /Load a supported plan or catalog snapshot/, `issue.suggestion must not include snapshot boilerplate: ${issue.suggestion}`);
    if (issue.suggestion) {
      assert.equal(issue.message.includes(issue.suggestion), false, `issue.message must not duplicate issue.suggestion: ${JSON.stringify(issue)}`);
    }
  }
  const topErr = bad.errors.find((e) => e.path === "bogusField");
  assert.equal(topErr?.code, "E-IR");
  assert.match(topErr?.suggestion ?? "", /AnalyticalRequest|model\.describe/);

  // validateRequest() & fromRequest() also replace snapshot boilerplate on E-IR.
  let thrown: ChdfError | undefined;
  try {
    validateRequest(m, { from: "m674.orders", measures: ["rev"], bogusField: 1 });
  } catch (e) {
    thrown = e as ChdfError;
  }
  assert.equal(thrown?.code, "E-IR");
  assert.doesNotMatch(thrown!.message, /Load a supported plan or catalog snapshot/);
  assert.doesNotMatch(thrown!.suggestion ?? "", /Load a supported plan or catalog snapshot/);

  // 2. Policy E-BUDGET rejections carry policy-specific suggestions (not sorting-key scan advice).
  const policy: RequestPolicy = {
    maxGroupBy: 1,
    maxWhereClauses: 1,
    requireTimeRange: true,
    maxWindow: "7d",
    maxLimit: 10,
  };
  const polRes = m.safeValidateRequest(
    {
      from: "m674.orders",
      by: ["region", "id"],
      measures: ["rev"],
      where: [{ col: "region", op: "eq", value: "US" }, { col: "id", op: "gt", value: 0 }],
      limit: 50,
    },
    policy,
  );
  assert.equal(polRes.ok, false);
  const byErr = polRes.errors.find((e) => e.path === "by");
  const whereErr = polRes.errors.find((e) => e.path === "where");
  const trErr = polRes.errors.find((e) => e.path === "timeRange");
  const limErr = polRes.errors.find((e) => e.path === "limit");
  assert.equal(byErr?.code, "E-BUDGET");
  assert.match(byErr?.suggestion ?? "", /maxGroupBy/);
  assert.equal(whereErr?.code, "E-BUDGET");
  assert.match(whereErr?.suggestion ?? "", /maxWhereClauses/);
  assert.equal(trErr?.code, "E-BUDGET");
  assert.match(trErr?.suggestion ?? "", /timeRange|last/);
  assert.equal(limErr?.code, "E-BUDGET");
  assert.match(limErr?.suggestion ?? "", /10/);
  for (const issue of polRes.errors) {
    assert.doesNotMatch(issue.suggestion ?? "", /leading sorting-key/);
    if (issue.suggestion) assert.equal(issue.message.includes(issue.suggestion), false);
  }

  // 3. Upstream RoleDrop cause surfaced in rollup() and summarize() E-ROLE errors.
  const droppedFrame = orders.drop("ts").select("id", "region", "amount").distinct();
  let rollErr: ChdfError | undefined;
  try {
    rollup(droppedFrame);
  } catch (e) {
    rollErr = e as ChdfError;
  }
  assert.equal(rollErr?.code, "E-ROLE");
  assert.match(rollErr!.message, /measure "amount" was dropped at verb \d+:/);

  let sumTimeErr: ChdfError | undefined;
  try {
    summarize(orders.drop("ts"), { every: "1d", measures: { n: count() } });
  } catch (e) {
    sumTimeErr = e as ChdfError;
  }
  assert.equal(sumTimeErr?.code, "E-ROLE");
  assert.match(sumTimeErr!.message, /eventTime "ts" was dropped at verb \d+:/);
});

test("L8, L10, L11, S3 [fixture]: SemanticTable.select() supports { where, recordedAt, orderBy, limit } across all 4 forms and model.describe() exposes dtype, measureRole, table roles, and measure/dimension types on ClickHouse (#674, decision 0226)", () => {
  const dbName = "issue_674_live";
  eng.exec(`DROP DATABASE IF EXISTS ${dbName}`);
  eng.exec(`CREATE DATABASE ${dbName}`);
  eng.exec(`CREATE TABLE ${dbName}.customers (
    cust_id UInt32,
    tier String,
    region String
  ) ENGINE = Memory`);
  eng.exec(`INSERT INTO ${dbName}.customers VALUES (1, 'gold', 'US'), (2, 'silver', 'EU'), (3, 'gold', 'APAC')`);

  eng.exec(`CREATE TABLE ${dbName}.fx_rates (
    ccy String,
    eff_at DateTime('UTC'),
    rec_at DateTime('UTC'),
    rate Float64
  ) ENGINE = Memory`);
  eng.exec(`INSERT INTO ${dbName}.fx_rates VALUES
    ('USD', '2026-01-01 00:00:00', '2026-01-01 00:00:00', 1.0),
    ('EUR', '2026-01-01 00:00:00', '2026-01-01 00:00:00', 1.1),
    ('EUR', '2026-01-01 00:00:00', '2026-01-05 00:00:00', 1.25)`);

  eng.exec(`CREATE TABLE ${dbName}.orders (
    id UInt32,
    cust_id UInt32,
    ccy String,
    ts DateTime('UTC'),
    amount Float64,
    qty UInt32,
    unit_px Float64,
    score Float64,
    note Nullable(String)
  ) ENGINE = Memory`);
  eng.exec(`INSERT INTO ${dbName}.orders VALUES
    (1, 1, 'USD', '2026-01-02 10:00:00', 300, 3, 100, 9.5, 'vip'),
    (2, 2, 'EUR', '2026-01-02 11:00:00', 100, 2, 50,  4.0, NULL),
    (3, 3, 'EUR', '2026-01-02 12:00:00', 200, 4, 50,  8.0, 'rush'),
    (4, 1, 'USD', '2026-01-02 13:00:00', 50,  1, 50,  2.0, NULL)`);

  try {
    const custF = tableRef(dbName, "customers", { cust_id: t.UInt32, tier: t.String, region: t.String });
    const fxF = tableRef(dbName, "fx_rates", { ccy: t.String, eff_at: t.DateTime("UTC"), rec_at: t.DateTime("UTC"), rate: t.Float64 })
      .withRoles({ eventTime: "eff_at", recordedAt: { column: "rec_at" } });
    const ordF = tableRef(dbName, "orders", {
      id: t.UInt32,
      cust_id: t.UInt32,
      ccy: t.String,
      ts: t.DateTime("UTC"),
      amount: t.Float64,
      qty: t.UInt32,
      unit_px: t.Float64,
      score: t.Float64,
      note: t.Nullable(t.String),
    }).withRoles({
      entityKeys: ["id"],
      eventTime: "ts",
      measures: [
        ["amount", { kind: "additive", unit: "usd" }],
        ["qty", { kind: "additive" }],
        ["unit_px", { kind: "ratio", numerator: "amount", denominator: "qty" }],
        ["score", { kind: "nonAdditive", reason: "rank score" }],
      ],
    });

    const m = createModel(
      { [dbName]: { orders: ordF, customers: custF, fx_rates: fxF } },
      {
        [dbName]: {
          customers: { unique: ["cust_id"] },
          orders: {
            unique: ["id"],
            dimensions: {
              tier_label: (r) => r["customer.tier"].fillNull("unknown"),
              is_large: { expr: (r) => r.amount.ge(100), description: "Order >= 100" },
            },
            relations: {
              customer: { to: "customers", on: { cust_id: "cust_id" }, expect: "m:1" },
              fx: { kind: "asof", to: "fx_rates", on: { ccy: "ccy" }, time: ["ts", "eff_at"], tieBreak: ["rec_at"] },
            },
            measures: {
              total_amount: (r) => r.amount.sum(),
              total_qty: (r) => r.qty.sum(),
              avg_px: { kind: "derived", expr: (ms) => ms.total_amount.divOrNull(ms.total_qty.cast(t.Float64)) },
            },
          },
        },
      },
    );

    const sOrders = m.db[dbName].orders;

    // 1. Array form + { where (eqMap on dotted path), orderBy, limit }
    const arrRows = eng.run(
      sOrders.select(["id", "customer.tier", "amount"], {
        where: { "customer.tier": "gold" },
        orderBy: [{ by: "amount", dir: "desc" }],
        limit: 2,
      }),
    );
    assert.deepEqual(arrRows, [
      { id: "1", "customer.tier": "gold", amount: "300" },
      { id: "3", "customer.tier": "gold", amount: "200" },
    ]);

    // 2. Variadic form + { where (callback referencing dotted path + derived dim), orderBy, limit }
    const varRows = eng.run(
      sOrders.select("id", "tier_label", "amount", {
        where: (r) => [r["customer.tier"].eq("gold"), r.is_large],
        orderBy: "id",
        limit: 10,
      }),
    );
    assert.deepEqual(varRows, [
      { id: "1", tier_label: "gold", amount: "300" },
      { id: "3", tier_label: "gold", amount: "200" },
    ]);

    // 3. Record form + { where ([WhereExpr, where`...`]), orderBy, limit }
    const recRows = eng.run(
      sOrders.select(
        { order_id: "id", reg: "customer.region", amt: "amount" },
        {
          where: [{ col: "customer.tier", op: "eq", value: "gold" }, where`amount > ${100}`],
          orderBy: { by: "amt", dir: "asc" },
          limit: 1,
        },
      ),
    );
    assert.deepEqual(recRows, [{ order_id: "3", reg: "APAC", amt: "200" }]);

    // 4. Callback form + { where (equality map + Ex), orderBy callback, limit }
    const cbRows = eng.run(
      sOrders.select(
        (r) => ({ id: r.id, note_txt: r.note.fillNull("none") }),
        {
          where: [{ ccy: ["USD", "EUR"] }, ordF.c.note.isNull()],
          orderBy: (r) => ({ by: r.id!, dir: "desc" }),
          limit: 5,
        },
      ),
    );
    assert.deepEqual(cbRows, [
      { id: "4", note_txt: "none" },
      { id: "2", note_txt: "none" },
    ]);

    // 5. Dual-clock `recordedAt` cutoff forwarded to joined asof relation in SemanticTable.select().
    const earlyFx = eng.run(
      sOrders.select(["id", "fx.rate"], {
        where: { id: 3 },
        recordedAt: "2026-01-03T00:00:00Z",
      }),
    );
    assert.deepEqual(earlyFx, [{ id: "3", "fx.rate": "1.1" }]);
    const lateFx = eng.run(
      sOrders.select(["id", "fx.rate"], {
        where: { id: 3 },
        recordedAt: { fx: "2026-01-06T00:00:00Z" },
      }),
    );
    assert.deepEqual(lateFx, [{ id: "3", "fx.rate": "1.25" }]);

    // 6. Error handling: S3 null refusal in where equality map & unknown option keys.
    assert.equal(codeOf(() => sOrders.select("id", { where: { note: null } })), "E-TYPE");
    assert.equal(codeOf(() => sOrders.select(["id"], { bogus: 1 } as any)), "E-TYPE");
    assert.equal(codeOf(() => sOrders.select("id", { limit: -1 })), "E-TYPE");

    // 7. Enriched ModelDescription: columnMeta[].dtype, columnMeta[].measureRole, table.roles, measure/dim types.
    const desc = m.describe();
    assert.ok(Object.isFrozen(desc));
    const ordDesc = desc.tables.find((tb) => tb.table === "orders")!;
    assert.equal(ordDesc.roles?.eventTime, "ts");
    assert.deepEqual(ordDesc.roles?.entityKeys, ["id"]);
    assert.ok(Object.isFrozen(ordDesc.roles));

    const tsMeta = ordDesc.columnMeta!.find((c) => c.name === "ts")!;
    assert.deepEqual(tsMeta.dtype, { kind: "datetime", timezone: "UTC" });
    assert.ok(Object.isFrozen(tsMeta.dtype));
    assert.equal(tsMeta.measureRole, undefined);

    const amtMeta = ordDesc.columnMeta!.find((c) => c.name === "amount")!;
    assert.deepEqual(amtMeta.dtype, { kind: "float", bits: 64 });
    assert.deepEqual(amtMeta.measureRole, { kind: "additive", unit: "usd" });

    const pxMeta = ordDesc.columnMeta!.find((c) => c.name === "unit_px")!;
    assert.deepEqual(pxMeta.measureRole, { kind: "ratio", numerator: "amount", denominator: "qty" });

    const scoreMeta = ordDesc.columnMeta!.find((c) => c.name === "score")!;
    assert.deepEqual(scoreMeta.measureRole, { kind: "nonAdditive", reason: "rank score" });

    const noteMeta = ordDesc.columnMeta!.find((c) => c.name === "note")!;
    assert.deepEqual(noteMeta.dtype, { kind: "nullable", inner: { kind: "string" } });

    const avgPxMeas = ordDesc.measures.find((ms) => ms.name === "avg_px")!;
    assert.equal(avgPxMeas.typeText, "Nullable(Float64)");
    assert.equal(avgPxMeas.nullable, true);
    assert.deepEqual(avgPxMeas.dtype, { kind: "nullable", inner: { kind: "float", bits: 64 } });

    const tierDim = ordDesc.dimensions.find((dm) => dm.name === "tier_label")!;
    assert.equal(tierDim.typeText, "String");
    assert.equal(tierDim.nullable, false);
    assert.deepEqual(tierDim.dtype, { kind: "string" });

    // 8. JSON-cloned ModelDescription (no WeakMap hints) still drives toJsonSchema() accurately using roles & measureRole!
    const clonedDesc = JSON.parse(JSON.stringify(desc));
    const clonedSchema = toJsonSchema({ ...m, describe: () => clonedDesc } as any, { table: `${dbName}.orders` });
    const rollupProp = JSON.stringify((clonedSchema.parameters as any).properties.rollup);
    assert.ok(rollupProp.includes('"amount"'));
    assert.ok(rollupProp.includes('"qty"'));
    assert.ok(rollupProp.includes('"unit_px"'));
    assert.equal(rollupProp.includes('"score"'), false, `nonAdditive score should be excluded from cloned toJsonSchema rollup: ${rollupProp}`);
  } finally {
    eng.exec(`DROP DATABASE IF EXISTS ${dbName}`);
  }
});

test("L12 [fixture]: (decision 0230, #704) createModel() unannotated sum()/count() measures stay in rollup() alongside derived ratios, plain agg().pipe(rollup()) works, and role: { kind: 'none' } suppresses synthesis", () => {
  const dbName = "m704_rollup_add";
  eng.exec(`DROP DATABASE IF EXISTS ${dbName}`);
  eng.exec(`CREATE DATABASE ${dbName}`);
  eng.exec(`CREATE TABLE ${dbName}.sales (region String, day Date, county String, type String, revenue Float64, margin Float64, price Float64) ENGINE = Memory`);
  eng.exec(`INSERT INTO ${dbName}.sales VALUES ('US', '2026-01-01', 'A', 'det', 100, 30, 100), ('US', '2026-01-02', 'B', 'det', 200, 50, 200), ('EU', '2026-01-01', 'A', 'flat', 50, 10, 50)`);

  try {
    const salesTbl = tableRef(dbName, "sales", {
      region: t.String,
      day: t.Date,
      county: t.String,
      type: t.String,
      revenue: t.Float64,
      margin: t.Float64,
      price: t.Float64,
    });

    // 1. createModel with unannotated revenue/margin sums + derived margin_pct ratio.
    const model = createModel(
      { [dbName]: { sales: salesTbl } },
      {
        [dbName]: {
          sales: {
            measures: {
              orders: () => count(),
              revenue: (r) => r.revenue.sum(),
              margin: (r) => r.margin.sum(),
              suppressed_sum: { expr: salesTbl.c.revenue.sum(), role: { kind: "none" } },
              margin_pct: { kind: "derived", expr: (m) => m.margin.div(m.revenue).mul(100) },
            },
          },
        },
      },
    );

    const s1 = model.db[dbName]!.sales!.summarize({
      by: ["region", "day"],
      measures: ["orders", "revenue", "margin", "margin_pct"],
    });
    const s1Roles = new Map(s1.roles().roles.measures ?? []);
    assert.deepEqual(s1Roles.get("orders"), { kind: "additive" });
    assert.deepEqual(s1Roles.get("revenue"), { kind: "additive" });
    assert.deepEqual(s1Roles.get("margin"), { kind: "additive" });
    assert.deepEqual(s1Roles.get("margin_pct"), { kind: "ratio", numerator: "margin", denominator: "revenue", scale: 100 });

    const r1 = rollup(s1, { by: "region", orderBy: "region" });
    assert.deepEqual(r1.info().fields.map((c) => c.name), ["region", "orders", "revenue", "margin", "margin_pct"]);
    assert.deepEqual(r1.advise().filter((a) => a.code === "A-ROLLUP-DROPPED"), []);
    const rows1 = eng.run(r1);
    assert.equal(rows1.length, 2);
    assert.equal(rows1[0]!["region"], "EU");
    assert.equal(rows1[0]!["orders"], "1");
    assert.equal(Number(rows1[0]!["revenue"]), 50);
    assert.equal(Number(rows1[0]!["margin"]), 10);
    assert.ok(Math.abs(Number(rows1[0]!["margin_pct"]) - 20) < 1e-9);
    assert.equal(rows1[1]!["region"], "US");
    assert.equal(rows1[1]!["orders"], "2");
    assert.equal(Number(rows1[1]!["revenue"]), 300);
    assert.equal(Number(rows1[1]!["margin"]), 80);
    assert.ok(Math.abs(Number(rows1[1]!["margin_pct"]) - (80 / 300) * 100) < 1e-9);

    // Explicit role: { kind: "none" } clears synthesized additive role.
    const sSuppressed = model.db[dbName]!.sales!.summarize({
      by: ["region", "day"],
      measures: ["suppressed_sum"],
    });
    assert.equal(sSuppressed.roles().roles.measures, undefined);
    assert.equal(codeOf(() => rollup(sSuppressed, { by: "region" })), "E-ROLE");

    // 2. Plain frame.groupBy(...).agg({ sales: count(), total: r.price.sum() }).pipe(rollup({ by: ["type"] })).
    const plainAgg = salesTbl
      .groupBy("county", "type")
      .agg((r) => ({ sales: count(), total: r.price.sum() }));
    assert.deepEqual(plainAgg.roles(), {
      roles: {
        measures: [
          ["sales", { kind: "additive" }],
          ["total", { kind: "additive" }],
        ],
      },
      inferred: ["measures"],
      dropped: [],
    });
    const plainRoll = plainAgg.pipe(rollup({ by: ["type"], orderBy: "type" }));
    assert.deepEqual(plainRoll.info().fields.map((c) => c.name), ["type", "sales", "total"]);
    assert.deepEqual(plainRoll.advise().filter((a) => a.code === "A-ROLLUP-DROPPED"), []);
    const rows2 = eng.run(plainRoll);
    assert.deepEqual(
      rows2.map((r) => [r["type"], r["sales"], Number(r["total"])]),
      [
        ["det", "2", 300],
        ["flat", "1", 50],
      ],
    );

    // 3. withTotals() still drops synthesized additive roles so downstream rollup() refuses with E-ROLE.
    const plainWt = plainAgg.withTotals();
    assert.equal(plainWt.roles().roles.measures, undefined);
    assert.equal(codeOf(() => plainWt.pipe(rollup({ by: ["type"] }))), "E-ROLE");
  } finally {
    eng.exec(`DROP DATABASE IF EXISTS ${dbName}`);
  }
});

test("L1, L2, L10 [fixture]: (ADR 0233, #708) single-table createModel(frame, tableDef?) and model.withDerivedMeasures(table, fn)", () => {
  const orders = tableRef("shop", "orders", {
    region: t.String,
    amount: t.Float64,
    cost: t.Float64,
  });

  // Single-table createModel(frame, tableDef) registers under default.table while keeping SQL scanning shop.orders.
  const m0 = createModel(orders, {
    dimensions: { region: "region" },
    measures: {
      revenue: (r) => r.amount.sum(),
      cost: (r) => r.cost.sum(),
      orders: count(),
    },
  });
  assert.deepEqual([...m0.db.default.table.measures].sort(), ["cost", "orders", "revenue"]);
  const baseSql = m0.db.default.table.summarize({ by: ["region"], measures: ["revenue"] }).sql().sql;
  assert.ok(baseSql.includes("`shop`.`orders`"), baseSql);

  // model.withDerivedMeasures() layers derived sibling formulas immutably with zero bracket indexing or casts.
  const m1 = m0.withDerivedMeasures("table", (m) => ({
    margin: m.revenue.sub(m.cost),
    aov: {
      expr: m.revenue.div(m.orders.cast(t.Float64)),
      description: "Average order value",
      unit: "USD",
    },
  }));
  assert.deepEqual([...m0.db.default.table.measures].sort(), ["cost", "orders", "revenue"]);
  assert.deepEqual([...m1.db.default.table.measures].sort(), ["aov", "cost", "margin", "orders", "revenue"]);
  const desc = m1.describe();
  const aovMeta = desc.tables[0]?.measures.find((x) => x.name === "aov");
  assert.equal(aovMeta?.kind, "derived");
  assert.equal(aovMeta?.description, "Average order value");
  assert.equal(aovMeta?.unit, "USD");
  const derivedSql = m1.db.default.table.summarize({ by: ["region"], measures: ["margin", "aov"] }).sql().sql;
  assert.ok(derivedSql.includes("`shop`.`orders`"), derivedSql);

  // Invalid tableDef keys or unknown table fail cleanly.
  assert.equal(codeOf(() => createModel(orders, { default: { table: {} } } as never)), "E-TYPE");
  assert.equal(codeOf(() => m0.withDerivedMeasures("missing" as never, (m) => m as never)), "E-NAME");

  // Single-table createModel(frame) with omitted tableDef works cleanly.
  const bare = createModel(orders);
  assert.deepEqual([...bare.db.default.table.measures], []);
});
