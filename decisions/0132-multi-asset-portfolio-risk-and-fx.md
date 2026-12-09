# 0132: Multi-Asset Portfolio Risk, Base-FX Translation, KMV Calibration, and Stress Grid

- **Date:** 2026-12-09
- **Status:** Adopted
- **Issues:** #397
- **Evidence:** `test/macro.test.ts` (`macro.convertCurrency` causal backward ASOF FX translation, base-currency short-circuit, local/FX/unhedged/hedged return attribution, `currencyColumn` → fixed `currency` role transition on ClickHouse); `test/qf.test.ts` (`qf.varHistorical`, `qf.cvar`, `qf.skewness`, `qf.kurtosis`, `qf.cagr`, `qf.maxDrawdownDuration`, `qf.portfolioReturns`, `qf.mertonInvert`, and `qf.stressGrid` on embedded ClickHouse plus safe-mode `loadPlan` and `checkCausal` checks); `test/pack.test.ts` (consumer ESM + TS 5.0/7.0 `.d.ts` verification); `test/guide.test.ts` (`docs.json` index completeness and `< 35 kB` gzip budget).

## Context

CIO and multi-asset quant reviews (#397) identified four institutional portfolio-level workflow gaps across `@chdf/chdf/packs/macro` and `@chdf/chdf/packs/qf`, plus a minor documentation inaccuracy in `spec/financial-packs.md:36`:

1. **Multi-currency base-FX translation:** `balanceSheetRoles({ currencyColumn })` prevents mixed-currency sums (`E-ROLE`), but users had to hand-write backward FX `asofJoin`s, base-currency self-rate handling (`currency == baseCurrency → 1.0`), local/FX/carry return decomposition, and post-conversion `withRoles()` measure transitions.
2. **Tail risk & distribution diagnostics:** Beyond Sharpe, Sortino, Calmar, and Information Ratio, risk packs require historical VaR, Expected Shortfall (CVaR), skewness, kurtosis, geometric CAGR, and drawdown duration (bars underwater).
3. **Lagged portfolio construction & realized risk audit:** `qf.volTargetWeights` needed a causal companion `qf.portfolioReturns` enforcing lagged execution weights (`shift(lagWeights)`, default `1`), turnover/cost bps drag, compounded NAV, gross leverage, rolling realized portfolio volatility, and diversification ratio (directly auditing `volTargetWeights`'s diagonal zero-correlation proxy).
4. **KMV credit inversion & multi-asset scenario stress testing:** Structural credit desks need `qf.mertonInvert` to calibrate unobservable firm asset value $V$ and asset volatility $\sigma_V$ from observable equity value $E$ and equity volatility $\sigma_E$, and risk committees need `qf.stressGrid` to cross-join holdings sensitivities against multi-factor shock scenarios in one ClickHouse pass.
5. **Spec note fix (`spec/financial-packs.md:36`):** Section 2 cited integer-only `exact.cov` for float return covariance; Float64 returns use core `cov`/`corr`, while `exact.cov` applies to exact integer series.

## Decisions

1. **Add `macro.convertCurrency(base, fxRates, opts)` to `@chdf/chdf/packs/macro`:**
   - Backward-`asofJoin`s `base` (carrying `value`, `currency`, `asOf`) to `fxRates` (`currency`/`fxCurrency`, `time`, `spot` quoted as `baseCurrency` per 1 unit of foreign currency, plus optional `carryRate` or `forward`) with `direction: "backward"` (rejecting forward lookahead) and `checkCausal().ok === true`.
   - Short-circuits rows already in `baseCurrency` to `fx_rate = 1.0`, `value_base = value`, `fx_return = 0.0`, and `carry = 0.0` with zero FX lookup miss.
   - When `localReturn` is supplied, emits `<prefix>local_return`, `<prefix>fx_return`, `<prefix>unhedged_return = (1 + r_loc) * (1 + r_fx) - 1`, and (when `carryRate` or `forward` is provided) `<prefix>hedged_return = local_return + carry`.
   - Transitions the converted output column's measure role via `withRoles()` to fixed `currency: baseCurrency` (preserving `snapshot` with `entityKey` when the input column was `snapshot`, or declaring `additive` otherwise), stripping `currencyColumn` so downstream cross-currency aggregations succeed without `E-ROLE`.

2. **Add tail-risk & distribution helpers to `@chdf/chdf/packs/qf`:**
   - `qf.varHistorical({ returns, confidence?, sign?, approx? })`: `Agg<TFloat, true>` computing historical VaR (`-quantile(1 - confidence)` under default `sign: "loss"`, or signed `quantile(1 - confidence)` under `sign: "return"`).
   - `qf.cvar({ returns, confidence?, sign?, by?, threshold?, approx?, prefix? })`: `FrameFn` (because ClickHouse SQL prohibits nesting `quantile()` inside `avgIf()` in one aggregate pass). Computes the per-group (or global) VaR threshold via a single-scan `.quantile(1 - confidence).over(...)` window (or fixed `threshold`), then aggregates `<prefix>var`, `<prefix>cvar`, and `<prefix>tail_obs` in one `groupBy().agg()` pass with zero CTE rescans.
   - `qf.skewness({ returns })` and `qf.kurtosis({ returns, excess? })`: `Agg<TFloat, true>` single-pass moment skewness ($\mu_3 / \sigma_{\text{pop}}^3$) and kurtosis ($\mu_4 / \mu_2^2$, minus 3 by default when `excess: true`), expanded algebraically from `mean(r^k)` and `std`/`var({ ddof: 0 })` with pure IEEE-754 `NULL` guards for `count < 3` / `count < 4` and zero variance (never emitting `±Inf` or `NaN`).
   - `qf.cagr({ returns, annualize? })`: `Agg<TFloat, true>` computing `exp(mean(ln(1 + r)) * annualize) - 1` (default `252`), guarded to `NULL` if any non-null observation satisfies `1 + r <= 0`.
   - `qf.maxDrawdownDuration({ value, on?, by?, orderBy?, prefix? })`: causal `FrameFn` tracking running bars since the last running peak (`cumMax`) via `bar_idx - max(when(value >= peak, bar_idx, null)).cum()`, emitting `<prefix>underwater_bars` and `<prefix>max_underwater_bars` (`checkCausal().ok === true`).

3. **Add `qf.portfolioReturns(opts)` to `@chdf/chdf/packs/qf`:**
   - Causal `FrameFn` shifting per-asset weights by `lagWeights` (default `1`), computing per-asset one-way turnover `|w_exec_t - w_exec_{t-1}|` (`0` on the first executed bar), and aggregating cross-sectionally by time into `<prefix>gross_return`, `<prefix>turnover`, `<prefix>cost`, `<prefix>net_return`, compounded `<prefix>nav` (from `baseNav`, default `100`), and `<prefix>gross_leverage`.
   - When `volRows` is provided, also emits causal rolling annualized `<prefix>realized_vol` and `<prefix>diversification_ratio = sum(|w_exec_i| * vol_i) / realized_vol`, directly auditing `qf.volTargetWeights`'s diagonal zero-correlation proxy. Declares `eventTime` and `uniqueOrder: true` on output so downstream ordered risk transforms compose cleanly.

4. **Add `qf.mertonInvert(opts)` and `qf.stressGrid(holdings, scenarios, opts)` to `@chdf/chdf/packs/qf`:**
   - `qf.mertonInvert`: `FrameFn` inverting observable $(E, \sigma_E)$ into firm $(V, \sigma_V)$ via staged 2D Newton-Raphson over the exact Merton Jacobian (whose determinant $V(N(d_1)^2 - d_1 N(d_1)\phi(d_1) - \phi(d_1)^2)$ is strictly positive for all finite $d_1$), recovering $(V, \sigma_V)$ to $< 10^{-12}$ across investment-grade, high-yield, and distressed firms in 8 iterations. Keeps loop state non-null `Float64` with zero `multiIf`/short-circuit `AND` inside iterations and uses a flat `UInt8` indicator sum for the final convergence predicate to avoid ClickHouse New Analyzer `ActionsDAG` short-circuit blowup across nested subqueries. Emits `<prefix>asset_value`, `<prefix>asset_vol`, `<prefix>distance_to_default`, `<prefix>risk_neutral_pd`, and `<prefix>converged` (default `nullOnNonConverged: true`).
   - `qf.stressGrid`: cross-joins `holdings` and `scenarios` via constant `UInt8` key (`expect: "m:m"`) and computes per-holding (or `groupBy`-aggregated) Taylor P&L decomposition (`rate_pnl`, `credit_pnl`, `equity_pnl`, `vol_pnl`, `fx_pnl`, `total_pnl`) in one ClickHouse pass.

5. **Update `spec/financial-packs.md` and `spec/data/docs.json`:**
   - Fix `spec/financial-packs.md:36` to specify core `cov`/`corr` for Float64 returns and `exact.cov` for exact integer series, and document all 10 new helpers.
   - Index all 10 helpers concisely in `spec/data/docs.json` while keeping `chdf/guide` under its `35 000 B` gzip ceiling.

## Consequences

- Multi-currency portfolios, tail-risk attribution, lagged portfolio construction, KMV structural credit calibration, and multi-factor stress ladders all lower to pure core IR with `0 B` core bundle overhead, exact static TypeScript schemas, safe-mode `loadPlan` round-tripping, and ClickHouse execution verification.
- Closes #397.
