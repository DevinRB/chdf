# Decision 0221: Expand `synthesizeMv()` Aggregate Kernels and Partition Expressions, and Support Constant `Tuple`/`Map`/Nested `Array` Literals in `lit()`

- **Date:** 2026-12-24
- **Status:** Accepted
- **Related:** Issue #630, decision 0128, decision 0136, decision 0139, decision 0143, decision 0177, decision 0179, decision 0193, decision 0202, decision 0215
- **Authority:** `spec/spec.md` (§5.1, §12.5), `spec/contracts.ts` (`Lit`, `MvSynthesisOptions`), `LAWS.md` (L4, L8, L9, L10, L11, L13, S4, S5, S11, S23, S25)

## Context

Issue #630 identified two power-user compiler gaps:

1. **Offline materialized view synthesis (`synthesizeMv()` in `@chdf/chdf/seal`):**
   - `synthesizeMv()` previously supported 16 aggregate kernels (`count`, `sum`, `min`, `max`, `mean`, `nunique`, `wavg`, `quantile`, `var`, `std`, `cov`, `corr`, `argMax`, `argMin`, `first`, `last`) and rejected `quantiles`, `topK`, `groupArray`, `groupUniqArray`, `stringAgg`, `any`, `anyLast`, and `windowFunnel` with `E-CAPABILITY`, even though ClickHouse natively provides `*State` / `*Merge` aggregate functions for all eight.
   - `MvSynthesisOptions.partitionBy` previously accepted only a single group key name or single-argument time-partitioning function (`toYYYYMM(ts)`), rejecting timezone-aware partitioning (`toYYYYMM(ts, 'UTC')`, `toDate(ts, 'America/New_York')`, `toStartOfMonth(ts, 'UTC')`, `toStartOfWeek(ts, 1, 'UTC')`) and multi-column tuple partition keys (`["toYYYYMM(ts)", "tenant"]` or `"tuple(toYYYYMM(ts), tenant)"`).

2. **Constant composite literals (`lit()` and peer literal positions):**
   - `canonical()` (`src/value.ts`) previously supported only scalar literals and flat 1D scalar arrays (`Array(Scalar)`), refusing nested arrays (`Array(Array(T))`, `Array(Tuple(...))`, `Array(Map(...))`), `Tuple` (positional and named), and `Map` values with `E-TYPE` (decision 0215).
   - Supporting constant `Tuple`, `Map`, and nested `Array` literals across `lit()`, `Frame.sql()`, `LocalFrame`, `toIR()` / `loadPlan()`, and `toSource()` / `parseSource()` enables expressive lookup tables, structured constants, and nested matrix constants without escaping to `fn.*` or `sql\`...\``, while keeping every scalar leaf strictly bound as a typed ClickHouse query parameter (L8).

## Decision

### 1. Expand `synthesizeMv()` (`src/mv.ts`, `spec/contracts.ts`, `spec/spec.md` §12.5)

- **Add native ClickHouse `-State` / `-Merge` synthesis for 8 aggregate kernels:**
  - `quantiles`: synthesizes `quantilesExactInclusiveState(p1, ...)` (or `quantilesState(p1, ...)` for `approx: true`, widening `Int128`/`Int256`/`UInt128`/`UInt256`/`Decimal` inputs via `toFloat64`) paired with a `countState` slot so `rollupReadSql` emits `if(countMerge(...) = 0, CAST([] AS Array(Float64)), quantiles[ExactInclusive]Merge(...)(...))`, matching direct `Frame.sql()` S4 empty/all-NULL semantics (`[]`, `Array(Float64)`).
  - `topK`: synthesizes `topK[If]State(k[, loadFactor])` with S5 float identity normalization and explicit `Bool` casting, merging via `topK[If]Merge(k[, loadFactor])` (`Array(T)`).
  - `groupArray` and `groupUniqArray` (including `groupArray().distinct()`): synthesize `groupArray[If]State` / `groupUniqArray[If]State` (with S5 float identity on distinct/unique and explicit `Bool` casting) and merge via `groupArray[If]Merge` / `groupUniqArray[If]Merge` (`Array(T)`).
  - `stringAgg` (including `stringAgg(sep).distinct()`): synthesizes `groupArray[If]State` / `groupUniqArray[If]State` and merges via `if(empty(merge), CAST(NULL AS Nullable(String)), arrayStringConcat(merge, CAST('...' AS String)))` with L8-escaped constant separator, preserving S3/S4 `NULL` on empty/all-NULL groups across `String`, `FixedString`, and `Enum` inputs.
  - `any` and `anyLast`: synthesize `anyOrNull[If]State` / `anyLastOrNull[If]State` (with explicit `Bool` casting) and merge via `anyOrNull[If]Merge` / `anyLastOrNull[If]Merge`, preserving non-nullable `Array`/`Map` and nullable scalar/`Tuple` output types.
  - `windowFunnel`: synthesizes `windowFunnel[If]State(window[, 'mode'])` with the same order-preserving timestamp normalization as `src/sql.ts` (`DateTime64`, `DateTime`, `Date`, `Date32`, signed/unsigned integers up to 64 bits), `UInt8`-normalized step conditions, nullable timestamp/filter guards, allow-listed `WINDOW_FUNNEL_MODES`, and `ifNull(windowFunnel[If]Merge(...), toUInt8(0))` (`UInt8`).
- **Extend `MvSynthesisOptions.partitionBy` to `string | readonly string[]`:**
  - Single partition elements may be a group key name (plain or backtick-quoted), an allow-listed 1- or 2-argument time-partitioning function over a group key with optional single-quoted timezone validated via `tzName()` (`toYYYYMM`, `toYYYYMMDD`, `toYear`, `toMonth`, `toDate`, `toStartOfMonth`, `toStartOfYear`, `toStartOfDay`, `toStartOfHour`), or `toStartOfWeek(col[, mode[, 'tz']])` with integer mode `0..9`.
  - Tuple partition keys are accepted as an array of valid partition elements (`["toYYYYMM(ts, 'UTC')", "tenant"]`) or string form (`"tuple(toYYYYMM(ts, 'UTC'), tenant)"` / `"(toYYYYMM(ts, 'UTC'), tenant)"`), validated element-by-element with L8 safety (no unknown columns, unknown functions, nested tuples, invalid timezones, or trailing tokens) and emitted as `tuple(e1, e2, ...)` (or `e1` for a single element). Every referenced group key is marked `keys.partition = true` in `tableSpec.columns`.

### 2. Support Constant `Tuple`, `Map`, and Nested `Array` Literals in `lit()` (`src/value.ts`, `src/sql.ts`, `src/load.ts`, `src/source.ts`, `src/local.ts`, `spec/contracts.ts`)

- **Canonical `LiteralValue` encoding (no wire/IR schema break):**
  - Existing `LiteralValue = null | CanonicalText | readonly LiteralValue[]` already accommodates recursive composites:
    - Nested `Array`: recursive canonical arrays (`[["1", "2"], ["3"]]`, `[]`).
    - `Tuple` (positional and named): fixed-length canonical array in positional/field declaration order (`["1", "a"]`, `["1", null]`). Both positional arrays and plain objects matching all declared field names are accepted for named tuples (`t.Tuple({ id: t.Int64, name: t.String })`).
    - `Map`: canonical ordered array of `[key, value]` pairs (`[["a", "1"], ["b", "2"]]`, `[]`), accepting both plain objects (for string-keyable key types via `Object.entries` on own enumerable properties, safely isolating `__proto__` and prototype chains) and JavaScript `Map` instances (for any non-nullable supported key type), rejecting duplicate canonical keys and `Nullable` map keys.
  - `t.JSON` and `t.opaque(...)` remain refused with `E-TYPE`.
- **L8-safe ClickHouse SQL lowering:**
  - Flat 1D scalar `Array` literals keep single-slot ClickHouse array parameter binding (`{_chdf_pN:Array(T)}`).
  - `Tuple`, `Map`, and nested `Array` literals (whose item type is `Array`, `Tuple`, or `Map`) lower recursively to ClickHouse constructors (`tuple(...)`, `map(...)`, `[...]`) over individually bound scalar parameters (`{_chdf_pN:T}`) with `CAST(NULL AS Nullable(T))` / `CAST({...} AS Nullable(T))` for nullable elements, `CAST([] AS Array(...))` / `CAST(map() AS Map(...))` for empty containers, and `CAST(tuple(...) AS Tuple(...))` for named tuples or `LowCardinality` wrappers. No user-supplied value is ever interpolated into SQL text.
- **Full compiler, IR, source, and local parity:**
  - `loadPlan()` validates nested `lit.value` arrays iteratively within `maxNodes` and `maxDepth` (L11, L13) and splits `Map(K, V)` type text at top-level commas (`splitTypeArgs`) so parameterized keys (`Enum8`, `Decimal`, `DateTime64`) round-trip cleanly.
  - `toSource()` and `parseSource()` recursively format and parse nested literal arrays under the existing `spec/source.ebnf` `typed` / `list` grammar.
  - `LocalFrame` decodes `Tuple` (`Array`), `Map` (`Map`), and nested `Array` literals in `fromLiteral()`, supports tuple/map comparison in `compareNonNull()`, and matches ClickHouse non-nullable default behavior for `arr.at()` on `Array(Array(T))` and `Array(Map(K, V))`.
  - `Lit<T>` in `spec/contracts.ts` accepts `TMap` and `TTuple` (positional and named) in addition to recursive `TArray`; `lit()` marks its value type parameter `const V` so positional tuple literals preserve exact non-null tuple types without widening to `Lit<T> | null`; and `ArrayAccessors.arr.at` returns `Expr<E, [E] extends [TArray | TMap] ? N : true>` (`spec/data/functions.json` updated accordingly) to match ClickHouse `arrayElementOrNull` on nested `Array`/`Map` elements.

## Evidence

- Unit and integration tests in `test/mv.test.ts`, `test/expr.test.ts`, `test/data.test.ts`, `test/local.test.ts`, `test/load.test.ts`, `test/source.test.ts`, and `spec/contracts.test-d.ts`.
- Live multi-batch `CREATE TABLE` + `CREATE MATERIALIZED VIEW` + `INSERT` + `SELECT ...Merge` parity and composite `lit()` execution (including adversarial L8 strings) verified against both ClickHouse `26.8.51.4` and `26.12.3.7` under default settings and `min_count_to_compile_expression=0`.
- Dogfood coverage added in `dogfood/queries.ts` (`mv-kernels-and-composite-lit`) with updated goldens (`dogfood/golden/mv-kernels-and-composite-lit.sql`) and `spec/rejections.txt`.

## Consequences

- All 24 mergeable aggregate reductions in chdf (every reduction except inherently non-mergeable `ewm` and window-only rank functions) now synthesize to ClickHouse `AggregatingMergeTree` + `MATERIALIZED VIEW` DDL with verified multi-batch parity.
- Composite constant literals (`Tuple`, named `Tuple`, `Map`, nested `Array`) work uniformly across SQL, `LocalFrame`, `plan()`/`loadPlan()`, `toSource()`/`parseSource()`, and `synthesizeMv()` with strict L8 parameterization and no new error codes (count remains 48).
