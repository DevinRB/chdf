# Decision 0216: Semantic Model JSON Schema Fidelity (`JsonSchemaObject`), `having` Grouping Columns, Self-Referential Namespaces, Native `icontains`/`ilike`, and Filter-Map S3 Hints

- **Date:** 2026-12-24
- **Status:** Accepted
- **Related:** Issue #625, decision 0121, decision 0137, decision 0176, decision 0192, decision 0205
- **Authority:** `spec/contracts.ts`, `spec/spec.md` (§4.3, §4.6), `LAWS.md` (L2, L5, L8, L9, L10, L11, S3)

## Context

Issue #625 identified four semantic model and LLM schema-generation gaps across `src/jsonschema.ts`, `src/model.ts`, `src/frame.ts`, and `src/local.ts`:

1. **`toJsonSchema()` accuracy and `validateRequest` `having`:**
   - Relation traversal was hard-capped at 1 hop even when `policy.maxHops` allowed deeper multi-hop chains (and checked only leaf `rel.name` rather than cumulative `allowRelations` paths).
   - `WhereExpr` and `HavingExpr` boolean filter trees stopped at depth 1 instead of using recursive `$defs` / `definitions` + `$ref`.
   - `rollup` emitted declared model `measures` rather than `columnMeta` columns carrying a `"measure"` role, and `orderBy` / `having` / `row` omitted standard `compare`-generated `<m>_prev`, `<m>_delta`, and `<m>_pct` columns.
   - Multi-table models pooled all tables' columns and measures into flat shared enums, allowing an LLM tool caller to pair table B's measures or columns with table A.
   - `recordedAt` emitted only `format: "date-time"` even though `validateRequest()` / `parseInstantNs()` accept both ISO calendar dates (`YYYY-MM-DD`) and ISO `date-time` timestamps.
   - `validateRequestCore()` rejected `by` and `every` grouping columns in `having` even when permitted by `RequestPolicy` and accepted by `summarize()` / ClickHouse.
   - `JsonSchemaObject` in `spec/contracts.ts` lacked standard JSON Schema keywords (`$defs`, `definitions`, `$ref`, `const`, `oneOf`, `allOf`, `if`, `then`, `else`) needed to type recursive filter definitions and per-table scoping cleanly.
2. **Self-referential relations in `buildModelNamespace`:** Initializing the BFS `seen` set with `startKey` skipped self-referential relations (e.g., `employees.manager -> employees`) on hop 0, causing `r["manager.name"]` to evaluate to `undefined` in derived dimension, measure, and `SemanticTable.select()` callbacks.
3. **`lowerUTF8` lowering in `buildWhereClause`:** `WhereOp` `"icontains"` and `"ilike"` lowered via `col.str.lower().str.contains(...)` / `.like(...)`, defeating ClickHouse token/bloom skip indexes and lowercasing parameterized bind values instead of using native `col.str.icontains()` (`positionCaseInsensitiveUTF8`) and `col.str.ilike()` (`ilike`).
4. **Generic S3 error on `filter({ col: null })`:** Passing `null` in `Frame.filter({ col: null })`, `LocalFrame.filter({ col: null })`, or `summarize`/`rollup` `where`/`having` filter maps fell through to `col.eq(null)` with no filter-map-specific guidance on how to express `isNull()`.

## Decision

1. **Extend `JsonSchemaObject` (`spec/contracts.ts`) and upgrade `buildSemanticModelJsonSchema()` (`src/jsonschema.ts`):**
   - Add optional readonly keywords `$defs`, `definitions`, `$ref`, `const`, `oneOf`, `allOf`, `if`, `then`, and `else` to `JsonSchemaObject`.
   - Traverse relations via depth- and node-bounded BFS honoring `policy.maxHops` (default 4, hard cap 16, 256-node safety cap) and cumulative `policy.allowRelations` paths, safely handling self-referential and mutual relations.
   - Emit recursive `$defs` (draft 2020-12) or `definitions` (draft-07) with `$ref` for `WhereExpr` and `HavingExpr` so `and`/`or`/`not` trees nest to arbitrary depth.
   - Derive `rollup` column enums from `columnMeta` `"measure"` roles (filtered by `policy.allowMeasures`), include `<m>_prev`, `<m>_delta`, and `<m>_pct` compare columns in `orderBy`, `having`, and `row` schemas, and include filter-permitted `by`/`every` grouping columns in `having`.
   - For multi-table models, preserve root `type: "object"` + `properties` (for OpenAI/Anthropic/MCP root-object compatibility) and add per-table `allOf` + `if` (`from: { const }`) / `then` branches so table-scoped columns, measures, rollup targets, `where`, `having`, `on`, and `orderBy` cannot cross table boundaries.
   - Accept both ISO `date-time` and ISO calendar `date` (`format: "date"`, `pattern: "^\\d{4}-\\d{2}-\\d{2}$"`) for `recordedAt` scalar values and per-relation map entries.
2. **Allow policy-permitted `by`/`every` grouping columns in `AnalyticalRequest.having` (`src/model.ts`):**
   - `validateRequestCore()` resolves `having` columns against selected measures, `compare` outputs, and active `by` / `every` grouping columns (`groupColRts`, using the exact bucketed temporal `RType` for `every`).
   - Grouping columns referenced in `having` strictly enforce `policy.allowDimensions` and `policy.allowFilterDimensions` (`E-IR` when forbidden), preserving the L11 policy isolation established in #437 while matching ClickHouse and `summarize()` semantics for legitimate `having` filters (e.g., `or` over a `by` dimension and a measure, or post-compare time bucket filtering).
3. **Support self-referential & mutual relations in `buildModelNamespace()` (`src/model.ts`):**
   - Replace the `startKey`-blocking `seen` set with depth- and node-bounded BFS (depth 4, 256-node cap) propagating left-join scalar nullability, so `r["manager.name"]` and multi-hop `r["manager.manager.name"]` resolve cleanly in dimensions, measures, and `SemanticTable.select()`.
4. **Use native `col.str.icontains()` / `col.str.ilike()` in `buildWhereClause()` (`src/model.ts`):**
   - Lower `"icontains"` to `col.str.icontains(clause.value)` (`positionCaseInsensitiveUTF8`) and `"ilike"` to `col.str.ilike(clause.value)` (`ilike`), preserving ClickHouse skip-index eligibility and exact parameter case under L8.
5. **Emit actionable S3 hints for filter-map `null` values (`src/frame.ts`, `src/local.ts`, `src/model.ts`):**
   - Preserve S3 strictly (`E-TYPE`, never rewriting `=` to `IS NULL` in TypeScript DSL filter maps).
   - Provide filter-map-specific suggestions pointing to `.filter((r) => r.<col>.isNull())` on `Frame.filter` / `LocalFrame.filter`, to `{ col, op: "isNull" }` or `(r) => r.<col>.isNull()` on `summarize`/`rollup` `where`/`having` maps, and to `{ col, op: "isNull" | "notNull" }` on `WhereClause` `eq`/`ne` with `null`.
   - Keep ADR 0192's JSON `AnalyticalRequest.where` `WhereEqualityMap` (`null -> { col, op: "isNull" }`) unchanged.

## Evidence

Verified by unit tests (`test/io.test.ts`, `test/model.test.ts`, `test/builders.test.ts`, `test/local.test.ts`), live ClickHouse 26.8 and 26.12 execution (both default settings and `min_count_to_compile_expression=0`), `node tools/build.ts --verify`, and gates (`spec lock`, `size`, `type cost`, `xref`, `contracts (current)`, `rejections`, `typecheck`).

## Consequences

- LLM tool schemas generated by `toJsonSchema(model)` / `model.toJsonSchema()` accurately reflect multi-hop relations, arbitrary boolean filter nesting, per-table scoping, rollup measure columns, compare outputs, and ISO date/date-time `recordedAt` cutoffs in both draft 2020-12 and draft-07.
- Self-referential hierarchies work seamlessly in derived dimensions, cross-relation measures, and `SemanticTable.select()`.
- `WhereOp` `icontains` / `ilike` queries emit index-friendly `positionCaseInsensitiveUTF8` / `ilike` SQL instead of wrapping columns in `lowerUTF8`.
- `filter({ col: null })` and `summarize({ where: { col: null } })` fail fast under S3 with directly copyable fix suggestions.
