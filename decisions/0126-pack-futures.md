# 0126: `@chdf/chdf/packs/futures` — Multi-Expiry Futures Curves, Commodity Spreads, CME Rates/Treasury Basis & Playground Integration

2026-12-08 · accepted

## Context

Decision 0123 established the companion specification (`spec/financial-packs.md`) and three-pack financial analytics roadmap (`qf`, `macro`, `futures`), Decision 0124 shipped Phase 1 extensions to `@chdf/chdf/packs/qf`, and Decision 0125 shipped Phase 2 (`@chdf/chdf/packs/macro`). Phase 3 completes the financial pack suite by shipping `@chdf/chdf/packs/futures` and wiring both `macro` and `futures` (plus fixed-income/credit `qf` demonstrations) into the interactive ClickHouse Playground SPA (`demo/`), preserving `0 B` overhead in `@chdf/chdf` and `@chdf/chdf/sealed`, zero runtime dependencies, zero custom IR nodes, zero `fn.*` escape hatches (`loadPlan(..., { mode: "safe" })` without `allowFunctions`), and full causality certification (`S1`, `S17`).

## Decisions

1. **Standalone subpath export (`@chdf/chdf/packs/futures`):** Exported via `package.json` `"./packs/futures"` (`dist/packs/futures.js` and `dist/packs/futures.d.ts`), built in `tools/build.ts` alongside the core entry points with **0 B overhead** in `@chdf/chdf` and `@chdf/chdf/sealed`.
2. **100% pure core IR expansion (zero `fn.*` escape hatches):** Every helper in `src/packs/futures.ts` expands eagerly to core `Frame`, `Expr`, `when`, `rank`, `shift`, `cum`, `roll`, and core arithmetic/`pow` primitives — including pure-IR natural logarithm and exponential lowerings — so every generated plan round-trips cleanly through `canonicalize()` + `loadPlan(..., { mode: "safe" })` with zero `allowFunctions`, and every causal transform passes `checkCausal().ok === true` with zero `opaque` nodes.
3. **Pack API surface (`spec/financial-packs.md` §5, 19 helpers as named exports and on frozen `futures` namespace):**
   - **Curve Economics & Storage (§5.1):**
     - `rollYield`: `{ annualizedRollYield, calendarSpread, regime }` (`"backwardation"`, `"contango"`, `"flat"`, or `NULL`) supporting `"log"` (default) and `"simple"` roll yield conventions with `dt <= 0` and non-positive price `NULL` guards.
     - `convenienceYield`: `rate + storageCost - ln(future / spot) / time` (`NULL` when `time <= 0`, `spot <= 0`, or `future <= 0`).
     - `calendarSpread`: `nearPrice - farPrice` or relative `(nearPrice - farPrice) / nearPrice` (`NULL` if `nearPrice == 0`).
     - `curveButterfly`: `frontWeight * front + bellyWeight * belly + backWeight * back` (defaults `1, -2, 1` -> `front - 2 * belly + back`).
   - **Continuous Futures Stitching & Return Attribution (§5.2):**
     - `continuousReturns`: causal `FrameFn` stitching active-contract daily returns without roll-gap jumps (using `prevContractClose / shift(close, 1) - 1` on roll bars when provided, or `0` when omitted) and compounding into `<prefix>index_level = baseLevel * exp(cumSum(ln(1 + r_t)))` (emits `<prefix>roll_flag`, `<prefix>return`, `<prefix>index_level`). Certified causal by `checkCausal().ok === true`.
     - `futuresReturnDecomp`: `{ spotReturn, rollReturn, collateralReturn, excessReturn, totalReturn }` (additive default or optional multiplicative compounding).
     - `panamaAdjust`: explicitly documented **non-causal** display/charting adjustment shifting historical bars backward by cumulative future roll gaps (`total_gap - cum_gap_up_to_t`) so the latest contract stays at raw market price while historical bars align smoothly.
   - **CME Commodity Product Spreads (§5.3):**
     - `crackSpread`: refinery gross margin in $/bbl for presets `"3:2:1"`, `"5:3:2"`, `"1:1"`, or custom `{ crudeRatio, gasRatio, distRatio }` with configurable `gallonsPerBarrel` (default `42`).
     - `soybeanCrush`: CME Board Crush in $/bu (`0.022 * meal + 0.11 * oil - beans` at defaults, supporting `"cents_per_lb"` and `"dollars_per_lb"` oil units).
     - `oilshare`: nonlinear soybean oil revenue share `oilRev / (oilRev + mealRev)` (`NULL` if denominator `<= 0`).
     - `cattleCrush`: cattle feeding margin in $/head (CME standard defaults: 1,250 lb live steer − 750 lb feeder steer − 50 bu corn).
     - `sparkSpread`: `power - heatRate * gas` (default `heatRate = 7.0`).
     - `darkSpread`: `power - heatRate * coal - emissionFactor * carbon` (default `heatRate = 9.0`).
   - **CME Rates & Treasury Futures (§5.4):**
     - `sofrFutures`: `{ impliedRate, dv01, convexityAdjustment, impliedForwardRate }` for `"SR3"` ($25 DV01) and `"SR1"` ($41.67 DV01) with optional `0.5 * rateVol^2 * t1 * t2` convexity adjustment.
     - `treasuryBasis`: `{ invoicePrice, dirtyPrice, grossBasis, impliedRepoRate, carry, netBasis, futuresDv01? }` with `daysToDelivery <= 0`, `dirtyPrice <= 0`, and `conversionFactor <= 0` `NULL` guards.
     - `cheapestToDeliver`: `FrameFn` computing `treasuryBasis()` across deliverable bond baskets partitioned by `(contract, date?)`, ranking deterministically by `desc(implied_repo_rate), asc(bondId)` (or `asc(net_basis), asc(bondId)`), and retaining the #1 CTD bond (`rank == 1`).
   - **Physical Basis, Seasonality & Positioning (§5.5):**
     - `physicalBasis`: `spot - future` or relative `(spot - future) / future`.
     - `seasonalZScore`: causal `FrameFn` partitioned by `[...by, seasonKey]` comparing each observation against strictly preceding `years` (default `5`) seasonal occurrences via `shift(1)` + rolling window, emitting `<prefix>seasonal_mean`, `<prefix>seasonal_std`, `<prefix>seasonal_z`. Certified causal by `checkCausal().ok === true`.
     - `cotIndex`: causal `FrameFn` computing `<prefix>net_position`, `<prefix>net_pct_oi` (`NULL` when `openInterest <= 0`), and trailing min-max `<prefix>cot_index` over `rows` weekly reports (default `156`). Certified causal by `checkCausal().ok === true`.
4. **Playground SPA integration (`demo/`):** Wire `@chdf/chdf/packs/macro` and `@chdf/chdf/packs/futures` into `demo/build.ts`, Monaco ambient declarations and completions (`demo/src/editor.ts`), sandbox bindings and Browser DevTools Console REPL (`window.macro`, `window.futures`, `window.chdf.macro`, `window.chdf.futures` in `demo/src/sandbox.ts`), `⌘K` Domain Packs highlights (`demo/src/app.ts`), and 4 live runnable starter recipes (`qf-bond-ytm-credit`, `macro-debt-regimes`, `futures-commodity-spreads`, `futures-treasury-ctd`) in `demo/src/lessons.ts`.

## Consequences

- `src/packs/futures.ts`, `package.json`, `tools/build.ts` (`dist/packs/futures.js` and `dist/packs/futures.d.ts`), `spec/spec.md` (§3.2), `spec/financial-packs.md` (§5, §6), `test/futures.test.ts`, `test/pack.test.ts`, `test/guide.test.ts`, `demo/`, `README.md`, and `demo/README.md` are updated in the same PR.
- Core `@chdf/chdf` and `@chdf/chdf/sealed` bundle sizes remain unchanged (`0 B` overhead).
- Emitted declarations in `dist/packs/futures.d.ts` compile cleanly under both TypeScript 5.0 (floor) and TypeScript 7.0 (current), and all Playground recipes pass strict Monaco TypeScriptWorker validation and Playwright E2E checks.
