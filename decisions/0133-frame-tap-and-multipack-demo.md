# 0133: Pure Frame/LocalFrame `.tap()` Helper and Multi-Pack Playground Walkthrough

- **Date:** 2026-12-09
- **Status:** Adopted
- **Issues:** #398
- **Evidence:** `test/builders.test.ts` (`Frame.tap` identity return, intermediate `info()`/`roles()`/`checkCausal()`/`sql()` inspection, unchanged `planHash`, L1/L10 purity, and `E-TYPE` guard); `test/local.test.ts` (`LocalFrame.tap` identity return, intermediate `info()`/`describe()` inspection, and `E-TYPE` guard); `test/generate.ts` & `test/reference.test.ts` (differential generator reaches `Frame.tap` with identical SQL and results); `spec/contracts.test-d.ts` (TS 5.0 and TS 7.0 contract checks); `demo/e2e.py` (strict Monaco TypeScriptWorker diagnostics across all 11 lessons and 14 recipes, plus live execution on `play.clickhouse.com`).

## Context

Ergonomics and Playground review (#398) identified four small gaps:

1. **Mid-chain inspection without breaking fluency:** Data scientists inspecting intermediate stages of lazy multi-step chains (`macro.vintageAsOf -> futures.continuousReturns -> qf.volTargetWeights`) had to split chains into temporary variables or wrap trivial no-op `.pipe((f) => { console.log(f.info()); return f; })` lambdas to inspect `f.info()`, `f.roles()`, `f.checkCausal()`, or `f.sql()`.
2. **Stale Playground copy:** `demo/src/lessons.ts` still advertised 10 lessons, 10 scratchpad recipes, and 21 `qf` helpers even though `qf` now exports 52 helpers and 14 scratchpad recipes exist.
3. **Economic realism in `macro-debt-regimes` recipe:** `demo/src/lessons.ts` applied US 30-day Fed Funds futures (`macro.fedFundsImpliedMove`) to DE/UK/JP rows and BIS private-sector amortizing `macro.debtServiceRatio` to sovereign `debt_to_gdp` without quarterly scaling (`periodsPerYear: 4`).
4. **No guided walkthrough for `macro` and `futures`:** Phase 4 (`Domain Packs`) had guided lessons for `qf` (Step 9) and `otel` (Step 10), while `macro` and `futures` appeared only as scratchpad recipes.

## Decisions

1. **Add `tap(fn: (frame: this) => void): this` to `Frame<S>` (`src/frame.ts`) and `LocalFrame<S>` (`src/local.ts`):**
   - Validates `typeof fn === "function"` (failing with `E-TYPE` otherwise) and enforces arity `1` via `strict(...)`.
   - Synchronously invokes `fn(this)` and returns `this` unchanged without creating a plan node, mutating roles/ledger/planHash, or performing I/O — preserving `L1` laziness, `L10` synchronous purity, and `L12` role invariance.
   - Added to `spec/contracts.ts`, `spec/spec.md` (§5.2, §5.7, §8.1), `spec/data/verbs.json`, `spec/data/signatures.json`, `spec/data/docs.json` (keeping `chdf/guide` under its `35 000 B` gzip ceiling), `UnopenedTable.prototype` (`E-UNOPENED`), and `dogfood/uses.ts`.

2. **Update Playground copy and `macro-debt-regimes` realism (`demo/src/lessons.ts`):**
   - Update stale counts in comments/hints (11 lessons, 14 recipes, 52 `qf` helpers).
   - Separate sovereign debt dynamics (`macro.debtDynamics` + `macro.macroQuadrant` across US/DE/UK/JP) from private-sector BIS quarterly debt-service ratios (`macro.debtServiceRatio({ debtToIncome: r.private_debt_to_inc, rate: r.private_rate, maturityYears: 15, periodsPerYear: 4 })`), and keep US CME FedWatch (`macro.fedFundsImpliedMove`) strictly on US FOMC meetings instead of foreign central banks.

3. **Add Step 11 — Multi-Pack Macro & Futures Backtest (`macro` + `futures` + `qf`) to Phase 4 (`demo/src/lessons.ts`, `demo/e2e.py`, `README.md`, `demo/README.md`):**
   - End-to-end live causal pipeline via `conn.inline(...)` combining `macro.vintageAsOf` (point-in-time revised macro releases with zero revision lookahead), `macro.macroQuadrant`, `futures.continuousReturns` (causal roll stitching with `prevContractClose`), and `macro.regimeAttribution` / `qf.volTargetWeights` + `qf.portfolioReturns`, passing `.expect(law.causal())` and executing live on `play.clickhouse.com`.
   - Includes quick actions for CME 3:2:1 crack & soybean crush (`futures.crackSpread`, `futures.soybeanCrush`, `futures.oilshare`, `futures.rollYield`), Treasury CTD & basis (`futures.cheapestToDeliver`), Multi-Currency FX & Stress Grid (`macro.convertCurrency` + `qf.stressGrid`), and US FOMC FedWatch (`macro.fedFundsImpliedMove`), plus reset to the starter backtest.

## Consequences

- `Frame.tap` and `LocalFrame.tap` enable zero-overhead mid-chain inspection (`f.info()`, `f.roles()`, `f.checkCausal()`, `f.sql()`) while preserving exact frame identity and `L1`/`L10`/`L12` guarantees.
- All four domain packs (`qf`, `otel`, `macro`, `futures`) now have guided interactive Playground walkthrough steps verified by `demo/e2e.py`.
- Closes #398.
