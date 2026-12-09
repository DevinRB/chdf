# 0130: Cross-Pack API Harmonization and Fixed-Income, Macro Bitemporal, and CME Futures Math Fidelity

- **Date:** 2026-12-08
- **Status:** Adopted
- **Issues:** #394
- **Evidence:** `test/qf.test.ts` (Black-Scholes domain `NULL` guards and `"desk"` Greek scaling parity, Merton low-leverage `debtValue` stability, periodic `zSpread` negative-base guard, `volTargetWeights` `returns` & `lagWeights`, `yieldButterfly`/`curveButterfly`, `forwardRate` aliases, `creditTriangle.riskNeutralPd`); `test/macro.test.ts` (`vintageAsOf` causal monotone frontier against out-of-order historical revisions + `strictBefore`, BIS quarterly `debtServiceRatio`, unclamped `fedFundsImpliedMove.expectedSteps`, `fxCarry` `"pair_base_quote"` CIP identity, `regimeAttribution` `cagr`/`minObs`/`prefix`, `forwardInflation` aliases); `test/futures.test.ts` (`futuresButterfly`/`curveButterfly`, `soybeanCrush` `beanUnits`, `cattleCrush` `cornUnits`/`dollars_per_lb`, `sofrFutures` `"in_arrears"` vs `"forward"` convexity + `t2 >= t1` guard, `treasuryBasis`/`cheapestToDeliver` interim coupon repo reinvestment + `rowNumber()` uniqueness chaining into `qf.drawdown`, `seasonalZScore` `seasonal_pct`); `test/pack.test.ts`, `test/guide.test.ts`, and `test/local.test.ts`.

## Context

Issue #394 audited `@chdf/chdf/packs/{qf,macro,futures}` against institutional fixed-income, macro-bitemporal, and CME futures desk conventions, uncovering four cross-pack API collisions, several mathematical edge cases, and spec/docs drift in `spec/financial-packs.md`:

1. **Cross-pack API collisions:**
   - `qf.curveButterfly` returned `{ slope, butterfly, wings }` with default sign `2*belly - (short + long)` whereas `futures.curveButterfly` returned an `Expr` with default sign `front - 2*belly + back`.
   - `qf.forwardRate` accepted `compounding: "continuous" | "annual"` whereas `macro.forwardInflation` accepted `"linear" | "compound"`, despite identical mathematical forms.
   - `macro.fisherRealRate` defaulted `exact: true` while `macro.breakevenInflation` defaulted `exact: false` without making the market-convention rationale explicit in docs/spec.
   - `qf.creditTriangle` emitted `defaultProb` while `qf.mertonCredit` emitted `riskNeutralPd` and `physicalPd`, leaving the measure ambiguous on `creditTriangle`.
2. **Macro bitemporal & analytics fidelity gaps:**
   - `macro.vintageAsOf` joined purely on `publishedAt <= asOf`, so a retroactive revision to an older period (e.g., `2024-Q1` revised on `2025-02-15` after `2024-Q4` was published on `2025-02-01`) overwrote the newer `2024-Q4` release. Daily `Date` panels also lacked a `strictBefore` option to prevent same-day intraday release lookahead.
   - `macro.debtServiceRatio` required manual quarterly scaling for BIS DSR (`debtToIncome * 4`, `rate / 4`) and had no `maturityYears` shorthand.
   - `macro.fedFundsImpliedMove` only exposed single-step clamped `[0, 1]` probabilities (`impliedHikeProb`, `impliedCutProb`), losing multi-step pricing information (e.g., +37.5 bp = +1.5 steps).
   - `macro.fxCarry` only supported `domestic_per_foreign` quotes (`domesticRate - foreignRate` / `(forward/spot - 1)/T`) and lacked standard FX pair (`EURUSD` / `pair_base_quote`) carry (`foreignRate - domesticRate` / `(spot/forward - 1)/T`).
   - `macro.regimeAttribution` lacked geometric `cagr`, `minObs` noise filtering, and `prefix`.
3. **Fixed-income, credit & options fidelity gaps:**
   - `qf.bsPrice`, `qf.bsGreeks`, and `qf.withBsGreeks` propagated IEEE `NaN`/`Inf` instead of `NULL` on invalid domain inputs (`spot <= 0`, `strike <= 0`, `vol <= 0`, `time <= 0`) and only exposed raw math derivatives without a `"desk"` scaling option (vega/rho/vanna per +1%, volga per 1%², theta/charm per calendar day `/ 365`).
   - `qf.mertonCredit` computed `debtValue = V - equityValue`, suffering catastrophic floating-point cancellation for low-leverage firms (`V >> D`).
   - `qf.zSpread` periodic schedule mode lacked a `1 + (r_i + z) / freq > 0` base guard against negative discount bases.
   - `qf.volTargetWeights` required a `price` column (forcing synthetic indices for return panels) and had no `lagWeights` shift to guard against same-bar execution lookahead.
4. **CME futures & commodities fidelity gaps:**
   - `futures.soybeanCrush` and `futures.cattleCrush` lacked `"cents_per_bu"` unit conversion for raw CME `ZS`/`ZC` quotes (`cattleCrush` also lacked `"dollars_per_lb"`).
   - `futures.sofrFutures` used the forward-looking Eurodollar convexity formula `0.5 * sigma^2 * t1 * t2` instead of the Ho-Lee in-arrears compounded SOFR formula `0.5 * sigma^2 * (t1 * t2 + (t2 - t1)^2 / 3)` and did not guard `t2 >= t1`.
   - `futures.treasuryBasis` and `futures.cheapestToDeliver` omitted interim coupon repo reinvestment (`daysFromCouponToDelivery`), breaking the exact CME IRR identity (`netBasis == 0` when `repoRate == impliedRepoRate`) when `interimCoupon > 0`.
   - `futures.cheapestToDeliver` used `rank()` (which returns multiple rows if duplicate `bondId` rows exist) and did not declare output uniqueness on `(contract, date?)`, causing downstream `qf.drawdown` to throw `E-ORDER`.
   - `futures.seasonalZScore` did not emit `seasonal_pct` (`Phi(seasonal_z)`) and did not document its 1-observation-per-season-year assumption.

## Decisions

1. **Cross-pack API harmonizations (backward-compatible):**
   - **Butterflies:** Export `qf.yieldButterfly` (canonical rates-desk name, retaining `qf.curveButterfly` as an alias) and `futures.futuresButterfly` (canonical futures-curve name, retaining `futures.curveButterfly` as an alias). Both accept explicit `convention?: "belly" | "wings"`; `qf` defaults `"belly"` (`2*belly - (short + long)`) while `futures` defaults `"wings"` (`front - 2*belly + back`).
   - **Forward rates & inflation:** Accept all four `compounding` values `"continuous" | "linear" | "annual" | "compound"` on both `qf.forwardRate` (default `"continuous"`, aliasing `"linear"` → `"continuous"` and `"compound"` → `"annual"`) and `macro.forwardInflation` (default `"linear"`, aliasing `"continuous"` → `"linear"` and `"annual"` → `"compound"`), with safe `T2 > T1` and positive-base `NULL` guards.
   - **Fisher vs breakeven:** Keep `macro.fisherRealRate` defaulting `exact: true` (exact Fisher `(1+r)/(1+π) - 1`) and `macro.breakevenInflation` defaulting `exact: false` (street TIPS convention `y_nom - y_real`), documenting both conventions explicitly while supporting `exact?: boolean` on both.
   - **Credit triangle PD naming:** Emit both `riskNeutralPd` (canonical, matching `qf.mertonCredit.riskNeutralPd`) and `defaultProb` (alias to the same expression) from `qf.creditTriangle`.
2. **Macro fidelity fixes (`src/packs/macro.ts`):**
   - **`vintageAsOf`:** Add `latestPeriod?: boolean` (default `true` when `periodDate` is supplied) that filters `vintages` before `asofJoin` to its causal monotone frontier `periodDate >= cumMax(periodDate)` ordered by `[asc(publishedAt), desc(periodDate)]`, preventing retroactive revisions to older historical periods from overwriting newer published periods while keeping revisions to the current frontier period and remaining 100% causal (`checkCausal().ok === true`). Add `strictBefore?: boolean` (sets `allowExact: false` for daily `Date` panels; rejects contradictory `strictBefore: true` with `allowExact: true`).
   - **`debtServiceRatio`:** Add `periodsPerYear?: number` (default `1`) and `maturityYears?: MacroNumInput` (mutually exclusive with `maturityPeriods`), scaling `d_period = debtToIncome * periodsPerYear`, `i_period = rate / periodsPerYear`, and `s = maturityYears * periodsPerYear`.
   - **`fedFundsImpliedMove`:** Emit unclamped `expectedSteps = (postMeetingRate - preMeetingRate) / step` alongside clamped `[0, 1]` single-step `impliedHikeProb` and `impliedCutProb`.
   - **`fxCarry`:** Add `quoteConvention?: "domestic_per_foreign" | "pair_base_quote"` (default `"domestic_per_foreign"`); `"pair_base_quote"` computes long-pair carry `foreignRate - domesticRate` and forward-implied `(spot / forward - 1) / time`.
   - **`regimeAttribution`:** Add optional `prefix?: string`, `minObs?: number` (default `1`, nulling statistics except `<prefix>obs` when `obs < minObs`), and geometric `<prefix>cagr = exp(mean(ln(1 + r)) * annualize) - 1` (`NULL` when any observation has `1 + r <= 0`).
3. **Fixed-income, credit & options fidelity fixes (`src/packs/qf.ts`):**
   - **`bsPrice`, `bsGreeks`, `withBsGreeks`:** Guard outputs with `spot > 0 && strike > 0 && vol > 0 && time > 0` returning `NULL` on invalid domain inputs; add `convention?: "math" | "desk"` (default `"math"`; `"desk"` scales `vega`/`rho`/`vanna` by `0.01`, `volga` by `0.0001`, and `theta`/`charm` by `/ 365`).
   - **`mertonCredit`:** Compute `debtValue = D * exp(-r * T) * N(d2) + V * N(-d1)` directly instead of `V - equityValue`, eliminating catastrophic cancellation on low-leverage firms and preserving `debtValue > 0` and `impliedSpread >= 0`.
   - **`zSpread` (periodic cash-flow schedule):** Enforce `1 + (r_i + z) / freq > 0` via precomputed constant lower bound `effLoU = max(min/freq, 1e-9 - min(1 + r_i/freq))` for constant schedules (zero per-element SQL bloat, keeping 30Y 60-cash-flow 16-iter SQL `< 25 KB`) and per-element safe base + non-positive filter count for dynamic schedules. Document `bondPrice`/`bondMetrics` coupon-date clean-price assumption vs fractional-period `zSpread({ cashFlows })`.
   - **`volTargetWeights`:** Support `returns?: K` as a mutually exclusive alternative to `price?: K` (rejecting `method` with `returns`) and add `lagWeights?: number` (default `0`, causally shifting `weight` and `leverage`/`scaled_weight` via `.shift(lagWeights)`).
4. **CME futures & commodities fidelity fixes (`src/packs/futures.ts`):**
   - **`soybeanCrush` & `cattleCrush`:** Add `beanUnits?: "dollars_per_bu" | "cents_per_bu"` to `soybeanCrush`; add `cornUnits?: "dollars_per_bu" | "cents_per_bu"` and `cattleUnits: "dollars_per_cwt" | "cents_per_lb" | "dollars_per_lb"` to `cattleCrush`.
   - **`sofrFutures`:** Add `compounding?: "in_arrears" | "forward"` defaulting to `"in_arrears"` (`0.5 * rateVol^2 * (t1 * t2 + (t2 - t1)^2 / 3)`) with `"forward"` (`0.5 * rateVol^2 * t1 * t2`) for Eurodollar parity, plus `t2 >= t1` domain `NULL` guard.
   - **`treasuryBasis` & `cheapestToDeliver`:** Add `daysFromCouponToDelivery` (`d_c`, default `0`, validated `0 <= d_c <= daysToDelivery`) implementing exact CME interim coupon repo reinvestment: `carry = (AI_1 - AI_0 + C * (1 + r_repo * d_c / B)) - dirtyPrice * r_repo * (D / B)` and `impliedRepoRate = (invoicePrice + C - dirtyPrice) / (dirtyPrice * (D / B) - C * (d_c / B))` (preserving `netBasis == 0` identically when `repoRate == impliedRepoRate`). Switch `cheapestToDeliver` from `rank()` to `rowNumber()` and declare output uniqueness via `withRoles` on `(contract, date?)` so downstream ordered operators compose with zero `E-ORDER` errors.
   - **`seasonalZScore`:** Emit causal `<prefix>seasonal_pct = 0.5 * erfc(-seasonal_z / sqrt(2))` using pure core IR (`erfc`, decision 0127) and document the 1-observation-per-season-year assumption.
5. **Spec & guide synchronization (`spec/financial-packs.md`, `spec/data/docs.json`):**
   - Reconcile `spec/financial-packs.md` (column casings, `realExchangeRate` return record, new options/outputs, and formulas) and update `spec/data/docs.json` `"packs"` (adding `qf.yieldButterfly` and `futures.futuresButterfly` and updating modified signatures) while staying strictly under the 35.0 kB `guide.gzip.max` ceiling (`BUDGETS.md`).

## Consequences

- Zero bytes added to core `@chdf/chdf` or `@chdf/chdf/sealed`; zero `fn.*` escape hatches; every updated pack helper remains pure core IR and round-trips through `loadPlan({ mode: "safe" })` with empty `allowFunctions`.
- `sofrFutures` default convexity shifts from forward-looking Eurodollar (`0.5 * sigma^2 * t1 * t2`) to exact Ho-Lee in-arrears compounded SOFR (`0.5 * sigma^2 * (t1 * t2 + (t2 - t1)^2 / 3)`); callers needing Eurodollar convexity pass `compounding: "forward"`.
- `vintageAsOf` with `periodDate` now prevents out-of-order historical revisions from clobbering newer periods by default (`latestPeriod: true`); callers wanting raw publication-order ASOF joins pass `latestPeriod: false`.
- `cheapestToDeliver` now guarantees strictly one CTD row per `(contract, date?)` and composes seamlessly into downstream ordered transforms like `qf.drawdown`.
- Closes #394.
