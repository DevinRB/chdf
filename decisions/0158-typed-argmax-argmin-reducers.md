# 0158. Typed `argMax(by)` and `argMin(by)` Aggregate Reducers

- **Status:** Accepted
- **Date:** 2026-12-16
- **Package:** `#511`

## Context

`frame.latestBy({ key, orderBy })` handles whole-row deduplication, while analytical queries frequently need multiple independently-dated or conditionally-filtered latest values inside one `groupBy().agg()` or windowed scan (for example, `argMaxIf(curr_ltv_pct, as_of_date, ...)` alongside `argMaxIf(orig_ltv_pct, as_of_date, ...)` and priority-tuple selection `argMax(treasury_10y_decimal, tuple(series_id = 'DGS10', ingested_at))`). Previously callers had to fall back to untyped `aggFn.argMax(...)` without `by` key validation, `.where()` composition, or `toLocal()` / reference parity.

## Decision

1. **Contract (`spec/contracts.ts`):**
   - Add `"argMax" | "argMin"` to `Kernel`.
   - Export `ArgByType` (`TBool | TInt | TFloat | TDecimal | TStr | TEnum | TDate | TTime | TUuid | TIp | TAny`) and `ArgByExpr` (either a single `Typed<"row", ArgByType, boolean>` or a non-empty priority tuple `readonly [Typed<"row", ArgByType, boolean>, ...Typed<"row", ArgByType, boolean>[]]`).
   - Add `argMax(by: ArgByExpr): Agg<T, true>` and `argMin(by: ArgByExpr): Agg<T, true>` to `CommonKernels<T, N>`, inheriting `.where(pred)`, `.over(...)`, `.cum(...)`, and `.roll(...)` on `Agg`.

2. **IR & Builder Validation (`src/expr.ts`, `src/load.ts`, `src/bind.ts`, `src/source.ts`, `src/formula.ts`):**
   - Store canonically in `agg` nodes as `{ kind: "agg", kernel: "argMax" | "argMin", args: [val, ...byKeys], options: {}, where: null, distinct: false }`. Passing a 1-element `[k]` array normalizes identically to `argMax(k)`.
   - Reject missing `by`, empty array `[]`, non-expressions, aggregate expressions, or non-comparable key types (`Array`, `Map`, `JSON`, `Tuple`, `TOpaque`) with `E-TYPE` (or `E-COMBO` when a reduction/window expression is supplied where a row expression is required).
   - Reject `.distinct()` with `E-COMBO` (symmetric with `first`/`last`/`ewm` and recorded in `spec/data/reductions.json` across all five scopes).
   - Canonical source prints `val.argMax(k)` for a single key and `val.argMax([k1, k2])` for priority tuples, round-tripping through `parseSource()`. Formula `expr` accepts `argMax(val, by1, ...)` / `argMin(val, by1, ...)`.

3. **Verified ClickHouse SQL Lowering & Semantics (`src/sql.ts`, `src/local.ts`, `test/reference.ts`):**
   Empirical probes against ClickHouse 26.8.51.4, 26.11.6.4, and embedded 26.11.1.1 (default and `min_count_to_compile_expression=0`) establish:
   - Lower without `if(cond, val, NULL)`: emit `argMaxOrNull(val, by)` / `argMinOrNull(val, by)` when unfiltered and `argMaxOrNullIf(val, by, cond)` / `argMinOrNullIf(val, by, cond)` when `.where()` or joint window filtering applies, wrapping multi-key `by` in `tuple(by1, ..., byN)`. Using the `If` combinator avoids ClickHouse turning `if(cond, arr, NULL)` on `Array`/`Map` columns into `Variant(Array/Map)` while preserving S4 `NULL` semantics across empty/all-filtered scalar, `Tuple`, `JSON`, and `Opaque` columns (and matching ClickHouse non-nullable `[]`/`{}` defaults for `Array`/`Map`, consistent with `first`/`last`).
   - Rows where `val IS NULL` are skipped (S3); `NaN` in `val` is preserved. Rows where `by` (or any key in a multi-key `by` tuple) is `NULL` are skipped, returning `NULL` (or empty `[]`/`{}` for `Array`/`Map`) when no qualifying rows remain: for multi-key tuples, nullable keys add `isNotNull(key)` to the `-If` predicate so ClickHouse's raw tuple comparison never lets `NULL` keys win `argMin` or survive when all keys are `NULL`. Float `by` keys ignore `NaN` whenever finite keys exist (and participate when only `NaN` keys remain) via ClickHouse native single-key handling and `NOT isNaN(k)` / `isNaN(k)` tuple prefix elements for multi-key `by`, matching S2/S3 and `test/reference.ts`.
   - Propagate `uint8Bool` when `val` is a `UInt8`-represented boolean expression (`L9`), and work cleanly in keyless `agg()` compound extraction (`#159`) and `over`/`cum`/`roll` window scopes.

4. **Roles, Causality & Materialized Views (`src/roles.ts`, `src/causal.ts`, `src/mv.ts`):**
   - `admit()` accepts `argMax`/`argMin` across `additive`, `ratio`, `snapshot`, and `nonAdditive` measures without `E-ROLE` (preserving `snapshot` measure roles when grouped by `entityKey`, matching `first`/`last`).
   - `mv.ts` remains restricted to `SUPPORTED_KERNELS` and raises `E-CAPABILITY` cleanly.

## Consequences

- Multi-attribute conditionally filtered latest lookups (`curr_ltv.argMax(as_of_date).where(...)`) and priority-tuple lookups (`rate.argMax([series_id.eq("DGS10"), ingested_at])`) compile into a single ClickHouse pass with full static typing, L8 parameter safety, `toLocal()` support, and reference interpreter parity.
- Normative tables (`spec/data/reductions.json`, `spec/data/signatures.json`, `spec/data/docs.json`) grow concisely while keeping `guide.gzip` below its 35,000 B ceiling.
