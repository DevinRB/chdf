# Decision 0212: `Table` Serialization Methods (`toSerializableRows`, `toJson`, `toCsv`, `toNdjson`) and Unified Plain-Object Row Prototypes

- **Date:** 2026-12-24
- **Status:** Accepted
- **Related:** Issue #621, Decisions 0121, 0182, 0186
- **Authority:** `LAWS.md` (L2, L5, L10), `spec/contracts.ts`, `spec/spec.md` (§6.3)

## Context

Issue #621 identified two `Table` ergonomics gaps in `src/result.ts` and `spec/contracts.ts`:

1. **Missing BigInt-safe & format serialization methods directly on `Table`:**
   - Because `count()` and 64/128/256-bit integer columns preserve exactness as JavaScript `bigint` (L5), passing `table.toObjects()` directly to `JSON.stringify()` or `Response.json()` throws `TypeError: Do not know how to serialize a BigInt`.
   - `Table` already exposes `toObjects()`, `toArrays()`, `toMarkdown()`, `toArrow()`, and `toLocal()`, yet lossless JSON/CSV/NDJSON serialization (`toSerializableRows`, `toJson`, `toCsv`, `toNdjson`) was only reachable by importing `@chdf/chdf/io` separately.
   - `chdf/sealed` imports `src/result.ts` (`TableImpl`) and must remain 100% compiler-free, Arrow-free, local-free, and Node-free with minimal gzipped footprint (`BUDGETS.md`).
2. **Inconsistent row prototypes between `rows()` and `toObjects()` / `first()`:**
   - `table.rows()` (and `[Symbol.iterator]()`) yielded `Object.create(null)` objects while `toObjects()`, `at()`, `first()`, `last()`, `one()`, `maybeOne()`, `map()`, and `filter()` yielded plain `Object.prototype` `{}` objects with columns defined via `Object.defineProperty`.
   - Consequently `[...table.rows()]` failed strict equality against `table.toObjects()` and lacked `Object.prototype` helpers such as `hasOwnProperty`, forcing callers and tests to spread `{ ...row }`. L2 requires null-prototype frozen objects only on catalog and column namespaces `N`, not materialized result rows.

## Decision

1. **Add serialization option interfaces and methods to `Table<S>` and `AnyTable` (`spec/contracts.ts`, `spec/spec.md`):**
   - Export `SerializableRowsOptions` (`{ readonly bigintAsString?: "unsafe" | "always" }`), `JsonWriteOptions extends SerializableRowsOptions` (`{ readonly pretty?: boolean | number }`), and `DelimitedWriteOptions` (`{ readonly delimiter?: string; readonly header?: boolean; readonly nullText?: string; readonly lineEnding?: "\n" | "\r\n" }`) from `spec/contracts.ts` (re-exported by `@chdf/chdf` and `@chdf/chdf/io`).
   - Add four pure synchronous methods (L5, L10) to both `Table<S>` and `AnyTable`:
     - `toSerializableRows(options?: SerializableRowsOptions): Record<string, unknown>[]`
     - `toJson(options?: JsonWriteOptions): string`
     - `toCsv(options?: DelimitedWriteOptions): string`
     - `toNdjson(options?: SerializableRowsOptions): string`
   - All four enforce `E-DETACHED` after `table.detach()`, enforce `strict()` argument/option-key allowlists (`E-TYPE`), and preserve `"__proto__"` column names and `Map` keys as own data properties via `Object.defineProperty` without polluting `Object.prototype`.
2. **Keep `chdf/sealed` isolated and deduplicate `src/io.ts` (`src/result.ts`, `src/io.ts`):**
   - Place the lightweight zero-dependency serialization helpers (`toJsonFriendly`, `serializeTableRows`, `formatTableJson`, `formatTableNdjson`, `formatTableDelimited`) directly inside `src/result.ts` without importing `src/io.ts`, `src/local.ts`, `src/arrow.ts`, or any compiler/Node module.
   - Delegate `src/io.ts`'s `toSerializableRows`, `toJson`, `toCsv`, `toTsv`, and `toNdjson` to those shared helpers so standalone `@chdf/chdf/io` writers and `Table` methods stay byte-identical with zero duplicated formatting logic.
3. **Unify row prototypes across all `Table` row accessors (`src/result.ts`, `spec/spec.md`):**
   - Construct rows in `TableImpl.prototype.rows()` (and therefore `[Symbol.iterator]()`) via the same plain `{}` + `Object.defineProperty(..., { enumerable: true, writable: true, configurable: true })` helper (`#rowAt`) used by `toObjects()`, `at()`, `first()`, `last()`, `one()`, `maybeOne()`, `map()`, and `filter()`.
   - Every row-returning accessor on `Table` now yields consistent `Object.prototype` plain objects while remaining completely immune to `"__proto__"` prototype pollution.

## Consequences

- Callers can serialize any `Table` directly via `Response.json(table.toSerializableRows())`, `table.toJson({ pretty: true })`, `table.toCsv()`, and `table.toNdjson()` across both core `@chdf/chdf` and compiler-free `@chdf/chdf/sealed` without importing `@chdf/chdf/io`.
- `[...table.rows()]` and `table.toObjects()` produce identical plain objects with consistent prototypes, while `"__proto__"` columns remain safe own data properties.
- `chdf/sealed` remains strictly compiler-free, Arrow-free, local-free, io-free, and Node-free, with all bundle budgets well within their existing ceilings and margins.
- The built contract surface grows by 4 members (`628` -> `632` built members in `dogfood/golden/surface.txt`: `Table.toSerializableRows`, `Table.toJson`, `Table.toCsv`, `Table.toNdjson`).
