# 0098: CORE 0015 measure roles, `chdf pull --overlay`, `NoInfer` overlays, `transform_null_in` lowering, and `A-LC-REDUNDANT-KEY`

2026-12-02 · accepted · issues #312, #145, #136 · CORE 0015

## Context

Five contract and compiler gaps surfaced around declarative semantic models, CORE 0015 role contracts, ClickHouse `IN` null semantics, and `LowCardinality` key pruning:

1. **Type inference leakage on `createModel` / `semanticOverlay` (#312):** TypeScript inferred the catalog type parameter `C` simultaneously from `source` and `overlay`. Passing callback-free `AggRecord` / `ExprRecord` entries or unannotated record literals in `overlay` could widen or degrade `C`, losing exact table/column autocomplete on the returned `SemanticModel`.
2. **CORE 0015 measure role metadata & companion guards (§8, §8.1):** CORE models distinguish genuinely non-additive measures (medians, quantiles, credit spreads, yields) and qualified measures carrying companion columns (`currencyColumn`, `unitColumn`, `qualifiedBy`, `unitMultiplier`, `currency`). Previously, `Measure` had no `nonAdditive` variant or companion/scale metadata, and aggregating or rolling up a measure never enforced companion-column grouping or single-value pinning.
3. **CLI catalog enrichment (`chdf pull --overlay`, §4.6):** `snapshotOf()` already accepted `annotations` and `semantics`, but `chdf pull` had no flag to ingest a standalone overlay document (`core-chdf-overlay/v1` envelope or plain `{ annotations, semantics }` JSON) when building `catalog.json` and `catalog.d.ts`.
4. **S27 `isIn` on `Nullable` under `transform_null_in = 1` (#145):** With ClickHouse `transform_null_in = 1`, `NULL IN (non-empty)` evaluates to `false` rather than `NULL` (`isIn(...).not()` evaluates to `true`), diverging from S27 three-valued `or` of `eq`.
5. **`LowCardinality` primary/sorting-key redundant comparisons (#136):** ClickHouse's `optimize_redundant_comparisons` rewrites `eq` + another comparison (`<=`, `<`, `>=`, `>`, `!=`, `=`) on the same `LowCardinality` primary/sorting-key column into a `CAST`-wrapped comparison that bypasses index pruning.

## Decisions

### 1. TS 5.0-compatible `NoInfer<T>` on `createModel` and `semanticOverlay` (#312)
Define `type NoInfer<T> = [T][T extends any ? 0 : never];` in `spec/contracts.ts` and `src/model.ts` (avoiding TS 5.4's built-in `NoInfer` so the TS 5.0 floor compiler passes `contracts (floor)`), and wrap `overlay` as `ModelOverlay<NoInfer<C>>` / `ModelOverlay<NoInfer<CatalogOfFrames<M>>>`.

### 2. CORE 0015 `Measure` extensions and `E-ROLE` guards (§8, §8.1)
- Add `{ readonly kind: "nonAdditive"; readonly reason?: string; readonly unit?: string; readonly currency?: string; readonly currencyColumn?: string; readonly unitColumn?: string; readonly qualifiedBy?: readonly string[]; readonly unitMultiplier?: number }` to the `Measure` union.
- Extend `additive`, `ratio`, and `snapshot` with optional `currencyColumn`, `unitColumn`, `qualifiedBy`, and `unitMultiplier`, plus `currency?: string` on `snapshot`.
- Enforce in `src/roles.ts` and `src/model.ts`:
  - `nonAdditive` rejects `sum`, `mean`, `ewm`, and `wavg` with `E-ROLE` (including in `rollup()`, while permitting `min`, `max`, `first`, `last`, `count`, `nunique`).
  - `additive()` requires matching `unit`, `currency`, `unitMultiplier` (default `1`), `currencyColumn`, `unitColumn`, and sorted `qualifiedBy`.
  - Companion/qualifier columns (`currencyColumn`, `unitColumn`, `qualifiedBy`) travel through `beside()`, `moved()`, `carriedMeasure()`, and `join`/`project`/`rename`/`drop`; aggregating or rolling up a measure with any value-aggregating kernel (`!== "count" && !== "nunique"`) requires each companion column to be either a `groupBy`/`by`/`over({ by })` key or pinned via an upstream `filter` equality to a literal or required parameter (`fixed`), else throws `E-ROLE`.

### 3. `chdf pull --overlay <path>` (§4.6)
Add `--overlay <overlay.json>` to `chdf pull` (`src/cli.ts`, `parseOverlay()` in `src/pull.ts`). Validate both `core-chdf-overlay/v1` envelopes (`schema_version === "core-chdf-overlay/v1"`) and plain `{ annotations?, semantics? }` JSON against `readOverlays` and the `TableSemanticsOverlay` schema (rejecting `raw` SQL nodes), and pass them to `snapshotOf()`.

### 4. `Nullable` `isIn` lowering under `transform_null_in` (#145, S27, §10)
Lower `Nullable` `isIn` expressions in `src/sql.ts` as `((x IN (...)) OR (isNull(x) AND NULL))` (and `(((x IN l) OR (isNull(x) AND NULL)) AND materialize(notEmpty(l)))` for bound or empty lists), using `let1` when the argument expression is non-simple (L13).

### 5. `A-LC-REDUNDANT-KEY` advisory (#136, §13, §17)
Add `"A-LC-REDUNDANT-KEY"` to `AdvisoryCode`, `spec/spec.md` §13 / §17, and `spec/data/errors.json` (`36` codes total: `22` `E-*`, `14` `A-*`). `advisePlan()` tracks per-stage `AND` filter conjunctions via `stepOrigins` (respecting omitted and unbound flagged optional parameters) and raises `A-LC-REDUNDANT-KEY` once per stage when `eq` combines with another binary comparison (`eq`, `ne`, `lt`, `lte`, `gt`, `gte`) on the same `LowCardinality` primary/sorting-key column.

## Consequences

- `spec/contracts.ts`, `spec/spec.md`, `spec/data/errors.json`, and `spec/data/fixes.json` remain consistent under `spec lock`, `data`, `xref`, and `contracts (floor)` / `contracts (current)`.
- Existing `§8.1` reduction table in `spec/spec.md` and `E-ROLE`'s canonical fix string remain unchanged.
