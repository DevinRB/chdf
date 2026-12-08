# 0124: Fixed-income, credit risk, and risk-parity extensions in `@chdf/chdf/packs/qf`

2026-12-08 · accepted

## Context

Decision 0123 established the companion specification (`spec/financial-packs.md`) and three-pack roadmap (`qf`, `macro`, `futures`). Phase 1 extends `@chdf/chdf/packs/qf` (decisions 0113, 0115) with fixed-income pricing and sensitivities, credit risk modeling, and causal risk-parity/portfolio analytics while preserving zero core bundle overhead (`0 B` in `@chdf/chdf` and `@chdf/chdf/sealed`), pure eager expansion to core IR nodes (`L1`, `L10`, `L11`), linear-AST root solving (`L13`), and full causality certification (`S1`, `S17`).

## Decisions

Extend `src/packs/qf.ts` (and `dist/packs/qf.d.ts` via `tools/build.ts`) with 16 pure helpers (named exports and properties on `qf`):

1. **Fixed Income & Yield Curve (`spec/financial-packs.md` §3.1):**
   - `bondPrice`: closed-form fixed-coupon bond clean price with smooth limit $F(1 + cT)$ for $|y| < 10^{-10}$ and `NULL` guard for $T \le 0$, $F \le 0$, $m \le 0$, or $1 + y/m \le 0$.
   - `bondMetrics`: analytical `{ price, macaulayDuration, modifiedDuration, dv01, convexity }` consistent with `bondPrice()` and verified symbolically against `qf.diff()` to $< 10^{-8}$, including exact zero-yield limits.
   - `bondYtm`: linear-AST safeguarded Newton-Raphson solver via `solveRoot` (default 8 iterations, bracket `[-0.99, 5.0]`, smart initial guess from current-yield + pull-to-par approximation), emitting `<as>`, `<as>_residual`, `<as>_converged`.
   - `forwardRate`: implied forward interest rate between `nearTime < farTime` under `"continuous"` (default) or `"annual"` compounding, returning `NULL` when `farTime <= nearTime`.
   - `curveButterfly`: yield curve `{ slope, butterfly }` with default equal wing weights (`1, 1`) or custom DV01-neutral weights.
   - `carryRolldown`: single-horizon expected return decomposition `{ carry, rolldown, total }`.
2. **Credit Risk (`spec/financial-packs.md` §3.2):**
   - `creditTriangle`: `{ lgd, hazardRate, survivalProb, defaultProb }` from spread, recovery (default `0.4`), and horizon (default `1`), returning `NULL` for invalid inputs.
   - `cdsBasis`: cash-bond vs. CDS basis (`cdsSpread - bondSpread`).
   - `dts`: Ben Dor et al. (2007) Duration Times Spread (`spreadDuration * spread`).
   - `zSpread`: linear-AST safeguarded Newton-Raphson solver via `solveRoot` supporting both fixed-coupon bonds over a flat `zeroRate` and explicit fixed-tenor `{ time, cashFlow, zeroRate }` schedules (`"continuous"` or `"periodic"` compounding).
   - `mertonCredit`: structural Merton (1974) model returning `{ equityValue, debtValue, d1, d2, distanceToDefault, riskNeutralPd, physicalPd, impliedSpread }` using `normCdf`.
3. **Portfolio & Risk Parity (`spec/financial-packs.md` §3.3):**
   - `volTargetWeights`: causal rolling inverse-volatility / risk-budget portfolio weights across assets with same-timestamp cross-sectional normalization via `groupBy(timeCol)` + `left` join (preserving `eventTime` so `checkCausal()` certifies zero lookahead violations) and optional `targetVol` + `maxLeverage` diagonal-vol leverage scaling.
   - `rollingBeta`: causal trailing window OLS regression (`beta`, `alpha`, `residual`) over pure rolling sums with zero opaque calls (`checkCausal().ok === true`).
   - `sortino`: annualized Sortino ratio aggregate reduction (`mean(r - rf) / sqrt(mean(min(0, r - mar)^2)) * sqrt(annualize)`).
   - `calmar`: Calmar ratio aggregate reduction (`(mean(r) * annualize) / abs(min(drawdown))`, returning `NULL` when `min(drawdown) >= 0`).
   - `informationRatio`: annualized Information Ratio aggregate reduction (`mean(r - benchmark) / std(r - benchmark) * sqrt(annualize)`).

## Consequences

- `src/packs/qf.ts`, `tools/build.ts` (`dist/packs/qf.d.ts`), `spec/spec.md` (§3.2), `spec/financial-packs.md` (§3, §6), `test/qf.test.ts`, and `test/pack.test.ts` are updated in the same PR.
- Core `@chdf/chdf` and `@chdf/chdf/sealed` bundle sizes remain unchanged (`0 B` overhead).
- Emitted declarations in `dist/packs/qf.d.ts` remain compatible with both TypeScript 5.0 (floor) and TypeScript 7.0 (current).
