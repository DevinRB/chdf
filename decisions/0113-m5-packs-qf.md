# 0113: `@chdf/chdf/packs/qf` quantitative finance pack (M5, #49)

2026-12-06 · accepted · part of #49

## Context

`spec/spec.md` §3.2 and §5.6 specify `@chdf/chdf/packs/qf` as an optional demand-driven M5 pack providing quantitative finance analytics, symbolic differentiation, and root solving on top of core `chdf` without adding bytes to `@chdf/chdf` or `@chdf/chdf/sealed`. The owner requested building M5 items in order: persistent OPFS cache (PR #348), `@chdf/chdf/packs/qf`, and `@chdf/chdf/packs/otel`.

## Decisions

1. **Standalone subpath export (`@chdf/chdf/packs/qf`):** Exported via `package.json` `"./packs/qf"` (`dist/packs/qf.js` and `dist/packs/qf.d.ts`), built in `tools/build.ts` alongside the core entry points with zero overhead in `@chdf/chdf` and `@chdf/chdf/sealed`.
2. **Pure eager expansion to core nodes (§5.6):** Every helper in `@chdf/chdf/packs/qf` builds exclusively on core `Frame`, `Expr`, `Agg`, `fn.*`, `when`, and `build` primitives — no prototype patching, no custom IR nodes, and no runtime pack dependency in generated `Plan`s or permalinks.
3. **Pack API surface:**
   - **Symbolic differentiation (`diff`, `grad`):** Differentiates core numeric `Expr` ASTs (`col`, `lit`, `param`, `unary`, `bin`, `cast`, `as`, `case`, and smooth ClickHouse math `call`s `exp`, `log`/`ln`, `log2`, `log10`, `sqrt`, `sin`, `cos`, `tan`, `erf`, `erfc`, `pow`) with algebraic constant folding into compact Float64 `Expr`s.
   - **Black-Scholes-Merton pricing & Greeks (`normPdf`, `normCdf`, `bsPrice`, `bsGreeks`):** Exact analytical formulas expanding to core Float64 `Expr`s (`fn.exp`, `fn.log`, `fn.sqrt`, `fn.erfc`).
   - **Root solver & implied volatility (`solveRoot`, `impliedVol`):** Frame transforms returning structured diagnostics (`<as>`, `<as>_residual`, `<as>_converged`) per §5.6. Unrolls safeguarded Newton-Raphson iterations across chained `.assign()` stages (auto-differentiating `f` via `diff()` when `df` is omitted) so AST size stays strictly linear $O(N)$ in the iteration count (L13) instead of exponential.
   - **Market microstructure & portfolio analytics (`executionVsMid`, `drawdown`, `realizedVol`, `sharpe`):** Causal frame transforms (`asofJoin` trade-vs-quote slippage in bps, running peak & drawdown, trailing log- or simple-return realized volatility) and annualized Sharpe ratio aggregate reduction.

## Consequences

- `package.json`, `tools/build.ts`, `spec/spec.md` (§3.2), `src/packs/qf.ts`, `test/guide.test.ts`, `test/pack.test.ts`, and `test/qf.test.ts` are updated in the same PR.
- Core `@chdf/chdf` and `@chdf/chdf/sealed` bundle sizes are unchanged (`0 B` added).
