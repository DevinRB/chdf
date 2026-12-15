# 0155: Typed Uncorrelated Scalar Subqueries (`subquery()`)

- **Date:** 2026-12-15
- **Status:** Adopted
- **Issues:** Closes `#495`
- **Evidence:** `spec/contracts.ts`, `spec/spec.md` (§5.1, §8.4), `spec/source.ebnf`, `spec/data/docs.json`, `docs/limitations.md`, `src/semantics.ts`, `src/evidence.ts`, `src/expr.ts`, `src/frame.ts`, `src/load.ts`, `src/bind.ts`, `src/sql.ts`, `src/causal.ts`, `src/mv.ts`, `src/model.ts`, `src/source.ts`, `src/local.ts`, `test/reference.ts`, `dogfood/queries.ts`, ClickHouse `26.8.51.4` and `26.11.6.4`

## Context

`chdf` lacked typed uncorrelated scalar subqueries, forcing patterns like filtering by a global maximum (`WHERE period = (SELECT max(period) FROM ...) AND account_no = {n:String}` in `#495`) to fall back to `join` workarounds or raw SQL fragments.

Empirical probes against ClickHouse `26.8.51.4` and `26.11.6.4` confirmed:

1. Scalar subqueries evaluate to `NULL` (`\N`, typed `Nullable(T)`) when they return zero rows and fail with `Code: 125` (`INCORRECT_RESULT_OF_SCALAR_SUBQUERY`) when they return more than one row—even if the outer relation has zero rows.
2. Empty scalar subqueries returning `LowCardinality(...)` fail with `Code: 125` (`cannot be Nullable`) unless unwrapped via `CAST(expr, 'Nullable(T)')` (or reduced through an aggregate like `maxOrNull` returning `Nullable(T)`).
3. Empty or multi-row scalar subqueries returning composite types (`Array`, `Map`, `Tuple`) fail on empty results or `Nullable(...)` coercion (`Code: 125` / `Code: 44`).
4. Comparing a MergeTree sorting-key column against an uncorrelated scalar subquery (`WHERE period = (SELECT max(period) FROM ...)`) performs primary-key granule pruning identically to a constant comparison.

## Decisions

1. **Contract & Grammar (`spec/contracts.ts`, `spec/spec.md`, `spec/source.ebnf`, `spec/data/docs.json`):**
   - Add `{ readonly kind: "subquery"; readonly plan: PlanNode }` to `ExprNode` and `subquery(frame): Expr<SingleColType<S>, true>` constrained via `SingleColFrame<S>` (returning nullable scalar output, bringing implemented contract members to `400`).
   - Add `"subquery(", ws, plan, ws, ")"` to `spec/source.ebnf` and round-trip `subquery(...)` in `toSource()` / `parseSource()`.
   - Document multi-column key equality filtering (`semiJoin(other, { on: ["year", "quarter"] })`) alongside single-column scalar `subquery()` in `spec/data/docs.json`, `spec/spec.md`, and `docs/limitations.md`.
2. **Static Cardinality & Type Safety (`src/evidence.ts`, `src/expr.ts`, `src/bind.ts`, `src/frame.ts`, `src/load.ts`):**
   - Extend `unique()` on `limit` when `n <= 1` (`{ keys: [], verdict: "proved" }`) and export `atMostOneRow(proof, facts)` covering ungrouped `agg()`, `limit(0|1)`, and proved unique keys pinned by constant `eq` filters.
   - Require single-column frames (`E-TYPE`), compile-time `atMostOneRow` proof (`E-LAW`), and scalar return types—refusing non-scalar `Array`, `Map`, `Tuple`, `JSON`, and `opaque` subquery outputs with `E-CAPABILITY` (`notYet(...)`) and rejecting `subquery()` inside `synthesizeMv()` (`E-CAPABILITY`).
   - Keep `subquery.plan` strictly isolated from outer column resolution, lambda variables, join sides, window scans, AST rewrites, and `rankIn()`, while merging its data sources, parameter bindings, dictionaries, and causal checks into enclosing frames (`checkCausal` checks `wholeSample` leaks).
   - Treat uncorrelated `subquery()` nodes as constant with respect to outer MergeTree key pruning (`prunesKey()` in `src/bind.ts`), keeping `A-KEY-FILTER` silent when filtering a sorting-key column against `subquery(...)`.
3. **SQL Emission, Local Execution, and Reference Oracle (`src/sql.ts`, `src/local.ts`, `test/reference.ts`):**
   - Compile `subquery` via `Printer` sub-stages emitted as `(<SELECT ...>)` with `rt: nullable(col.rt, true)`. When a non-aggregate scalar column of kind `string`, `date`, `time`, `int`, or `float` could be `LowCardinality`, wrap in `CAST(expr, 'Nullable(T)')` to avoid ClickHouse `Code: 125` on zero-row results.
   - Implement matching uncorrelated evaluation in `toLocal()` (tracking `#atMostOneRow` on `LocalFrameImpl`, rejecting mixed `Frame`/`LocalFrame`, caching scalar evaluation per `_run()`) and `test/reference.ts` (`0` rows -> `null`, `1` row -> scalar value, `>1` rows -> `E-LAW` / `Failure(125)`).

## Consequences

- `frame.filter((r) => [r.period.eq(subquery(frame.agg((x) => ({ m: x.period.max() })))), r.account_no.eq(param("n"))])` compiles cleanly to `SELECT ... FROM ... WHERE (period = (SELECT maxOrNull(period) FROM ...)) AND (account_no = {n:String})` with MergeTree primary-key pruning intact, no `A-KEY-FILTER` false positive, and full `toLocal()`, `toSource()`/`parseSource()`, `seal()`, `loadPlan({ mode: "safe" })`, and reference-oracle parity.
- Non-scalar composite/opaque `subquery()` outputs remain explicitly documented under `docs/limitations.md` until ClickHouse empty-subquery composite nullability is supported.
