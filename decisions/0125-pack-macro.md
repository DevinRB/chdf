# 0125: `@chdf/chdf/packs/macro` — Macro-Fundamentals, Regimes & Debt Cycles

2026-12-08 · accepted

## Context

Decision 0123 established the companion specification (`spec/financial-packs.md`) and three-pack financial analytics roadmap (`qf`, `macro`, `futures`), and Decision 0124 shipped Phase 1 extensions to `@chdf/chdf/packs/qf`. Phase 2 introduces the standalone `@chdf/chdf/packs/macro` subpath pack for macroeconomic research, bitemporal point-in-time vintage alignment, growth × inflation regimes, sovereign/corporate debt cycles, central-bank policy pricing, and FX/inflation decomposition — preserving `0 B` overhead in `@chdf/chdf` and `@chdf/chdf/sealed`, zero runtime dependencies, zero custom IR nodes, zero `fn.*` escape hatches (`loadPlan(..., { mode: "safe" })` without `allowFunctions`), and full causality certification (`S1`, `S17`).

## Decisions

1. **Standalone subpath export (`@chdf/chdf/packs/macro`):** Exported via `package.json` `"./packs/macro"` (`dist/packs/macro.js` and `dist/packs/macro.d.ts`), built in `tools/build.ts` alongside the core entry points with **0 B overhead** in `@chdf/chdf` and `@chdf/chdf/sealed`.
2. **100% pure core IR expansion (zero `fn.*` escape hatches):** Every helper in `src/packs/macro.ts` expands eagerly to core `Frame`, `Expr`, `Roles`, `when`, and `asofJoin` primitives so every generated plan round-trips cleanly through `canonicalize()` + `loadPlan(..., { mode: "safe" })` with zero `allowFunctions` and zero `opaque` nodes in `checkCausal()`.
3. **Pack API surface (`spec/financial-packs.md` §4, 16 helpers as named exports and on frozen `macro` namespace):**
   - **Bitemporal Point-in-Time Alignment & Role Presets (§4.1):**
     - `vintageAsOf`: backward `asofJoin` matching `publishedAt <= asOf` with deterministic latest-`periodDate` S10 tie-breaking per `(by, publishedAt)` and annotated `knownAt` / `eventTime` roles so `checkCausal().ok === true` with zero revision lookahead.
     - `vintageRoles`: `ScopedRoles` preset for FRED/ALFRED-style vintage tables (`eventTime` and `knownAt` on `publishedAt`, `entityKeys`, `uniqueOrder`, optional `nonAdditive` value role).
     - `balanceSheetRoles`: `ScopedRoles` preset tagging stock levels as `snapshot` (cannot be summed across periods), flows as `additive`, ratios as `ratio` (recomputed as $\sum\text{num}/\sum\text{den}$ under `rollup()`), optional `nonAdditive` rates/indices, and `currencyColumn` protection (`L12`).
   - **Growth × Inflation Regimes & Surprises (§4.2):**
     - `macroSurprise`: causal `FrameFn` computing surprise (`actual - expected` or `actual - trailingMean` over `rows` strictly preceding bars via `shift(1)`) and trailing z-score `(surprise - mean) / std`, certified causal by `checkCausal()`.
     - `macroQuadrant`: 2×2 growth × inflation regime classifier (`"reflation"`, `"goldilocks"`, `"stagflation"`, `"deflation"`, `NULL` if either signal is `NULL`/`NaN`).
     - `regimeAttribution`: `FrameFn` grouping returns by `regime` (and optional `by` keys), computing `obs`, `ann_return`, `ann_vol`, `sharpe` (with zero-vol `NULL` guard), and `hit_rate`.
   - **Debt Cycles & Sovereign/Corporate Fundamentals (§4.3):**
     - `debtDynamics`: `{ growthRateSpread, snowball, stabilizingPrimaryBalance, projectedDebtChange }` with `1 + g <= 0` `NULL` guard.
     - `debtServiceRatio`: amortizing BIS DSR `(i / (1 - (1 + i)^(-s))) * (D / Y)` with smooth limit `(1 / s) * (D / Y)` for `|i| < 1e-10` and `NULL` guard for `s <= 0`, `1 + i <= 0`, or `D/Y < 0`.
     - `maturityWall`: `FrameFn` aggregating debt schedules by `bucket` and optional `by` keys into `maturing_principal`, `share_of_total` (grouped-total left join), `weighted_avg_coupon`, and optional `rate_reset_shock`.
     - `creditFundamentals`: `{ interestCoverage, grossLeverage, netLeverage, fixedChargeCoverage, debtToCapital }` with safe zero/negative-denominator `NULL` guards.
   - **Rates, Inflation Decomposition, Policy Pricing & FX (§4.4):**
     - `fisherRealRate`: exact `(1 + nominal) / (1 + inflation) - 1` (default) or linear `nominal - inflation`.
     - `breakevenInflation`: linear `nominalYield - realYield` (default) or exact `(1 + nominalYield) / (1 + realYield) - 1`.
     - `forwardInflation`: linear (default) or compounded implied forward inflation between `nearTime < farTime` (e.g. 5y5y).
     - `fedFundsImpliedMove`: CME FedWatch single-meeting `{ impliedAvgRate, postMeetingRate, expectedMoveBps, impliedHikeProb, impliedCutProb }` with `meetingDay` / `daysInMonth` domain guards.
     - `realExchangeRate`: `{ realFx, pppDeviation? }`.
     - `fxCarry`: `{ rateDiffCarry, forwardImpliedCarry? }`.

## Consequences

- `src/packs/macro.ts`, `package.json`, `tools/build.ts` (`dist/packs/macro.js` and `dist/packs/macro.d.ts`), `spec/spec.md` (§3.2), `spec/financial-packs.md` (§4, §6), `test/macro.test.ts`, `test/pack.test.ts`, and `test/guide.test.ts` are updated in the same PR.
- Core `@chdf/chdf` and `@chdf/chdf/sealed` bundle sizes remain unchanged (`0 B` overhead).
- Emitted declarations in `dist/packs/macro.d.ts` compile cleanly under both TypeScript 5.0 (floor) and TypeScript 7.0 (current).
