# 0115: Volatility, surface, regime, and sizing analytics in `@chdf/chdf/packs/qf`

2026-12-06 · accepted

## Context

Decision 0113 established `@chdf/chdf/packs/qf` with symbolic differentiation, Black-Scholes-Merton pricing and first-order Greeks, linear-AST root solving and implied volatility, and causal microstructure/portfolio helpers. Practicing options and volatility trading relies on a cohesive layer of term-structure, event-variance, surface-normalization, second-order Greek, path-dependence, and compounding/sizing primitives that compose naturally on top of ClickHouse columnar scans and rolling windows.

## Decisions

Expand `@chdf/chdf/packs/qf` with pure, eagerly expanding helpers (zero new IR nodes, zero core bundle overhead, zero runtime dependencies):

1. **Second-order Black-Scholes Greeks (`bsGreeks()`):** Add `vanna` ($\partial\Delta/\partial\sigma = \partial\text{vega}/\partial S$), `volga` ($\partial^2 V/\partial\sigma^2$), `charm` ($-\partial\Delta/\partial T$), and `speed` ($\partial\Gamma/\partial S$) to `BsGreeks`, verified symbolically against `qf.diff()` and live ClickHouse.
2. **Term structure & event variance additivity:**
   - `forwardVol`: forward volatility $\sqrt{(\sigma_2^2 T_2 - \sigma_1^2 T_1)/(T_2 - T_1)}$ returning `NULL` on calendar-variance inversion.
   - `eventVol`: extract annualized event volatility, 1-SD event move, ATM straddle/MAD move ($\sqrt{2/\pi}\cdot\text{eventMoveStd}$), and event variance share from a dirty term vol and clean base vol.
   - `cleanVol`: exact algebraic inverse stripping an implied or assumed event move out of a dirty term vol.
   - `weightedVega`: term-structure-normalized vega $\text{vega}\cdot\sqrt{T_{\text{fulcrum}}/T}$ (default 30d / 365 fulcrum).
3. **Surface intuition, skew normalization & options P&L decomposition:**
   - `straddleApprox`: ATM straddle approximation $\sqrt{2/\pi}\,S\sigma\sqrt{T}$.
   - `impliedDailyMove`: 1-day standard deviation ($\sigma/\sqrt{A}$) and straddle/MAD breakeven (pass `annualize: 256` for the Rule-of-16).
   - `normalizedSkew`: vol-regime-invariant skew (`wingVol / atmVol - 1`), raw vol spread, and optional standardized moneyness $\ln(K/S)/(\sigma_{\text{ATM}}\sqrt{T})$.
   - `vrp`: implied-vs-realized volatility spread, vol ratio, and variance spread ($\sigma_{\text{IV}}^2 - \sigma_{\text{RV}}^2$).
   - `optionPnlDecomp`: first- and second-order options P&L attribution (`deltaPnl`, `gammaPnl`, `thetaPnl`, `vegaPnl`, `realizedVolPnl`, theoretical delta-hedged `variancePnl = 0.5 * gamma * (dS^2 - (S * vol)^2 * dt)`, `volPnl`, optional `vannaPnl`, `volgaPnl`, and `unexplainedPnl`).
4. **Causal path-dependence, range volatility & zero-mean realized vol:**
   - `realizedVol({ zeroMean: true })`: zero-mean quadratic variation $\sqrt{A\cdot\text{mean}(r^2)}$ (options-desk convention retaining drift).
   - `volRegime`: causal trailing `rv_daily`, `rv_slow` (`step`-bar sampling), Trend Ratio (`trend_ratio = rv_slow / rv_daily`), Lo-MacKinlay Variance Ratio (`variance_ratio = trend_ratio^2`), and Variance Contribution Ratio (`vcr = max(r_1^2) / sum(r_1^2)`). Certified causal by `checkCausal()`.
   - `parkinsonVol`: causal trailing Parkinson (1980) high-low range volatility estimator $\sqrt{(A / (4\ln 2))\cdot\text{mean}(\ln(H/L)^2)}$. Certified causal by `checkCausal()`.
5. **Compounding & sizing:**
   - `volDrag`: variance drag ($\tfrac{1}{2}\sigma^2$) and continuous-time geometric compound return ($\mu - \tfrac{1}{2}\sigma^2$).
   - `kellyFraction`: continuous-time Kelly sizing (`fullKelly = (mu - rf) / sigma^2`), fractional/capped position size (`fraction`), and expected geometric log-wealth growth rate (`rf + f*(mu - rf) - 0.5*f^2*sigma^2`).

## Consequences

- `src/packs/qf.ts`, `tools/build.ts` (`dist/packs/qf.d.ts`), `spec/spec.md` (§3.2), `test/qf.test.ts`, and `test/pack.test.ts` are updated in the same PR.
- Core `@chdf/chdf` and `@chdf/chdf/sealed` bundle sizes remain unchanged (`0 B` overhead).

## Citations

- Options and volatility analytics notes (term structure, event variance, skew normalization, VRP, trend/variance contribution ratios, volatility drag, and sizing): https://moontowermeta.com/
- Black, F., & Scholes, M. (1973). *The Pricing of Options and Corporate Liabilities*. Journal of Political Economy.
- Parkinson, M. (1980). *The Extreme Value Method for Estimating the Variance of the Rate of Return*. Journal of Business.
- Lo, A. W., & MacKinlay, A. C. (1988). *Stock Market Prices Do Not Follow Random Walks: Evidence from a Simple Specification Test*. Review of Financial Studies.
- Kelly, J. L. (1956). *A New Interpretation of Information Rate*. Bell System Technical Journal.
