# 0110: M3 ergonomics — parameterized string matchers, `SimpleAggregateFunction` unwrapping, shared/string Enum comparison parameters, and JS callback column-miss diagnostics

**Status:** Accepted  
**Date:** 2026-12-04  
**Issues:** #155, #131, #56, #55  
**Amends:** `spec/spec.md` (§5.1, §6.1, §6.2, S25, §10), `spec/contracts.ts` (`ChDtype`, `StringAccessors`)

## Context

Four `kind:friction` items remain from dogfooding and live ClickHouse catalog pulls before closing Milestone M3:

1. **#155 (Parameterized string matchers):** `str.contains`, `str.startsWith`, `str.endsWith`, and `str.like` only accepted JavaScript string literals, forcing callers to fall back to `distinctValues`/`valueCounts` `search` or rebuild frames for every search box input. Passing `param("q")` also printed `[object Object]` in the `E-TYPE` refusal.
2. **#131 (`SimpleAggregateFunction(f, T)` columns):** Rollup tables on real ClickHouse servers (such as `AggregatingMergeTree` tables on `sql-clickhouse.clickhouse.com`) store values with `SimpleAggregateFunction(f, T)`. Because `ChDtype` did not model this storage wrapper, catalog frames turned those columns into `opaque`, blocking `sum`, arithmetic, and ordering even though ClickHouse reads and queries them as plain `T`.
3. **#56 (Enum comparison parameters & shared literals):** Every `r.status.is.done` comparison emitted `{_chdf_pN:Enum8(...)}` repeating the entire Enum type definition, and repeated equal literals allocated separate `_chdf_pN` slots.
4. **#55 (Plain-JS callback column typos):** Because `frame.c` is frozen plain data with no proxy or getter (L2), `trades.filter((r) => r.prise.gt(1))` in plain JavaScript threw a bare `TypeError: Cannot read properties of undefined (reading 'gt')` with no error code, column list, or typo suggestion.

## Decision

### 1. Parameterized `str.contains`, `str.startsWith`, `str.endsWith`, and `str.like` (#155)

- Widen `StringAccessors` in `spec/contracts.ts` (`contains`, `startsWith`, `endsWith`, `like`) from `string` to `string | Placeholder<string>`.
- Both required (`param("q")`) and optional (`param.optional("q")`) placeholders are accepted and typed as `String` with no domain (S25), and follow standard S26 criterion omission and presence-flag lowering when optional. A typed non-nullable `param("q", t.String)` is also accepted at runtime; any other typed parameter or non-parameter expression fails with `E-TYPE` naming what was passed.
- `loadPlan` widens its `sought` built-in rule from `str.startsWith` and `str.contains` to all four string matchers (`str.startsWith`, `str.contains`, `str.endsWith`, `str.like`), accepting `String` literals, `String` parameters, and `str.lower(...)` of either.
- `Placeholder.prototype.toString()` formats as `param("name")` / `param.optional("name")` and `show()` in `src/value.ts` formats non-primitive objects without `[object Object]`.

### 2. Unwrap `SimpleAggregateFunction(f, T)` as a storage wrapper (#131)

- Add `{ readonly kind: "simpleAggregateFunction"; readonly fn: string; readonly inner: ChDtype }` to `ChDtype` in `spec/contracts.ts`, with `fn` validated against the identifier grammar (`fnName`, L8).
- `pull()` (`src/pull.ts`), `parseDtype()` (`src/dtype.ts`), `catalog()` (`src/catalog.ts`), `local` (`src/local.ts`), `rowbinary` (`src/rowbinary.ts`), `arrow` (`src/arrow.ts`), `infer` (`src/infer.ts`), and `info()` (`src/info.ts`) unwrap `SimpleAggregateFunction(f, T)` to `T` for client-side operators, parameter types, and generated `.d.ts` `ColType<...>` declarations while preserving `typeText` (`SimpleAggregateFunction(f, T)`) in catalog snapshots, `info()`, and `ResultColumn`.
- `meta.schemaDrift` strips both `LowCardinality(...)` and `SimpleAggregateFunction(f, ...)` wrappers so storage wrappers do not trigger false schema drift between offline schemas (`UInt64`) and RowBinary wire headers (`SimpleAggregateFunction(sum, UInt64)`).
- `AggregateFunction(...)` holds internal binary aggregate state rather than a `T` value and remains `opaque`.

### 3. `String` parameters for Enum comparison literals & shared literal parameter slots (#56)

- **Empirical measurement (ClickHouse `26.8.51.4` and `26.11.6.4`, default and `min_count_to_compile_expression=0`):**
  - On a `MergeTree` table with `ORDER BY k` (`Enum8('ready' = 1, 'doing' = 2, 'blocked' = 3, 'done' = 4)`, `index_granularity = 1`, 64 rows), `EXPLAIN indexes = 1` confirmed identical `PrimaryKey` index pruning (`Condition: (k in [4, 4])`, `Granules: 17/64`, binary search) for `k = {p:String}`, `{p:String} = k`, and `k IN ({p0:String}, {p1:String})` compared against `{p:Enum8(...)}`.
  - Verified identical evaluation on `Enum16` (including negative codes and escaped quotes), `Nullable(Enum8)`, `!=`, `IN`, empty `Array(String)` `IN`, and NUL-containing labels.
  - Verified that `ifNull(nullable_enum, {p:String})` and `multiIf(..., {p:String}, enum)` widen ClickHouse's output type to `String`; therefore `String` lowering is restricted strictly to Enum literals in `EQ`, `NEQ`, and `IN` comparisons (plus empty `IN` lists against Enum columns). Projections, `fillNull`, `when`, `arr.contains`, and user `param()` slots keep their typed `Enum` parameter.
- **Shared literal parameters:** `Printer.#litParam(type, value)` deduplicates compiler-generated `_chdf_pN` slots by `(type, JSON.stringify(value))`, reusing the first allocated slot for every equal literal of the same type within a compiled query (and unwinding added keys when stage-fusion `#naming` rolls back). Because compilation walks the canonical plan in one fixed deterministic order, L15 holds strictly.

### 4. Catch-only diagnostic for misspelt columns in plain JavaScript callbacks (#55)

- `frame.c` remains a frozen, null-prototype plain data object with own data properties only — no proxy and no getter (L2 unchanged, zero happy-path cost).
- When a verb callback invoked through `call()` (`src/frame.ts`, shared with `src/model.ts`) throws a `TypeError`, chdf re-runs the pure callback once inside the `catch` handler with temporary internal spy wrappers around the row namespaces. If a missing string property was read before `TypeError` re-occurred, chdf throws `ChdfError("E-NAME", ...)` naming the verb, listing the frame's columns, suggesting `nearest(prop, columns)`, and attaching the original `TypeError` as `cause`. Unrelated `TypeError`s (such as typos on expression methods or non-column `undefined` accesses) rethrow unchanged.

## Consequences

- Search filters like `issues.filter((r) => r.title.str.contains(param.optional("q")))` work directly with S25/S26 typing, omission, and presence flags.
- Rollup tables using `SimpleAggregateFunction(f, T)` work natively through catalogs, `.d.ts` codegen, `infer`, RowBinary, and Arrow with zero false schema drift.
- Generated SQL for Enum filters and repeated literals (visible in `dogfood/golden/plan.sql`) is markedly shorter and more readable without sacrificing index pruning, L8, or L15.
- Plain JavaScript / REPL users receive actionable `E-NAME` diagnostics with column lists and typo suggestions on misspelt callback columns while L2 remains strictly intact.
