# Decision 0222: Preserve `Nullable` Map Values in `map.values()`, S8 Composite Nullability in `tupleAt()`/`tupleField()`, `jsonPath(Tuple)` Lowering, and TypeScript Contracts Alignment

- **Date:** 2026-12-27
- **Status:** Accepted
- **Related:** Issue #659 (Wave 2-C), Issue #652, decision 0136, decision 0139, decision 0179, decision 0184, decision 0188, decision 0202, decision 0203, decision 0214, decision 0219, decision 0221
- **Authority:** `spec/spec.md` (§5.1, §5.2, §5.7, §6.1), `spec/contracts.ts`, `LAWS.md` (L8, L9, L10, L11, S8, S14, S25, S26)

## Context

Deep audit Wave 2-C (Issue #659) surfaced four concrete correctness and contract-fidelity defects across composite types and `spec/contracts.ts`:

1. **H-18 (`map.values()` strips `Nullable` from map values):**
   - `src/expr.ts`, `src/builtins.ts` (`BUILTIN_INFER`, `BUILTIN_SQL`, `BUILTIN_LOCAL`), and `test/reference.ts` forced `map.values()` on `Map(K, Nullable(V))` to report `Array(V)` (non-nullable items) instead of `Array(Nullable(V))`.
   - `TMap<MK, MV>` in `spec/contracts.ts` carried no value-nullability parameter, so `t.Map(t.String, t.Nullable(t.Int32))` erased `Nullable` in `Js<TMap>`, `Lit<TMap>`, `map.values()`, and generated catalog/seal types.
2. **H-19 (`tupleAt()` / `tupleField()` on `Nullable(Tuple(...))` emits illegal `Nullable(Array/Map)`):**
   - Extracting an `Array` or `Map` element from a `Nullable(Tuple(...))` (produced e.g. by `any()` / `anyOrNull` or conditional `if(cond, NULL, tup)`) propagated outer tuple nullability onto the extracted element (`Nullable(Array(...))` / `Nullable(Map(...))`), violating S8, failing `insertInto()` schema validation against valid ClickHouse target tables, and returning `null` in `toLocal()` where ClickHouse returns `[]` / `{}`.
3. **M-10 (`jsonPath(path, t.Tuple(...))` on `JSON` and `Nullable(JSON)` emits invalid ClickHouse SQL):**
   - On ClickHouse 26.8 and 26.12, `CAST(j.p AS Tuple(...))` and `CAST(j.p AS Map(...))` fail with `Code: 53` (`CAST AS Tuple can only be performed between tuple types or from String` / `Unsupported types to CAST AS Map`), and `Nullable(JSON)` fallback `CAST('{}' AS Tuple(...))` is invalid SQL.
4. **M-14 (`spec/contracts.ts` type-vs-runtime mismatches + nested array `BindValue`):**
   - (a) `coalesce`, `greatest`, `least`, and `clamp` kept the receiver/first-argument type instead of widening across mixed numeric widths/signs/floats (e.g. `Int32` + `Int64` silently typed as `number` instead of `bigint`).
   - (b) `FormulaExpr` did not expose `.where()` or `.distinct()` even though runtime formulas return aggregate expressions supporting both.
   - (c) `Frame.withTotals()` and `LocalFrame.withTotals()` marked every output column nullable (`NullableKeys<S>`) instead of only the group keys, falsely widening non-nullable aggregates (`sum`, `count`).
   - (d) `lit(null, nonScalar)` compiled for `Array`/`Map`/`Tuple`/`JSON`/`opaque` even though runtime `nullLit()` throws `E-TYPE` (S8).
   - (e) `CoreOps` exposed `nullIf` and `mapValues` on non-scalar types (`Array`, `Map`, `Tuple`, `JSON`, `Opaque`) where runtime rejects them with `E-TYPE`.
   - (f) Untyped `param.optional("x")` (`Placeholder<Name, false>`) was accepted in non-predicate value positions (`fillNull`, `coalesce`, `nullIf`, `clamp`, `greatest`, `least`, `concat`, `str.replace`, `map.at`, `arr.at`, `shift({ default })`, `recordedAt.cutoff`) where runtime throws `E-PARAM` (S26).
   - (g) `BindValue` (and `src/seal.ts` / `src/sealed.ts`) only typed and canonicalized 1D non-nullable arrays, rejecting nested 2D/3D array parameters (`Array(Array(T))`) and nullable array elements (`Array(Nullable(T))`).

## Decision

### 1. H-18: Preserve `Nullable` Map Value Types End-to-End

- Extend `TMap` in `spec/contracts.ts` to `TMap<MK extends ValidType = ValidType, MV extends ValidType = ValidType, MVNull extends boolean = false>` (defaulting `MVNull` to `false` for full backward compatibility with 2-arg `TMap<K, V>`), using `TMap<ValidType, ValidType, boolean>` (`AnyMap`) in `ValidType` and supertype constraints.
- Update `Js<TMap>`, `Lit<TMap>` (rejecting `null` values for non-nullable maps and allowing `null` values for nullable maps), `TypeSpecs.Map`, `UnionDType`, and `MapAccessors<in out MK, in out MV, out N, in out MVNull>.map.values(): Expr<TArray<MV, MVNull>, N>` (with explicit variance annotations and structural map matching in `OpsFor` to avoid redundant deep variance probing).
- Update `src/expr.ts`, `src/builtins.ts` (`BUILTIN_INFER`, `BUILTIN_SQL`, `BUILTIN_LOCAL`), `test/reference.ts`, and type emitters (`src/pull.ts`, `src/seal.ts`, `src/ts-plugin.ts`, `demo/src/format.ts`) so `map.values()` on `Map(K, Nullable(V))` preserves `Array(Nullable(V))` end-to-end.

### 2. H-19: S8 Composite Element Nullability on `Nullable(Tuple(...))`

- Live probes against ClickHouse `26.8.51.4` and `26.12.3.7` confirm that `tupleElement` on `Nullable(Tuple(...))` (including `anyOrNull` and masked `if(cond, NULL, tup)` rows) returns non-nullable `Array(...)` (`[]` on NULL outer tuple) and non-nullable `Map(...)` (`{}` on NULL outer tuple), while scalar (and `JSON`) elements become `Nullable(...)` (`null` on NULL outer tuple).
- Introduce `TupleElemResultNull<T, EN, OuterNull>` (`[T] extends [TArray | AnyMap] ? false : Or<OuterNull, EN>`) on `TupleAccessors.tupleAt` and `TupleAccessors.tupleField` in `spec/contracts.ts`.
- Align `src/expr.ts`, `src/builtins.ts` (`BUILTIN_INFER`, `BUILTIN_SQL`, `BUILTIN_LOCAL`), `src/local.ts` (bypassing the blanket `recv.v === null` short-circuit for `tupleAt`/`tupleField`), and `test/reference.ts` so `Array`/`Map` tuple elements stay non-nullable, `insertInto()` validates cleanly against target ClickHouse tables, and `toLocal()` returns `[]`/`new Map()` on NULL outer tuples.

### 3. M-10: `jsonPath` with `Tuple` and `Map` Targets on `JSON` / `Nullable(JSON)` / `Nullable(String)`

- Live probes against ClickHouse `26.8.51.4` and `26.12.3.7` confirm that `JSONExtract(toJSONString(j), ...path, '<Tuple/Map type>')` succeeds for named and positional `Tuple(...)`, `Map(...)`, nested `Array(Tuple|Map)`, JSON objects, JSON arrays, missing paths, and NULL outer rows when guarded with `if(isNull(v), defaultValueOfTypeName('<Tuple type>'), JSONExtract(toJSONString(assumeNotNull(v)), ...))` (and `JSONExtract(assumeNotNull(v), ...)` on `Nullable(String)`).
- Update `BUILTIN_SQL` and `BUILTIN_LOCAL` for `jsonPath` in `src/builtins.ts` (and bypass the blanket `recv.v === null` short-circuit in `src/local.ts`) so SQL execution and `toLocal()` match identically across `JSON`, `Nullable(JSON)`, `String`, and `Nullable(String)`.

### 4. M-14: `spec/contracts.ts` Type Alignment & Nested Array `BindValue`

- **(a) Numeric widening:** Add O(1), non-recursive `CommonIntUnion` / `CommonNumUnion` / `CommonDType` / `CommonPartsDType` helpers matching runtime `commonBuiltInType`, using inlined two-slot widening (`T extends TInt ? CommonNumUnion<T, T1 | T2> : T`) on `CoreOps.coalesce`, `OrderOps.clamp`, `OrderOps.greatest`, and `OrderOps.least`, and `CommonPartsDType` on free `coalesce()`, `greatest()`, and `least()` (keeping non-widening types including `TAny` immediate so TypeScript 5.0 stays well below its per-expression instantiation cap).
- **(b) `FormulaExpr` aggregate combinators:** Define `FormulaExpr<T, N> = Expr<T, N> & AggOps<T, N> & { readonly [formulaTag]: true }` so formula expressions expose `.where()` and `.distinct()` alongside `.over()`/`.cum()`/`.roll()`.
- **(c) Group-key-only `withTotals()` nulling:** Add an optional second type parameter `GK extends string = any` to `Frame<S, GK>` and `LocalFrame<S, GK>` (defaulting to `any` so grouped frames remain assignable to plain `Frame<S>` / `LocalFrame<S>` and ungrouped frames keep `NullableKeys<S>` fallback), returned by `Grouped.agg()/count()`, `LocalGrouped.agg()/count()`, `countBy()`, `valueCounts()`, and `pivot({ by })` and propagated across `sortBy()`, `bind()`, and `cached()` without polymorphic `this` on those methods (`Frame<DynamicSchema>` stays exact). Calling `.withTotals()` applies `WithTotalsSchema<S, GK>` so only group keys become nullable while non-nullable aggregates stay non-nullable.
- **(d) Scalar-only `lit(null, type)`:** Define `LitInput<T> = T extends ScalarCastType ? Lit<T> | null : Lit<T>` so `lit(null, t.Array/Map/Tuple/JSON/opaque)` is rejected at compile time (S8).
- **(e) Scalar-only `nullIf` / `mapValues`:** Keep `nullIf` and `mapValues` on `CoreOps<K, T, N>` (and `nullIf` on `LitAggCoreOps<T, N>`) gated by parameter types (`NullIfSentinel<T>`, `NullIfPeer<K, K2, T>`, and `MapValuesRecord<T, V>` returning `never` when `T` is not a `ScalarCastType`). Non-scalar expressions (`Array`, `Map`, `Tuple`, `JSON`, `Opaque`) are rejected at compile time while `Expr<T, N>` stays flat without an extra intersection mixin or contravariant `this:` parameter, `spec/data/types.json` preserves `"uuid, ip: nothing more"`, demo completion details stay plain ClickHouse type names, and `dogfood/golden/surface.txt` stays at `638 / 638`.
- **(f) Restrict untyped `param.optional()` to predicate contexts:** Introduce `RequiredPlaceholder<Name> = Placeholder<Name, true>` and require it on non-predicate value positions (`fillNull`, `coalesce`, `nullIf`, `clamp`, `greatest`, `least`, `concat`, `concatWs`, `when`, `str.*` transforms/extractors, `dt.diff`/`format`, `map.at`, `arr.at`/`join`/`slice`/`indexOf`, `shift({ default })`, `dictGet`, `asofJoin`/`RecordedAtCutoff`), while preserving `Placeholder<string>` on predicates, `FilterRecord`, `ValuesOptions.search`, `WhereInterpolation`, `IntOffset`, and typed `param.optional(name, type)`.
- **(g) Recursive nested array `BindValue` (#652):** Export `BindScalar` and recursive `BindArrayItem = BindScalar | null | readonly BindArrayItem[]`, update `BindValue`, emit recursive nested array param types in `src/seal.ts`, support recursive `case "array"` canonicalization in `src/sealed.ts`, and preserve unquoted inner numeric/bool array wire encoding in `src/wire.ts`.

## Evidence

- Live ClickHouse probes and parity tests run against both `ClickHouse 26.8.51.4` (`127.0.0.1:28123`) and `ClickHouse 26.12.3.7` (`127.0.0.1:28141`) under default settings and `min_count_to_compile_expression=0`, including real `INSERT INTO` via `insertInto()` for H-19 and `toLocal()` parity for H-18, H-19, and M-10.
- Compile-time contract tests added to `spec/contracts.test-d.ts` covering H-18, H-19, M-10, and M-14(a)–(g).
- Runtime unit, local parity, and ClickHouse engine tests added to `test/builtins.test.ts`, `test/local.test.ts`, and `test/engine.test.ts`.
- Normative tables regenerated (`node tools/data.ts --write`) and cross-referenced (`node tools/xref.ts`: 0 problems).

## Consequences

- `Map(K, Nullable(V))` values, `Nullable(Tuple(...))` composite elements, and `jsonPath(..., t.Tuple(...))` now agree across TypeScript types, builder/binder inference, ClickHouse SQL, `insertInto()`, `toLocal()`, and the reference interpreter.
- TypeScript contracts match runtime rules on widening, formula combinators, `withTotals()` aggregate nullability, non-scalar `lit(null, ...)` / `nullIf` / `mapValues`, non-predicate `param.optional()`, and multidimensional array parameters, with no new error codes and `638 / 638` contract members compiled.
