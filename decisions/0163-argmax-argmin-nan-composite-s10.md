# 0163. `argMax` / `argMin` Single-Float-Key `NaN`, Composite Nullability, and S10 Tie-Break Auditing

**Date:** 2026-12-17  
**Status:** Accepted

## Context

Following decision 0158 (`argMax` / `argMin`, `#511`), an audit (`#521`) raised three questions across SQL lowering, local execution, type contracts, and static evidence:

1. **Single-float-key `NaN` behavior.** When `by` has length > 1, `src/sql.ts` emits explicit `tuple(NOT isNaN(k), k)` / `tuple(isNaN(k), k)` guards, whereas for a single key it emits bare `argMaxOrNull(val, k)` / `argMinOrNull(val, k)`. We needed empirical verification across ClickHouse 26.8 (`26.8.51.4`) and latest (`26.11.6.4`) under both default and JIT (`min_count_to_compile_expression=0`) profiles to confirm whether scalar float keys share the non-`NaN`-preferred semantics of multi-key priority tuples, `toLocal()`, and the reference interpreter.
2. **Composite value nullability (`Array`, `Map`, `Tuple`, `JSON`) and `.roll()`.** `first()`, `last()`, `argMax()`, and `argMin()` previously typed every result as nullable (`Agg<T, true>` and runtime `nullable(rt)`), which caused `schemaDrift` for `Array` and `Map` (ClickHouse `anyOrNull`/`argMaxOrNull`/`argMinOrNull` return non-nullable `Array(T)` / `Map(K, V)` with `[]`/`{}` on empty), crashed `toLocal()` on `Nullable(Tuple(...))` and `Nullable(JSON)` in `specOfDtype`, disagreed between `first`/`last` and `argMax`/`argMin` on `Tuple` empty defaults, and produced invalid `toNullable(Array(...))` / `Variant(Array(...))` expressions (crashing ClickHouse Code 43 or Arrow type id 14) when `.roll()` was applied to `Array` or `Map`.
3. **S10 tie-break determinism audit.** `first`/`last`/`ewm`/ranking kernels and `latestBy`/`asofJoin`/`limit`/`limitBy` checked partition + order uniqueness, while `argMax`/`argMin` omitted both `ledger()` role assumption recording and `A-NONUNIQUE-ORDER` advisories.

## Decision

1. **Single-float-key `NaN` lowering stays bare (`argMaxOrNull` / `argMinOrNull`) and is pinned across engines.**
   - Empirical probes on ClickHouse `26.8.51.4`, embedded `26.11.1.1`, and `26.11.6.4` (under default, JIT `min_count_to_compile_expression=0`, `GROUP BY`, `OVER`, `ROWS` windows, `Float32`, `Float64`, and `Nullable(Float64)`) confirm that ClickHouse scalar `argMaxOrNull(val, k)` and `argMinOrNull(val, k)` natively prefer finite/`±Inf` over `NaN`, skip `NULL` keys, and pick `NaN` only when all non-`NULL` rows in the group have `NaN` (unlike `Tuple(...)`, which uses generic comparison where `NaN > +Inf` unless guarded).
   - Keeping bare scalar lowering avoids duplicating `k` (L13) and matches `toLocal()` and `test/reference.ts` 100%; single-float-key `NaN` parity is now explicitly pinned in `engine`, `local`, and `reference` tests.

2. **Reduction nullability matches ClickHouse exact return types (`Array`/`Map` non-nullable, `Tuple`/`JSON`/scalars nullable), and `.roll()` rejects `Array`/`Map`/non-nullable opaque types.**
   - `CommonKernels` (`first`, `last`, `argMax`, `argMin`) now return `Agg<T, AggNull<T>>` (`false` when `[T] extends [TArray | TMap]`, `true` otherwise). `src/expr.ts`, `src/sql.ts`, `src/local.ts`, and `test/reference.ts` all treat `Array`/`Map` as non-nullable (`[]`/`{}` on empty) and `Tuple`/`JSON`/scalars as `Nullable(...)` (`null` on empty).
   - `specOfDtype` in `src/local.ts` unwraps `Nullable(Tuple(...))` and `Nullable(JSON)` without invoking the public `t.Nullable()` table-schema guard, and `toLocal()` handles `Nullable(Tuple(...))` / `Nullable(JSON)` in `first`, `last`, `argMax`, `argMin`, `assign`, `agg`, and `roll`.
   - Conditional `first`/`last` `.where()` uses `-OrNullIf` instead of `if(cond, val, NULL)` so ClickHouse never widens `Array`/`Map` into `Variant(...)`; `jsonPath()` over `Nullable(JSON)` evaluates via `let1` + `if(isNull(v), ..., assumeNotNull(v).path)` (L13) because ClickHouse 26.8 rejects `tupleElement(Nullable(JSON), ...)` and bare `assumeNotNull(v)` can expose prior row subcolumn data on `NULL` rows.
   - Applying `.roll()` to `Array`, `Map`, or non-nullable opaque reductions fails at bind/compile time and in `toLocal()` with `E-CAPABILITY` (ClickHouse cannot emit `NULL` below `minPeriods` or for `NULL` time keys without triggering Code 43 on `toNullable` or `Variant` in `if(..., NULL)`; `.over()` and `.cum()` remain supported).

3. **`argMax` / `argMin` tie-break keys undergo S10 uniqueness auditing.**
   - Every `argMax` / `argMin` expression site inside `select`, `assign`, `agg`, `groupBy().agg()`, and `resample().agg()` extracts its column-backed `by` keys within its group/window partition (including `pinned` filter columns).
   - Unlike `first`/`last` (which enforce S1 mandatory total ordering with `E-ORDER`), `argMax`/`argMin` remain compilable on non-unique keys without altering SQL output, recording role assumptions (`tieBreakSeq`, `uniqueOrder`, `uniqueKeys`) in `ledger()` when covered and raising `A-NONUNIQUE-ORDER` in `advise()` when unproved (skipped when the input is already statically proved to have at most one row).

## Consequences

- `Array` / `Map` outputs from `first`, `last`, `argMax`, `argMin` have zero `schemaDrift` against ClickHouse and compose cleanly with `union()` / `insertInto()`.
- `Tuple` / `JSON` reductions work cleanly across remote ClickHouse, `toLocal()`, and `test/reference.ts`.
- Any unproved `argMax`/`argMin` tie key surfaces `A-NONUNIQUE-ORDER` in `advise()`, and annotated role keys appear in `ledger()`.
- Static contract checks require `spec/contracts.ts`, `spec/spec.md`, `spec/data/errors.json`, and existing callers of `first`/`last`/`argMax`/`argMin` on `Array`/`Map` to reflect `AggNull<T>`.

## References

- Issue `#521`
- Decision `0158` (`decisions/0158-typed-argmax-argmin-reducers.md`)
- `spec/contracts.ts` (`AggNull`, `CommonKernels`)
- `spec/spec.md` (§5.3, §8.4, §12), `spec/data/errors.json` (`A-NONUNIQUE-ORDER`)
