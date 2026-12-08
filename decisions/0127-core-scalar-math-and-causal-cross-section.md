# 0127: Core Scalar Math Built-ins (`ln`, `exp`, `sqrt`, `erf`, `erfc`) and Same-Timestamp Cross-Sectional Causal `.over()`

- **Date:** 2026-12-08
- **Status:** Adopted
- **Issues:** #388
- **Evidence:** Live ClickHouse 26.8.51.4, ClickHouse 26.11.6.4, and embedded `chdb` probes across all 18 concrete numeric types × non-null/nullable under default settings and `min_count_to_compile_expression = 0`; `test/types.test.ts`, `test/engine.test.ts`, `test/causal.test.ts`, `test/qf.test.ts`, `test/macro.test.ts`, `test/futures.test.ts`

## Context

Four independent defects stemmed from the absence of pure scalar transcendental math built-ins in core `BUILTINS` and the lack of timestamp-partition awareness for `.over({ by })` in `src/causal.ts`:

1. **`qf` pack causality & safe-mode failures:** `src/packs/qf.ts` lowered `log`, `exp`, `sqrt`, and `erfc` via `kind: "call"` (`callFloat` + `allowedCalls`). Because `src/causal.ts` treats every `call` node as opaque (§5.5, §8.2) and `loadPlan(..., { mode: "safe" })` rejects `call` nodes outside `allowFunctions` (L11), `qf.realizedVol()` (default `"log"`), `qf.parkinsonVol()`, `qf.volRegime()`, `qf.volTargetWeights()`, `qf.bsGreeks()`, `qf.impliedVol()`, `qf.mertonCredit()`, `qf.creditTriangle()`, and `qf.zSpread()` all returned `checkCausal().ok === false`, threw `E-LAW` under `.expect(law.causal())`, and failed safe-mode loading without `allowFunctions`.
2. **`futures` pack Padé rational workaround:** To avoid `call` opacity, `src/packs/futures.ts` implemented `pureLogPositive` using a 5-`pow()` / 207-IR-node Padé approximant and `pureExp` via `Math.E.pow(x)`, inflating SQL size by ~8× and burning ~10× the transcendental CPU of native `log()`/`exp()`.
3. **Double-scan (`A-CTE-RESCAN`) joins for cross-sectional normalization:** `src/causal.ts` rejected `.over({ by: [..., eventTime] })` even when partitioned by the frame's annotated time column, forcing `qf.volTargetWeights` and `macro.maturityWall` into self-`groupBy` + `join` workarounds that scanned the underlying table twice (`A-CTE-RESCAN`), and breaking `ts.ohlcv() -> qf.volTargetWeights()` because left-labelled resampled bars cannot self-join on the bucket start column (Check 4).
4. **False-positive causal failures on cross-sectional ranking:** `futures.cheapestToDeliver({ date: "date", ... })` and general cross-sectional factor ranking (`rank({ orderBy: desc("score") }).over({ by: ["date"] })`) failed `checkCausal()` even though every row in a `(..., date)` partition shares the exact same timestamp and reads zero future rows.

## Findings (ClickHouse 26.8 & 26.11 verification)

Live probes against embedded `chdb`, ClickHouse `26.8.51.4`, and ClickHouse `26.11.6.4` (under default settings and `min_count_to_compile_expression = 0`) established:

1. **Uniform typing across all 18 numeric types:** `sqrt(x)`, `erf(x)`, and `erfc(x)` accept every concrete numeric type (`Int8`–`Int256`, `UInt8`–`UInt256`, `Float32`, `Float64`, `Decimal32`–`Decimal256`) and their `Nullable(...)` wrappers, returning `Float64` (or `Nullable(Float64)`) uniformly across `chdb`, `26.8`, and `26.11`. On ClickHouse `26.8.51.4` and `26.11.6.4` server builds, `log(Float32)` and `exp(Float32)` return `Float32` (and `Nullable(Float32)`), whereas `chdb` returns `Float64`; wrapping `Float32` operands in `toFloat64(x)` inside `src/sql.ts` for `ln` and `exp` guarantees identical `Float64` / `Nullable(Float64)` types across all 18 numeric types, all servers, and all settings profiles (`0` extra casts for `Float64`, integers, and decimals).
2. **IEEE 754 domain & special-value semantics:** `NULL` propagates as `NULL`, `NaN` propagates as `NaN`, `log(0) = -inf`, `log(x < 0) = nan`, `sqrt(x < 0) = nan`, `exp(-inf) = 0`, `exp(+inf) = inf`, `erf(±inf) = ±1`, `erfc(+inf) = 0`, `erfc(-inf) = 2`. On x86_64 server builds (`26.8`, `26.11`), ClickHouse's vectorized `log()` and `exp()` use SIMD fast-math (~`7e-10` relative error for `log`, ~`1e-12` for `exp`), while `sqrt()`, `erf()`, and `erfc()` match IEEE 754 `Float64` (`std::sqrt`/`std::erf`/`std::erfc`).

## Decisions

1. **Five core scalar math built-ins (`ln`, `exp`, `sqrt`, `erf`, `erfc`):**
   - Add `"ln" | "exp" | "sqrt" | "erf" | "erfc"` to `Builtin` in `spec/contracts.ts`, `BUILTINS` in `src/expr.ts`, `spec/spec.md` (§5.1, §5.4), `spec/expr.ebnf`, `spec/source.ebnf`, `src/source.ts`, `src/bind.ts`, `src/model.ts`, `src/load.ts`, `src/sql.ts`, `src/local.ts`, and `test/reference.ts`.
   - Expose `.ln()`, `.exp()`, `.sqrt()`, `.erf()`, `.erfc()` on `NumericOps<K, T, N>` (available on both row `Expr` and aggregate `Agg`), returning `Val<K, FloatOf<T>, N>` (`Float64` for all concrete numeric types, preserving nullability; `TAny` for dynamic columns; `E-TYPE` on non-numeric expressions).
   - Lower in `src/sql.ts` to ClickHouse `log(x)` (for `ln`), `exp(x)`, `sqrt(x)`, `erf(x)`, and `erfc(x)`, widening `Float32` operands via `toFloat64(x)` for `ln` and `exp` so the result is always `Float64` / `Nullable(Float64)`.
   - Because they are closed `builtin` nodes rather than `call` nodes, they are **non-opaque** in `checkCausal()` and **allowed in `loadPlan(..., { mode: "safe" })` without `allowFunctions`**.
   - Implement exact IEEE 754 evaluation in `src/local.ts` (`ALLOWED_BUILTINS`) and `test/reference.ts` using `Math.log`, `Math.exp`, `Math.sqrt`, and Cody's (1969) rational Chebyshev `erf`/`erfc` (~1 ULP accuracy across the full `Float64` domain).
2. **Same-timestamp cross-sectional `.over({ by })` causality (`src/causal.ts`, `spec/spec.md` §8.2):**
   - Under `granularity: "time"` (the default), a window `.over({ by })` — whether a whole-partition aggregate (`sum`, `mean`, ...) or a ranking kernel (`rank`, `denseRank`, `rowNumber`) with any `orderBy` — is certified causal whenever `by` includes a column in the frame's timeline (`explicitAsOf` or annotated `eventTime` / `knownAt`), recording the relied-upon time role in `assumptions`. Every row in such a partition shares the exact same timestamp `t` (or the exact same bar interval on a resampled frame), so reading peer rows reads zero future rows.
   - Under `granularity: "sequence"`, same-timestamp cross-sectional `.over({ by })` aggregates and `rank`/`denseRank` remain rejected (Check 6, S17), because same-timestamp peers are not mutually visible in strict sequence order.
   - Non-time-partitioned `.over()` (e.g., unpartitioned `.over()` or `.over({ by: ["sym"] })` without a timeline column) remains rejected as non-causal (Check 5 / Check 1).
3. **Pack cleanups (`src/packs/qf.ts`, `src/packs/macro.ts`, `src/packs/futures.ts`):**
   - `src/packs/qf.ts`: replace every `callFloat("log" | "exp" | "sqrt" | "erfc")` with core `.ln()`, `.exp()`, `.sqrt()`, `.erfc()`; extend `qf.diff()` to differentiate `builtin` nodes (`ln`, `exp`, `sqrt`, `erf`, `erfc`) and emit core `builtin` nodes in derivatives (while keeping `call` support for user `fn.*` expressions); rewrite `qf.volTargetWeights` from self-join to single-scan `.sum().over({ by: [timeCol] })` (eliminating `A-CTE-RESCAN` and making `ts.ohlcv() -> qf.volTargetWeights()` causal).
   - `src/packs/macro.ts`: rewrite `macro.maturityWall` from self-join to single-scan post-`groupBy` `.sum().over({ by })` (eliminating `A-CTE-RESCAN`).
   - `src/packs/futures.ts`: delete Padé `pureLogPositive` and `pureExp` workarounds in favor of core `.ln()` and `.exp()`; annotate `eventTime: dateCol` in `cheapestToDeliver({ date })` when unset/inferred so cross-sectional CTD ranking passes `checkCausal()` out of the box.

## Consequences

- `Builtin` grows from 28 to 33 closed names; `NumericOps` gains 5 methods (`ln`, `exp`, `sqrt`, `erf`, `erfc`).
- `spec/data/types.json`, `spec/data/functions.json`, `spec/data/signatures.json`, `spec/data/docs.json`, `dogfood/golden/surface.txt`, and `test/types.test.ts` (70 new numeric cells, 180 new instances) update in the same PR.
- Every causal transform in `@chdf/chdf/packs/qf` and `@chdf/chdf/packs/futures` now certifies `checkCausal().ok === true` with zero opaque nodes and round-trips through `loadPlan(..., { mode: "safe" })` with zero `allowFunctions`.
- Closes #388.
