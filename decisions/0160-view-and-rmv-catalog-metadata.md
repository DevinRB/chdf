# 0160: View and Refreshable Materialized View Catalog Metadata

- **Date:** 2026-12-16
- **Status:** Adopted
- **Issues:** Closes `#514`
- **Revisits:** Decision `0033` (`decisions/0033-ddl-and-type-parsing.md`) and Decision `0139` (`decisions/0139-compiler-idioms-zstd-and-guide-packs.md`)
- **Evidence:** `spec/contracts.ts`, `spec/spec.md` (§4.1, §4.4), `src/viewmeta.ts`, `src/pull.ts`, `src/connect.ts`, `src/catalog.ts`, `src/info.ts`, `src/cli.ts`, `test/pull.test.ts`, `test/info.test.ts`, `test/catalog.test.ts`, `test/engine.test.ts`, `test/local.test.ts`, live ClickHouse `26.8.51.4` and `26.11.6.4`

## Context

`system.tables` exposes views (`View`, `ParameterizedView`), incremental materialized views (`MaterializedView`), Refreshable Materialized Views (`MaterializedView` with `REFRESH EVERY|AFTER ...`), `LiveView`, and `WindowView` alongside storage tables (`MergeTree`, etc.). Previously, `chdf pull` and live introspection recorded only the raw `engine` string, hiding:
- whether a relation is view-backed vs materialized storage,
- RMV refresh cadence (`EVERY`/`AFTER`), `RANDOMIZE FOR`, `DEPENDS ON`, `APPEND`, `TO [db.]target`, and upstream `FROM`/`JOIN` sources, and
- which RMV populates a storage target table (`rmvSourceView`).

Meanwhile, ClickHouse returns `create_table_query` inside the existing `STATEMENTS.tables` metadata query without needing additional `system.*` grants (or returns `""` when column-restricted grants withhold DDL on newer servers). Additionally, O-5 exact `Decimal(P, S)` `quantile()` and `median()` support implemented in decision `0139` required direct regression coverage across `Decimal(18, 2)` and `Decimal(18, 8)` (`where`, `distinct`, `over`, empty/all-NULL groups, `toLocal()`).

## Decisions

1. **Backward-compatible contract extensions (`spec/contracts.ts`):**
   - Add `ViewKind = "view" | "materialized" | "refreshable" | "live" | "window"`, `RefreshMeta`, `ViewMeta`, `RmvSourceInfo`, and `FrameSourceInfo`.
   - Extend `TableInfo` with optional `isView`, `viewKind`, `viewMeta`, and `rmvSourceView`; extend `TableSummary` (`CatalogInfo.tables`) with optional `isView`, `viewKind`, and `rmvSourceView`; extend `FrameInfo` with optional `sources`.
   - Regular storage tables without RMV links omit all four `TableInfo` fields so existing snapshots (`dogfood/catalog.json`, `fixtures/discovery.snapshot.json`) remain unchanged byte-for-byte.

2. **Pure DDL parser and cross-linking (`src/viewmeta.ts`, `src/pull.ts`, `src/connect.ts`):**
   - Parse `create_table_query` purely and synchronously (L10) using the token lexer and explicit work stacks (L13), with zero extra ClickHouse system-table queries.
   - Canonicalize multi-unit intervals (e.g. `REFRESH AFTER 90 SECONDS` / `1 MINUTE 30 SECOND` -> `"1 MINUTE 30 SECOND"`), parse `OFFSET`, `RANDOMIZE FOR`, `DEPENDS ON`, `SETTINGS`, `APPEND`, `TO [db.]target` (ignoring `TO INNER` and post-`ENGINE` `TTL ... TO` storage destinations), and `FROM`/`JOIN` sources inside subqueries and `UNION` branches while excluding query-head `WITH` CTE names, `ARRAY JOIN` columns, and `EXTRACT(... FROM ...)`/`TRIM(... FROM ...)`/`SUBSTRING(... FROM ...)` expressions, and resolving unqualified table names against the view's own `database`.
   - Respect withheld DDLs (§4.2): when `create_table_query` is empty (`""`) on a view engine, emit `isView: true` and `viewKind` derived from `engine` while omitting `viewMeta`.
   - Pre-scan all raw table definitions in deterministic `(database, table)` order before skipping rows with empty `system.columns`, so even a columnless RMV cross-links `rmvSourceView` onto its matching target storage table.
   - Surface view kind, cadence, target, sources, dependencies, and `Populated by RMV` JSDoc annotations in `typesOf()`.

3. **Validation and inspection (`src/catalog.ts`, `src/info.ts`, `src/cli.ts`):**
   - Validate all optional view/RMV fields in `catalog()` with closed shapes and cross-field rules (`viewKind`/`viewMeta` require `isView: true`; `viewMeta.refresh` requires `viewKind: "refreshable"`), rejecting malformed metadata with `E-IR`.
   - Walk frame `PlanNode` trees iteratively (L13) in `frameInfo()` to populate `FrameInfo.sources` whenever catalog metadata is attached, and append concise `sources:` / `views & rmvs:` text sections in `frame.info()`, `chdf.info()`, and CLI formatters only when views or RMV target tables are involved.

4. **Harden `O-5` `Decimal(P, S)` `quantile()` / `median()` coverage (`test/engine.test.ts`, `test/local.test.ts`):**
   - Pin `Decimal(18, 2)` and `Decimal(18, 8)` exact `median()`, `quantile(0.25/0.95)`, `.where()`, `.distinct()`, `.over()`, and empty/all-NULL groups against embedded `chdb`, ClickHouse `26.8` and `26.11`, and `toLocal()`.

## Consequences

- `chdf pull`, live `connect()`, `frame.info()`, and `chdf.info()` expose stacked `View` vs RMV-backed storage lineage with zero additional grants and full compatibility with pre-existing snapshots.
- Withheld definitions never leak hidden column or query metadata while still classifying views accurately.
