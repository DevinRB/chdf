# Decision 0219: Direct `toLocal(rows, schema?, options?)`, Options-First `scalar({ strict })`, and `shift`/`lag`/`lead` `WindowSpec` + `{ default }` with Untyped `param()` & Lossless Widening

- **Date:** 2026-12-24
- **Status:** Accepted
- **Related:** Issue #629, Decision 0097, Decision 0121, Decision 0183, Decision 0184, Decision 0186, Decision 0189, Decision 0203, Decision 0206, Decision 0211, Decision 0214
- **Authority:** `spec/contracts.ts`, `spec/spec.md` (§5.2, §5.3, §5.4, §5.7), `LAWS.md` (L1, L2, L5, L8, L10, L11, S1, S8, S23, S25)

## Context

Issue #629 identified three recurring ergonomic friction points across local execution, scalar terminal execution, and window-shift expressions:

1. **Direct `toLocal(rows, schema?, options?)`:** Creating a `LocalFrame` from in-memory JavaScript row arrays always required importing `fromRows` from `@chdf/chdf/io` and wrapping `toLocal(fromRows(rows, { columns }))`, even though `Connection.inline(rows, schema?)` and `LocalConnection.loadTable(name, rows)` accept plain JS row arrays directly.
2. **Options-first `frame.scalar({ strict: true })`:** Calling `scalar()` with `{ strict: true }` (or `{ now }`, `{ timeout }`, `{ params }`) on a single-column `Frame` or `LocalFrame` required passing an explicit `undefined` placeholder first argument (`frame.scalar(undefined, { strict: true })`), and `{ strict: true }` did not narrow away empty-frame `null` on non-nullable columns.
3. **`shift()` / `lag()` / `lead()` with `WindowSpec` + `{ default }`:**
   - Passing a reusable partition `WindowSpec` alongside `{ default }` required spreading `{ ...w, default: 0 }` instead of passing `(n, w, { default })` or `{ window: w, default }`.
   - Unlike `fillNull()` (decision 0184) and `when()` (decision 0203), `shift({ default })` rejected untyped `param("name")` placeholders (`Placeholder`) and rejected losslessly widenable numeric expressions (such as `Int32` shifted with an `Int64` or `Float64` default, `Float64` shifted with an `Int32` default, `Int64` shifted with a `UInt64` default, or `Decimal` shifted with an `Int32` default) with `E-TYPE`.

## Decision

### 1. Direct `toLocal(rows, schema?, options?)` (`src/rows.ts`, `src/local.ts`, `src/io.ts`, `spec/contracts.ts`)
- Extract pure, zero-side-effect row ingestion, type inference, and value coercion (`coerceValue`, `inferColumnType`, `resolveSchemaSpec`, `buildTableFromRawColumns`, `rowsToTable`, `isTypeSpec`) into `src/rows.ts` shared by `src/local.ts` and `src/io.ts` without importing `arrow.ts`, CSV/JSON parsers, or `jsonschema.ts` into core (preserving tree-shaking in `core.typical.gzip` and zero local/compiler coupling in `chdf/sealed`).
- Extend `toLocal()` to accept plain JS row arrays (`readonly object[]`) in addition to `Table<S>` and `AnyTable`:
  - `toLocal(rows)` infers ClickHouse types (`Bool`, `Int32`/`Int64`/`Int128`, `Float64`, `Decimal(38, scale)`, `Date32`, `DateTime64(p, tz)`, `Array(...)`, `String`, and `Nullable(...)` when nulls/missing properties appear) and coerces exact `bigint`, `Date`, `DateValue`, `InstantValue`, and `DecimalValue` values without float loss (L5).
  - `toLocal(rows, schema)` accepts a `SchemaSpec` (`{ readonly [col: string]: TypeSpec }`) matching `tableRef()` / `conn.inline()`, returning `LocalFrame<SchemaOfSpec<Spec>>`.
  - `toLocal(rows, options)` and `toLocal(rows, schema, options)` accept `LocalFrameOptions` (`{ now? }`).
  - **2nd-argument disambiguation rules (when `rows` is an array and 3rd arg is `undefined`):**
    1. Non-plain-object 2nd arg fails with `E-TYPE`.
    2. Empty plain object `{}` is treated as empty `LocalFrameOptions` (when a 3rd arg is provided, `{}` in the 2nd slot is validated as an explicit schema and fails `E-TYPE` because a schema must declare at least one column).
    3. Plain object whose own values are ALL `TypeSpec` objects (`isTypeSpec`) is treated as `SchemaSpec` — unambiguously handling even a column named `"now"` (`{ now: t.DateTime64(3, "UTC") }`).
    4. Plain object mixing `TypeSpec` and non-`TypeSpec` values fails eagerly with `E-TYPE` (guiding callers who mix `{ now: "..." }` into schema objects to pass options as the 3rd argument).
    5. Plain object with no `TypeSpec` values is validated as `LocalFrameOptions` via `given(arg, "toLocal", "now")` (rejecting unknown option keys with `E-TYPE`).
  - **Empty-array and `Table` arity guards:**
    - `toLocal([])` and `toLocal([{}])` without an explicit `schema` fail with `E-TYPE` suggesting `toLocal([], { id: t.Int32 })` (matching `Connection.inline([])` and `LocalConnection.loadTable()`).
    - `toLocal([], schema, options?)` succeeds and produces a 0-row typed `LocalFrame<SchemaOfSpec<Spec>>`.
    - `toLocal(table, schema, options)` (3rd argument on a `Table`) fails with `E-TYPE` because a `Table` already carries its schema.
- Fix `InferredInlineCol<V>` in `spec/contracts.ts` so all-null columns (`[NonNullable<V>] extends [never]`) infer `ColType<TStr, true>` instead of accidentally matching `boolean`, and infer `DateValue` (`TDate`), `InstantValue` (`TTime`), and `DecimalValue` (`TDecimal`) directly.

### 2. Options-first `scalar({ strict: true })` (`src/frame.ts`, `src/connect.ts`, `src/local.ts`, `spec/contracts.ts`)
- Both `Frame.scalar(...)` (and `AnyFrame.scalar(...)`) and `LocalFrame.scalar(...)` accept a plain options object as the first argument (`scalar(options)`), eliminating the need for `scalar(undefined, options)`:
  - When `arg0` is a plain object (`isPlainObject(arg0)` in `src/takes.ts`):
    - If a 2nd argument `!== undefined` is also passed (`scalar(opts, opts2)`), fail with `E-TYPE`.
    - Validate option keys eagerly against `scalar`'s allowlist (`EXEC_OPT_KEYS` + `"strict"` on `Frame`, `"strict"` + `"now"` on `LocalFrame`).
    - Bind `options.params` on `Frame` before executing, enforce single-column frame check (`E-TYPE` on multi-column frames), and enforce `strict: true` cardinality (`E-LAW` on 0 or >1 rows).
  - Non-string, non-plain-object first arguments (`null`, arrays, numbers, `Date`) continue to fail with `E-TYPE`.
  - Existing `scalar()`, `scalar("col")`, `scalar("col", opts)`, and `scalar(undefined, opts)` remain unchanged.
- In `spec/contracts.ts`, add options-first overloads on `AnyFrame.scalar`, `Frame.scalar`, and `LocalFrame.scalar`, and narrow `{ strict: true }` return types to `JsOf<S[K]>` (non-null for non-nullable columns, preserving `| null` for nullable columns, and covariant/assignable to existing `T | null` annotations), using a method-scoped generic `<K extends keyof S & string = keyof S & string>` so wide-catalog schemas stay lazy.

### 3. `shift()` / `lag()` / `lead()` with `WindowSpec` + `{ default }`, untyped `param()`, and lossless widening (`src/expr.ts`, `src/formula.ts`, `spec/contracts.ts`)
- **Combining `WindowSpec` with `{ default }`:**
  - Support the 3-argument fluent form `col.shift(n, windowSpec, { default? })` / `col.lag(...)` / `col.lead(...)` (`Ex.prototype` arity raised to `3` for `shift`/`lag`/`lead`; `diff`/`pctChange` remain `2`). The 3rd argument accepts only `{ default }` (`given(extra, what, "default")`), and passing a 3rd argument when the 2nd argument is not a `WindowSpec` fails with `E-TYPE`.
  - Support the 2-argument `{ window: windowSpec, default? }` form (`ShiftWindowOptions`), rejecting rolling `WindowSpec`s and rejecting combining `{ window }` with `{ by }` or `{ orderBy }` with `E-TYPE`.
  - In template formulas (`src/formula.ts`), support ``expr`lag(x, 1, ${w}, ${{ default }})` ``, ``expr`lag(x, ${w}, ${{ default }})` ``, and ``expr`lag(x, 1, ${{ window: w, default }})` `` (including resolving deferred expressions inside nested `WindowSpec`s) alongside existing ``expr`lag(x, 1, defaultVal, ${w})` `` and ``expr`lag(x, 1, ${w}, default: val)` ``.
- **Untyped `param()` and lossless numeric widening in `{ default }`:**
  - Accept untyped `Placeholder` (`param("name")`) in `{ default }`: on non-nullable typed columns, delegate to `shifted.fillNull(placeholder)`; on nullable or dynamic columns, emit an untyped `param` node inside the out-of-bounds `case` branch so Pass 1 (`src/bind.ts`) and `LocalFrame` (`src/local.ts`) bind it to the column's stripped runtime type (S25, matching `fillNull()` and `when()`).
  - Accept losslessly widenable numeric expressions in `{ default }` via `fullKeyType(this.rt, rhs.rt)` (matching `fillNull()` and `when()`, decision 0203): e.g., `Int32` + `Int64` → `Int64`, `Int32` + `Float64` / `Float64` + `Int32` → `Float64`, `Int64` + `UInt64` → `Int128`, `Decimal` + `Int32` → `Decimal`. Lossy pairs (`Int64` + `Float64`, `Decimal` + `Float64`, fractional literals beside integers, or non-numeric mismatches) continue to fail with `E-TYPE`.
  - Update `ShiftDefault<T>`, add `ShiftDType<T, D>` (delegating to `FillNullPeer<T>` / `FillNullDType<T, T2>`), add `ShiftWindowOptions`, and allow `Placeholder` / `{ window, default }` in `FormulaRecordInterpolation`.
  - Zero new IR node kinds and zero new error/advisory codes (count remains 48): widened defaults reuse canonical `case` (`ifNull` / `multiIf`) nodes whose existing `#castFullKey` SQL lowering and `evalRowExpr` local coercion keep ClickHouse 26.8, ClickHouse 26.12, `LocalFrame`, and `test/reference.ts` in exact agreement.

## Evidence

- Unit, builder, formula, local-execution, terminal, and contract type tests (TS 5.0 floor and current TS 7.0) covering all three ergonomic improvements, including disambiguation edge cases, negative `E-TYPE`/`E-LAW`/`E-PARAM` rejections, and `dogfood/queries.ts`.
- Live ClickHouse execution verified against both baseline (`26.8.51.4`) and latest (`26.12.3.7`) server containers under default settings and `min_count_to_compile_expression=0`.
- Sealed isolation verified via `node tools/build.ts --verify`; all gates green within pinned budgets.

## Consequences

- `toLocal()` works directly on plain JS object arrays without importing `@chdf/chdf/io`, while preserving full `Table` and `AnyTable` compatibility and L10 purity.
- Single-column `Frame.scalar({ strict: true })` and `LocalFrame.scalar({ strict: true })` work without an `undefined` placeholder and narrow non-nullable columns cleanly.
- `shift`/`lag`/`lead` compose directly with reusable `window()` specs and `{ default }`, and match `fillNull()`/`when()` for untyped `param()` and lossless numeric widening across fluent chains, formulas, ClickHouse SQL, and `LocalFrame`.
