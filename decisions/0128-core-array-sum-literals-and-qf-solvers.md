# 0128: Core Array Literals, `arr.sum()`, Dynamic `arr.at()`, and Staged `qf` Solvers / Greeks

- **Date:** 2026-12-08
- **Status:** Adopted
- **Issues:** #390
- **Evidence:** Embedded ClickHouse (`chdb`) probes for `arraySum`, `arrayElementOrNull`, and `Array(...)` query parameters across numeric/nullable types; 60-cash-flow 30Y `qf.zSpread` at `iterations: 8` and `iterations: 16` (continuous & periodic); `qf.bondYtm`, `qf.withBsGreeks`, and `nullOnNonConverged` tests in `test/qf.test.ts` and `test/pack.test.ts`.

## Context

Empirically measured on embedded ClickHouse (`chdb`) in #390:
1. **30Y `qf.zSpread({ cashFlows })` Code 62 crash & `MAX_NODES` failure:** Expanding a $K$-entry cash-flow schedule into scalar sums inside `f` and `df` on every Newton iteration produced $O(\text{iterations} \times K)$ AST nodes. A standard 30Y semi-annual bond ($K = 60$) emitted **346.2 KB SQL** at 16 iterations — hard-crashing ClickHouse with `Code 62 (SYNTAX_ERROR): Max query size exceeded (> 256 KiB)` — and **189.9 KB SQL / 15,143 IR nodes** at default 8 iterations (failing `loadPlan()` against `MAX_NODES = 10_000`, L13).
2. **`qf.bondYtm` & `qf.zSpread(bond)` AST bloat:** Evaluating `bondPrice` and `bondParts.dPdy` separately per iteration emitted **52.6 KB SQL / 42 `pow()` calls** at 8 iterations (5 `pow()` calls per iteration instead of 1) and recomputed loop-invariant `N`, `C`, `F`, `m`, and zero-yield limits on every step.
3. **`qf.bsGreeks` redundant transcendentals:** Computing all 10 Greeks in `.assign()` re-emitted `d1`, `d2`, `pdfD1`, `nd1`, `nd2`, `discR`, and `discQ` per Greek (~83 transcendental calls per row).
4. **Silent boundary poisoning on non-convergence:** `solveRoot`, `bondYtm`, `zSpread`, and `impliedVol` emitted the clamped boundary iterate (e.g. `5.0` = 500% YTM/vol) into `<as>` even when `<as>_converged = false`, silently corrupting downstream portfolio aggregations unless filtered manually.

## Decisions

1. **Minimal core array primitives (`spec/contracts.ts`, `spec/spec.md` §5.1, `src/value.ts`, `src/expr.ts`, `src/load.ts`, `src/bind.ts`, `src/sql.ts`, `src/source.ts`):**
   - **Typed array literals (`lit(values, t.Array(elemType))`):** Extend `Lit<T>`, `canonical()`, `loadPlan()`, `toSource()`/`parseSource()`, `src/local.ts`, and `test/reference.ts` to support constant arrays of scalar (or nullable scalar) types in existing `kind: "lit"` nodes. Lowers via existing parameterized `Array(...)` query slots (L8, L15) as a single IR node.
   - **`arr.sum()` built-in (`Builtin` 33 → 34):** Add `"arr.sum"` to `BUILTINS` and `ArrayAccessors` for numeric and `Bool` arrays, returning `ArraySumOf<E>` (matching `.sum()` widening: `Int* → Int64+`, `UInt* → UInt64+`, `Float* → Float64`, `Decimal → Decimal(38|76, s)`, `Bool → UInt64`, `0` on empty arrays, ignoring `NULL` elements). Lowers to ClickHouse `arraySum(x)` for non-nullable items and `arraySum(_chdf_s -> ifNull(_chdf_s, zero), x)` for `Array(Nullable(T))` items (avoiding ClickHouse Code 43 on `Array(Nullable(...))`).
   - **Dynamic integer expression index in `arr.at(index)`:** Relax `"arr.at"` from `Int64`-literal-only to any integer row expression (`number | bigint | Expr<TInt | TAny, boolean>`), lowering to ClickHouse `arrayElementOrNull(arr, idx)` (returning `NULL` when out of bounds, `0`, or `NULL`).
   - All three are closed core IR nodes: non-opaque in `checkCausal()` and allowed in `loadPlan(..., { mode: "safe" })` with empty `allowFunctions`.
2. **Compiler L13 safeguards (`src/sql.ts`):**
   - Weight transcendental (`exp`, `ln`, `log10`, `sqrt`, `erf`, `erfc`, binary `POW`) and array-loop (`arr.map`, `arr.filter`, `arr.sum`, `arr.any`, `arr.all`) expressions above `REWRITE_MOST` in `#size()` so multi-use computed columns containing them close a stage instead of duplicating expensive calls across expressions (single-use expressions continue to fuse).
   - Detect compound float clamp patterns `when([[x < lo, lo], [x > hi, hi]], x)` (`isClamp`, mirroring `isBetween`) and bind `x` once via `arrayMap`, preventing 3× AST duplication of Newton candidate updates.
3. **Vectorized $O(\text{iterations})$ `qf.zSpread({ cashFlows })`:**
   - Precompute loop-invariant arrays once before the Newton loop: `[1..K]`, `[-t_i]`, and `[w_i = cf_i * exp(-r_i * t_i)]` for continuous compounding; or `[1..K]`, `[cf_i]`, `[b0_i = 1 + r_i / m]`, `[-m * t_i]` with periodic-spread substitution $u = z / m$ ($z = u \cdot m$ at the end) for periodic compounding. Constant schedules lower via deduplicated `lit([...], t.Array(t.Float64))` parameters (1 IR node per array, zero forwarded array columns); column-referenced schedules materialize their arrays once before the loop.
   - Inside each Newton iteration, stage per-cash-flow PV arrays via `idx.arr.map(...)` and reduce via `.arr.sum()`, evaluating 1 `exp()` or 1 `pow()` per cash flow per iteration. AST and SQL sizes are $O(\text{iterations})$ independent of cash-flow count $K$: at 60 cash flows / 16 iterations, **20.9 KB SQL / 1,071 IR nodes** (continuous, 604 ms) and **23.6 KB SQL / 1,220 IR nodes** (periodic, 717 ms) vs. **346.2 KB Code 62 crash** before.
4. **Staged `qf.bondYtm` and `qf.zSpread(bond)`:**
   - Precompute loop-invariant `F`, `m`, `N = m * T`, `C = c * F / m`, `zeroPrice`, `zeroDp`, and a numeric `Float64` validity flag (avoiding a ClickHouse Analyzer slowdown on deep `Bool` chains across subqueries) once before the loop, iterating directly in periodic rate $r = (z_0 + x) / m$ with 1 `pow()` per iteration and converting back $x = r \cdot m - z_0$ at the end — cutting `bondYtm(8)` from **52.6 KB / 42 `pow()` calls** down to **~25 KB / 9 `pow()` calls** (79% fewer `pow()` calls, >50% smaller SQL).
5. **Staged `qf.withBsGreeks(opts)` `FrameFn`:**
   - Add `withBsGreeks(opts)` (named export, `qf.withBsGreeks`, and `dist/packs/qf.d.ts`) staging `sqrtT`, `discR`, `discQ`, `logSK`, `volSqrtT`, `d1`, `d2`, `pdfD1`, `nd1`, `nd2` once in `.assign()` and computing all 10 Greeks (`price`, `delta`, `gamma`, `vega`, `theta`, `rho`, `vanna`, `volga`, `charm`, `speed`, with optional `prefix`) while dropping scratch columns — reducing transcendental calls per row from **94 (static) / 143 (dynamic) down to 7** while matching `qf.bsGreeks()` to `< 1e-12` (`maxDiff = 7.1e-15`).
6. **`nullOnNonConverged?: boolean` on `solveRoot`, `impliedVol`, `bondYtm`, `zSpread`:**
   - Add `nullOnNonConverged?: boolean` to all four solver option interfaces.
   - Default `true` on financial solvers (`impliedVol`, `bondYtm`, `zSpread`) so non-converged rows emit `NULL` in `<as>` while preserving `<as>_residual` and `<as>_converged = false`; default `false` on generic low-level `solveRoot` for backward compatibility (opt-in `nullOnNonConverged: true`).

## Consequences

- `Builtin` grows from 33 to 34 closed names (`arr.sum`); `ArrayAccessors.arr.at` accepts integer expressions; `lit()` accepts `Array(scalar)` literals.
- 60-cash-flow 30Y `qf.zSpread` at `iterations: 16` stays well under 25 KB SQL (`20.9 KB` continuous, `23.6 KB` periodic) and `< 2,000` IR nodes (`1,071` / `1,220`), round-trips through `loadPlan({ mode: "safe" })` with empty `allowFunctions`, and executes cleanly on ClickHouse (`chdb`) to `< 1e-9` (`~1e-17`) accuracy for both continuous and periodic compounding.
- Closes #390.
