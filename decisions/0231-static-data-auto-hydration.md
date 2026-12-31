# Decision 0231: Static TypeScript Auto-Hydration (`InferredInlineSchema`, `fromRows`, `fromJson`, Literal CSV/TSV Headers, and `fromArrow({ columns })`)

- **Date:** 2026-12-31
- **Status:** Accepted
- **Related:** Issue #706, Decision 0121, Decision 0186, Decision 0219, Decision 0225
- **Authority:** `spec/contracts.ts`, `spec/spec.md` (§5.2, §6.3), `src/io.ts`, `src/result.ts`, `LAWS.md` (L4, L5, L8, L10)

## Context

Runtime auto-hydration in `toLocal(rows)`, `Connection.inline(rows)`, `LocalConnection.loadTable()`, and `@chdf/chdf/io` already infers concrete ClickHouse column types (including floats, integers, arrays, maps, and nullable sparse keys), yet static TypeScript inference still erased much of that schema without manual `{ col: t.* }` annotations:

1. `InferredInlineCol<V>` in `spec/contracts.ts` omitted `number`, `Array`, `ReadonlyMap`, and plain objects, degrading every JS `number` column to `ColType<TAny, boolean>` (`unknown`) and failing to recognize optional/missing keys across union row members (`keyof Row` drops keys absent from any union member).
2. `fromRows(rows)` erased every inferred column dtype to `TAny`, and `fromJson(rows)` erased even column names to `DynamicSchema`.
3. Literal `fromCsv("type,sales\ndetached,250")` and `fromTsv(...)` inputs lost their header column names at the type level.
4. `fromArrow(bytes)` lacked an explicit `{ columns: Spec }` option to validate Arrow fields against an expected ClickHouse `SchemaSpec`, project/align columns, and return `Table<SchemaOfSpec<Spec>>`.

## Decision

1. **Extend and export `InferredInlineCol<V>` and enhance `InferredInlineSchema<Row>` (`spec/contracts.ts`):**
   - Guard `any` (`0 extends 1 & V`) and `unknown` (`unknown extends V`) to `ColType<TAny, boolean>` before structural checks.
   - Map `never` (all-`null`/all-`undefined`) → `ColType<TStr, true>`, `boolean` → `TBool`, `bigint` → `TInt<64, true>`, `number` → `TFloat` (matching runtime `Float64` when any row holds a fraction), `string` → `TStr`, `Date | InstantValue` → `TTime`, `DateValue` → `TDate`, `DecimalValue` → `TDecimal`, preserving nullability via `null extends V ? true : undefined extends V ? true : false`.
   - Add 1-level non-recursive inference via `InferredInlineScalar<E>`:
     - `readonly (infer E)[]` → `TArray<InferredInlineScalar<E>, IsNullableValue<E>>` (nested arrays/maps cap at `TAny`; empty `readonly []` maps element type to `TStr`, matching `src/rows.ts`).
     - `ReadonlyMap<infer K, infer MV>` → `TMap<InferredInlineScalar<K>, InferredInlineScalar<MV>, IsNullableValue<MV>>` (nested arrays/maps cap at `TAny`).
     - Checked strictly after `Date`, `InstantValue`, `DateValue`, `DecimalValue`, `readonly (...)[]`, and `ReadonlyMap`: `Readonly<Record<string, unknown>>` → `TJson` (matching `Js<TJson> = string` and `src/rows.ts` JSON-stringification of plain objects).
   - Compute `UnionKeys<Row>` across all union members (`T extends object ? keyof T & string : never`) and `UnionProp<Row, K>` (substituting `undefined` for members lacking `K`), returning `DynamicSchema` for `never` or index-signature rows (`string extends UnionKeys<Row>`), and marking keys absent in any union member as `nullable: true`.
   - Keep recursion strictly 1-level bounded and compatible with TypeScript 5.0 (`ts-floor`) and TS 7.0 instantiation budgets.
2. **Share `InferredInlineSchema<Row>` on `fromRows(rows)` and `fromJson(rows)` (`src/io.ts`):**
   - Update the inferred overload on `fromRows<const Row extends object>(rows: readonly Row[], options?: RowsReadOptions<undefined>)` to return `Table<InferredInlineSchema<Row>>` while keeping the explicit `{ columns: Spec }` overload highest-priority and the `<S extends Schema = DynamicSchema>` fallback overload intact.
   - Add `<const Row extends object>(input: readonly Row[], options?: RowsReadOptions<undefined>): Table<InferredInlineSchema<Row>>` on `fromJson` (passing array inputs directly to `rowsToTable` with zero JSON round-trip), keeping string JSON parsing and `{ columns }` overloads unchanged.
   - `toLocal(rows)`, `Connection.inline(rows)`, and `LocalConnection.loadTable()` automatically inherit the expanded `InferredInlineSchema<Row>`.
3. **Add bounded literal header extraction `DelimitedHeaderSchema<Text, Delim>` (`spec/contracts.ts`, `src/io.ts`):**
   - Extract the first line before `\n`/`\r\n`/`\r` after stripping an optional leading UTF-8 BOM (`\uFEFF`).
   - Parse up to 32 unquoted, non-empty, unique simple header names (rejecting `"`, `'`, spaces, tabs, `\r`, `\n`, `\`) via bounded tuple recursion (`Acc["length"] extends 32`), returning `{ readonly [K in Cols[number]]: ColType<TAny, boolean> }` so column names autocomplete while values retain dynamic operators (`gt`, `eq`, `sum`, etc.) consistent with runtime inference.
   - Gracefully fall back to `DynamicSchema` for widened `string`, literal unions, quoted/spaced/empty/duplicate headers, `> 32` columns, `header: false`, custom `header: [...]`, or non-default `delimiter`.
   - Wire `fromCsv<const Text extends string>(...)` and `fromTsv<const Text extends string>(...)` to `DelimitedHeaderSchema<Text, ",">` and `DelimitedHeaderSchema<Text, "\t">`, keeping explicit `{ columns: Spec }` highest-priority.
4. **Add `FromArrowOptions<Spec>` and `fromArrow(bytes, { columns })` (`src/io.ts`, `src/result.ts`):**
   - Export `FromArrowOptions<Spec extends SchemaSpec | undefined = undefined>` with optional `readonly columns?: Spec`, and validate options via the shared `validateRowsReadOptions(options, "fromArrow")` guard (rejecting bare schemas, unknown keys, non-object `columns`, and excess arguments with `E-TYPE`).
   - Resolve `columns` via `resolveSchemaSpec(columns)` and pass `expected` into `codec.decode` / `codec.decodeFile` so Arrow wire reconciliation (`Enum`, `Date32`, `DateTime`, `DateTime64`, `UUID`, `IPv4`, `IPv6`, `LowCardinality`, `Decimal`) runs automatically.
   - Fail with `E-NAME` if any declared column is absent from the decoded Arrow schema, fail with `E-TYPE` on any `meta.schemaDrift` mismatch, and project/reorder decoded columns zero-copy via internal `TableImpl[PROJECT_COLUMNS]` to match the declaration order of `{ columns }` (sharing Arrow buffers and detach state).

## Evidence

- Type assertions in `spec/contracts.test-d.ts` (covering TS 5.0 floor and TS 7.0) for `InferredInlineCol`, `InferredInlineSchema`, `toLocal(rows)`, and `DelimitedHeaderSchema` (including 32-column vs 33-column bounds, CRLF/LF/BOM, duplicate/quoted/spaced/union fallbacks, and 1-level array/map capping).
- Unit, compile-time type, and runtime assertions in `test/io.test.ts` covering `fromRows`, `fromJson` (direct array routing without JSON round-trip), literal `fromCsv`/`fromTsv` header autocomplete and fallbacks, and `fromArrow(bytes, { columns })` (exact reconciliation, reordering/projection, Arrow IPC File, zero-copy `detach()`, `E-NAME`, and `E-TYPE`).
- Exercised end-to-end in `dogfood/queries.ts`.

## Consequences

- `toLocal(rows)`, `conn.inline(rows)`, `conn.loadTable(rows)`, `fromRows(rows)`, and `fromJson(rows)` infer typed `number`, `Array`, `Map`, `JSON` (plain object), and union-optional columns without manual `t.*` boilerplate or `TAny` degradation for scalars.
- Literal `fromCsv(...)` and `fromTsv(...)` calls autocomplete column names in `.col(...)` and `toLocal(...)` chains while falling back safely whenever static names could diverge from runtime parsing.
- `fromArrow(bytes, { columns })` validates, reconciles, and aligns Arrow payloads zero-copy into statically typed `Table<SchemaOfSpec<Spec>>` values.
- Because TypeScript widens JS numeric literals to `number` and runtime `inferColumnType` chooses `Int32`/`Int64`/`Float64` from values, static inference maps `number` to `TFloat` (matching ClickHouse `Float64` arithmetic without claiming narrow integer bounds that could fail at runtime).
