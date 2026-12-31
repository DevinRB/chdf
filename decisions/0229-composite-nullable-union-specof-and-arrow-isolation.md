# Decision 0229: Composite `Nullable(Tuple/JSON)` Union Commutativity, Catalog `specOf`, and Arrow JSON / Slice Byte Isolation

- **Date:** 2026-12-30
- **Status:** Accepted
- **Related:** Issue #702, decision 0163, decision 0178, decision 0222, decision 0224
- **Authority:** `spec/contracts.ts` (`UnionLeafCol`, `UnionElemCol`, `UnionCol`), `src/types.ts` (`unionColType`), `src/sql.ts` (`#castFullKey`), `src/catalog.ts` (`specOf`), `src/arrow.ts` (`encodeStorage`, `encodeFromValues`), `src/result.ts` (`sliceStorageRange`), `test/reference.ts` (`unionTy`)

## Context

A post-Wave-6 audit on `main` (`ba7cf7f`) verified four correctness and data-isolation defects across composite union typing, catalog type reconstruction, and Arrow IPC encoding:

1. **`unionColType()` non-commutativity and dropped `Nullable(Tuple)` nullability (`src/types.ts`, `spec/contracts.ts`, `src/sql.ts`, `test/reference.ts`):**
   - When uniting identical inner `Tuple` or `JSON` types where one side is `Nullable(...)`, `unionColType()` returned the first operand unchanged (`if (isNonScalarOuter(a) && a.text === b.text && a.text) return a;`), making `unionByName()` order-dependent and dropping `nullable: true` when the non-nullable branch came first.
   - When widening `Tuple` elements across a `Nullable(Tuple(...))` and a `Tuple(...)`, `unionColType()` hardcoded `nullable: false`, causing ClickHouse to fail with `Code: 349` or schema mismatch when a `NULL` row flowed through the union.
   - In `spec/contracts.ts`, `UnionLeafCol`, `UnionElemCol`, and `UnionCol` forced `nullable: false` for `"array" | "map" | "tuple" | "json"`, discarding `Nullable(...)` on `Tuple` and `JSON` columns even though ClickHouse supports `Nullable(Tuple(...))` and `Nullable(JSON)` while keeping only `Array` and `Map` non-nullable.
   - On ClickHouse 26.8 default settings (`enable_nullable_tuple_type = 0`), explicit `CAST(expr AS Nullable(Tuple(...)))` fails with `Code: 44` (`ILLEGAL_COLUMN`), whereas `toNullable(...)` over a non-null `Tuple` cast and `if(isNull(x), NULL, toNullable(CAST(assumeNotNull(x) AS Tuple(...))))` over a `Nullable(Tuple)` succeed on both 26.8 (`enable_nullable_tuple_type = 0` and `1`) and latest (26.12) under default and JIT (`min_count_to_compile_expression = 0`) profiles.
2. **Catalog `specOf()` degrades `Nullable(Tuple(...))` and `Nullable(JSON)` to `TOpaque` (`src/catalog.ts`):**
   - `specOf()` delegated every `d.kind === "nullable"` node to `t.Nullable(inner)`, which throws `E-TYPE` on non-scalar table-schema types (`tuple`, `json`, `array`, `map`), matching neither `specFromDtype()` (`src/sources.ts`) nor `specOfDtype()` (`src/local.ts`).
3. **`Table.toArrow()` corrupts `t.JSON` objects to `"[object Object]"` (`src/arrow.ts`):**
   - `encodeFromValues()` had no `base.kind === "json"` branch and fell through to `String(values[i])`, turning JS objects inside both top-level `JSON` (`storage.kind === "nested"`) and nested `Array(JSON)` / `Map(K, JSON)` / `Tuple(JSON, ...)` columns into the literal string `"[object Object]"`.
4. **`Table.head(n).toArrow()` / `Table.slice(0, n).toArrow()` leaks sliced-out UTF-8 bytes (`src/result.ts`, `src/arrow.ts`):**
   - `sliceStorageRange()` sliced `storage.offsets` without bounding `storage.bytes` to `endByte`, and `encodeStorage()` for plain `Utf8` returned the full `storage.offsets` and `storage.bytes` whenever `baseOff === 0`, embedding trailing bytes from excluded rows into the serialized Arrow IPC payload.

## Decision

1. **Propagate `Nullable(...)` commutatively for `Tuple` and `JSON` in `unionColType()`, `unionTy()`, and `spec/contracts.ts`:**
   - Keep `Array` and `Map` non-nullable per ClickHouse rules.
   - For identical `a.text === b.text` on `tuple` and `json`, return `nullable(a, a.nullable || b.nullable)`.
   - For element-widened `Tuple` merges, set `nullable: a.nullable || b.nullable` while keeping `RType.text` unwrapped (without a `Nullable(...)` prefix), preserving the repository-wide `RType.text` invariant (`src/types.ts`, `src/local.ts`, `src/sql.ts`).
   - Update `UnionLeafCol`, `UnionElemCol`, and `UnionCol` in `spec/contracts.ts` to force `false` only for `"array" | "map"`, preserving `Or<AN, BN>` for `tuple` and `json`.
   - Mirror the same rule in `unionTy()` in `test/reference.ts`.
2. **Emit `enable_nullable_tuple_type`-independent SQL for `Nullable(Tuple(...))` casts in `#castFullKey()`:**
   - When `from.kind === "tuple" && baseTo.kind === "tuple" && to.nullable` and `from.text !== baseTo.text`, emit `toNullable(<non-null cast>)` for non-nullable inputs and `let1((x) => if(isNull(x), NULL, toNullable(<non-null cast of assumeNotNull(x)>)), base)` for nullable inputs instead of `CAST(... AS Nullable(Tuple(...)))`.
   - Extend `needsTupleElemCast` to recurse element-wise whenever a nested target element is a `Nullable(Tuple(...))`, avoiding `CAST(... AS Tuple(Nullable(Tuple(...)), ...))` on ClickHouse 26.8 default settings.
3. **Handle `Nullable(Tuple(...))` and `Nullable(JSON)` in `src/catalog.ts` `specOf()`:**
   - Match `src/sources.ts` (`specFromDtype`) and `src/local.ts` (`specOfDtype`): when `inner.rt.kind === "tuple" || inner.rt.kind === "json"`, return `Object.freeze({ text: \`Nullable(${inner.text})\`, rt: nullable(inner.rt, true) })` with `rt.text` kept unwrapped.
4. **Serialize `base.kind === "json"` objects cleanly in `encodeFromValues()`:**
   - Reuse `toJsonFriendly(v, "unsafe")` from `src/result.ts` (matching `src/rows.ts`), passing pre-serialized strings through unchanged and encoding JS objects with `JSON.stringify(toJsonFriendly(v, "unsafe"))` instead of `String(v)`.
5. **Bound UTF-8 bytes and offsets on slice and Arrow encoding:**
   - In `sliceStorageRange()` (`src/result.ts`), compute `endByte` from the last sliced offset (or `0` when `count === 0`) and return `storage.bytes.subarray(0, endByte)` when smaller.
   - In `encodeStorage()` (`src/arrow.ts`, plain `utf8` with `baseOff === 0`), slice `offsets` to `length + 1` and `values` to `endOff` (`length > 0 ? Number(storage.offsets[length]!) : 0`).

## Evidence

- Live probes against ClickHouse `26.8.51.4` (`enable_nullable_tuple_type = 0`) and `26.12.3.7` (`enable_nullable_tuple_type = 1`) under both default and `min_count_to_compile_expression = 0` confirm `CAST(... AS Nullable(Tuple(...)))` fails with `Code: 44` on 26.8 default while `if(isNull(x), NULL, toNullable(CAST(assumeNotNull(x) AS Tuple(...))))` and `toNullable(CAST(x AS Tuple(...)))` succeed across all four cells, including named tuples, nested tuples, inner nullables, `Int128 -> Decimal(76, s)`, and `Nullable(JSON)` + `JSON` in both orders.
- Contract type tests in `spec/contracts.test-d.ts` verify commutative `UnionCol` / `UnionElemCol` / `UnionLeafCol` nullability across TS 5.0 (`contracts (floor)`) and current TypeScript (`contracts (current)`).
- Regression tests in `test/catalog.test.ts`, `test/arrow.test.ts`, `test/sql.test.ts`, and `test/engine.test.ts` cover `specOf`, JSON Arrow round-trips (top-level and nested), `head(1).toArrow()` / `slice(0, 1).toArrow()` byte isolation, and live ClickHouse `unionByName` execution in both orders.

## Consequences

- `unionByName()` over `Tuple` / `Nullable(Tuple)` and `JSON` / `Nullable(JSON)` is commutative across static types, runtime binder, reference interpreter, SQL compiler, and ClickHouse 26.8/latest under default settings and JIT.
- Catalog snapshots containing `Nullable(Tuple(...))` or `Nullable(JSON)` retain their modeled types rather than degrading to `TOpaque`.
- `Table.toArrow()` preserves top-level and nested `t.JSON` objects as valid JSON text without `"[object Object]"` corruption, and prefix-sliced tables never leak excluded trailing UTF-8 row bytes into serialized Arrow IPC streams.
- `RType.text` remains unwrapped across the codebase (no `Nullable(...)` prefix), keeping `src/types.ts`, `src/local.ts`, `src/sources.ts`, `src/catalog.ts`, and `src/sql.ts` consistent.
