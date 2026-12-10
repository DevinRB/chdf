# 0137: Semantic Layer v2 & Safe Agentic BI

- **Date:** 2026-12-10
- **Status:** Adopted
- **Issues:** #421
- **Evidence:** `test/model.test.ts` (cross-relation `asof`/`m:1` measures and dimensions with §8.4 `E-LAW` fan-out safety, multi-level derived measures with cycle detection and role propagation onto `summarize() -> pipe(rollup())`, `toOverlay()` `unique`/derived/`role` snapshot round-trip, `having`, nested `and`/`or`/`not`/`notIn`/`icontains` with L8 parameterization, multi-tenant RLS `RequestPolicy`, keyset `cursor` pagination, ratio-safe `totals` via `union()`, and time-bucketed period-over-period `compare` executed against embedded ClickHouse); `spec/contracts.test-d.ts` (static return schema preservation on `summarize()` and v2 contract types across TS 5.0 and TS 7.0); `dogfood/queries.ts` (`ci-policy-totals`).

## Context

Issue #421 (Wave C1, `0.3.0`) identified five gaps preventing `createModel()`, `summarize()`, `validateRequest()`, and `fromRequest()` from serving multi-tenant BI dashboards and untrusted AI agents end-to-end:

1. **Measures and derived dimensions were restricted to single-table columns and pre-aggregation expressions.** Users could not declare FX-converted or dimension-weighted measures referencing declared `m:1`/`1:1`/`asof` relations (e.g., `r.amount.mul(r["fx.usd_per_ccy"]).sum()`), nor composite measure-over-measure formulas evaluated post-aggregation (e.g., `gross_profit = revenue - cost`, `margin = gross_profit / revenue`). In addition, `toOverlay()` dropped `unique` declarations and `summarize()` did not propagate declared or derived measure roles onto output frames for downstream `rollup()`.
2. **Untrusted JSON requests lacked post-aggregation filtering, boolean composition, and upfront type checking.** `AnalyticalRequest` supported only flat AND-ed `where` clauses, had no `having`, `notIn`, or case-insensitive substring `icontains`, and deferred filter value dtype validation and `orderBy` output-column checks until `fromRequest()`.
3. **`RequestPolicy` lacked multi-tenant RLS and scan/complexity guardrails.** There was no mechanism to inject non-overridable tenant filters server-side before user `where`, require bounded time ranges with a maximum window, split filter vs. group-by dimension permissions, or cap group-by arity, relation hops, and predicate complexity.
4. **Common BI query patterns required hand-written plan boilerplate.** Keyset cursor pagination, ratio-safe grand totals, and period-over-period comparisons over time buckets were not available declaratively in `SummarizeSpec` / `AnalyticalRequest`.
5. **`SemanticTable.summarize()` erased output column names to `Frame<Schema>`.** Downstream `.filter((r) => ...)`, `.assign(...)`, and `.sortBy(...)` lost column autocompletion and typo checking even when `by` and `measures` were literal keys or records.

## Decisions

1. **Cross-relation & derived measures, role propagation, and `unique` overlay preservation (`spec/contracts.ts`, `spec/spec.md`, `src/model.ts`, `src/catalog.ts`, `src/pull.ts`):**
   - Extend `ModelRowOf<S>` (`RowOf<S> & { readonly [dotted: \`${string}.${string}\`]: any }`) so `createModel()` measure and dimension callbacks can reference columns or derived dimensions across declared `m:1`, `1:1`, and `asof` relations while keeping strict static typing on own columns.
   - Add structured `MeasureDef` (`kind?: "base"` with optional `description`, `unit`, `role`, or `kind: "derived"` evaluating post-aggregation over other declared measures). `createModel()` resolves derived dependency graphs topologically, rejects cycles with `E-TYPE`, and expands required relation joins automatically in `summarize()` / `fromRequest()` with §8.4 `E-LAW` fan-out refusal.
   - Propagate explicit model measure roles and inferred derived roles (`ratio` when dividing two output columns, otherwise `nonAdditive`) onto `summarize()` outputs via `withRoles()` when any roled or derived measure is requested, keeping zero-overhead `planHash()` parity for unroled measures.
   - Extend `NamedMeasure` with optional `kind`, `deps`, and `role`, and `TableSemanticsOverlay` / `TableInfo` with optional `unique?: readonly (readonly string[])[]`, validated in `catalog()` / `parseOverlay()` and preserved across `toOverlay() -> snapshotOf() -> catalog() -> createModel()`.

2. **Post-aggregation `having`, boolean `WhereExpr`, `notIn`/`icontains`, and upfront `validateRequest()` (`spec/contracts.ts`, `spec/spec.md`, `src/model.ts`):**
   - Add `"notIn"` (`col.isIn(values).not()`) and `"icontains"` (`col.str.lower().str.contains(value.toLowerCase())`, L8-parameterized) to `WhereOp`.
   - Introduce recursive `WhereExpr` (`RequestFilterExpr`): leaf `WhereClause` or `{ and }`, `{ or }`, `{ not }`, bounded by `MAX_DEPTH` (L13), supported in both `where` and post-aggregation `having` on `SummarizeSpec`, `RollupSpec`, and `AnalyticalRequest`.
   - Strengthen `validateRequest()` to check filter value dtypes against resolved column/measure `RType`s upfront, verify `orderBy` references actual selected output columns, and verify `having` references selected measures.

3. **Enterprise multi-tenant `RequestPolicy` (L11; `spec/contracts.ts`, `spec/spec.md`, `src/model.ts`):**
   - Extend `RequestPolicy` with optional:
     - `requiredFilters` (flat list or per-table map of `WhereExpr[]`), validated against table schemas and injected server-side as mandatory top-level `AND` predicates before user `where` (and before time-window shifting in `compare`) so client `OR` expressions can never bypass tenant isolation;
     - `requireTimeRange` and `maxWindow` enforced across `last`, `timeRange`, and top-level `AND` `where` predicates on the table's `eventTime` / `on` column (ignoring `or`/`not` branches);
     - split `allowFilterDimensions` and `allowGroupDimensions` (ANDed with `allowDimensions` when set);
     - `maxGroupBy`, `maxHops` (enforced across `by`, `where`, and implicit cross-relation paths in requested measures), and `maxWhereClauses` (counting nested leaf clauses).

4. **Declarative `cursor`, ratio-safe `totals`, and period-over-period `compare` via pure core IR (`spec/contracts.ts`, `spec/spec.md`, `src/model.ts`):**
   - `cursor`: validates non-empty column `orderBy`, exact cursor key match, and incompatible `offset` (`E-TYPE`), emitting a deterministic L8-parameterized strict lexicographic keyset predicate handling `asc`/`desc` and `nulls: "first" | "last"`.
   - `totals: true`: expands purely via whole-frame `agg()` (+ derived measures) and `union()` with `NULL` group keys and a deterministic outer sort placing detail rows first and the grand-total row last — zero new IR node kinds, L9 setting-independent, works across ClickHouse versions and `toLocal()`, and preserves exact ratio-safe totals (`Σnum / Σden`).
   - `compare: { shift, suffix? }`: requires `every`; expands purely via `leftJoin` against a time-shifted prior-period aggregation (`bucket.plus(shift)`), preserving RLS/`where` and shifting `last`/`timeRange` when set, and adding `<m><suffix>` (default `_prev`), `<m>_delta`, and zero-guarded `<m>_pct`.

5. **Static return schema preservation on `summarize()` (`spec/contracts.ts`, `src/model.ts`):**
   - Add single-pass mapped type `SummarizedSchema<S, Spec>` on `SemanticTable.summarize()` and standalone `summarize(frame, spec)` so literal `by` and `measures` preserve output column names and source `by` column types on the returned `Frame`, while dynamic `string[]` inputs fall back cleanly to `Frame<Schema>` with minimal type-instantiation overhead.

## Consequences

- Every new capability expands strictly into existing core IR plan nodes (§3.1 rule 7), preserving `planHash()`, `canonicalize()`, safe-mode `loadPlan()`, `toSource()`, and L8/L10/L11 invariants with zero changes to `chdf/sealed` or `chdf/guide`.
- Existing `createModel()`, `summarize()`, `rollup()`, `validateRequest()`, `fromRequest()`, and `RequestPolicy` callers remain 100% backward compatible.
- Closes #421.
