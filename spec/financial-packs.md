# Financial Packs Specification (`qf`, `macro`, `futures`)

Companion specification to [`spec/spec.md`](spec.md) (§3.2, §5.6) covering the three-pack financial analytics suite:

1. **`@chdf/chdf/packs/qf`** — Asset pricing, volatility, derivatives, fixed-income/credit math, and risk-targeted portfolio primitives (existing pack extended in Phase 1).
2. **`@chdf/chdf/packs/macro`** — Macro-fundamentals, bitemporal point-in-time vintage alignment, growth × inflation regimes, debt cycles, central-bank policy pricing, and balance-sheet role presets (Phase 2).
3. **`@chdf/chdf/packs/futures`** — Multi-expiry futures curves, roll & convenience yield, causal continuous return stitching, CME commodity product spreads, CME rate/Treasury futures basis & CTD, seasonality, and positioning (Phase 3).

---

## 1. Architectural Invariants

Every helper across `@chdf/chdf/packs/qf`, `@chdf/chdf/packs/macro`, and `@chdf/chdf/packs/futures` MUST satisfy:

1. **Zero core bundle overhead (§3.2):** Optional subpath exports (`dist/packs/*.js`, `dist/packs/*.d.ts`) adding `0 B` to `@chdf/chdf` and `@chdf/chdf/sealed`. Zero runtime dependencies.
2. **Pure eager expansion to core IR (§5.6, L1, L10, L11):** Every helper expands synchronously and purely into core `Frame`, `Expr`, `Agg`, `fn.*`, `when`, and `build` primitives. No prototype patching, no custom IR nodes, and zero pack dependency when round-tripping serialized `Plan`s through `canonicalize()` / `loadPlan()` / sealed manifests.
3. **Linear AST discipline (L13):** Iterative root solvers (`bondYtm`, `zSpread`, `impliedVol`, `solveRoot`) MUST unroll Newton-Raphson steps across chained `.assign()` stages so AST node count grows linearly $O(N)$ in iteration count, emitting structured diagnostics (`<as>`, `<as>_residual`, `<as>_converged`).
4. **Total-order & causal certification (S1, S17):** Every rolling, cumulative, lag, vintage-join, and continuous-return transform MUST require total ordering (`S1`) and pass `frame.checkCausal()` with zero lookahead violations. Any deliberately non-causal display helper (such as backward Panama price adjustment) MUST be documented explicitly as non-causal and never presented as a causal backtest transform.
5. **Semantic role & numeric precision safety (L5, L12, S12, S13):**
   - Stock quantities (debt outstanding, reserves, inventory, FX rates) use `snapshot` roles so `rollup()` never sums them across periods.
   - Flow quantities (GDP, fiscal balance, EBITDA, interest paid) use `additive` roles.
   - Ratios (Debt/GDP, DSR, interest coverage) use `ratio` roles so `rollup()` recomputes $\sum\text{num} / \sum\text{den}$.
   - Multi-unit commodity spreads document explicit unit conversions (gal → bbl, lb → short ton, cents/lb → \$/bu) and preserve `unitColumn` / `currencyColumn` semantics where present.
6. **Verified on ClickHouse (`AGENTS.md`):** Every formula and pipeline MUST be verified against live/embedded ClickHouse execution alongside exact closed-form or symbolic-derivative cross-checks.

---

## 2. Out-of-SQL Boundaries

To respect bounded SQL ASTs (`L13`) and ClickHouse's columnar execution model, the following workloads are explicitly **out of scope** for in-SQL pack lowering:

- Full $N \times N$ covariance-matrix optimization (numerical equal-risk-contribution QP, Markowitz efficient frontier, Ledoit-Wolf shrinkage across large asset universes).
- Multi-factor state-space / Kalman term-premium estimation (e.g., ACM / DKW affine models).
- Irregular variable-length cash-flow swap/CDS curve bootstrapping loops.

Instead, the packs compute exact sufficient statistics in ClickHouse (core `cov`/`corr` for `Float64` returns, `exact.cov` for exact integer series, rolling volatilities, carry, surprises, tenor/maturity buckets) and return compact `Table` results for `toLocal()` or external numerical solvers.

---

## 3. Phase 1 — `@chdf/chdf/packs/qf` Extensions (Fixed Income, Credit & Risk Parity)

*Status: Implemented (Decision 0124).*  
Extends [`src/packs/qf.ts`](../src/packs/qf.ts) directly, reusing `diff`, `grad`, `normCdf`, `solveRoot`, `realizedVol`, and `sharpe`.

### 3.1 Fixed Income & Yield Curve

| Export | Kind | Mathematical Definition & Lowering |
| :--- | :--- | :--- |
| `bondPrice(opts)` | `Expr` | Closed-form fixed-coupon bond clean price on a coupon date (zero accrued interest) per face $F$ with annual coupon rate $c$, yield $y$, frequency $m$ (default `2`), and remaining periods $N = m \cdot T$: $$P(y) = \frac{cF}{m} \cdot \frac{1 - (1 + y/m)^{-N}}{y/m} + F(1 + y/m)^{-N}$$ with smooth limit $P(0) = F(1 + cT)$ when $|y| < 10^{-10}$. For fractional-period or odd-date settlements, pass explicit cash flows to `zSpread({ cashFlows })`. |
| `bondMetrics(opts)` | Record of `Expr` | Returns `{ price, macaulayDuration, modifiedDuration, dv01, convexity }` on a coupon date (consistent with `bondPrice` and verified against `qf.diff(price, y)` to $< 10^{-8}$): $\text{ModDur} = -\frac{1}{P}\frac{\partial P}{\partial y}$, $\text{MacDur} = \text{ModDur}\cdot(1 + y/m)$, $\text{DV01} = -\frac{\partial P}{\partial y}\cdot 10^{-4}$, $\text{Convexity} = \frac{1}{P}\frac{\partial^2 P}{\partial y^2}$. |
| `bondYtm(opts)` | `FrameFn` | Solves `bondPrice({ ..., yield: y }) - price = 0` via staged safeguarded Newton-Raphson (precomputing loop-invariant `N`, `C`, `F`, `m` once and staging `d = (1 + y/m)^(-N)` once per iteration, default 8 iterations, `nullOnNonConverged: true`). Emits `<as>`, `<as>_residual`, `<as>_converged`. |
| `forwardRate(opts)` | `Expr` | Implied forward interest rate between tenors $T_1 < T_2$ from zero rates $r_1, r_2$: `compounding: "continuous" \| "linear"` (default `"continuous"`, $\frac{r_2 T_2 - r_1 T_1}{T_2 - T_1}$) or `"annual" \| "compound"` ($\left(\frac{(1+r_2)^{T_2}}{(1+r_1)^{T_1}}\right)^{1/(T_2 - T_1)} - 1$). Returns `NULL` when $T_2 \le T_1$ or (for annual/compound) $1 + r_1 \le 0$ or $1 + r_2 \le 0$. |
| `yieldButterfly(opts)` (`curveButterfly`) | Record of `Expr` | Canonical rates-desk yield curve butterfly (`curveButterfly` retained as alias). Returns `{ slope, butterfly, wings }` from short/belly/long yields: `slope = long - short`, `wings = 0.5 * (short + long)`, and `butterfly` under `convention: "belly"` (default: `2 * belly - (shortWeight * short + longWeight * long)`) or `"wings"` (`shortWeight * short - 2 * belly + longWeight * long`). |
| `carryRolldown(opts)` | Record of `Expr` | Single-horizon expected fixed-income return assuming unchanged yield curve over $\Delta t$: `carry = (yield - financingRate) * dt`, `rolldown = -modifiedDuration * (rolledYield - yield)`, `total = carry + rolldown`, `breakevenMove = total / modifiedDuration`. |
| `bsPrice(opts)` / `bsGreeks(opts)` / `withBsGreeks(opts)` | `Expr` / Record / `FrameFn` | Black-Scholes-Merton pricing & all 9 analytical Greeks (`delta`, `gamma`, `vega`, `theta`, `rho`, `vanna`, `volga`, `charm`, `speed`). Guards `spot > 0 && strike > 0 && vol > 0 && time > 0` (`NULL` otherwise). `bsGreeks` and `withBsGreeks` support `convention: "math"` (default raw derivatives) or `"desk"` (`vega`/`rho`/`vanna` per +1%, `volga` per 1%², `theta`/`charm` per calendar day `/ 365`). `withBsGreeks` stages transcendentals once per row (~6–7/row vs ~83 inline). |

### 3.2 Credit Risk

| Export | Kind | Mathematical Definition & Lowering |
| :--- | :--- | :--- |
| `creditTriangle(opts)` | Record of `Expr` | From spread $s$ (decimal), recovery rate $R$ (default `0.4`), and horizon $T$ (default `1`): `lgd = 1 - R`, `hazardRate = s / (1 - R)`, `survivalProb = exp(-hazardRate * T)`, `riskNeutralPd = 1 - survivalProb` (canonical, matching `mertonCredit.riskNeutralPd`), `defaultProb = riskNeutralPd` (backward-compatible alias), `riskyDuration = (1 - survivalProb) / hazardRate`. Returns `NULL` for invalid $R \ge 1$, $R < 0$, $s < 0$, or $T < 0$. |
| `cdsBasis(opts)` | `Expr` | Cash-bond vs CDS basis: `cdsSpread - bondSpread` (preserving consistent units, decimal or bps). |
| `dts(opts)` | `Expr` | Ben Dor et al. Duration Times Spread: `spreadDuration * spread`. |
| `zSpread(opts)` | `FrameFn` | Solves constant spread $z$ added to a flat zero rate (fixed-coupon bond, staged 1 `pow()`/iter) or an explicit cash-flow schedule (precomputed loop-invariant arrays + `arr.map`/`arr.at`/`arr.sum` for $O(\text{iterations})$ AST independent of cash-flow count $K$; continuous or periodic compounding with $1 + (r_i + z)/m > 0$ domain guard; default `nullOnNonConverged: true`). Emits `<as>`, `<as>_residual`, `<as>_converged`. |
| `mertonCredit(opts)` | Record of `Expr` | Structural Merton (1974) credit model given asset value $V$, debt barrier $D$, asset drift $\mu$ (or risk-free $r$), asset volatility $\sigma_V$, and horizon $T$: $$d_1 = \frac{\ln(V/D) + (r + \tfrac{1}{2}\sigma_V^2)T}{\sigma_V\sqrt{T}}, \quad d_2 = d_1 - \sigma_V\sqrt{T}, \quad DD = \frac{\ln(V/D) + (\mu - \tfrac{1}{2}\sigma_V^2)T}{\sigma_V\sqrt{T}}$$ Computes `debtValue = D * exp(-r * T) * N(d2) + V * N(-d1)` directly (avoiding catastrophic cancellation in `V - equityValue` for low-leverage firms). Returns `{ equityValue, debtValue, d1, d2, distanceToDefault, riskNeutralPd, physicalPd, impliedSpread }`. |
| `mertonInvert(opts)` | `FrameFn` | KMV equity-to-asset credit calibration inverting observable equity value $E$ and equity volatility $\sigma_E$ (given debt barrier $D$, rate $r$, horizon $T$, optional drift $\mu$) into firm asset value $V$ and asset volatility $\sigma_V$ via staged 2D Newton-Raphson over the exact Merton Jacobian (default 8 iterations, `nullOnNonConverged: true`). Emits `<prefix>asset_value`, `<prefix>asset_vol`, `<prefix>distance_to_default`, `<prefix>risk_neutral_pd`, `<prefix>converged`. |

### 3.3 Portfolio, Tail Risk & Stress Testing

| Export | Kind | Mathematical Definition & Lowering |
| :--- | :--- | :--- |
| `volTargetWeights(opts)` | `FrameFn` | Causal rolling inverse-volatility / risk-budget weighting across assets partitioned by date: accepts either `price` (computing trailing `realizedVol`) or precomputed `returns`, computes raw weight $u_{i,t} = b_i / \hat{\sigma}_{i,t}$, normalized weight `<prefix>weight` $= u_{i,t} / \sum_j u_{j,t}$, optional target-volatility `<prefix>leverage` & `<prefix>scaled_weight`, and optional `lagWeights` (default `0`, shifting output weights forward by $k$ bars via `.shift(k)` to prevent same-bar execution lookahead). Certified causal by `checkCausal()`. |
| `portfolioReturns(opts)` | `FrameFn` | Causal lagged multi-asset portfolio construction and realized risk audit: shifts per-asset `weight` by `lagWeights` (default `1`), computes per-asset one-way turnover $|w_{\text{exec},t} - w_{\text{exec},t-1}|$ (`0` on the first executed bar), aggregates cross-sectionally by time into `<prefix>gross_return`, `<prefix>turnover`, `<prefix>cost`, `<prefix>net_return`, compounded `<prefix>nav` (from `baseNav`, default `100`), and `<prefix>gross_leverage`. When `volRows` is supplied, also emits causal rolling annualized `<prefix>realized_vol` and `<prefix>diversification_ratio` $= \sum_i |w_{\text{exec},i}|\sigma_i / \sigma_p$. Certified causal by `checkCausal()`. |
| `rollingBeta(opts)` | `FrameFn` | Causal trailing window OLS beta of `assetReturn` against `factorReturn` over `rows` bars: emits `<prefix>beta`, `<prefix>alpha`, and `<prefix>residual`. Certified causal by `checkCausal()`. |
| `sortino(opts)` | `Agg` | Annualized Sortino ratio aggregate: $\frac{\text{mean}(r - r_f)}{\sqrt{\text{mean}(\min(0, r - r_{\text{MAR}})^2)}} \cdot \sqrt{A}$. |
| `calmar(opts)` | `Agg` | Calmar ratio aggregate from annualized return and max drawdown magnitude: `annReturn / abs(maxDrawdown)`. |
| `informationRatio(opts)` | `Agg` | Annualized Information Ratio aggregate from active return `r - benchmark`: $\frac{\text{mean}(r - b)}{\text{std}(r - b)} \cdot \sqrt{A}$. |
| `varHistorical(opts)` | `Agg` | Historical Value-at-Risk at `confidence` (default `0.95`, quantile $1 - \alpha$): positive loss magnitude `-quantile(1 - confidence)` (`sign: "loss"`, default) or signed return `quantile(1 - confidence)` (`sign: "return"`). |
| `cvar(opts)` | `FrameFn` | Expected Shortfall / Conditional VaR (`FrameFn` because ClickHouse prohibits nested aggregates): computes empirical per-group (or global) VaR threshold via single-scan `.quantile(1 - confidence).over(...)` (or fixed `threshold`), then aggregates `<prefix>var`, `<prefix>cvar` (conditional mean of returns $\le$ threshold), and `<prefix>tail_obs`. |
| `skewness(opts)` | `Agg` | Single-pass moment skewness $\mu_3 / \sigma_{\text{pop}}^3$ expanded via `mean(r^k)` and `std({ ddof: 0 })`; returns `NULL` when `count < 3` or $\sigma = 0$. |
| `kurtosis(opts)` | `Agg` | Single-pass moment kurtosis $\mu_4 / \mu_2^2$ (minus `3` when `excess: true`, default) expanded via `mean(r^k)` and `var({ ddof: 0 })`; returns `NULL` when `count < 4` or $\mu_2 = 0$. |
| `cagr(opts)` | `Agg` | Geometric Compound Annual Growth Rate $\exp(\text{mean}(\ln(1 + r)) \cdot A) - 1$ (default `annualize = 252`); returns `NULL` if any non-null $1 + r \le 0$. |
| `maxDrawdownDuration(opts)` | `FrameFn` | Causal consecutive bars underwater since last running peak (`cumMax`): emits `<prefix>underwater_bars` (`0` at peaks) and `<prefix>max_underwater_bars`. Certified causal by `checkCausal()`. |
| `stressGrid(holdings, scenarios, opts)` | `Frame` | Cross-joins `holdings` sensitivities (`marketValue`/`notional`, `dv01`, `convexity`, `cs01`/`spreadDuration`, `delta`, `gamma`, `vega`, `fxExposure`) against `scenarios` shocks (`rateShockBps`, `spreadShockBps`, `equityShockPct`, `volShockPts`, `fxShockPct`) in one ClickHouse pass, emitting Taylor P&L decomposition (`rate_pnl`, `credit_pnl`, `equity_pnl`, `vol_pnl`, `fx_pnl`, `total_pnl`) with optional `groupBy` rollup. |

---

## 4. Phase 2 — `@chdf/chdf/packs/macro` (Macro-Fundamentals, Regimes & Debt Cycles)

*Status: Implemented (Decision 0125; refined in Decision 0130).*  
Published at `"./packs/macro"` (`src/packs/macro.ts`, `dist/packs/macro.js`, `dist/packs/macro.d.ts`).

### 4.1 Bitemporal Point-in-Time Alignment

| Export | Kind | Mathematical Definition & Lowering |
| :--- | :--- | :--- |
| `vintageAsOf(base, macro, opts)` | `Frame` | Aligns a market/panel frame `base` (ordered by `asOf`) with a bitemporal macro revision table `macro` carrying `(seriesId?, periodDate?, publishedAt, value)`. When `periodDate` is supplied and `latestPeriod` is `true` (default), filters `macro` to its causal monotone frontier `periodDate >= cumMax(periodDate)` ordered by `[asc(publishedAt), desc(periodDate)]` before `asofJoin`, preventing retroactive revisions to older historical periods from overwriting newer releases while keeping revisions to the current frontier period. Supports `strictBefore: true` (`allowExact: false`) for daily `Date` panels to prevent same-day intraday release lookahead. Passes `checkCausal()`. |
| `vintageRoles(opts)` | `TableOverlay` | Role preset for ALFRED/FRED-style vintage tables (`eventTime: publishedAt`, `knownAt: publishedAt`, `uniqueOrder` / `entityKeys`). |
| `balanceSheetRoles(opts)` | `TableOverlay` | Role preset tagging sovereign/corporate stocks as `snapshot`, flows as `additive`, and ratios as `ratio` with `currencyColumn` protection (`L12`). |

### 4.2 Growth × Inflation Regimes & Surprises

| Export | Kind | Mathematical Definition & Lowering |
| :--- | :--- | :--- |
| `macroSurprise(opts)` | `FrameFn` | Computes causal `<prefix>surprise` (`actual - expected`, or `actual - trailingMean` when consensus is omitted) and trailing `<prefix>surprise_z` over `rows` observations. Certified causal by `checkCausal()`. |
| `macroQuadrant(opts)` | `Expr` | Classifies `(growth, inflation)` relative to thresholds (default `0`) into 4 canonical environments: `"reflation"` ($g \ge 0, \pi \ge 0$), `"goldilocks"` ($g \ge 0, \pi < 0$), `"stagflation"` ($g < 0, \pi \ge 0$), `"deflation"` ($g < 0, \pi < 0$), returning `NULL` if either signal is `NULL`. |
| `regimeAttribution(opts)` | `FrameFn` | Groups a return panel by `regime` (and optional `by` columns), emitting `<prefix>obs`, `<prefix>ann_return`, `<prefix>cagr` ($\exp(\text{mean}(\ln(1 + r)) \cdot A) - 1$, `NULL` if any $1 + r \le 0$), `<prefix>ann_vol`, `<prefix>sharpe`, and `<prefix>hit_rate`. Optional `minObs` (default `1`) nulls performance metrics when `obs < minObs`. |

### 4.3 Debt Cycles & Sovereign/Corporate Fundamentals

| Export | Kind | Mathematical Definition & Lowering |
| :--- | :--- | :--- |
| `debtDynamics(opts)` | Record of `Expr` | Sovereign / sector debt-to-GDP snowball decomposition given `debtToGdp` ($d_{t-1}$), nominal effective interest rate `nominalRate` ($r$), nominal GDP growth `nominalGrowth` ($g$), and optional `primaryBalance` ($pb$, % of GDP): `growthRateSpread = g - r`, `snowball = ((r - g) / (1 + g)) * d`, `stabilizingPrimaryBalance = snowball`, and `projectedDebtChange = snowball - pb`. |
| `debtServiceRatio(opts)` | `Expr` | Amortizing BIS-style Debt Service Ratio: $$\text{DSR} = \frac{i_p}{1 - (1 + i_p)^{-s}} \cdot d_p$$ where `periodsPerYear` $p$ (default `1`; e.g., `4` for BIS quarterly DSR) scales annual inputs $d_p = (D/Y)\cdot p$ and $i_p = r / p$, and remaining maturity is specified as either `maturityPeriods` ($s$) or `maturityYears` ($s = \text{maturityYears}\cdot p$), with smooth limit $(1/s)\cdot d_p$ when $|i_p| < 10^{-10}$. |
| `maturityWall(opts)` | `FrameFn` | Aggregates a debt-schedule table by maturity bucket and optional `by` keys: emits `maturing_principal`, `share_of_total`, `weighted_avg_coupon`, and optional `rate_reset_shock = maturing_principal * (refiRate - weighted_avg_coupon)`. |
| `creditFundamentals(opts)` | Record of `Expr` | Computes `{ interestCoverage, grossLeverage, netLeverage, fixedChargeCoverage, debtToCapital }` with safe zero-denominator `NULL` guards. |

### 4.4 Rates, Inflation Decomposition, Policy Pricing & FX

| Export | Kind | Mathematical Definition & Lowering |
| :--- | :--- | :--- |
| `fisherRealRate(opts)` | `Expr` | Exact Fisher real rate `(1 + nominal) / (1 + inflation) - 1` (`exact: true` default, matching Fisher equation convention) or linear `nominal - inflation` (`exact: false`). |
| `breakevenInflation(opts)` | `Expr` | Market-implied TIPS breakeven inflation: linear `nominalYield - realYield` (`exact: false` default, matching street TIPS convention) or exact `(1 + nominalYield)/(1 + realYield) - 1` (`exact: true`). |
| `forwardInflation(opts)` | `Expr` | Implied forward inflation / rate between tenors $T_1 < T_2$ (e.g., 5y5y from 5y and 10y breakevens): `compounding: "linear" \| "continuous"` (default `"linear"`, `(T2 * r2 - T1 * r1) / (T2 - T1)`) or `"compound" \| "annual"` (`((1+r2)^T2 / (1+r1)^T1)^(1/(T2-T1)) - 1`). |
| `fedFundsImpliedMove(opts)` | Record of `Expr` | CME FedWatch-style single-meeting extraction from 30-day Fed Funds futures price $P$ (`impliedAvgRate = (100 - P) / 100`), pre-meeting rate $r_{\text{pre}}$, meeting day $d$, days in month $N$, and step size $\Delta$ (default `0.0025` = 25 bp): `postMeetingRate = (N * impliedAvgRate - d * r_pre) / (N - d)`, `expectedMoveBps = (postMeetingRate - r_pre) * 10000`, unclamped `expectedSteps = (postMeetingRate - r_pre) / step` (preserving multi-step pricing), and single-step clamped `[0, 1]` `impliedHikeProb` / `impliedCutProb`. |
| `realExchangeRate(opts)` | Record of `Expr` | Returns `{ realFx, pppDeviation? }` where `realFx = nominalFx * (foreignPrice / domesticPrice)` and optional `pppDeviation = realFx / pppBaseline - 1` when `pppBaseline` is supplied. |
| `fxCarry(opts)` | Record of `Expr` | Returns `{ rateDiffCarry, forwardImpliedCarry? }` supporting `quoteConvention: "domestic_per_foreign"` (default: `domesticRate - foreignRate`, forward-implied carry `(forward / spot - 1) / T`) or `"pair_base_quote"` (standard FX pair e.g. `EURUSD` quoted as quote-per-base: long-base carry `foreignRate - domesticRate`, forward-implied carry `(spot / forward - 1) / T`). |
| `convertCurrency(base, fxRates, opts)` | `Frame` | Multi-currency base-FX translation transform: backward-`asofJoin`s `base` (`value`, `currency`, `asOf`) to `fxRates` (`currency`/`fxCurrency`, `time`, `spot` quoted as `baseCurrency` per 1 unit of foreign currency, optional `carryRate`/`forward`) with `direction: "backward"`. Rows already in `baseCurrency` short-circuit to `fx_rate = 1.0` and `value_base = value`. Optional `localReturn` emits `<prefix>local_return`, `<prefix>fx_return`, `<prefix>unhedged_return = (1 + r_loc)(1 + r_fx) - 1`, and optional `<prefix>hedged_return = local_return + carry`. Transitions the output column's measure role to fixed `currency: baseCurrency` (preserving `snapshot` if input was `snapshot`, or `additive` otherwise) so cross-currency sums succeed without `E-ROLE`. Certified causal by `checkCausal()`. |

---

## 5. Phase 3 — `@chdf/chdf/packs/futures` (Curves, Carry, Commodity Spreads & CME Rates Futures)

*Status: Implemented (Decision 0126; refined in Decision 0130).*  
Published at `"./packs/futures"` (`src/packs/futures.ts`, `dist/packs/futures.js`, `dist/packs/futures.d.ts`).

### 5.1 Curve Economics & Storage

| Export | Kind | Mathematical Definition & Lowering |
| :--- | :--- | :--- |
| `rollYield(opts)` | Record of `Expr` | From front price $F_1$, back price $F_2$, and tenor spacing $\Delta T = T_2 - T_1 > 0$: `annualizedRollYield = ln(F1 / F2) / dt` (or simple `(F1 / F2 - 1) / dt`), `calendarSpread = F1 - F2`, `regime = when([[F1 > F2, "backwardation"], [F1 < F2, "contango"]], "flat")`. |
| `convenienceYield(opts)` | `Expr` | Implied annualized convenience yield from cost-of-carry identity $F = S e^{(r + u - y_c)T}$: $y_c = r + u - \frac{1}{T}\ln(F / S)$. |
| `calendarSpread(opts)` | `Expr` | `nearPrice - farPrice` (or relative `(nearPrice - farPrice) / nearPrice`). |
| `futuresButterfly(opts)` (`curveButterfly`) | `Expr` | Canonical futures-curve butterfly (`curveButterfly` retained as alias): `convention: "wings"` (default: `frontWeight * front - bellyWeight * belly + backWeight * back`, default `front - 2 * belly + back`) or `"belly"` (`bellyWeight * belly - frontWeight * front - backWeight * back`). |

### 5.2 Continuous Futures Stitching & Return Attribution

| Export | Kind | Mathematical Definition & Lowering |
| :--- | :--- | :--- |
| `continuousReturns(opts)` | `FrameFn` | **Causal** roll-date return stitching: given active-contract daily bars with `contract` and `close` (and optional `prevContractClose` on roll dates), emits `<prefix>roll_flag`, `<prefix>contract_return`, and causal excess-return index `<prefix>index_level = baseLevel * exp(cumSum(ln(1 + r_t)))`. Passes `checkCausal()`. |
| `futuresReturnDecomp(opts)` | Record of `Expr` | Decomposes total futures return into `{ spotReturn, rollReturn, collateralReturn, excessReturn, totalReturn }`. |
| `panamaAdjust(opts)` | `FrameFn` | **Explicitly non-causal display adjustment** (backward Panama additive shift from latest contract) for charting only; JSDoc and runtime docs warn that backward shifts use future roll gaps and must not be used as causal signals. |

### 5.3 CME Commodity Product Spreads

| Export | Kind | Mathematical Definition & Lowering |
| :--- | :--- | :--- |
| `crackSpread(opts)` | `Expr` | Refinery gross margin in \$/bbl (converting \$/gal product quotes via 42 gal/bbl): supports preset `"3:2:1"` ($14(2 P_{\text{RBOB}} + P_{\text{HO}}) - P_{\text{CL}}$), `"5:3:2"` ($\frac{42(3 P_{\text{RBOB}} + 2 P_{\text{HO}})}{5} - P_{\text{CL}}$), `"1:1"` ($42 P_{\text{prod}} - P_{\text{CL}}$), or custom `{ crudeRatio, gasRatio, distRatio }`. |
| `soybeanCrush(opts)` | `Expr` | CME Board Crush in \$/bu: `0.022 * meal + oilFactor * oil - beanCost` (44 lb meal at \$/short ton + 11 lb oil per 60 lb bushel; configurable `beanUnits: "dollars_per_bu" \| "cents_per_bu"` for raw CME `ZS` quotes and `oilUnits: "cents_per_lb" \| "dollars_per_lb"`). |
| `oilshare(opts)` | `Expr` | Nonlinear soybean oil revenue share: `oilRevenue / (oilRevenue + mealRevenue)` where `oilRevenue = 0.11 * oilPrice` and `mealRevenue = 0.022 * mealPrice`. |
| `cattleCrush(opts)` | `Expr` | Cattle feeding margin in \$/head (default CME standard: 1,250 lb live steer − 750 lb feeder steer − 50 bu corn) with explicit unit conversions: `cattleUnits: "dollars_per_cwt" \| "cents_per_lb" \| "dollars_per_lb"` and `cornUnits: "dollars_per_bu" \| "cents_per_bu"` (for raw CME `ZC` quotes). |
| `sparkSpread(opts)` | `Expr` | Power generation margin (\$/MWh): `power - heatRate * gas` (default `heatRate = 7.0` MMBtu/MWh). |
| `darkSpread(opts)` | `Expr` | Coal generation margin (\$/MWh): `power - heatRate * coal - emissionFactor * carbon`. |

### 5.4 CME Rates & Treasury Futures

| Export | Kind | Mathematical Definition & Lowering |
| :--- | :--- | :--- |
| `sofrFutures(opts)` | Record of `Expr` | From SOFR futures price $P$ and optional rate volatility $\sigma_r$, $T_1 \le T_2$: `impliedRate = (100 - P) / 100`, `dv01` (`25` for 3M `SR3`, `41.67` for 1M `SR1`), `convexityAdjustment` under `compounding: "in_arrears"` (default, compounded SOFR: $\frac{1}{2}\sigma_r^2(T_1 T_2 + \frac{1}{3}(T_2 - T_1)^2)$) or `"forward"` (Eurodollar: $\frac{1}{2}\sigma_r^2 T_1 T_2$), `NULL` when $T_2 < T_1$, and `impliedForwardRate = impliedRate - convexityAdjustment`. |
| `treasuryBasis(opts)` | Record of `Expr` | Cash-vs-Treasury-futures delivery analytics given clean bond price $P_{\text{clean}}$, futures price $F$, conversion factor $CF$, accrued interest at settle/delivery ($AI_0, AI_1$), interim coupon $C$, optional `daysFromCouponToDelivery` $d_c$ (default `0`), days to delivery $D$, day-count basis $B$ (default `360`), and repo rate $r_{\text{repo}}$: `invoicePrice = F * CF + AI_1`, `dirtyPrice = P_clean + AI_0`, `grossBasis = P_clean - F * CF`, `carry = (AI_1 - AI_0 + C * (1 + r_repo * d_c / B)) - dirtyPrice * r_repo * (D / B)`, `impliedRepoRate = (invoicePrice + C - dirtyPrice) / (dirtyPrice * (D / B) - C * (d_c / B))` (exact CME IRR identity: `netBasis == 0` when `repoRate == impliedRepoRate`), `netBasis = grossBasis - carry`, `futuresDv01 = bondDv01 / CF`. |
| `cheapestToDeliver(opts)` | `FrameFn` | Groups a deliverable bond basket by `(contract, date?)`, computes `treasuryBasis` columns (`invoice_price`, `dirty_price`, `gross_basis`, `implied_repo_rate`, `carry`, `net_basis`, `futures_dv01?`), selects strictly 1 CTD bond per partition via `rowNumber()` ordered by `desc(implied_repo_rate), asc(bondId)` (default `"max_irr"`) or `asc(net_basis), asc(bondId)` (`"min_net_basis"`), and declares output uniqueness on `(contract, date?)` so downstream ordered operators (`qf.drawdown`, etc.) compose with zero `E-ORDER` errors. |

### 5.5 Physical Basis, Seasonality & Positioning

| Export | Kind | Mathematical Definition & Lowering |
| :--- | :--- | :--- |
| `physicalBasis(opts)` | `Expr` | Locational/cash basis `spot - future` (or relative `(spot - future) / future`). |
| `seasonalZScore(opts)` | `FrameFn` | Causal trailing multi-year seasonal z-score and normal percentile rank partitioned by `[...by, seasonKey]` (e.g., ISO week or calendar month) over trailing `years` observations, emitting `<prefix>seasonal_mean`, `<prefix>seasonal_std`, `<prefix>seasonal_z`, and `<prefix>seasonal_pct` ($\Phi(z) = \frac{1}{2}\text{erfc}(-z/\sqrt{2})$). Assumes 1 observation per `(by, seasonKey)` per year (resample daily panels before calling). Certified causal by `checkCausal()`. |
| `cotIndex(opts)` | `FrameFn` | CFTC Commitment of Traders `<prefix>net_position`, `<prefix>net_pct_oi`, and causal rolling min-max `<prefix>cot_index` over `rows` weekly reports (default `156` ≈ 3 years). Certified causal by `checkCausal()`. |

---

## 6. Phased Execution Plan

| Phase | Target Pack(s) | Decision Record | Key Deliverables | Status |
| :--- | :--- | :--- | :--- | :--- |
| **Step 0** | Specification & roadmap | `0123` | `spec/financial-packs.md`, `spec/spec.md` §3.2 cross-reference | Implemented |
| **Phase 1** | `@chdf/chdf/packs/qf` | `0124` | Fixed-income, credit, and risk-parity extensions in `src/packs/qf.ts`, `tools/build.ts`, `test/qf.test.ts`, `test/pack.test.ts` | Implemented (Decision 0124) |
| **Phase 2** | `@chdf/chdf/packs/macro` | `0125` | `src/packs/macro.ts`, `package.json` export, `tools/build.ts`, `test/macro.test.ts`, `test/pack.test.ts` | Implemented (Decision 0125) |
| **Phase 3** | `@chdf/chdf/packs/futures` + Playground | `0126` | `src/packs/futures.ts`, `package.json` export, `tools/build.ts`, `test/futures.test.ts`, `test/pack.test.ts`, Playground `macro`/`futures` demos & E2E | Implemented (Decision 0126) |
| **Phase 4** | Cross-pack API & math fidelity | `0130` | Cross-pack harmonizations (`yieldButterfly`/`futuresButterfly`, `forwardRate`/`forwardInflation`, `creditTriangle.riskNeutralPd`) & fixed-income, macro bitemporal, and CME futures math fidelity fixes | Implemented (Decision 0130) |
| **Phase 5** | Portfolio risk, FX, KMV & stress | `0132` | `macro.convertCurrency`, `qf.varHistorical`, `qf.cvar`, `qf.skewness`, `qf.kurtosis`, `qf.cagr`, `qf.maxDrawdownDuration`, `qf.portfolioReturns`, `qf.mertonInvert`, `qf.stressGrid` | Implemented (Decision 0132) |

---

## 7. Citations

### Macro, Risk Parity & Debt Cycles
- Bridgewater Associates, *The All Weather Story*: https://www.bridgewater.com/research-and-insights/the-all-weather-story
- Bridgewater Associates, *Principles for Navigating Big Debt Crises*: https://www.bridgewater.com/big-debt-crises/principles-for-navigating-big-debt-crises-by-ray-dalio.pdf
- Bridgewater Associates, *What Monetary Policy 3 (MP3) Will Look Like*: https://www.bridgewater.com/_document/what-monetary-policy-3-mp3-will-look-like?id=0000019a-35c7-db42-a3be-f5e7f4630000
- IMF Working Paper WP/18/140, *A Macroeconomic Approach to the Term Premium*: https://www.imf.org/-/media/files/publications/wp/2018/wp18140.pdf
- Federal Reserve Board FEDS 2010-19, *The Informational Content of Treasury Inflation-Protected Security Prices*: https://www.federalreserve.gov/pubs/feds/2010/201019/index.html
- NBER Working Paper w35956, *Ratings, Debt, and Deficits* ($r - g$ debt dynamics): https://www.nber.org/system/files/working_papers/w35956/w35956.pdf
- Bank for International Settlements (BIS), *Debt Service Ratios for the Private Non-Financial Sector*: https://www.bis.org/statistics/dsr.htm

### CME Group Rates & Fixed Income
- CME Group, *Understanding the CME Group FedWatch Tool Methodology*: https://www.cmegroup.com/articles/2023/understanding-the-cme-group-fedwatch-tool-methodology.html
- CME Group, *Treasury Analytics User Guide* (Conversion Factors, CTD, Implied Repo, Basis): https://www.cmegroup.com/tools-information/quikstrike/quikstrike-treasury-analytics-user-guide.html
- CME Group, *Calculating the Dollar Value of a Basis Point (DV01)*: https://www.cmegroup.com/trading/interest-rates/files/Calculating_the_Dollar_Value_of_a_Basis_Point.pdf
- CME Group, *SOFR Futures and Options*: https://www.cmegroup.com/markets/interest-rates/secured-overnight-financing-rate

### CME Group Commodities & Futures Curves
- CME Group, *What is Contango and Backwardation*: https://www.cmegroup.com/education/courses/introduction-to-ferrous-metals/what-is-contango-and-backwardation
- CME Group, *An Introduction to Crack Spreads*: https://www.cmegroup.com/articles/whitepapers/an-introduction-to-crack-spreads.html
- CME Group, *Soybean Crush Reference Guide*: https://www.cmegroup.com/content/dam/cmegroup/education/files/soybean-crush-reference-guide.pdf
- CME Group, *Why Soybean Oilshare Is Not Linear*: https://www.cmegroup.com/articles/2025/why-soybean-oilshare-is-not-linear.html
- CME Group, *An Introduction to Cattle Feeding Spreads*: https://www.cmegroup.com/trading/agricultural/files/AC-378_CattleFeedingWhitePaper_r2.pdf
- CME Group, *A Guide to Understanding CME Group Rolling Futures Indices*: https://www.cmegroup.com/articles/2025/a-guide-to-understanding-cme-group-rolling-futures-indices.html

### Credit Risk, Options & Quantitative Finance
- Federal Reserve Bank of New York EPR 2018, *Trends in Credit Basis Spreads*: https://www.newyorkfed.org/medialibrary/media/research/epr/2018/EPR_2018_trends-in-credit-basis-spreads_boyarchenko.pdf
- IMF Working Paper WP/06/104, *Market-Based Estimation of Default Probabilities*: https://www.imf.org/external/pubs/ft/wp/2006/wp06104.pdf
- Black, F., & Scholes, M. (1973). *The Pricing of Options and Corporate Liabilities*. Journal of Political Economy.
- Merton, R. C. (1974). *On the Pricing of Corporate Debt: The Risk Structure of Interest Rates*. Journal of Finance.
- Parkinson, M. (1980). *The Extreme Value Method for Estimating the Variance of the Rate of Return*. Journal of Business.
- Lo, A. W., & MacKinlay, A. C. (1988). *Stock Market Prices Do Not Follow Random Walks: Evidence from a Simple Specification Test*. Review of Financial Studies.
- Kelly, J. L. (1956). *A New Interpretation of Information Rate*. Bell System Technical Journal.
- Ben Dor, A., Dynkin, L., Hyman, J., Houweling, P., van Leeuwen, E., & Penninga, O. (2007). *DTS (Duration Times Spread)*. Journal of Portfolio Management.
- Volatility surface, term-structure, event-variance, regime, and sizing notes: https://moontowermeta.com/
