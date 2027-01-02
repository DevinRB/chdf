// End-to-end release tarball packaging smoke test (§3.2, decision 0097):
// Builds dist/, packs a real npm tarball via `npm pack`, installs it into an isolated
// consumer workspace, and verifies:
//   1. Node 22+ ESM imports of all 5 public entry points with zero runtime dependencies
//   2. Automatic `ArrowStream` codec registration on `import ... from "chdf"` (zero separate `chdf/arrow` import)
//   3. Cross-entry singleton identity (`ChdfError`, `chdf/arrow` framing, `toLocal`)
//   4. Executable CLI (`chdf --help`)
//   5. Browser bundling via esbuild (`platform: "browser"`), minimal-consumer tree-shaking, and Arrow-free `chdf/sealed`
//   6. TypeScript 5.0 (floor) and TypeScript 7.0 (current) type-checking against emitted `.d.ts` files.

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { gzipSync } from "node:zlib";
import { build as esbuild } from "esbuild";
import { verifyPackTreeShaking } from "../tools/budgets.ts";
import { buildDist, verifyDist } from "../tools/build.ts";

const ROOT = resolve(import.meta.dirname, "..");
const PKG_VERSION = (JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { version: string }).version;

const SUBPATHS_MANIFEST = (
  JSON.parse(readFileSync(join(ROOT, "spec", "data", "subpaths.json"), "utf8")) as {
    readonly subpaths: readonly { readonly subpath: string; readonly pack?: string; readonly kind: string }[];
  }
).subpaths;

test("§3.2 packaging: npm pack tarball installs cleanly and works in Node 22 ESM, browser esbuild (with tree-shaking), CLI, TS 5.0, and TS 7.0", async () => {
  const built = await buildDist();
  assert.equal(built.sealedCompilerFree, true, "dist/sealed.js must carry zero compiler modules");
  assert.equal(built.sealedArrowFree, true, "dist/sealed.js must carry zero Arrow/Flechette modules");
  const verified = await verifyDist();
  assert.equal(verified.subpathsChecked, SUBPATHS_MANIFEST.length, "verifyDist() must verify all package.json subpath exports in subpaths.json");

  const work = mkdtempSync(join(realpathSync(tmpdir()), "chdf-pack-smoke-"));
  try {
    // 1. Create real release tarball (skips prepack rebuild since we just ran buildDist()).
    const tgzName = execFileSync("npm", ["pack", "--ignore-scripts", "--pack-destination", work], {
      cwd: ROOT,
      encoding: "utf8",
    })
      .trim()
      .split("\n")
      .at(-1)!;
    assert.equal(tgzName, `chdf-chdf-${PKG_VERSION}.tgz`);
    const tgzPath = join(work, tgzName);

    // Inspect tarball file list before unpacking: no .map files, no dev/test/src leaks.
    const tarFiles = execFileSync("tar", ["-tzf", tgzPath], { encoding: "utf8" })
      .trim()
      .split("\n")
      .filter(Boolean);
    assert.ok(tarFiles.length > 0, "tarball must not be empty");
    for (const file of tarFiles) {
      assert.equal(file.endsWith(".map"), false, `tarball must not include sourcemap ${file}`);
      assert.ok(
        file.startsWith("package/dist/") ||
          file === "package/package.json" ||
          file === "package/README.md" ||
          file === "package/LICENSE" ||
          file === "package/NOTICE" ||
          file === "package/CHANGELOG.md",
        `unexpected file in release tarball: ${file}`,
      );
    }

    // 2. Unpack tarball into isolated consumer node_modules/@chdf/chdf (zero external deps!).
    const consumer = join(work, "consumer");
    const pkgDir = join(consumer, "node_modules", "@chdf", "chdf");
    mkdirSync(pkgDir, { recursive: true });
    execFileSync("tar", ["-xzf", tgzPath, "--strip-components=1", "-C", pkgDir]);

    // Verify required legal & documentation files are present in the unpacked package.
    for (const requiredFile of ["NOTICE", "LICENSE", "README.md", "CHANGELOG.md"]) {
      assert.equal(existsSync(join(pkgDir, requiredFile)), true, `tarball must include ${requiredFile}`);
    }

    const pkgJson = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8")) as {
      name: string;
      version: string;
      dependencies?: Record<string, string>;
      sideEffects?: string[] | boolean;
      exports?: Record<string, unknown>;
    };
    assert.equal(pkgJson.name, "@chdf/chdf");
    assert.equal(pkgJson.version, PKG_VERSION);
    assert.equal(Object.keys(pkgJson.dependencies ?? {}).length, 0, "zero runtime dependencies");
    assert.deepEqual(pkgJson.sideEffects, ["./dist/arrow.js", "./src/arrow.ts", "./dist/guide/packs.js", "./src/guide-packs.ts"]);
    assert.deepEqual(Object.keys(pkgJson.exports ?? {}).sort(), SUBPATHS_MANIFEST.map((s) => s.subpath).sort());

    // Verify auto-generated pack declarations preserve JSDoc, emit zero stray internal .d.ts files, and only import from ../contracts.js.
    for (const helper of ["_types.d.ts", "_cols.d.ts"]) {
      assert.equal(existsSync(join(pkgDir, "dist", "packs", helper)), false, `tarball must not ship internal ${helper}`);
    }
    for (const pack of ["qf", "otel", "macro", "futures", "analytics", "genai", "ops"] as const) {
      const dts = readFileSync(join(pkgDir, "dist", "packs", `${pack}.d.ts`), "utf8");
      const jsdocCount = (dts.match(/\/\*\*/g) ?? []).length;
      assert.ok(jsdocCount > 0, `dist/packs/${pack}.d.ts must preserve JSDoc comments (found ${jsdocCount})`);
      const specifiers = [...dts.matchAll(/from\s+["']([^"']+)["']/g)].map((m) => m[1]);
      assert.ok(specifiers.length > 0, `dist/packs/${pack}.d.ts should import from ../contracts.js`);
      for (const spec of specifiers) {
        assert.equal(spec, "../contracts.js", `dist/packs/${pack}.d.ts has unexpected import specifier ${spec}`);
      }
    }
    const futuresDts = readFileSync(join(pkgDir, "dist", "packs", "futures.d.ts"), "utf8");
    assert.ok(futuresDts.includes("NON-CAUSAL"), "dist/packs/futures.d.ts must preserve panamaAdjust NON-CAUSAL JSDoc warning");

    // 3a. Consumer ESM check importing ONLY "@chdf/chdf" (zero separate "@chdf/chdf/arrow" import): verifies toArrow() works via auto-registered arrowCodec.
    writeFileSync(join(consumer, "package.json"), JSON.stringify({ name: "consumer", type: "module" }));
    writeFileSync(join(consumer, "catalog.json"), readFileSync(join(ROOT, "dogfood/catalog.json"), "utf8"));
    writeFileSync(
      join(consumer, "arrow-auto.mjs"),
      `import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { connect, t, tableRef } from "@chdf/chdf";

const snap = JSON.parse(readFileSync(new URL("./catalog.json", import.meta.url), "utf8"));
// Minimal RowBinaryWithNamesAndTypes payload: 1 column ("n": Int32), 1 row (42).
const rbBytes = new Uint8Array([
  0x01,
  0x01, 0x6e,
  0x05, 0x49, 0x6e, 0x74, 0x33, 0x32,
  0x2a, 0x00, 0x00, 0x00,
]);
const conn = await connect({
  url: "http://127.0.0.1:8123",
  transport: {
    kind: "mock",
    probe: async () => ({
      capabilities: {
        serverVersion: "26.11.0.0",
        serverTimeZone: "UTC",
        multiReplica: false,
        headersReadable: true,
        framedResponses: false,
        exceptionTag: true,
        codec: "row_binary",
        dictionaryEncoding: true,
        httpCompression: true,
        serverQueryCache: true,
        nullSafeJoin: true,
        cancel: "on-disconnect",
        overflow: [],
        settings: [],
      },
      catalog: snap,
    }),
    execute: async () => ({
      codec: "row_binary",
      batches: (async function* () { yield rbBytes; })(),
    }),
  },
});
const tbl = await conn.attach(tableRef("market", "t", { n: t.Int32 })).collect();
assert.equal(tbl.numRows, 1);
assert.equal(tbl.col("n").get(0), 42);
// Auto-registered arrowCodec encodes the Table to ArrowStream IPC bytes with zero separate chdf/arrow import.
const ipc = tbl.toArrow();
assert.ok(ipc instanceof Uint8Array && ipc.byteLength > 16, "toArrow() must emit non-empty ArrowStream bytes");
assert.deepEqual([...ipc.subarray(0, 4)], [0xff, 0xff, 0xff, 0xff], "ArrowStream continuation marker");
assert.deepEqual([...ipc.subarray(ipc.byteLength - 8)], [0xff, 0xff, 0xff, 0xff, 0, 0, 0, 0], "ArrowStream EOS marker");
console.log("AUTO_ARROW_OK");
`,
    );
    const autoArrowOut = execFileSync(process.execPath, [join(consumer, "arrow-auto.mjs")], {
      cwd: consumer,
      encoding: "utf8",
    });
    assert.ok(autoArrowOut.includes("AUTO_ARROW_OK"), autoArrowOut);

    // 3b. Consumer ESM smoke script testing all 5 entry points + folded exports + cross-entry singletons.
    writeFileSync(
      join(consumer, "smoke.mjs"),
      `import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  ChdfError,
  connect,
  count,
  createModel,
  exact,
  law,
  param,
  parseSource,
  summarize,
  t,
  tableRef,
  toLocal,
  toSource,
  ts,
} from "@chdf/chdf";
import { guide } from "@chdf/chdf/guide";
import { arrowCodec, walkArrowStream, checkArrowFraming, createArrowBatchDecoder } from "@chdf/chdf/arrow";
import { verifyManifest, createSealedClient } from "@chdf/chdf/sealed";
import { seal, pruneHashes } from "@chdf/chdf/seal";
import {
  qf,
  bsPrice,
  withBsGreeks,
  diff,
  solveRoot,
  eventVol,
  forwardVol,
  volRegime,
  kellyFraction,
  bondPrice,
  bondMetrics,
  bondYtm,
  forwardRate,
  yieldButterfly,
  curveButterfly,
  carryRolldown,
  creditTriangle,
  cdsBasis,
  dts,
  zSpread,
  mertonCredit,
  mertonInvert,
  volTargetWeights,
  portfolioReturns,
  rollingBeta,
  sortino,
  calmar,
  informationRatio,
  varHistorical,
  cvar,
  skewness,
  kurtosis,
  cagr,
  maxDrawdownDuration,
  stressGrid,
} from "@chdf/chdf/packs/qf";
import { otel, redMetrics, traceRoles, apdex } from "@chdf/chdf/packs/otel";
import {
  macro,
  vintageAsOf,
  vintageRoles,
  balanceSheetRoles,
  macroSurprise,
  macroQuadrant,
  regimeAttribution,
  debtDynamics,
  debtServiceRatio,
  maturityWall,
  creditFundamentals,
  fisherRealRate,
  breakevenInflation,
  forwardInflation,
  fedFundsImpliedMove,
  realExchangeRate,
  fxCarry,
  convertCurrency,
} from "@chdf/chdf/packs/macro";
import {
  futures,
  rollYield,
  convenienceYield,
  calendarSpread,
  futuresButterfly,
  curveButterfly as futuresCurveButterfly,
  continuousReturns,
  futuresReturnDecomp,
  panamaAdjust,
  crackSpread,
  soybeanCrush,
  oilshare,
  cattleCrush,
  sparkSpread,
  darkSpread,
  sofrFutures,
  treasuryBasis,
  cheapestToDeliver,
  physicalBasis,
  seasonalZScore,
  cotIndex,
} from "@chdf/chdf/packs/futures";
import {
  analytics,
  eventRoles,
  funnel,
  retention,
  sessionize,
  dauMau,
  attribution,
  abTest,
} from "@chdf/chdf/packs/analytics";
import {
  genai,
  genaiRoles,
  withGenAiAttrs,
  tokenUsage,
  costAttribution,
  latencyMetrics,
  evalSummary,
  agentTraceTree,
} from "@chdf/chdf/packs/genai";
import {
  ops,
  queryLogSummary,
  slowQueries,
  fullScanQueries,
  partHealth,
  columnCompression,
  stuckMutations,
  activeMerges,
} from "@chdf/chdf/packs/ops";

const trades = tableRef("market", "trades", {
  sym: t.String,
  ts: t.DateTime64(3, "UTC"),
  price: t.Int64,
  qty: t.Int64,
});

// Core + exact + canonical source round-trip (all from "chdf")
const agg = trades.groupBy("sym").agg((r) => ({
  n: count(),
  v: exact.var(r.price),
  wa: exact.wavg(r.price, r.qty),
  srt: sortino({ returns: r.price }),
  cal: calmar({ returns: r.price, drawdown: r.qty }),
  ir: informationRatio({ returns: r.price, benchmark: r.qty }),
  vh: varHistorical({ returns: r.price }),
  sk: skewness({ returns: r.price }),
  kt: kurtosis({ returns: r.price }),
  cg: cagr({ returns: r.price }),
}));
const sqlOut = agg.sql();
assert.ok(sqlOut.sql.includes("Int256"));
const srcText = toSource(agg.toIR());
assert.ok(parseSource(srcText, { mode: "safe" }).root.kind === "aggregate");

// ts helpers (with S1 uniqueness proof on (sym, ts))
const bars = trades
  .expect(law.unique("sym", "ts"), { assume: true })
  .pipe(ts.ohlcv({ on: "ts", every: "5m", price: "price", size: "qty", by: "sym", orderBy: "ts" }));
assert.ok(bars.sql().sql.includes("SELECT "));

// @chdf/chdf/packs/qf smoke check
const qfFramed = trades
  .expect(law.unique("sym", "ts"), { assume: true })
  .assign((r) => ({
    call_px: bsPrice({ spot: r.price, strike: 100, rate: 0.05, vol: 0.2, time: 1 }),
    d_sq: diff(r.price.mul(r.price), "price"),
    fwd: forwardVol({ nearVol: 0.4, nearTime: 20 / 365, farVol: 0.42, farTime: 30 / 365 }),
    ev: eventVol({ termVol: 0.36, baseVol: 0.24, termDays: 40 }).eventStraddlePct,
    kelly: kellyFraction({ expectedReturn: 0.12, vol: 0.2, riskFree: 0.04 }).fraction,
    b_px: bondPrice({ couponRate: 0.05, yield: 0.04, maturity: 5 }),
    b_dv01: bondMetrics({ couponRate: 0.05, yield: 0.04, maturity: 5 }).dv01,
    fwd_r: forwardRate({ nearRate: 0.04, farRate: 0.05, nearTime: 2, farTime: 5 }),
    fly: curveButterfly({ short: 0.04, belly: 0.045, long: 0.05 }).butterfly,
    carry: carryRolldown({ yield: 0.05, financingRate: 0.04, modifiedDuration: 4, rolledYield: 0.045, dt: 0.5 }).total,
    hz: creditTriangle({ spread: 0.015 }).hazardRate,
    basis: cdsBasis({ cdsSpread: 0.014, bondSpread: 0.016 }),
    dts_v: dts({ spreadDuration: 5, spread: 0.015 }),
    pd: mertonCredit({ assetValue: 150, debt: 100, rate: 0.04, assetVol: 0.25, time: 1 }).riskNeutralPd,
  }))
  .pipe(solveRoot({ as: "root_x", f: (r, x) => x.mul(x).sub(r.price), initial: 10, iterations: 4 }))
  .pipe(bondYtm({ price: "b_px", couponRate: 0.05, maturity: 5, iterations: 4 }))
  .pipe(withBsGreeks({ spot: "price", strike: 100, rate: 0.05, vol: 0.2, time: 1, prefix: "bs_" }))
  .pipe(zSpread({ price: "b_px", couponRate: 0.05, maturity: 5, zeroRate: 0.03, iterations: 4, nullOnNonConverged: true }))
  .pipe(mertonInvert({ equityValue: "price", equityVol: 0.4, debt: 100, rate: 0.04, time: 1, iterations: 4, prefix: "kmv_" }))
  .pipe(volRegime({ price: "price", on: "ts", by: "sym", rows: 10, step: 2 }))
  .pipe(volTargetWeights({ price: "price", on: "ts", by: "sym", rows: 5, method: "simple" }))
  .pipe(maxDrawdownDuration({ value: "price", on: "ts", by: "sym" }))
  .pipe(rollingBeta({ assetReturn: "price", factorReturn: "qty", on: "ts", by: "sym", rows: 5 }));
assert.ok(qfFramed.sql().sql.includes("root_x_converged"));
assert.ok(qfFramed.sql().sql.includes("ytm_converged"));
assert.ok(qfFramed.sql().sql.includes("bs_vega"));
assert.ok(qfFramed.sql().sql.includes("z_spread_converged"));
assert.ok(qfFramed.sql().sql.includes("kmv_converged"));
assert.ok(qfFramed.sql().sql.includes("max_underwater_bars"));
assert.ok(qfFramed.sql().sql.includes("trend_ratio"));
assert.ok(trades.pipe(cvar({ returns: "price", by: "sym" })).sql().sql.includes("tail_obs"));
assert.ok(
  trades
    .expect(law.unique("sym", "ts"), { assume: true })
    .pipe(portfolioReturns({ returns: "price", weight: "qty", asset: "sym", orderBy: "ts", volRows: 3 }))
    .sql()
    .sql.includes("diversification_ratio"),
);
const scenRef = tableRef("market", "scenarios", { scenario: t.String, rate_bps: t.Float64 });
assert.ok(stressGrid(trades, scenRef, { dv01: "price", rateShockBps: "rate_bps", groupBy: ["scenario"] }).sql().sql.includes("total_pnl"));
assert.equal(qf.bsPrice, bsPrice);
assert.equal(qf.withBsGreeks, withBsGreeks);
assert.equal(qf.eventVol, eventVol);
assert.equal(qf.bondPrice, bondPrice);
assert.equal(qf.mertonCredit, mertonCredit);
assert.equal(qf.mertonInvert, mertonInvert);
assert.equal(qf.volTargetWeights, volTargetWeights);
assert.equal(qf.portfolioReturns, portfolioReturns);
assert.equal(qf.stressGrid, stressGrid);
assert.equal(qf.varHistorical, varHistorical);
assert.equal(qf.cvar, cvar);
assert.equal(qf.skewness, skewness);
assert.equal(qf.kurtosis, kurtosis);
assert.equal(qf.cagr, cagr);
assert.equal(qf.maxDrawdownDuration, maxDrawdownDuration);

// @chdf/chdf/packs/otel smoke check
const spans = tableRef("otel", "otel_traces", {
  Timestamp: t.DateTime64(9, "UTC"),
  TraceId: t.String,
  SpanId: t.String,
  ParentSpanId: t.String,
  ServiceName: t.String,
  Duration: t.Int64,
  StatusCode: t.String,
});
assert.ok(spans.withRoles(traceRoles()).pipe(redMetrics({ every: "1m" })).sql().sql.includes("p95_ms"));
assert.ok(spans.groupBy("ServiceName").agg((r) => ({ a: apdex({ duration: r.Duration, status: r.StatusCode, targetMs: 100 }) })).sql().sql.includes("SELECT "));
assert.equal(otel.redMetrics, redMetrics);

// @chdf/chdf/packs/macro smoke check
const mkt = tableRef("macro", "mkt", {
  country: t.String,
  date: t.Date,
  ret: t.Float64,
  growth: t.Float64,
  inflation: t.Float64,
});
const vint = tableRef("macro", "vint", {
  country: t.String,
  period_date: t.Date,
  published_at: t.Date,
  val: t.Float64,
}).withRoles(vintageRoles({ entityKeys: ["country"], value: "val" }));
const macroAligned = vintageAsOf(mkt, vint, { by: "country" });
assert.equal(macroAligned.checkCausal().ok, true);
const fxRef = tableRef("macro", "fx", { currency: t.String, date: t.Date, spot: t.Float64 });
const posRef = tableRef("macro", "pos", { currency: t.String, date: t.Date, mv: t.Float64 });
const convPos = convertCurrency(posRef, fxRef, { value: "mv", baseCurrency: "USD" });
assert.equal(convPos.checkCausal().ok, true);
assert.ok(convPos.sql().sql.includes("mv_usd"));
assert.equal(macro.convertCurrency, convertCurrency);
assert.ok(
  mkt
    .expect(law.unique("country", "date"), { assume: true })
    .pipe(macroSurprise({ actual: "growth", by: "country", on: "date", rows: 3 }))
    .assign((r) => ({
      q: macroQuadrant({ growth: r.growth, inflation: r.inflation }),
      sb: debtDynamics({ debtToGdp: 1.1, nominalRate: 0.04, nominalGrowth: 0.05 }).snowball,
      dsr: debtServiceRatio({ debtToIncome: 1.5, rate: 0.03, maturityPeriods: 20 }),
      ic: creditFundamentals({ ebitda: 100, interestExpense: 10, totalDebt: 300 }).interestCoverage,
      fr: fisherRealRate({ nominal: 0.05, inflation: 0.02 }),
      bei: breakevenInflation({ nominalYield: 0.05, realYield: 0.025 }),
      fwd: forwardInflation({ nearRate: 0.022, nearTime: 5, farRate: 0.025, farTime: 10 }),
      ff: fedFundsImpliedMove({ futuresPrice: 95.5, preMeetingRate: 0.045, meetingDay: 15, daysInMonth: 30 }).expectedMoveBps,
      rfx: realExchangeRate({ nominalFx: 1.1, foreignPrice: 120, domesticPrice: 100 }).realFx,
      fxc: fxCarry({ domesticRate: 0.05, foreignRate: 0.03 }).rateDiffCarry,
    }))
    .pipe(regimeAttribution({ regime: "q", returns: "ret", by: "country" }))
    .sql()
    .sql.includes("SELECT "),
);
const sched = tableRef("macro", "sched", {
  issuer: t.String,
  yr: t.UInt16,
  principal: t.Float64,
  coupon: t.Float64,
});
assert.ok(sched.pipe(maturityWall({ bucket: "yr", principal: "principal", coupon: "coupon", by: "issuer", refiRate: 0.06 })).sql().sql.includes("rate_reset_shock"));
assert.ok(balanceSheetRoles({ entityKeys: ["country"], stocks: ["debt"], flows: ["gdp"] }).measures?.length === 2);
assert.equal(macro.vintageAsOf, vintageAsOf);

// @chdf/chdf/packs/futures smoke check
const futBars = tableRef("fut", "bars", {
  root: t.String,
  date: t.Date,
  month: t.UInt8,
  contract: t.String,
  close: t.Float64,
  prev_close: t.Nullable(t.Float64),
  long_pos: t.Float64,
  short_pos: t.Float64,
  oi: t.Float64,
}).expect(law.unique("root", "date"), { assume: true });
const futCont = futBars.pipe(continuousReturns({ close: "close", contract: "contract", prevContractClose: "prev_close", by: "root", orderBy: "date" }));
assert.equal(futCont.checkCausal().ok, true);
assert.ok(futCont.sql().sql.includes("index_level"));
assert.ok(futBars.pipe(panamaAdjust({ close: "close", contract: "contract", prevContractClose: "prev_close", by: "root", orderBy: "date" })).sql().sql.includes("panama_close"));
assert.ok(futBars.pipe(cotIndex({ long: "long_pos", short: "short_pos", openInterest: "oi", by: "root", orderBy: "date", rows: 4 })).sql().sql.includes("cot_index"));
assert.ok(
  futBars
    .expect(law.unique("root", "month", "date"), { assume: true })
    .pipe(seasonalZScore({ value: "close", seasonKey: "month", by: "root", orderBy: "date", years: 3 }))
    .sql()
    .sql.includes("seasonal_z"),
);
const futBaskets = tableRef("fut", "baskets", {
  contract: t.String,
  date: t.Date,
  bond_id: t.String,
  clean: t.Float64,
  fut_px: t.Float64,
  cf: t.Float64,
  days: t.Int32,
  repo: t.Float64,
  dv01: t.Float64,
});
assert.ok(
  futBaskets
    .pipe(cheapestToDeliver({ contract: "contract", date: "date", bondId: "bond_id", cleanPrice: "clean", futuresPrice: "fut_px", conversionFactor: "cf", daysToDelivery: "days", repoRate: "repo", bondDv01: "dv01" }))
    .sql()
    .sql.includes("futures_dv01"),
);
assert.ok(
  futBars
    .assign((r) => ({
      ry: rollYield({ frontPrice: r.close, backPrice: 78, dt: 0.25 }).annualizedRollYield,
      cy: convenienceYield({ spot: 80, future: r.close, rate: 0.04, time: 0.25 }),
      cs: calendarSpread({ nearPrice: r.close, farPrice: 78, relative: true }),
      bf: futuresCurveButterfly({ front: r.close, belly: 79, back: 78 }),
      rd: futuresReturnDecomp({ spotReturn: 0.05, rollReturn: 0.02 }).totalReturn,
      ck: crackSpread({ preset: "3:2:1", crude: r.close, gasoline: 2.5, distillate: 2.6 }),
      sb: soybeanCrush({ beans: 12, meal: 350, oil: 48 }),
      os: oilshare({ meal: 350, oil: 48 }),
      cc: cattleCrush({ liveCattle: 190, feederCattle: 250, corn: 4.5 }),
      sp: sparkSpread({ power: 65, gas: 3.5 }),
      dk: darkSpread({ power: 65, coal: 4, carbon: 70, emissionFactor: 0.9 }),
      sf: sofrFutures({ price: 95.25, rateVol: 0.012, t1: 1, t2: 1.25 }).impliedForwardRate,
      tb: treasuryBasis({ cleanPrice: 99, futuresPrice: 110, conversionFactor: 0.89, daysToDelivery: 60, repoRate: 0.045 }).impliedRepoRate,
      pb: physicalBasis({ spot: 80, future: r.close }),
    }))
    .sql()
    .sql.includes("SELECT "),
);
assert.equal(futures.rollYield, rollYield);

// @chdf/chdf/packs/analytics smoke check
const anaEvents = tableRef("ana", "events", {
  user_id: t.String,
  timestamp: t.DateTime("UTC"),
  event: t.String,
  channel: t.String,
  variant: t.String,
  converted: t.UInt8,
  revenue: t.Float64,
}).withRoles(eventRoles({ event: "event", channel: "channel", variant: "variant", measure: "revenue" }));
assert.ok(anaEvents.pipe(funnel({ steps: ["view", "buy"], window: "1h", by: "channel" })).sql().sql.includes("windowFunnel"));
assert.ok(anaEvents.pipe(retention({ periods: 3, every: "1d" })).sql().sql.includes("cohort_size"));
const anaSess = anaEvents.pipe(sessionize({ gap: "30m" }));
assert.equal(anaSess.checkCausal().ok, true);
assert.ok(anaSess.sql().sql.includes("session_id"));
assert.ok(anaEvents.pipe(dauMau()).sql().sql.includes("dau_mau_ratio"));
const anaAttr = attribution(anaEvents, anaEvents, { model: "last_touch", window: "7d", value: "revenue" });
assert.equal(anaAttr.checkCausal().ok, true);
assert.ok(anaAttr.sql().sql.includes("attributed_value"));
assert.ok(anaEvents.pipe(abTest({ converted: "converted" })).sql().sql.includes("erfc("));
assert.equal(analytics.funnel, funnel);

// @chdf/chdf/packs/genai smoke check
const genaiSpans = tableRef("llm", "spans", {
  Timestamp: t.DateTime("UTC"),
  TraceId: t.String,
  SpanId: t.String,
  ParentSpanId: t.String,
  Duration: t.Int64,
  StatusCode: t.String,
  SpanAttributes: t.Map(t.String, t.String),
}).withRoles(genaiRoles());
const genaiFlat = genaiSpans.pipe(withGenAiAttrs());
assert.ok(genaiFlat.pipe(tokenUsage()).sql().sql.includes("cache_hit_rate"));
const genaiPricing = tableRef("llm", "pricing", {
  model: t.String,
  effective_at: t.DateTime("UTC"),
  input_per_1m: t.Float64,
  output_per_1m: t.Float64,
  cache_read_per_1m: t.Float64,
});
const genaiCost = costAttribution(genaiFlat, genaiPricing, { currency: "USD" });
assert.equal(genaiCost.checkCausal().ok, true);
assert.ok(genaiCost.sql().sql.includes("cache_savings"));
assert.ok(genaiFlat.pipe(latencyMetrics()).sql().sql.includes("tokens_per_sec"));
assert.ok(tableRef("llm", "evals", { model: t.String, score: t.Float64 }).pipe(evalSummary()).sql().sql.includes("pass_rate"));
assert.ok(genaiFlat.pipe(agentTraceTree()).sql().sql.includes("root_operation"));
assert.equal(genai.costAttribution, costAttribution);

// @chdf/chdf/packs/ops smoke check
const opsQlog = tableRef("system", "query_log", {
  type: t.String,
  event_time: t.DateTime("UTC"),
  query_id: t.String,
  normalized_query_hash: t.UInt64,
  query_duration_ms: t.UInt64,
  read_rows: t.UInt64,
  read_bytes: t.UInt64,
  result_rows: t.UInt64,
  memory_usage: t.UInt64,
  user: t.String,
  log_comment: t.String,
  exception_code: t.Int32,
  query: t.String,
});
assert.ok(opsQlog.pipe(queryLogSummary({ by: "chdf", chdfOnly: true })).sql().sql.includes("chdf_plan_hash"));
assert.ok(opsQlog.pipe(slowQueries({ thresholdMs: 500 })).sql().sql.includes("query_duration_ms"));
assert.ok(opsQlog.pipe(fullScanQueries()).sql().sql.includes("scan_ratio"));
assert.ok(
  tableRef("system", "parts", {
    database: t.String,
    table: t.String,
    active: t.UInt8,
    rows: t.UInt64,
    bytes_on_disk: t.UInt64,
    data_uncompressed_bytes: t.UInt64,
    part_type: t.String,
  })
    .pipe(partHealth())
    .sql()
    .sql.includes("part_explosion_warning"),
);
assert.ok(
  tableRef("system", "columns", {
    database: t.String,
    table: t.String,
    name: t.String,
    type: t.String,
    data_compressed_bytes: t.UInt64,
    data_uncompressed_bytes: t.UInt64,
  })
    .pipe(columnCompression())
    .sql()
    .sql.includes("pct_of_table_bytes"),
);
assert.ok(
  tableRef("system", "mutations", {
    database: t.String,
    table: t.String,
    mutation_id: t.String,
    command: t.String,
    create_time: t.DateTime("UTC"),
    parts_to_do: t.Int64,
    is_done: t.UInt8,
    latest_fail_reason: t.String,
  })
    .pipe(stuckMutations())
    .sql({ now: "2026-10-15T12:00:00Z" })
    .sql.includes("age_seconds"),
);
assert.ok(
  tableRef("system", "merges", {
    database: t.String,
    table: t.String,
    elapsed: t.Float64,
    progress: t.Float64,
    num_parts: t.UInt64,
    total_size_bytes_compressed: t.UInt64,
    memory_usage: t.UInt64,
    is_mutation: t.UInt8,
  })
    .pipe(activeMerges())
    .sql()
    .sql.includes("is_mutation"),
);
assert.equal(ops.partHealth, partHealth);

// chdf/arrow standalone framing exports
const emptyWalk = walkArrowStream(new Uint8Array(0));
assert.equal(emptyWalk.end, "boundary");
assert.equal(emptyWalk.at, 0);
assert.equal(emptyWalk.messages.length, 0);
assert.match(checkArrowFraming(new Uint8Array(0)) ?? "", /missing end-of-stream marker/);
const bareEos = new Uint8Array([0xff, 0xff, 0xff, 0xff, 0, 0, 0, 0]);
const eosWalk = walkArrowStream(bareEos);
assert.equal(eosWalk.end, "eos");
assert.equal(eosWalk.at, 0);
assert.match(checkArrowFraming(bareEos) ?? "", /schema/);
assert.equal(typeof createArrowBatchDecoder, "function");
assert.equal(typeof arrowCodec.encode, "function");

// guide
assert.ok(guide().includes("chdf v${PKG_VERSION}"));

// semantic model (from "chdf")
const model = createModel({ market: { trades } });
assert.ok(summarize(trades, { by: "sym", measures: { n: count() } }).sql().sql.includes("GROUP BY"));
assert.ok(model.describe().tables.length === 1);

// seal + sealed + cross-entry ChdfError instanceof check
const sealed = seal({ bySym: trades.filter((r) => r.sym.eq(param("s"))).select("sym", "price") }, { target: "handlers" });
const verified = verifyManifest(sealed.manifest);
assert.equal(verified.queries.length, 1);
assert.deepEqual(pruneHashes([verified], [verified.queries[0].hash, "obsolete"]), ["obsolete"]);
const client = createSealedClient(verified, { url: "https://example.invalid" });
assert.equal(client.call("bySym", { s: "AAPL" }).params.find((p) => p.name === "s")?.value, "AAPL");
assert.throws(() => verifyManifest({ bad: true }), (err) => err instanceof ChdfError);

// connect + real catalog snapshot + cross-entry ChdfError instanceof check
const snap = JSON.parse(readFileSync(new URL("./catalog.json", import.meta.url), "utf8"));
const conn = await connect({
  url: "http://127.0.0.1:8123",
  transport: {
    kind: "mock",
    probe: async () => ({
      capabilities: { serverVersion: "26.11.0.0", timezone: "UTC", arrowStream: false, arrowCompression: [], readonly: false, functions: { scalar: [], aggregate: [], combinators: [] }, settings: {} },
      catalog: snap,
    }),
    execute: async () => { throw new Error("unused"); },
  },
});
assert.ok(conn.capabilities.serverVersion === "26.11.0.0");

// Test toLocal error instanceof ChdfError
assert.throws(() => toLocal(null), (err) => err instanceof ChdfError && err.code === "E-TYPE");
console.log("CONSUMER_ESM_OK");
`,
    );

    const esmOut = execFileSync(process.execPath, [join(consumer, "smoke.mjs")], {
      cwd: consumer,
      encoding: "utf8",
    });
    assert.ok(esmOut.includes("CONSUMER_ESM_OK"), esmOut);

    // 4. Executable CLI check (`dist/cli.js --help` directly and via npm-style `.bin/chdf` symlink).
    const cliOut = execFileSync(process.execPath, [join(pkgDir, "dist", "cli.js"), "--help"], {
      cwd: consumer,
      encoding: "utf8",
    });
    assert.match(cliOut, /Usage: chdf <command>/);
    assert.match(cliOut, /^\s+pull\s+/m);
    assert.match(cliOut, /^\s+seal\s+/m);

    const binDir = join(consumer, "node_modules", ".bin");
    const binLink = join(binDir, "chdf");
    mkdirSync(binDir, { recursive: true });
    symlinkSync("../@chdf/chdf/dist/cli.js", binLink);
    const symlinkOut = execFileSync(binLink, ["--help"], {
      cwd: consumer,
      encoding: "utf8",
    });
    assert.match(symlinkOut, /Usage: chdf <command>/);
    assert.match(symlinkOut, /^\s+pull\s+/m);
    assert.match(symlinkOut, /^\s+seal\s+/m);

    // 4b. Unpacked consumer CLI check/seal/run against `@chdf/chdf` (`dist/index.js` + `dist/cli.js` shared chunks, #414).
    const cliQueriesPath = join(consumer, "cli-queries.mjs");
    writeFileSync(
      cliQueriesPath,
      `import { desc, now, param, t, tableRef, toLocal } from "@chdf/chdf";
import { fromCsv } from "@chdf/chdf/io";

export const recent = tableRef("market", "trades", {
  sym: t.String,
  ts: t.DateTime64(3, "UTC"),
  price: t.Float64,
})
  .filter((r) => [r.sym.eq(param("sym", t.String)), r.ts.le(now())])
  .select("sym", "price");

export const localTop = toLocal(fromCsv("sym,price\\nAAPL,185\\nNVDA,130\\nMSFT,420\\n"))
  .filter((r) => r.price.ge(150))
  .sortBy(desc("price"));
`,
      "utf8",
    );
    const checkOut = execFileSync(binLink, ["check", cliQueriesPath, "--now", "2026-10-05T14:30:00Z"], {
      cwd: consumer,
      encoding: "utf8",
    });
    assert.match(checkOut, /ok\s+recent\s+plan=/, checkOut);
    assert.match(checkOut, /Checked 1 query\(ies\): 1 ok, 0 failed\./, checkOut);

    const sealOutDir = join(consumer, "sealed-out");
    const sealOut = execFileSync(binLink, ["seal", cliQueriesPath, "--target", "handlers", "--out", sealOutDir], {
      cwd: consumer,
      encoding: "utf8",
    });
    assert.match(sealOut, /Sealed 1 query\(ies\) \[handlers\]/, sealOut);
    assert.equal(existsSync(join(sealOutDir, "manifest.json")), true);
    assert.equal(existsSync(join(sealOutDir, "handlers.xml")), true);

    const runLocalOut = execFileSync(binLink, ["run", cliQueriesPath, "localTop", "--json"], {
      cwd: consumer,
      encoding: "utf8",
    });
    const runLocalRows = JSON.parse(runLocalOut) as { sym: string; price: number }[];
    assert.deepEqual(
      runLocalRows.map((r) => r.sym),
      ["MSFT", "AAPL"],
    );

    // 5a. Browser esbuild bundle of browser-safe entry points (`@chdf/chdf`, `@chdf/chdf/sealed`, `@chdf/chdf/arrow`).
    writeFileSync(
      join(consumer, "browser-entry.js"),
      `export { tableRef, t, count, createModel, summarize, toSource, parseSource, ts, exact, toLocal } from "@chdf/chdf";
export { createSealedClient } from "@chdf/chdf/sealed";
export { walkArrowStream } from "@chdf/chdf/arrow";
`,
    );
    const browserBundle = await esbuild({
      entryPoints: [join(consumer, "browser-entry.js")],
      bundle: true,
      minify: true,
      format: "esm",
      platform: "browser",
      target: "es2022",
      write: false,
      logLevel: "silent",
    });
    const fullGzip = gzipSync(browserBundle.outputFiles[0]!.contents).byteLength;
    assert.ok(browserBundle.outputFiles[0]!.contents.byteLength > 10_000);

    // 5b. Tree-shaking check: minimal `{ tableRef, t }` consumer drops folded pure modules while retaining `registerArrowCodec`.
    writeFileSync(join(consumer, "minimal-entry.js"), `export { tableRef, t } from "@chdf/chdf";\n`);
    const [minimalUnmin, minimalMin] = await Promise.all([
      esbuild({
        entryPoints: [join(consumer, "minimal-entry.js")],
        bundle: true,
        minify: false,
        format: "esm",
        platform: "browser",
        target: "es2022",
        write: false,
        metafile: true,
        logLevel: "silent",
      }),
      esbuild({
        entryPoints: [join(consumer, "minimal-entry.js")],
        bundle: true,
        minify: true,
        format: "esm",
        platform: "browser",
        target: "es2022",
        write: false,
        logLevel: "silent",
      }),
    ]);
    const minimalText = minimalUnmin.outputFiles[0]!.text;
    assert.ok(minimalText.includes("registerArrowCodec"), "minimal consumer must retain automatic ArrowStream registration via sideEffects");
    for (const folded of ["createModel", "semanticOverlay", "LocalFrameImpl", "toSource", "parseSource", "ohlcvImpl", "exactVarImpl"]) {
      assert.equal(minimalText.includes(folded), false, `minimal { tableRef, t } consumer must tree-shake out ${folded}`);
    }
    const minimalGzip = gzipSync(minimalMin.outputFiles[0]!.contents).byteLength;
    assert.ok(minimalGzip < fullGzip - 30_000, `expected minimal consumer (${minimalGzip} B) to tree-shake >=30 kB vs full (${fullGzip} B)`);

    // 5c. Sealed-only browser bundle pulls zero Arrow/Flechette and zero compiler code.
    writeFileSync(join(consumer, "sealed-entry.js"), `export { createSealedClient, verifyManifest } from "@chdf/chdf/sealed";\n`);
    const sealedBundle = await esbuild({
      entryPoints: [join(consumer, "sealed-entry.js")],
      bundle: true,
      minify: false,
      format: "esm",
      platform: "browser",
      target: "es2022",
      write: false,
      metafile: true,
      logLevel: "silent",
    });
    const sealedInputs = Object.keys(sealedBundle.metafile.inputs);
    assert.equal(sealedInputs.some((p) => p.endsWith("/dist/arrow.js") || p.endsWith("/dist/index.js")), false, `sealed consumer pulled arrow/index: ${sealedInputs.join(", ")}`);
    assert.equal(sealedBundle.outputFiles[0]!.text.includes("registerArrowCodec"), false, "sealed consumer must not pull registerArrowCodec");

    // 5d. Published domain-pack tree-shaking (#668): single-export imports across all 7 packs drop
    // unused sibling transforms and keep `{ sharpe }` strictly below the 40 KB gzip ceiling.
    const packShake = await verifyPackTreeShaking(consumer, {
      specifierPrefix: "@chdf/chdf/packs/",
      platform: "browser",
    });
    const qfShake = packShake.find((m) => m.pack === "qf");
    assert.ok(qfShake, "missing qf pack tree-shaking measurement");
    assert.ok(qfShake.singleGzip < 40_000, `expected @chdf/chdf/packs/qf { sharpe } < 40 KB gzip, got ${qfShake.singleGzip}`);
    assert.ok(qfShake.singleGzip < qfShake.fullGzip * 0.6, `expected @chdf/chdf/packs/qf { sharpe } (${qfShake.singleGzip} B) < 60% of full (${qfShake.fullGzip} B)`);

    // 6. Consumer TypeScript type-check against BOTH TS 5.0 (floor) and TS 7.0 (current)!
    writeFileSync(
      join(consumer, "types-smoke.ts"),
      `import {
  ChdfError,
  count,
  createModel,
  exact,
  now,
  param,
  parseSource,
  summarize,
  t,
  tableRef,
  toLocal,
  toSource,
  ts,
  type ColType,
  type CompiledQuery,
  type LocalFrame,
  type SchemaOfSpec,
  type TArray,
  type TFloat,
  type TInt,
  type TStr,
  type Table,
} from "@chdf/chdf";
import type { ChdbModuleLike, ChdbSessionLike, ChdbTransportOptions, ConnectLocalOptions, LocalConnection } from "@chdf/chdf/chdb";
import { snapshotFromTables, type SeedCatalogResult } from "@chdf/chdf/ddl";
import { fromArrow, fromCsv, fromJson, fromRows, fromTsv } from "@chdf/chdf/io";
import { guide } from "@chdf/chdf/guide";
import {
  arrowCodec,
  walkArrowStream,
  checkArrowFraming,
  createArrowBatchDecoder,
  type ArrowMessageSpan,
  type ArrowWalkResult,
} from "@chdf/chdf/arrow";
import { verifyManifest, createSealedClient } from "@chdf/chdf/sealed";
import { seal, pruneHashes } from "@chdf/chdf/seal";
import {
  qf,
  bsPrice,
  bsGreeks,
  withBsGreeks,
  diff,
  grad,
  solveRoot,
  impliedVol,
  executionVsMid,
  drawdown,
  realizedVol,
  sharpe,
  forwardVol,
  eventVol,
  cleanVol,
  weightedVega,
  straddleApprox,
  impliedDailyMove,
  normalizedSkew,
  vrp,
  optionPnlDecomp,
  volRegime,
  parkinsonVol,
  volDrag,
  kellyFraction,
  bondPrice,
  bondMetrics,
  bondYtm,
  forwardRate,
  yieldButterfly,
  curveButterfly,
  carryRolldown,
  creditTriangle,
  cdsBasis,
  dts,
  zSpread,
  mertonCredit,
  mertonInvert,
  volTargetWeights,
  portfolioReturns,
  rollingBeta,
  sortino,
  calmar,
  informationRatio,
  varHistorical,
  cvar,
  skewness,
  kurtosis,
  cagr,
  maxDrawdownDuration,
  stressGrid,
  type BsGreeks,
  type WithBsGreeksOptions,
  type QfFloatExpr,
  type EventVolResult,
  type OptionPnlDecompResult,
  type KellyResult,
  type BondMetrics,
  type CurveButterflyResult,
  type CarryRolldownResult,
  type CreditTriangleResult,
  type MertonCreditResult,
} from "@chdf/chdf/packs/qf";
import {
  otel,
  traceRoles,
  logRoles,
  withDurationMs,
  rootSpans,
  errorSpans,
  slowSpans,
  redMetrics,
  apdex,
  sloSummary,
  traceSummary,
  serviceDependencies,
  logSummary,
  correlateLogs,
} from "@chdf/chdf/packs/otel";
import {
  macro,
  vintageAsOf,
  vintageRoles,
  balanceSheetRoles,
  macroSurprise,
  macroQuadrant,
  regimeAttribution,
  debtDynamics,
  debtServiceRatio,
  maturityWall,
  creditFundamentals,
  fisherRealRate,
  breakevenInflation,
  forwardInflation,
  fedFundsImpliedMove,
  realExchangeRate,
  fxCarry,
  convertCurrency,
  type MacroFloatExpr,
  type DebtDynamicsResult,
  type CreditFundamentalsResult,
  type FedFundsImpliedMoveResult,
  type RealExchangeRateResult,
  type FxCarryResult,
} from "@chdf/chdf/packs/macro";
import {
  futures,
  rollYield,
  convenienceYield,
  calendarSpread,
  futuresButterfly,
  curveButterfly as futuresCurveButterfly,
  continuousReturns,
  futuresReturnDecomp,
  panamaAdjust,
  crackSpread,
  soybeanCrush,
  oilshare,
  cattleCrush,
  sparkSpread,
  darkSpread,
  sofrFutures,
  treasuryBasis,
  cheapestToDeliver,
  physicalBasis,
  seasonalZScore,
  cotIndex,
  type FuturesFloatExpr,
  type RollYieldResult,
  type FuturesReturnDecompResult,
  type SofrFuturesResult,
  type TreasuryBasisResult,
} from "@chdf/chdf/packs/futures";
import {
  analytics,
  eventRoles,
  funnel,
  retention,
  sessionize,
  dauMau,
  attribution,
  abTest,
  type AnalyticsNamespace,
} from "@chdf/chdf/packs/analytics";
import {
  genai,
  genaiRoles,
  withGenAiAttrs,
  tokenUsage,
  costAttribution,
  latencyMetrics,
  evalSummary,
  agentTraceTree,
  type GenAiNamespace,
} from "@chdf/chdf/packs/genai";
import {
  ops,
  queryLogSummary,
  slowQueries,
  fullScanQueries,
  partHealth,
  columnCompression,
  stuckMutations,
  activeMerges,
  type OpsNamespace,
} from "@chdf/chdf/packs/ops";

const trades = tableRef("market", "trades", {
  sym: t.String,
  ts: t.DateTime64(3, "UTC"),
  price: t.Int64,
  qty: t.Int64,
});

const q = trades.groupBy("sym").agg((r) => ({
  n: count(),
  v: exact.var(r.price),
  wa: exact.wavg(r.price, r.qty),
  sh: sharpe({ returns: r.price }),
  so: sortino({ returns: r.price, riskFree: 0, mar: 0 }),
  ca: calmar({ returns: r.price, drawdown: r.qty }),
  ir: informationRatio({ returns: r.price, benchmark: r.qty }),
}));
const compiled: CompiledQuery = q.sql();
const src: string = toSource(q.toIR());
parseSource(src, { mode: "safe" });
const bars = trades.pipe(ts.ohlcv({ on: "ts", every: "5m", price: "price", size: "qty", by: "sym", orderBy: "ts" }));
const g: string = guide();
const m = createModel({ market: { trades } });
summarize(trades, { by: "sym", measures: { n: count() } });
const out = seal({ bySym: trades.filter((r) => r.sym.eq(param("s"))).select("sym", "price") }, { target: "handlers" });
const manifest = verifyManifest(out.manifest);
pruneHashes([manifest], []);
createSealedClient(manifest, { url: "https://example.invalid" });
const useLocal = (tbl: Table<SchemaOfSpec<{ sym: typeof t.String; price: typeof t.Int64 }>>): LocalFrame<SchemaOfSpec<{ sym: typeof t.String }>> =>
  toLocal(tbl).select("sym");
const w: ArrowWalkResult = walkArrowStream(new Uint8Array(0));
const end: ArrowWalkResult["end"] = w.end;
const at: number = w.at;
const first: ArrowMessageSpan | undefined = w.messages[0];
void first?.at;
void first?.kind;
void first?.metaLength;
void first?.bodyLength;
void first?.next;
const framingErr: string | null = checkArrowFraming(new Uint8Array(0));
const qfCheck = trades.assign((r) => {
  const greeks: BsGreeks = bsGreeks({ spot: r.price, strike: 100, rate: 0.05, vol: 0.2, time: 1 });
  const dp: QfFloatExpr = diff(bsPrice({ spot: r.price, strike: 100, rate: 0.05, vol: 0.2, time: 1 }), "price");
  const gr = grad(r.price.mul(r.qty), ["price", "qty"] as const);
  const ev: EventVolResult = eventVol({ termVol: 0.36, baseVol: 0.24, termDays: 40 });
  const pnl: OptionPnlDecompResult = optionPnlDecomp({
    spot: r.price,
    dSpot: 1,
    vol: 0.2,
    dVol: 0.01,
    dt: 1 / 252,
    delta: greeks.delta,
    gamma: greeks.gamma,
    vega: greeks.vega,
    theta: greeks.theta,
    vanna: greeks.vanna,
    volga: greeks.volga,
  });
  const kelly: KellyResult = kellyFraction({ expectedReturn: 0.12, vol: 0.2, riskFree: 0.04, fraction: 0.5, maxLeverage: 2 });
  const bm: BondMetrics = bondMetrics({ couponRate: 0.05, yield: 0.04, maturity: 10 });
  const fly: CurveButterflyResult = curveButterfly({ short: 0.04, belly: 0.045, long: 0.05 });
  const cr: CarryRolldownResult = carryRolldown({ yield: 0.05, financingRate: 0.04, modifiedDuration: bm.modifiedDuration, rolledYield: 0.045, dt: 0.5 });
  const ct: CreditTriangleResult = creditTriangle({ spread: 0.015, recovery: 0.4, horizon: 5 });
  const mc: MertonCreditResult = mertonCredit({ assetValue: 150, debt: 100, rate: 0.04, assetVol: 0.25, time: 2, drift: 0.08 });
  return {
    delta: greeks.delta,
    vanna: greeks.vanna,
    volga: greeks.volga,
    charm: greeks.charm,
    speed: greeks.speed,
    dp,
    gx: gr.price,
    fwd: forwardVol({ nearVol: 0.4, nearTime: 20 / 365, farVol: 0.42, farTime: 30 / 365 }),
    evVol: ev.eventVol,
    clean: cleanVol({ termVol: 0.36, eventMovePct: ev.eventStraddlePct, termDays: 40 }),
    wv: weightedVega({ vega: greeks.vega, time: 1 }),
    straddle: straddleApprox({ spot: r.price, vol: 0.2, time: 1 }),
    dm: impliedDailyMove({ vol: 0.16, annualize: 256 }).dailyStraddlePct,
    skew: normalizedSkew({ wingVol: 0.25, atmVol: 0.2, spot: r.price, strike: 90, time: 0.25 }).normalizedSkew,
    vrpSpread: vrp({ impliedVol: 0.25, realizedVol: 0.2 }).varSpread,
    varPnl: pnl.variancePnl,
    drag: volDrag({ meanReturn: 0.1, vol: 0.14 }).drag,
    kellyF: kelly.fraction,
    bPx: bondPrice({ couponRate: 0.05, yield: 0.04, maturity: 10 }),
    bConv: bm.convexity,
    fwdRate: forwardRate({ nearRate: 0.04, farRate: 0.05, nearTime: 2, farTime: 5, compounding: "annual" }),
    flyB: fly.butterfly,
    crTotal: cr.total,
    ctHaz: ct.hazardRate,
    basis: cdsBasis({ cdsSpread: 0.014, bondSpread: 0.016 }),
    dtsV: dts({ spreadDuration: 5, spread: 0.015 }),
    mcPd: mc.riskNeutralPd,
  };
});
const bsOpts: WithBsGreeksOptions = { spot: "price", strike: 100, rate: 0.05, vol: 0.2, time: 1, prefix: "bs_" };
const qfPiped = trades
  .pipe(drawdown({ value: "price", on: "ts", by: "sym" }))
  .pipe(realizedVol({ price: "price", on: "ts", by: "sym", rows: 5, zeroMean: true }))
  .pipe(volRegime({ price: "price", on: "ts", by: "sym", rows: 10, step: 2 }))
  .pipe(parkinsonVol({ high: "price", low: "qty", on: "ts", by: "sym", rows: 5 }))
  .pipe(withBsGreeks(bsOpts))
  .pipe(solveRoot({ as: "r", f: (r, x) => x.sub(r.price), initial: 1, nullOnNonConverged: true }))
  .pipe(impliedVol({ price: "price", spot: 100, strike: 100, rate: 0.05, time: 1, nullOnNonConverged: false }))
  .pipe(bondYtm({ price: "price", couponRate: 0.05, maturity: 5, nullOnNonConverged: true }))
  .pipe(zSpread({ price: "price", couponRate: 0.05, maturity: 5, zeroRate: 0.03, nullOnNonConverged: true }))
  .pipe(zSpread({ price: "price", cashFlows: [{ time: 1, cashFlow: 105, zeroRate: 0.04 }], nullOnNonConverged: false }))
  .pipe(volTargetWeights({ price: "price", on: "ts", by: "sym", rows: 5, targetVol: 0.12, maxLeverage: 2 }))
  .pipe(rollingBeta({ assetReturn: "price", factorReturn: "qty", on: "ts", by: "sym", rows: 5 }));
const spans = tableRef("otel", "otel_traces", {
  Timestamp: t.DateTime64(9, "UTC"),
  TraceId: t.String,
  SpanId: t.String,
  ParentSpanId: t.String,
  ServiceName: t.String,
  Duration: t.Int64,
  StatusCode: t.String,
});
const otelLogs = tableRef("otel", "otel_logs", {
  Timestamp: t.DateTime64(9, "UTC"),
  TraceId: t.String,
  SpanId: t.String,
  ServiceName: t.String,
  SeverityNumber: t.Int32,
});
const otelCheck = [
  spans.withRoles(traceRoles()).pipe(rootSpans()).pipe(errorSpans()).pipe(withDurationMs()),
  spans.pipe(slowSpans({ thresholdMs: 100, perService: 5 })),
  spans.pipe(redMetrics({ every: "1m" })),
  spans.groupBy("ServiceName").agg((r) => ({ score: apdex({ duration: r.Duration, status: r.StatusCode, targetMs: 100 }) })),
  spans.pipe(sloSummary({ objective: 0.99 })),
  spans.pipe(traceSummary()),
  serviceDependencies(spans),
  otelLogs.withRoles(logRoles()).pipe(logSummary({ every: "5m" })),
  correlateLogs(spans, otelLogs, { bySpan: true }),
];
const macroMkt = tableRef("macro", "mkt", {
  country: t.String,
  date: t.Date,
  ret: t.Float64,
  growth: t.Float64,
  inflation: t.Float64,
  debt: t.Float64,
  gdp: t.Float64,
});
const macroVint = tableRef("macro", "vint", {
  country: t.String,
  period_date: t.Date,
  published_at: t.Date,
  val: t.Float64,
});
const macroSched = tableRef("macro", "sched", {
  issuer: t.String,
  yr: t.UInt16,
  principal: t.Float64,
  coupon: t.Float64,
});
const macroCheck = [
  vintageAsOf(macroMkt, macroVint.withRoles(vintageRoles({ entityKeys: ["country"], value: "val" })), { by: "country", latestPeriod: true, strictBefore: false }),
  macroMkt.withRoles(balanceSheetRoles({ entityKeys: ["country"], stocks: ["debt"], flows: ["gdp"] })),
  macroMkt
    .pipe(macroSurprise({ actual: "growth", by: "country", on: "date", rows: 6 }))
    .assign((r) => {
      const dd: DebtDynamicsResult = debtDynamics({ debtToGdp: r.debt, nominalRate: 0.04, nominalGrowth: 0.05 });
      const dsr: MacroFloatExpr = debtServiceRatio({ debtToIncome: r.debt, rate: 0.03, maturityYears: 18, periodsPerYear: 4 });
      const cf: CreditFundamentalsResult = creditFundamentals({ ebitda: r.gdp, interestExpense: 10, totalDebt: r.debt, equity: 100 });
      const ff: FedFundsImpliedMoveResult = fedFundsImpliedMove({ futuresPrice: 95.5, preMeetingRate: 0.045, meetingDay: 15, daysInMonth: 30 });
      const rfx: RealExchangeRateResult = realExchangeRate({ nominalFx: 1.1, foreignPrice: 120, domesticPrice: 100, pppBaseline: 1.2 });
      const carry: FxCarryResult = fxCarry({ domesticRate: 0.05, foreignRate: 0.03, spot: 1.1, forward: 1.12, time: 1, quoteConvention: "pair_base_quote" });
      return {
        q: macroQuadrant({ growth: r.growth, inflation: r.inflation }),
        sb: dd.snowball,
        dsr,
        ic: cf.interestCoverage,
        fr: fisherRealRate({ nominal: 0.05, inflation: 0.02 }),
        bei: breakevenInflation({ nominalYield: 0.05, realYield: 0.025, exact: true }),
        fwd: forwardInflation({ nearRate: 0.022, nearTime: 5, farRate: 0.025, farTime: 10, compounding: "annual" }),
        ffBps: ff.expectedMoveBps,
        ffSteps: ff.expectedSteps,
        realFx: rfx.realFx,
        carryDiff: carry.rateDiffCarry,
      };
    })
    .pipe(regimeAttribution({ regime: "q", returns: "ret", by: "country", minObs: 2, prefix: "r_" })),
  macroSched.pipe(maturityWall({ bucket: "yr", principal: "principal", coupon: "coupon", by: "issuer", refiRate: 0.06 })),
];
const futBars = tableRef("fut", "bars", {
  root: t.String,
  date: t.Date,
  month: t.UInt8,
  contract: t.String,
  close: t.Float64,
  prev_close: t.Nullable(t.Float64),
  long_pos: t.Float64,
  short_pos: t.Float64,
  oi: t.Float64,
});
const futBaskets = tableRef("fut", "baskets", {
  contract: t.String,
  date: t.Date,
  bond_id: t.String,
  clean: t.Float64,
  fut_px: t.Float64,
  cf: t.Float64,
  days: t.Int32,
  repo: t.Float64,
  dv01: t.Float64,
});
const futuresCheck = [
  futBars.pipe(continuousReturns({ close: "close", contract: "contract", prevContractClose: "prev_close", by: "root", orderBy: "date" })),
  futBars.pipe(panamaAdjust({ close: "close", contract: "contract", prevContractClose: "prev_close", by: "root", orderBy: "date" })),
  futBars.pipe(seasonalZScore({ value: "close", seasonKey: "month", by: "root", orderBy: "date", years: 5 })),
  futBars.pipe(cotIndex({ long: "long_pos", short: "short_pos", openInterest: "oi", by: "root", orderBy: "date", rows: 156 })),
  futBaskets.pipe(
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
  ),
  futBars.assign((r) => {
    const ry: RollYieldResult = rollYield({ frontPrice: r.close, backPrice: 78, dt: 0.25 });
    const rd: FuturesReturnDecompResult = futuresReturnDecomp({ spotReturn: 0.05, rollReturn: 0.02, collateralReturn: 0.04 });
    const sf: SofrFuturesResult = sofrFutures({ price: 95.25, contract: "SR3", rateVol: 0.012, t1: 1, t2: 1.25, compounding: "in_arrears" });
    const tb: TreasuryBasisResult = treasuryBasis({ cleanPrice: 99, futuresPrice: 110, conversionFactor: 0.89, interimCoupon: 2, daysFromCouponToDelivery: 30, daysToDelivery: 60, repoRate: 0.045, bondDv01: 0.06 });
    const cy: FuturesFloatExpr = convenienceYield({ spot: 80, future: r.close, rate: 0.04, storageCost: 0.01, time: 0.25 });
    return {
      ry: ry.annualizedRollYield,
      reg: ry.regime,
      cy,
      cs: calendarSpread({ nearPrice: r.close, farPrice: 78, relative: true }),
      bf: futuresButterfly({ front: r.close, belly: 79, back: 78, convention: "wings" }),
      bfAlias: futuresCurveButterfly({ front: r.close, belly: 79, back: 78, convention: "belly" }),
      tot: rd.totalReturn,
      ck: crackSpread({ preset: "3:2:1", crude: r.close, gasoline: 2.5, distillate: 2.6 }),
      ckCustom: crackSpread({ crude: r.close, gasoline: 2.5, distillate: 2.6, crudeRatio: 3, gasRatio: 2, distRatio: 1 }),
      sb: soybeanCrush({ beans: 1200, meal: 350, oil: 48, beanUnits: "cents_per_bu" }),
      os: oilshare({ meal: 350, oil: 48 }),
      cc: cattleCrush({ liveCattle: 1.9, feederCattle: 2.5, corn: 450, cattleUnits: "dollars_per_lb", cornUnits: "cents_per_bu" }),
      sp: sparkSpread({ power: 65, gas: 3.5 }),
      dk: darkSpread({ power: 65, coal: 4, carbon: 70, emissionFactor: 0.9 }),
      fwd: sf.impliedForwardRate,
      irr: tb.impliedRepoRate,
      pb: physicalBasis({ spot: 80, future: r.close, relative: true }),
    };
  }),
];
const anaTsEvents = tableRef("ana", "events", {
  user_id: t.String,
  timestamp: t.DateTime("UTC"),
  event: t.String,
  channel: t.String,
  variant: t.String,
  converted: t.UInt8,
  revenue: t.Float64,
}).withRoles(eventRoles({ event: "event", channel: "channel", variant: "variant", measure: "revenue" }));
const anaNs: AnalyticsNamespace = analytics;
const anaSessStatic = anaTsEvents.pipe(sessionize({ gap: "30m" }));
const anaCheck = [
  anaNs,
  anaSessStatic.select("user_id", "session_num", "session_id"),
  anaTsEvents.pipe(sessionize({ gap: "30m", summarize: true })),
  anaTsEvents.pipe(funnel({ steps: ["view", (r) => r.event!.eq("cart"), { name: "buy", match: "buy" }], window: "1h", by: "channel", mode: "strict_order" })),
  anaTsEvents.pipe(retention({ periods: 7, every: "1d", startEvent: "view", returnEvent: "buy" })),
  anaTsEvents.pipe(dauMau({ by: "channel", approx: true })),
  attribution(anaTsEvents, anaTsEvents, { model: "time_decay", window: "14d", halfLife: "3d", value: "revenue" }),
  anaTsEvents.pipe(abTest({ variant: "variant", control: "control", converted: "converted", alpha: 0.05 })),
  anaTsEvents.pipe(abTest({ variant: "variant", control: "control", metric: "revenue" })),
];
void anaCheck;
const genaiNs: GenAiNamespace = genai;
const opsNs: OpsNamespace = ops;
const genaiTsSpans = tableRef("llm", "spans", {
  Timestamp: t.DateTime("UTC"),
  TraceId: t.String,
  SpanId: t.String,
  ParentSpanId: t.String,
  Duration: t.Int64,
  StatusCode: t.String,
  SpanAttributes: t.Map(t.String, t.String),
}).withRoles(genaiRoles());
const genaiTsPricing = tableRef("llm", "pricing", {
  model: t.String,
  effective_at: t.DateTime("UTC"),
  input_per_1m: t.Float64,
  output_per_1m: t.Float64,
  cache_read_per_1m: t.Float64,
});
const genaiCheck = [
  genaiNs,
  genaiTsSpans.pipe(withGenAiAttrs({ ttftUnit: "ms" })),
  genaiTsSpans.pipe(withGenAiAttrs()).pipe(tokenUsage({ every: "1h" })),
  costAttribution(genaiTsSpans.pipe(withGenAiAttrs()), genaiTsPricing, { currency: "USD", summarize: true }),
  genaiTsSpans.pipe(withGenAiAttrs()).pipe(latencyMetrics()),
  tableRef("llm", "evals", { model: t.String, score: t.Float64 }).pipe(evalSummary({ passThreshold: 0.7 })),
  genaiTsSpans.pipe(withGenAiAttrs()).pipe(agentTraceTree()),
];
const opsCheck = [
  opsNs,
  queryLogSummary({ window: "1h", by: "chdf", chdfOnly: true }),
  slowQueries({ thresholdMs: 1000 }),
  fullScanQueries({ minReadRows: 100_000, maxSelectivity: 0.01 }),
  partHealth({ warnParts: 300 }),
  columnCompression({ minBytes: 1024 }),
  stuckMutations({ onlyFailed: true }),
  activeMerges({ onlyMutations: false }),
];
void [genaiCheck, opsCheck];
// #392: verify static output schema preservation (no DynamicSchema, zero '!' downstream) & concrete TInt/Float32/Decimal widening on both TS 5.0 floor and TS 7.0 current.
type AssertNotDynamic<F> = F extends { readonly c: infer R } ? (string extends keyof R ? never : true) : never;
const _anaSessNotDyn: AssertNotDynamic<typeof anaSessStatic> = true;
void _anaSessNotDyn;

const wideNums = tableRef("wide", "nums", {
  sym: t.String,
  ts: t.DateTime64(3, "UTC"),
  i8: t.Int8,
  u16: t.UInt16,
  i32: t.Int32,
  i64: t.Int64,
  f32: t.Float32,
  f64: t.Float64,
  dec: t.Decimal(18, 2),
});
const wideQuotes = tableRef("wide", "quotes", {
  sym: t.String,
  ts: t.DateTime64(3, "UTC"),
  bid: t.Float64,
  ask: t.Float64,
});
const wideExprCheck = wideNums.assign((r) => ({
  bs: bsPrice({ spot: r.i32, strike: r.u16, rate: 0.05, vol: r.f32, time: r.i8 }),
  bsDesk: bsGreeks({ spot: r.i32, strike: r.u16, rate: 0.05, vol: r.f32, time: r.i8, convention: "desk" }).vega,
  ybf: yieldButterfly({ short: 0.04, belly: 0.045, long: 0.05, convention: "wings" }).butterfly,
  ctRn: creditTriangle({ spread: r.f32, recovery: 0.4, horizon: 5 }).riskNeutralPd,
  bond: bondPrice({ couponRate: 0.05, yield: 0.04, maturity: r.i8, face: r.dec, frequency: r.u16 }),
  quad: macroQuadrant({ growth: r.i32, inflation: r.f32, growthThreshold: r.u16 }),
  snowball: debtDynamics({ debtToGdp: r.dec, nominalRate: 0.04, nominalGrowth: 0.05 }).snowball,
  ff: fedFundsImpliedMove({ futuresPrice: r.f32, preMeetingRate: 0.045, meetingDay: r.u16, daysInMonth: r.i32 }).expectedMoveBps,
  ry: rollYield({ frontPrice: r.i32, backPrice: r.u16, dt: 0.25 }).annualizedRollYield,
  tb: treasuryBasis({ cleanPrice: r.dec, futuresPrice: r.f32, conversionFactor: 0.89, daysToDelivery: r.u16, repoRate: 0.04 }).impliedRepoRate,
  ck: crackSpread({ preset: "3:2:1", crude: r.i64, gasoline: 2.5, distillate: 2.6 }),
}));
const otelWide = wideNums.groupBy("sym").agg((r) => ({
  score: apdex({ duration: r.i32, targetMs: 100 }),
}));

// qf Frame/FrameFn static schemas (inline literal options keep exact closed schemas).
const qfStaticChain = trades
  .pipe(drawdown({ value: "price", on: "ts", by: "sym", prefix: "eq_" }))
  .pipe(maxDrawdownDuration({ value: "price", orderBy: "ts", by: "sym", prefix: "dd_" }))
  .pipe(realizedVol({ price: "price", on: "ts", by: "sym", rows: 5, as: "rv5" }))
  .pipe(volRegime({ price: "price", on: "ts", by: "sym", rows: 10, step: 2 }))
  .pipe(parkinsonVol({ high: "price", low: "qty", on: "ts", by: "sym", rows: 5 }))
  .pipe(withBsGreeks({ spot: "price", strike: 100, rate: 0.05, vol: 0.2, time: 1, convention: "desk", prefix: "g_" }))
  .pipe(solveRoot({ as: "root_x", f: (r, x) => x.sub(r.price), initial: 1 }))
  .pipe(impliedVol({ price: "price", spot: 100, strike: 100, rate: 0.05, time: 1, as: "iv_out" }))
  .pipe(bondYtm({ price: "price", couponRate: 0.05, maturity: 5 }))
  .pipe(zSpread({ price: "price", couponRate: 0.05, maturity: 5, zeroRate: 0.03 }))
  .pipe(volTargetWeights({ returns: "price", on: "ts", by: "sym", rows: 5, targetVol: 0.12, lagWeights: 1 }))
  .pipe(rollingBeta({ assetReturn: "price", factorReturn: "qty", on: "ts", by: "sym", rows: 5 }))
  .pipe(mertonInvert({ equityValue: "price", equityVol: 0.35, debt: 50, rate: 0.04, time: 1, prefix: "kmv_" }));
const _qfStaticOk: AssertNotDynamic<typeof qfStaticChain> = true;
const qfDownstream = qfStaticChain.assign((r) => ({
  s: r.price
    .add(r.eq_drawdown_pct)
    .add(r.dd_underwater_bars)
    .add(r.dd_max_underwater_bars)
    .add(r.rv5)
    .add(r.trend_ratio)
    .add(r.parkinson_vol)
    .add(r.g_delta)
    .add(r.root_x)
    .add(r.iv_out)
    .add(r.ytm)
    .add(r.z_spread)
    .add(r.weight)
    .add(r.leverage)
    .add(r.scaled_weight)
    .add(r.beta)
    .add(r.kmv_asset_value)
    .add(r.kmv_asset_vol)
    .add(r.kmv_distance_to_default)
    .add(r.kmv_risk_neutral_pd),
  conv: r.kmv_converged,
}));
const qfTailAggs = wideNums.groupBy("sym").agg((r) => ({
  v95: varHistorical({ returns: r.f64, confidence: 0.95 }),
  sk: skewness({ returns: r.f32 }),
  ku: kurtosis({ returns: r.f64, excess: true }),
  cg: cagr({ returns: r.f64, annualize: 252 }),
}));
const _qfTailAggsOk: AssertNotDynamic<typeof qfTailAggs> = true;
const qfCvarStatic = wideNums.pipe(cvar({ returns: "f64", by: "sym", confidence: 0.95, prefix: "t_" }));
const _qfCvarOk: AssertNotDynamic<typeof qfCvarStatic> = true;
const qfCvarDown = qfCvarStatic.assign((r) => ({ s: r.t_var.add(r.t_cvar).add(r.t_tail_obs) }));
const qfPortStatic = qfStaticChain.pipe(
  portfolioReturns({ returns: "price", weight: "scaled_weight", asset: "sym", orderBy: "ts", volRows: 5, prefix: "p_" }),
);
const _qfPortOk: AssertNotDynamic<typeof qfPortStatic> = true;
const qfPortDown = qfPortStatic.assign((r) => ({
  s: r.p_gross_return.add(r.p_turnover).add(r.p_cost).add(r.p_net_return).add(r.p_nav).add(r.p_gross_leverage).add(r.p_realized_vol).add(r.p_diversification_ratio),
}));
const sgHoldings = tableRef("sg", "holdings", {
  book: t.String,
  mv: t.Float64,
  dv01: t.Float64,
  conv: t.Float64,
  cs01: t.Float64,
  delta: t.Float64,
  gamma: t.Float64,
  vega: t.Float64,
  fx: t.Float64,
});
const sgScenarios = tableRef("sg", "scenarios", {
  scenario: t.String,
  rate_bp: t.Float64,
  spread_bp: t.Float64,
  eq_pct: t.Float64,
  vol_pts: t.Float64,
  fx_pct: t.Float64,
});
const qfStressStatic = stressGrid(sgHoldings, sgScenarios, {
  marketValue: "mv",
  scenario: "scenario",
  dv01: "dv01",
  convexity: "conv",
  cs01: "cs01",
  delta: "delta",
  gamma: "gamma",
  vega: "vega",
  fxExposure: "fx",
  rateShockBps: "rate_bp",
  spreadShockBps: "spread_bp",
  equityShockPct: "eq_pct",
  volShockPts: "vol_pts",
  fxShockPct: "fx_pct",
  groupBy: ["scenario", "book"] as const,
  prefix: "s_",
});
const _qfStressOk: AssertNotDynamic<typeof qfStressStatic> = true;
const qfStressDown = qfStressStatic.assign((r) => ({
  s: r.s_rate_pnl.add(r.s_credit_pnl).add(r.s_equity_pnl).add(r.s_vol_pnl).add(r.s_fx_pnl).add(r.s_total_pnl),
}));
const qfExecStatic = executionVsMid(wideNums, wideQuotes, { on: "sym", time: ["ts", "ts"], price: "f64", bid: "bid", ask: "ask" });
const _qfExecOk: AssertNotDynamic<typeof qfExecStatic> = true;
const qfExecDown = qfExecStatic.assign((r) => ({ s: r.slippage_bps.add(r.mid).add(r.f64) }));

// macro Frame/FrameFn static schemas.
const macroVintStatic = vintageAsOf(macroMkt, macroVint, { by: "country" });
const _macroVintOk: AssertNotDynamic<typeof macroVintStatic> = true;
const macroVintDown = macroVintStatic.assign((r) => ({ s: r.val.add(r.growth) }));
const macroSurpStatic = macroMkt.pipe(macroSurprise({ actual: "growth", by: "country", on: "date", rows: 6, prefix: "gdp_" }));
const _macroSurpOk: AssertNotDynamic<typeof macroSurpStatic> = true;
const macroSurpDown = macroSurpStatic.assign((r) => ({
  s: r.gdp_surprise.add(r.gdp_surprise_z).add(r.growth),
  q: macroQuadrant({ growth: r.gdp_surprise_z, inflation: r.inflation }),
}));
const macroAttrStatic = macroSurpDown.pipe(regimeAttribution({ regime: "q", returns: "ret", by: "country" }));
const _macroAttrOk: AssertNotDynamic<typeof macroAttrStatic> = true;
const macroAttrDown = macroAttrStatic.filter((r) => r.obs.gt(0)).assign((r) => ({ s: r.sharpe.add(r.ann_return).add(r.cagr) }));
const macroWallStatic = macroSched.pipe(maturityWall({ bucket: "yr", principal: "principal", coupon: "coupon", by: "issuer", refiRate: 0.06 }));
const _macroWallOk: AssertNotDynamic<typeof macroWallStatic> = true;
const macroWallDown = macroWallStatic.assign((r) => ({ s: r.maturing_principal.add(r.rate_reset_shock).add(r.share_of_total) }));
const fxPos = tableRef("fx", "pos", {
  asset: t.String,
  ccy: t.String,
  date: t.Date,
  mv: t.Float64,
  loc_ret: t.Float64,
});
const fxTable = tableRef("fx", "rates", {
  ccy: t.String,
  time: t.Date,
  spot: t.Float64,
  carry: t.Float64,
});
const macroFxStatic = convertCurrency(fxPos, fxTable, {
  value: "mv",
  currency: "ccy",
  asOf: "date",
  baseCurrency: "USD",
  localReturn: "loc_ret",
  carryRate: "carry",
  as: "mv_usd",
});
const _macroFxOk: AssertNotDynamic<typeof macroFxStatic> = true;
const macroFxDown = macroFxStatic.assign((r) => ({
  s: r.mv_usd.add(r.fx_rate).add(r.local_return).add(r.fx_return).add(r.unhedged_return).add(r.hedged_return),
}));

// futures FrameFn static schemas.
const futContStatic = futBars.pipe(continuousReturns({ close: "close", contract: "contract", prevContractClose: "prev_close", by: "root", orderBy: "date", prefix: "c_" }));
const _futContOk: AssertNotDynamic<typeof futContStatic> = true;
const futContDown = futContStatic.filter((r) => r.c_roll_flag.eq(false)).assign((r) => ({ s: r.c_return.add(r.c_index_level).add(r.close) }));
const futPanStatic = futBars.pipe(panamaAdjust({ close: "close", contract: "contract", prevContractClose: "prev_close", by: "root", orderBy: "date", as: "adj_close" }));
const _futPanOk: AssertNotDynamic<typeof futPanStatic> = true;
const futPanDown = futPanStatic.assign((r) => ({ s: r.adj_close.sub(r.close) }));
const futCtdStatic = futBaskets.pipe(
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
const _futCtdOk: AssertNotDynamic<typeof futCtdStatic> = true;
const futCtdDown = futCtdStatic.assign((r) => ({ s: r.implied_repo_rate.add(r.net_basis).add(r.futures_dv01) }));
const futSeasStatic = futBars.pipe(seasonalZScore({ value: "close", seasonKey: "month", by: "root", orderBy: "date", years: 5, prefix: "s_" }));
const _futSeasOk: AssertNotDynamic<typeof futSeasStatic> = true;
const futSeasDown = futSeasStatic.assign((r) => ({ s: r.s_seasonal_z.add(r.s_seasonal_pct).add(r.s_seasonal_mean).add(r.close) }));
const futCotStatic = futBars.pipe(cotIndex({ long: "long_pos", short: "short_pos", openInterest: "oi", by: "root", orderBy: "date", rows: 156, prefix: "cot_" }));
const _futCotOk: AssertNotDynamic<typeof futCotStatic> = true;
const futCotDown = futCotStatic.assign((r) => ({ s: r.cot_cot_index.add(r.cot_net_pct_oi).add(r.close) }));

// #376, #414: verify now(), ChdfError runtime-matched shape, and typed ChdbModuleLike/ChdbSessionLike.
const nowExpr = now();
const errSample = new ChdfError("E-SERVER", "boom", {
  suggestion: "retry",
  verb: 1,
  expression: "r.price.add(1)",
  server: { code: 62, message: "syntax", queryId: "q-smoke" },
});
const errSuggestion: string = errSample.suggestion;
const errServer = errSample.server;
const errExpr: string | undefined = errSample.expression;
const errVerb: number | undefined = errSample.verb;
const errPath = errSample.path;
const errEst = errSample.estimate;
// @ts-expect-error ChdfError has no \`fix\` property (#414)
const errNoFix = errSample.fix;
const chdbMod: ChdbModuleLike | undefined = undefined;
const chdbSess: ChdbSessionLike | undefined = undefined;
const chdbTOpts: ChdbTransportOptions = { chdbModule: chdbMod };
const chdbCOpts: ConnectLocalOptions = { chdbModule: chdbMod };

// #734 (ADR 0241): packed tarball @chdf/chdf/io declaration parity & LocalConnection.seedCatalog()
type Exact<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : never;
type TblSchema<Tbl> = Tbl extends Table<infer S> ? S : never;
const ioParityTarball = (bytes: Uint8Array, conn: LocalConnection) => {
  const rTbl = fromRows([{ price: 185.5, qty: 10, tags: ["a"] }]);
  const _rPrice: Exact<TblSchema<typeof rTbl>["price"], ColType<TFloat, false>> = true;
  const _rTags: Exact<TblSchema<typeof rTbl>["tags"], ColType<TArray<TStr, false>, false>> = true;
  const jTbl = fromJson([{ price: 185.5 }]);
  const _jPrice: Exact<TblSchema<typeof jTbl>["price"], ColType<TFloat, false>> = true;
  const cTbl = fromCsv("type,sales\\ndetached,250");
  const _cKeys: Exact<keyof TblSchema<typeof cTbl>, "type" | "sales"> = true;
  // @ts-expect-error packed fromCsv rejects unknown column
  cTbl.col("typo");
  const tTbl = fromTsv("type\\tsales\\ndetached\\t250");
  const _tKeys: Exact<keyof TblSchema<typeof tTbl>, "type" | "sales"> = true;
  const aTbl = fromArrow(bytes, { columns: { id: t.Int64 } });
  const _aId: Exact<TblSchema<typeof aTbl>["id"], ColType<TInt<64, true>, false>> = true;
  const seededP: Promise<SeedCatalogResult> = conn.seedCatalog(snapshotFromTables([]), { localEngines: true });
  return [_rPrice, _rTags, _jPrice, _cKeys, _tKeys, _aId, seededP];
};

void [
  ChdfError, compiled, bars, g, m, arrowCodec, useLocal, end, at, framingErr, createArrowBatchDecoder,
  nowExpr, errSuggestion, errServer, errExpr, errVerb, errPath, errEst, errNoFix, chdbSess, chdbTOpts, chdbCOpts, ioParityTarball,
  qf, qfCheck, qfPiped, otel, otelCheck, macro, macroCheck, futures, futuresCheck,
  wideExprCheck, otelWide,
  _qfStaticOk, qfDownstream, _qfTailAggsOk, qfTailAggs, _qfCvarOk, qfCvarDown, _qfPortOk, qfPortDown, _qfStressOk, qfStressDown, _qfExecOk, qfExecDown,
  _macroVintOk, macroVintDown, _macroSurpOk, macroSurpDown, _macroAttrOk, macroAttrDown, _macroWallOk, macroWallDown, _macroFxOk, macroFxDown,
  _futContOk, futContDown, _futPanOk, futPanDown, _futCtdOk, futCtdDown, _futSeasOk, futSeasDown, _futCotOk, futCotDown,
];
`,
    );
    writeFileSync(
      join(consumer, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          noEmit: true,
          strict: true,
          target: "es2022",
          module: "nodenext",
          moduleResolution: "nodenext",
          lib: ["es2022", "dom"],
          skipLibCheck: false,
        },
        files: ["types-smoke.ts"],
      }),
    );

    for (const [label, tscBin] of [
      ["TS 5.0 (floor)", resolve(ROOT, "node_modules/ts-floor/bin/tsc")],
      ["TS 7.0 (current)", resolve(ROOT, "node_modules/typescript/bin/tsc")],
    ] as const) {
      try {
        execFileSync(process.execPath, [tscBin, "-p", join(consumer, "tsconfig.json"), "--pretty", "false"], {
          cwd: consumer,
          encoding: "utf8",
          stdio: "pipe",
        });
      } catch (err: unknown) {
        const e = err as { stdout?: string; stderr?: string };
        assert.fail(`${label} type-check failed:\n${e.stdout ?? ""}\n${e.stderr ?? ""}`);
      }
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test("L1, L10, L11 [fixture]: dist/cli.js check, seal, and run operate on frames imported from dist/index.js with shared Fr and ChdfError (#414)", async () => {
  const cliJs = resolve(ROOT, "dist/cli.js");
  if (!existsSync(cliJs)) await buildDist();

  const work = mkdtempSync(join(realpathSync(tmpdir()), "chdf-dist-cli-e2e-"));
  try {
    const distIndex = resolve(ROOT, "dist/index.js").replace(/\\/g, "/");
    const distChdb = resolve(ROOT, "dist/chdb.js").replace(/\\/g, "/");
    const distSources = resolve(ROOT, "dist/sources.js").replace(/\\/g, "/");
    const distIo = resolve(ROOT, "dist/io.js").replace(/\\/g, "/");
    const csvPath = join(work, "ticks.csv");
    writeFileSync(csvPath, "sym,px,qty\nAAPL,100,10\nMSFT,200,5\nNVDA,300,20\n", "utf8");

    const queriesPath = join(work, "queries.mjs");
    writeFileSync(
      queriesPath,
      [
        `import { desc, now, param, t, tableRef, toLocal } from ${JSON.stringify(distIndex)};`,
        `import { fromCsv } from ${JSON.stringify(distIo)};`,
        `export const offlineQuery = tableRef("market", "trades", { sym: t.String, ts: t.DateTime64(3, "UTC"), px: t.Float64 })`,
        `  .filter((r) => [r.sym.eq(param("sym", t.String)), r.ts.le(now())])`,
        `  .select("sym", "px");`,
        `export const localQuery = toLocal(fromCsv("sym,px\\nAAPL,100\\nMSFT,200\\nNVDA,300\\n")).filter((r) => r.px.ge(150)).sortBy(desc("px"));`,
      ].join("\n"),
      "utf8",
    );

    const livePath = join(work, "live.mjs");
    writeFileSync(
      livePath,
      [
        `import { desc, param, t } from ${JSON.stringify(distIndex)};`,
        `import { connectLocal } from ${JSON.stringify(distChdb)};`,
        `import { fileExpr, openSource } from ${JSON.stringify(distSources)};`,
        `const conn = await connectLocal();`,
        `const src = await openSource(conn, fileExpr(${JSON.stringify(csvPath)}));`,
        `export const highPx = src.filter((r) => r.px.ge(param("minPx", t.Float64))).sortBy(desc("px"));`,
      ].join("\n"),
      "utf8",
    );

    // 1. `node dist/cli.js check` recognizes Frame imported from `dist/index.js`
    const checkOut = execFileSync(process.execPath, [cliJs, "check", queriesPath, "--now", "2026-10-05T14:30:00Z"], {
      cwd: work,
      encoding: "utf8",
    });
    assert.match(checkOut, /ok\s+offlineQuery\s+plan=/, checkOut);
    assert.match(checkOut, /Checked 1 query\(ies\): 1 ok, 0 failed\./, checkOut);

    // 2. `node dist/cli.js seal` seals Frame imported from `dist/index.js`
    const sealedDir = join(work, "sealed");
    const sealOut = execFileSync(process.execPath, [cliJs, "seal", queriesPath, "--target", "endpoints", "--out", sealedDir], {
      cwd: work,
      encoding: "utf8",
    });
    assert.match(sealOut, /Sealed 1 query\(ies\) \[endpoints\]/, sealOut);
    const manifest = JSON.parse(readFileSync(join(sealedDir, "manifest.json"), "utf8")) as { queries: { alias: string }[] };
    assert.deepEqual(
      manifest.queries.map((q) => q.alias),
      ["offlineQuery"],
    );

    // 3. `node dist/cli.js run` executes LocalFrame and live chdb Frame imported from `dist/index.js`
    const localOut = execFileSync(process.execPath, [cliJs, "run", queriesPath, "localQuery", "--json"], {
      cwd: work,
      encoding: "utf8",
    });
    assert.deepEqual(
      (JSON.parse(localOut) as { sym: string }[]).map((r) => r.sym),
      ["NVDA", "MSFT"],
    );

    const liveOut = execFileSync(process.execPath, [cliJs, "run", livePath, "highPx", "--param", "minPx=150", "--json"], {
      cwd: work,
      encoding: "utf8",
    });
    assert.deepEqual(
      (JSON.parse(liveOut) as { sym: string }[]).map((r) => r.sym),
      ["NVDA", "MSFT"],
    );

    // 4. `node dist/cli.js run` catches `ChdfError` (`E-OFFLINE`) cleanly on an offline Frame without CHDF_URL
    const env = { ...process.env };
    delete env["CHDF_URL"];
    const offlineRun = spawnSync(process.execPath, [cliJs, "run", queriesPath, "offlineQuery"], {
      cwd: work,
      encoding: "utf8",
      env,
    });
    assert.equal(offlineRun.status, 1);
    assert.match(offlineRun.stderr, /E-OFFLINE.*--url/i, offlineRun.stderr);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test("L8, L12 [fixture]: domain packs ban manual SQL string escaping and emit non-null boolean flags with role metadata (#791)", async () => {
  const { readdirSync, readFileSync: readFs } = await import("node:fs");
  const { join: joinPath } = await import("node:path");
  const walk = (dir: string): string[] => {
    const out: string[] = [];
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      const full = joinPath(dir, ent.name);
      if (ent.isDirectory()) out.push(...walk(full));
      else if (ent.isFile() && ent.name.endsWith(".ts")) out.push(full);
    }
    return out;
  };
  const packFiles = walk(joinPath(ROOT, "src", "packs"));
  assert.ok(packFiles.length >= 7);
  for (const file of packFiles) {
    const text = readFs(file, "utf8");
    assert.doesNotMatch(text, /\bfunction\s+escape\w*Sql\w*\s*\(/, `${file} must not define manual SQL string escaping helpers`);
    assert.doesNotMatch(text, /'\$\{[^}]*\}'/, `${file} must not interpolate JS values inside single-quoted SQL literals`);
  }

  const { t, tableRef, ts } = await import("../src/index.ts");
  const { otel } = await import("../src/packs/otel.ts");
  const { ops } = await import("../src/packs/ops.ts");

  const ticks = tableRef("m", "ticks", { ts: t.DateTime64(3, "UTC"), price: t.Float64 }).withRoles({ eventTime: "ts", uniqueOrder: true });
  assert.ok((ts.ewma(ticks, { value: "price", rows: 5 }).roles().roles.measures ?? []).length > 0);

  const spans = tableRef("m", "spans", { Timestamp: t.DateTime64(3, "UTC"), ServiceName: t.String, StatusCode: t.String });
  const br = otel.burnRateAlert(spans);
  assert.ok((br.roles().roles.measures ?? []).length > 0);
  for (const col of br.info().fields.filter((c) => c.name.startsWith("is_") || c.name.startsWith("has_"))) {
    assert.equal(col.nullable, false, `otel.burnRateAlert column ${col.name} must be non-nullable Bool`);
  }

  const frames = [
    ["ops.liveQueries", ops.liveQueries(tableRef("system", "processes", { query_id: t.String, user: t.String, query: t.String, elapsed: t.Float64, read_rows: t.UInt64, read_bytes: t.UInt64, memory_usage: t.Int64, peak_memory_usage: t.Int64, is_cancelled: t.UInt8 }))],
    ["ops.queryErrors", ops.queryErrors(tableRef("system", "errors", { name: t.String, code: t.Int32, value: t.UInt64, last_error_time: t.DateTime("UTC"), last_error_message: t.String, remote: t.UInt8 }))],
    ["ops.dictionaryHealth", ops.dictionaryHealth(tableRef("system", "dictionaries", { database: t.String, name: t.String, status: t.String, bytes_allocated: t.UInt64, element_count: t.UInt64, last_exception: t.String, last_successful_update_time: t.DateTime("UTC") }))],
    ["ops.diskCacheHealth", ops.diskCacheHealth(tableRef("system", "disks", { name: t.String, free_space: t.UInt64, total_space: t.UInt64 }))],
    ["ops.replicaHealth", ops.replicaHealth(tableRef("system", "replicas", { database: t.String, table: t.String, is_readonly: t.UInt8, is_session_expired: t.UInt8, queue_size: t.UInt32, absolute_delay: t.UInt32, total_replicas: t.UInt8, active_replicas: t.UInt8, zookeeper_exception: t.String }))],
  ] as const;
  for (const [label, frame] of frames) {
    assert.ok((frame.roles().roles.measures ?? []).length > 0, `${label} must attach role measures`);
    for (const col of frame.info().fields.filter((c) => c.name.startsWith("is_") || c.name.startsWith("has_"))) {
      assert.equal(col.nullable, false, `${label} column ${col.name} must be non-nullable Bool`);
    }
  }
});
