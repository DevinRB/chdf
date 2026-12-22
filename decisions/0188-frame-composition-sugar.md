# 0188. Zero-IR `Frame` & `LocalFrame` composition sugar and role-defaulted `resample.on`

**Status:** Accepted  
**Date:** 2026-12-22  
**Related:** #569, decisions 0080, 0085, 0093, 0139, 0178, 0179, 0183

## Context

Real-world analytical pipelines in `chdf` (including `dogfood/queries.ts` and the interactive ClickHouse Playground demos) repeatedly express ten high-frequency dataframe patterns using multi-verb boilerplate:

1. Replacing `NULL` across several columns with `.assign((r) => ({ a: r.a.fillNull(0), b: r.b.fillNull("none") }))`.
2. Dropping rows with `NULL` values and narrowing static TypeScript nullability from `ColType<T, true>` / `ColType<T, boolean>` to `ColType<T, false>` (without losing `law.notNull` proof).
3. Casting multiple columns via `.assign((r) => ({ a: r.a.cast(t.Float64), b: r.b.cast(t.String) }))`.
4. Applying the same expression transform across a list or regex/predicate set of columns.
5. Counting rows by one or more keys (`.groupBy(...).agg(() => ({ count: count() })).sortBy(desc("count"), ...)`), shorthand `.groupBy(...).count(as?)`, and variadic/mixed `.groupBy("workflow", { day: (r) => r.created_at.dt.floor("1d") })`.
6. Selecting top-`n` rows globally or per partition, with or without tie retention (`sortBy().limit(n)` / `sortBy().limitBy(n, { by })` vs `qualify(rank({ orderBy }).over(...).le(n))`).
7. Mixing bare column names and computed/aliased records in a single `.select("number", "title", { hours_open: (r) => ... })`, plus selecting columns matching a `RegExp` or predicate (`selectMatching`).
8. Appending a ratio-safe grand-total row to a grouped aggregation (`withTotals()`) without falling into ClickHouse's `WITH TOTALS` or naive re-aggregation trap on ratios, medians, or `nunique`.
9. Pivoting rows into wide columns using conditional `.where(r[on].eq(val))` aggregations (`pivot()`), especially over closed `Enum` columns and composite ratio measures.
10. Calling `.resample("1h")` on a frame that already declares an `eventTime` role without repeating `{ on: "ts" }`.

All ten patterns lower cleanly to existing core IR nodes (spec §3.1 rule 7) with zero new IR node types, zero changes to `src/plan.ts`, `src/load.ts`, `src/source.ts`, or `src/sql.ts`, and full parity between `Frame<S>` and `LocalFrame<S>`.

## Decision

1. **`fillNull(spec | build)` on `Frame<S>` and `LocalFrame<S>`:**
   - Accepts a record `{ [col]: fallbackValueOrExpr }` or callback `(r) => ({ ... })`, skipping `undefined` entries and returning `this` when empty.
   - Desugars to `.assign(...)` calling `r[col].fillNull(val)` on each named column.
   - `FillNullSchema<S, R>` narrows columns filled with non-null literals or non-nullable expressions to `ColType<T, false>`, while preserving `nullable: VN` when a nullable expression is passed.

2. **`dropNull(...cols)` on `Frame<S>` and `LocalFrame<S>`:**
   - With 1+ column names (`dropNull("a", "b")`): validates unique column names and desugars to `.filter(r.a.notNull(), r.b.notNull())`.
   - With 0 arguments (`dropNull()`): requires a known schema (`E-TYPE` on schemaless `tableRef`), finds every column with `rt.nullable === true`, and desugars to `.filter(...nullableCols.map(c => r[c].notNull()))` (no-op if no columns are nullable).
   - `DropNull<S, K>` narrows the static TypeScript nullability of those columns to `ColType<T, false>`. Because pass 1 and `LocalFrame` already prove `law.notNull(col)` from `filter(col.notNull())` (decision 0179), `dropNull()` proves `law.notNull(...)` automatically with zero extra IR.

3. **`cast(spec)` on `Frame<S>` and `LocalFrame<S>`:**
   - Accepts `{ [col]: TypeSpec }` (skipping `undefined`, no-op when empty) and desugars to `.assign(...)` calling `r[col].cast(typeSpec)`.
   - `CastSchema<S, R>` updates each cast column's static dtype and widens nullability per `CoreOps.cast` (`Or<S[K]["nullable"], UN>`).

4. **`assignEach(cols | pattern, fn)` on `Frame<S>` and `LocalFrame<S>`:**
   - Accepts either an array of column names `readonly K[]` (exact static output schema `AssignEachSchema<S, K, Out>`) or a `RegExp | ((name) => boolean)` predicate (requiring a known schema on `Frame`, returning `DynamicSchema`, no-op if 0 match).
   - Invokes `fn(r[col], col)` for each matched column and desugars to a single `.assign(...)` projection node.

5. **`countBy(...keys, options?)`, `Grouped.count(as?)` / `LocalGrouped.count(as?)`, and variadic/mixed `groupBy(...)`:**
   - `Grouped.count(as?: string)` and `LocalGrouped.count(as?: string)` (default `as = "count"`) desugar to `.agg(() => ({ [as]: count() }))` with exact `ColType<TInt<64, false>, false>` output typing (and honor `.withTotals()` when chained as `.groupBy(...).withTotals().count(as?)`).
   - `countBy(keys, options?)` and variadic `countBy(...keys, options?)` accept `{ as?: string; sort?: boolean; dropNull?: boolean }` with defaults `{ as: "count", sort: true, dropNull: false }`. It desugars to `groupBy(keys, { dropNull }).count(as)` followed, when `sort` is true, by `.sortBy({ by: as, dir: "desc" }, ...scalarKeys)` so ties break deterministically across all orderable scalar group keys (including `Enum`, `Date`, `UUID`, and `IP`).
   - `groupBy(...)` preserves all existing single-key, array, callback, record, and `{ dropNull }` overloads while adding variadic bare keys (`groupBy("a", "b")`), record entries accepting `(r) => expr` callbacks (`{ day: (r) => r.ts.dt.floor("1d") }`), and mixed bare + computed-record arguments (`groupBy("workflow", { day: (r) => r.created_at.dt.floor("1d") }, { dropNull: true })`). Trailing plain objects whose values contain no `Expr`/function are parsed as `{ dropNull }` options; computed key records with `Expr`/function values (including `{ dropNull: (r) => r.flag }`) remain group keys.

6. **`topN(n, orderBy, options?)` on `Frame<S>` and `LocalFrame<S>`:**
   - Validates `n >= 0`, non-empty `orderBy` (`SortItem | readonly SortItem[] | ((r) => ...)`), optional `by`, and optional `ties` (default `false`).
   - When `ties: false`: desugars to `.sortBy(...order).limit(n)` globally or `.sortBy(...order).limitBy(n, { by })` per group.
   - When `ties: true`: desugars to `.qualify(rank({ orderBy }).over(by ? { by } : undefined).le(n))`, retaining all rows tied at rank `<= n` with zero leaked helper columns.

7. **Mixed `select(...)` and `selectMatching(pattern)` on `Frame<S>` and `LocalFrame<S>`:**
   - `select(...)` now accepts mixed bare column names and `{ alias: "col" | RowValue | ((r) => RowValue) }` records in one call (e.g., `select("number", "title", { hours_open: (r) => now().dt.diff(r.created_at, "h").round(2) })`), while keeping single-argument top-level callback `select((r) => ({ ... }))` strict (`E-TYPE` if trailing arguments are passed).
   - `selectMatching(pattern: RegExp | ((name) => boolean))` mirrors `dropMatching`, selecting matching columns from a known schema in original column order and throwing `E-TYPE` if zero columns match.

8. **Ratio-safe `withTotals()` and `pivot({ by?, on, values?, agg?, total? })` on `Frame<S>` and `LocalFrame<S>`:**
   - `withTotals()` is supported in three ergonomic positions:
     - `frame.groupBy(...).withTotals().agg(build)` / `.count(as?)` (exact static typing: scalar group keys widen to `NullableKeys`, aggregate measures keep exact nullability);
     - `frame.groupBy(...).agg(build, { totals: true })` (same exact static typing);
     - `groupedFrame.withTotals()` directly after `groupBy().agg()`, `countBy()`, `pivot({ by })`, or non-window `sortBy()` over one (`Frame<NullableKeys<S>>`), throwing `E-TYPE` elsewhere.
   - Reuses the ratio-safe pure `UNION ALL` lowering proven in `src/model.ts` (`summarize({ totals: true })`): re-evaluates the original aggregate reductions ungrouped over `preAgg` (applying `notNull()` filters on group keys first when `dropNull: true` was set so grand totals match detail rows), null-fills scalar group keys via `CAST(col AS Nullable(T))` vs `lit(null, T)` (rejecting non-scalar group keys with `E-TYPE`, S8), aligns measure nullability, orders detail rows (`0`) before the grand-total row (`1`) using a collision-safe `__chdf_is_total` flag plus any prior `sortBy` keys (without redundant inner `ORDER BY`), and projects back to the original column list.
   - `pivot({ by?, on, values?, agg?, total? })` validates scalar `on`, auto-infers `values` from closed `Enum` labels when `values` is omitted (requiring explicit `values` for non-Enum columns both statically via `CheckPivotValues` and at runtime with `E-TYPE`), defaults `agg` to `count()`, recursively restricts every leaf aggregate inside `agg` (including composite ratios like `r.pnl.sum().div(r.notional.sum())` and existing `.where(...)` filters) with `AND r[on] = val` (rejecting ranking kernels, `aggFn`, and raw `sql` with `E-COMBO`), optionally appends an unfiltered group-total column (`total: true` → `"total"` or custom string), and preserves exact `values` column order even for numeric string names like `"2024"`. Because `pivot({ by })` lowers directly to an aggregation, chaining `.withTotals()` works automatically.

9. **Role-defaulted `resample(every, options?)`:**
   - Makes `options` and `options.on` optional on `Frame.resample` and `LocalFrame.resample`.
   - On `Frame`, omitted `on` resolves from `facts.roles.eventTime` (matching `last()` and `roll({ window })`), throwing `E-ROLE` if no `eventTime` role is declared.
   - On `LocalFrame` (which carries no roles), omitted `on` throws `E-ROLE` directing the caller to pass `{ on }`.

10. **Wiring & surface updates:**
    - Export `LocalGrouped` in `spec/contracts.ts` and register it in `dogfood/coverage.ts`.
    - Wire all new `Frame` methods into `UnopenedTable` (`src/frame.ts`), `FRAME_VERB_METHODS` and iterative chained-receiver lookup (`src/ts-plugin.ts`), `spec/spec.md` (§5.2, §5.7, §8.1, §13), `spec/data/verbs.json`, `spec/data/docs.json`, `spec/data/errors.json`, `spec/data/fixes.json`, `tools/data.ts`, `dogfood/uses.ts`, `dogfood/queries.ts`, and `test/roles.ts` (bringing the built contract surface to `561 / 561`, +23 members over `538 / 538`).

## Consequences

- Zero new IR nodes, zero runtime dependencies, and full tree-shaking separation between `src/frame.ts` and `src/local.ts`.
- Every sugar verb round-trips cleanly through `toIR()` / `canonicalize()` / `loadPlan()` / `toSource()` / `parseSource()` and compiles identically on ClickHouse 26.8 and latest (`min_count_to_compile_expression=0` and default settings), with full parity on `LocalFrame`.
- `spec/spec.md`, `spec/contracts.ts`, `spec/data/*`, `dogfood/golden/*`, `README.md`, `AGENTS.md`, and `BUDGETS.md` update in the same PR.
