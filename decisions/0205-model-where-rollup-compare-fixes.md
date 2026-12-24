# Decision 0205: Aliased `by` Records in `RollupSpec` and `Float64` `compare` `_pct` Semantics

- **Date:** 2026-12-24
- **Status:** Accepted
- **Related:** Issue #617, decision 0131, decision 0137, decision 0192
- **Authority:** `spec/contracts.ts`, `spec/spec.md` (§4.3, §8.1)

## Context

Issue #617 identified three semantic model bugs in `src/model.ts`:

1. `isWhereExprObj()` classified any plain object containing `"and"`, `"or"`, or `"not"` as a `WhereExpr` combinator without checking column/dimension existence or combinator shape, causing `summarize({ where: { or: "hello" } })` to crash with an unhandled `TypeError` and preventing filter maps on tables with columns or derived dimensions literally named `and`, `or`, or `not`.
2. `rollup()` only checked string `by` items and explicitly skipped `WhereExpr` predicates in `wherePinsEt()`, rejecting valid single-instant snapshot rollups pinned by structured `WhereExpr` clauses (`{ col: "ts", op: "eq", value: ... }` or `{ and: [...] }`) or grouped via aliased `by` keys (`by: [{ report_date: f.c.ts }]` or derived dimension aliases). Meanwhile `RollupSpec.by` omitted `Readonly<Record<string, RowValue>>` even though `SummarizeSpec.by`, `RollupSchema`'s `SumByKey`, and `fromRequestImpl` already supported aliased record entries.
3. Period-over-period `compare` computed `<m>_pct` via direct `delta.div(safePrev)`, which emitted `Decimal(38, s)` for `Decimal` measures and truncated small percentage changes (e.g., `+0.4%` (`0.004`) to `0.00` on `Decimal(18, 2)`). In addition, `compare.suffix` values colliding with `<m>_delta`, `<m>_pct`, or existing output columns were not rejected with `E-DUPCOL`.

## Decision

1. **Allow aliased `Readonly<Record<string, RowValue>>` entries in `RollupSpec.by`, thread `SumByRec<Spec["by"]>` into `RollupKnownCols`, and distribute `SumDimCol` over union `ByRec` (`spec/contracts.ts`):**
   - Aligns `RollupSpec.by` with `SummarizeSpec.by` so aliased group keys (such as `by: [{ report_date: f.c.ts }, { currency: f.c.ccy }]`) type-check cleanly and preserve their output dtypes in both `RollupSchema` and `SummarizedSchema`.
2. **Compute `compare` `<m>_pct` in `Float64` (`src/model.ts`, `spec/contracts.ts`):**
   - Cast `Decimal` `delta` and zero-guarded `safePrev` to `Float64` when computing `<m>_pct` in both `summarizeImpl` and `validateRequestCore`, returning `Nullable(Float64)` (`NULL` on missing or zero prior period, exact IEEE-754 ratio otherwise) while keeping `<m>_delta` in exact `Decimal`.
   - Keep `CompareSpec.suffix` scoped to prior-period measure columns (`<m><suffix>`, default `"_prev"`, per decision 0137), while `<m>_delta` and `<m>_pct` remain fixed suffixes; reject collisions (including `suffix: "_delta"`, `suffix: "_pct"`, or colliding measures/group keys) with `E-DUPCOL`.
3. **Column-aware `WhereExpr` disambiguation, structured validation, and `rollup()` single-instant pinning (`src/model.ts`, `src/bind.ts`):**
   - Check column/dimension existence and combinator shape in `isWhereExprObj()` and validate `WhereExpr` structure in `buildWhereExpr()` so tables with columns/dimensions named `and`/`or`/`not`/`col`/`op` filter cleanly and malformed combinators throw structured `ChdfError` (`E-IR`) instead of raw `TypeError`.
   - Extend `rollupImpl` `wherePinsEt()` to recognize `WhereExpr` equality / single-element `in` / nested `and` pins (including derived-dimension aliases) while still refusing `or`, `not`, multi-value `in`, and optional parameters, preserve single-element `IN` nodes during `bind()` pass-1 replay so `roles.ts` `collectPinned` agrees between builder and compiler, and extract underlying direct columns from aliased `by` records and derived dimensions for snapshot `entityKey`, `eventTime`, and companion guards.

## Evidence

Verified in `test/model.test.ts` (unit tests + live ClickHouse 26.8 and 26.12 execution under default settings and `min_count_to_compile_expression=0`), `spec/contracts.test-d.ts`, `node tools/build.ts --verify`, and gates (`spec lock`, `size`, `type cost`, `xref`, `contracts (current)`, `rejections`, `typecheck`).

## Consequences

- Zero new IR node kinds; `planHash()` on non-Decimal `compare` queries is unchanged.
- `Decimal` `compare` `_pct` columns return `Nullable(Float64)` instead of truncating to the source decimal scale.
- Existing `compare.suffix` naming (`<m><suffix>`, `<m>_delta`, `<m>_pct`) remains 100% backward compatible.
