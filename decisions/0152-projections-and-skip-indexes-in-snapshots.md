# 0152: Projections and Data-Skipping Indexes in Catalog Snapshots

- **Date:** 2026-12-15
- **Status:** Adopted
- **Issues:** Closes `#497`
- **Revisits:** Decision `0028` point 11 (`decisions/0028-offline-catalog.md`)
- **Evidence:** `spec/contracts.ts`, `spec/spec.md` (§4.1), `docs/limitations.md`, `src/pull.ts`, `src/catalog.ts`, `src/bind.ts`, `test/pull.test.ts`, `test/bind.test.ts`, live ClickHouse `26.8.51.4` and `26.11.6.4`, `npm run gates`

## Context

`spec/spec.md` §4.1 previously stated that skipping indices and projections were loaded on demand by the advisor, while decision `0028` point 11 explicitly left them out of `chdf pull` snapshots and `src/pull.ts` stepped over `INDEX` and `PROJECTION` clauses in `system.tables.create_table_query`. Meanwhile, `advise()` (`src/bind.ts`) checked filters against `TableInfo.sortingKey` only, causing offline `advise()` / `chdf check` to emit `A-KEY-FILTER` (and `A-WIDE-STRING`) on scans served by a MergeTree projection or data-skipping index.

## Decisions

1. **Extend `TableInfo` with optional DDL index metadata (`spec/contracts.ts`):**
   - Add `ProjectionInfo` (`{ name, orderBy, groupBy? }`) and `SkipIndexInfo` (`{ name, expression, type, granularity? }`), and optional `projections?: readonly ProjectionInfo[]` and `skipIndexes?: readonly SkipIndexInfo[]` on `TableInfo`.
   - Validate both optional arrays in `catalog()` (`src/catalog.ts`, enforcing positive integer `granularity` when present and rejecting unknown/malformed fields with `E-IR`).

2. **Extract `PROJECTION` and `INDEX` clauses from `create_table_query` (`src/pull.ts`):**
   - Extend `declarationOf()` to parse `PROJECTION <name> ([WITH ...] SELECT ... [WHERE ...] [GROUP BY ...] [ORDER BY ...])` (handling both parenthesized `ORDER BY (a, b)` and bare `ORDER BY a, b`, as well as aggregate projections without `ORDER BY`) and `INDEX <name> <expr> TYPE <type[(args)]> [GRANULARITY <n>]` without adding any extra system-table queries (`system.data_skipping_indices` and `system.projections` are not queried).
   - Apply `hiddenChecker()` so any projection or skip index referencing a column outside the pulling identity's readable `system.columns` set is omitted (L14, §4.2 column-grant isolation).
   - Omit `projections` and `skipIndexes` from `TableInfo` when empty so existing snapshots without them remain byte-identical, and surface them in `chdf pull --types` JSDoc (`tableJsDoc()`).

3. **Respect projections and skip indexes in offline `advise()` (`src/bind.ts`):**
   - When `leadCol` of `sortingKey` is not pruned, suppress `A-KEY-FILTER` if:
     - a non-aggregate projection (`!p.groupBy?.length`) has a leading `orderBy[0]` column (`keyColOf(p.orderBy[0], known)`) pruned by `filters` via `prunesKey(atom, projLead)`, or
     - a skip index's indexed column (`keyColOf(idx.expression, known)`) is matched by an eligible filter atom (equality, `isIn`, or range/prefix for `minmax`/`set`; equality or `isIn` for `bloom_filter`; `str.contains`, `str.startsWith`, `str.endsWith`, `str.like`, `eq`, or `isIn` for `ngrambf_v1`/`tokenbf_v1`).
   - Treat non-aggregate projection-covered scans as key-pruned for `A-WIDE-STRING` suppression (while keeping `A-WIDE-STRING` active for skip-index-only scans over wide `String` columns).

4. **Reconcile specification and limitations (`spec/spec.md` §4.1, `docs/limitations.md`):**
   - Update §4.1 to document DDL extraction of projections and skipping indices and note that offline advisory checks inspect DDL metadata only, while server-side runtime selection depends on ClickHouse version and settings (`explain({ indexes: true })`).

## Consequences

- Offline snapshots pulled from MergeTree tables with `PROJECTION` or `INDEX` declarations accurately suppress false-positive `A-KEY-FILTER` (and projection-covered `A-WIDE-STRING`) advisories in `advise()` / `chdf check`.
- Existing snapshots without projections or skip indexes (`dogfood/catalog.json`, `fixtures/discovery.snapshot.json`) are unchanged byte-for-byte, and `src/pull.ts` remains outside core `@chdf/chdf`.
