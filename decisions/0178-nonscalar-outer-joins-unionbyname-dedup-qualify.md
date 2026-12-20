# 0178. Non-scalar outer joins (S8), schema-widening `unionByName()`, and `dedup()`/`qualify()`

**Status:** Accepted  
**Date:** 2026-12-20  
**Related:** #533, #194, decisions 0065, 0080, 0088, 0093, 0094, 0139

## Context

Issue #533 identifies three recurring ergonomic cliffs across chdf:

1. **Non-scalar outer join cliff (`#194`):** `src/bind.ts` previously threw `E-CAPABILITY` whenever a `leftJoin`, `fullJoin`, or left `asofJoin` carried an `Array`, `Map`, `Tuple`, or `JSON` column from an unmatched side. Dimension tables frequently carry metadata arrays, maps, tuples, or JSON blobs, forcing repetitive `.select()`/`.drop()` boilerplate. Meanwhile `toLocal()` already allowed non-scalar `Array`/`Map`/`Tuple` columns on outer joins by preserving them as non-nullable with ClickHouse's empty/type-default values.
2. **Strict `union()` alignment:** `union()` requires identical column names, types, and nullability across every branch. Combining branches with reordered columns, widened integer/decimal/temporal/IP/string types, mixed nullability, or optional missing columns required manual `.select()` + `.cast()` + `lit(null, ...)` across every branch.
3. **Everyday verb ergonomics:** Keeping one row per key without supplying a mandatory `latestBy()` `orderBy` required writing `.limitBy(1, { by: keys })`, and filtering on window predicates lacked a familiar SQL `QUALIFY` verb even though `filter()` already auto-stages window predicates into hidden columns (decision 0139).

## Empirical verification (ClickHouse 26.8.51.4 & 26.11.6.4)

Before changing semantics, we probed both local servers under `join_use_nulls=0`, `join_use_nulls=1`, and `min_count_to_compile_expression=0`:

- Under `join_use_nulls=0`, ClickHouse leaves unmatched `Array`, `Map`, `Tuple`, and `JSON` columns non-nullable with empty/type-default values (`[]`, `{}`, elementwise defaults, `{}`).
- Under `join_use_nulls=1`, ClickHouse 26.8 and 26.11 wrap unmatched `Tuple(...)` and `JSON` columns in `Nullable(Tuple(...))` and `Nullable(JSON)` while leaving `Array` and `Map` non-nullable (`[]`, `{}`).
- Evaluating `if(ifNull(cond, 0), assumeNotNull(col), defaultValueOfTypeName('<baseType>'))` produces the exact non-nullable composite type and empty/type-default value across `Array`, `Map`, `Tuple` (including named elements, `Nullable` elements, `Enum`, `Decimal`, `DateTime64`, and nested composites), and `JSON` identically under both `join_use_nulls=0` and `join_use_nulls=1` and under `min_count_to_compile_expression=0`.
- `Enum` defaults in `defaultValueOfTypeName` pick the member with the lowest numeric code (matching ClickHouse and `src/local.ts`'s `defaultValueForDtype`, since enum members are canonicalized in ascending code order).
- `assumeNotNull(...)` accepts already non-nullable `Array`, `Map`, `Tuple`, and `JSON` values as a no-op.
- `CAST(x AS target)` widens `Int*` → `Int*`/`Int128`, `UInt64` → `Int128`, `Enum` → `String`/`Nullable(String)`, `FixedString` → `String` (stripping trailing NUL bytes, matching `toString`), `IPv4` → `IPv6`, `Date` → `Date32`, `DateTime` → `DateTime64`, `Array(T)` → `Array(U)`, and `Map(K, V)` → `Map(K2, V2)` cleanly on both 26.8 and 26.11.
- `defaultValueOfTypeName` accepts `Array(LowCardinality(String))`, `Map(LowCardinality(String), Tuple(...))`, `Array(Float64)`, and `JSON`, and `UNION ALL` preserves `-0.0` in `Array(Float64)` when wrapped with `materialize(...)`.

## Decision

1. **S8 non-scalar outer-join empty defaults (closes `#194`):**
   - Update `LAWS.md` rule **S8** and `spec/spec.md` so unmatched rows in `left`, `full`, and left `asofJoin` produce:
     - `NULL` (`Nullable(T)`) for scalar columns (unchanged).
     - Non-nullable ClickHouse empty/type-default values for `Array` (`[]`), `Map` (`{}` / `new Map()`), `Tuple` (elementwise defaults, with `NULL` for `Nullable` elements and lowest-code label for `Enum` elements), and `JSON` (`{}` / `"{}"` in JS), identically under both `join_use_nulls=0` and `join_use_nulls=1`.
   - `opaque` columns remain rejected with `E-CAPABILITY` (no known empty default or JS value representation).
   - Static types (`Joined` in `spec/contracts.ts`), runtime types (`src/frame.ts`), `toLocal()` (`src/local.ts`), and `test/reference.ts` all keep `Array`, `Map`, `Tuple`, and `JSON` non-nullable on outer joins, matching `Exploded` and `JsonPathNull`.
   - SQL lowering (`src/sql.ts`) emits `if(ifNull(cond, 0), assumeNotNull(col), defaultValueOfTypeName('<escapedBaseType>'))` across all five outer-join paths (`#joined` normal left, `#joined` `#twoSidedStage` left, `#fullJoin` branches `b1`/`b2` and `finalize`, `#asofJoin` native `ASOF LEFT JOIN`, and `#asofJoin` fallback `UNION ALL` + `argMaxIf`/`argMinIf`), wrapping float-bearing composites with `materialize(...)` inside `UNION ALL` (`#181`).
   - Update the three legacy `#194` refusal assertions in `test/join.test.ts` to verify the new S8 lowering while retaining refusal assertions for `opaque` and composite join keys.

2. **Schema-widening `unionByName()` (strict `union()` preserved):**
   - Keep `union(...others)` strictly requiring identical column names, types, and nullability so existing strictness guarantees and type tests remain unchanged.
   - Add `unionByName(other, options?)` and variadic `unionByName(other1, other2, ...)` on both `Frame<S>` and `LocalFrame<S>`, where `options.allowMissing` defaults to `true`.
   - Extend `PlanNode` `"union"` with optional canonical fields `byName?: true` and `allowMissing?: boolean` (omitted when default so existing `union()` IR and `planHash` values do not change).
   - Shared `unionColType()` / `resolveUnionSchema()` helpers in `src/types.ts` align columns in first-seen order (branch 0 order followed by new columns from subsequent branches in order of first appearance), widen nullability (`T` + `Nullable(T)` → `Nullable(T)`), apply lossless widening across integer widths/signs (`Int*`/`UInt*` up to 256 bits, rejecting signed + `UInt256`), `Float32`+`Float64`, `Int(<=32)`+`Float`→`Float64` (rejecting lossy `Int64+` + `Float`), `Decimal`+`Decimal`/`Int` (up to 76 digits), `String`/`FixedString`/`Enum`→`String`, `IPv4`+`IPv6`→`IPv6`, `Date`+`Date32`→`Date32`, matching-timezone `DateTime`/`DateTime64`, and recursive `Array`/`Map` widening. At the type level, `UnionDType` widens `Array`/`Map` one level deep non-recursively to avoid recursive conditional expansion on wide catalogs (413,551 TS7 instantiations vs 427,196), while runtime `unionColType()` widens recursively. Multi-frame `unionByName` overloads accept `Frame<any>` / `LocalFrame<any> | Table<any>` because `Frame<S>` is invariant on `ArrayAccessors.flatten()`. Missing columns are forbidden (`E-TYPE`) when `allowMissing: false`; otherwise missing scalar columns fill with typed `CAST(NULL AS Nullable(T))`, missing `Array`/`Map`/`Tuple`/`JSON` columns fill with `defaultValueOfTypeName(...)` (matching S8), and missing `opaque` columns fail with `E-TYPE`.
   - Unlike `fullKeyType()` (which joins instants across zones), `unionColType()` requires matching time zones for `DateTime`/`DateTime64` pairs so formatted output zones are never silently shifted.
   - Wire full parity across `src/bind.ts`, `src/sql.ts`, `src/local.ts`, `src/load.ts`, `src/source.ts` (`.unionByName(...)`), `src/info.ts`, `src/causal.ts`, `src/format.ts`, and `test/reference.ts`.

3. **Everyday verb sugar: `dedup(keys)` and `qualify(...predicates)`:**
   - Add `dedup(keys)` on `Frame<S>` and `LocalFrame<S>` taking `K | readonly K[]`. It validates non-empty unique column names and desugars directly to `limitBy(1, { by: keys })` (spec §3.1 rule 7), keeping every attribute from one winning row per key (S10), normalizing `NaN`/`-0`/`NULL` keys (S5), proving `law.unique(...keys)`, and emitting `A-NONUNIQUE-ORDER` when input order is not total within `keys` (without requiring a mandatory `latestBy()` `orderBy`).
   - Add `qualify(...predicates)` on `Frame<S>` and `LocalFrame<S>` taking `Predicate<S>[]`. It desugars directly to `filter(...predicates)` (spec §3.1 rule 7), reusing `filter()`'s existing hidden-column window auto-staging (decision 0139) with zero leaked helper columns and zero IR changes.

## Consequences

- Outer joins (`left`, `full`, left `asofJoin`) no longer fail when dimension tables carry `Array`, `Map`, `Tuple`, or `JSON` columns, and behave identically under `join_use_nulls=0` and `join_use_nulls=1` across SQL, `toLocal()`, and the reference interpreter.
- Schema-evolution unions (`unionByName`) eliminate boilerplate `.select()` / `.cast()` / `lit(null, ...)` chains while preserving strict `union()` unchanged.
- Existing `union()` plans keep identical IR JSON and `planHash`.
- `dedup()` and `qualify()` add zero new IR nodes and zero new runtime dependencies.
- `spec/data/rules.json`, `spec/data/verbs.json`, `dogfood/golden/`, and `BUDGETS.md` update in the same PR.
