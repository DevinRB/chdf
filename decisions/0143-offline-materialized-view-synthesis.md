# 0143: Offline AggregatingMergeTree & Materialized View Synthesis (`synthesizeMv` & `--target mv`, Wave D2)

- **Date:** 2026-12-11
- **Status:** Adopted
- **Issues:** #445
- **Evidence:** `test/mv.test.ts` (live embedded ClickHouse `chdb` multi-batch bit-for-bit parity tests against raw `Frame.sql()` across all 28 supported reduction lowerings including `count`, `count().where(...)`, `sum`, `sumOrNull`, `sum({ minCount })`, `min`, `max`, `mean` (int/float/decimal), `nunique` (exact/approx), `wavg` (float/int/decimal), `quantile`, `median`, `var`/`std` (`ddof` 0 & 1), `cov`/`corr`, `resample({ fill: "none" })`, `createModel().summarize()` ratio-safe derived measures, inline composite measures, keyless `agg()` (`ORDER BY tuple()`) over both empty and populated tables, nullable group keys (`SETTINGS allow_nullable_key = 1`), `dropNull: true`, post-agg HAVING + `limit`, `backfillSql`, hostile L8 identifiers, `tableSpec` `CatalogSnapshot` loading, unsupported-shape / parameter / window / raw SQL / invalid-option refusals, `seal({ target: "mv" })` + `chdf seal --target mv --mv-db ... --strip-governance --sign-key-env ...` CLI E2E verified on `chdb`, and bundle isolation verifying +0 B in `core.gzip` and `sealed.gzip` and zero `node:*` in `dist/seal.js`); `spec/contracts.test-d.ts`; `tools/build.ts --verify`; `npm run gates`.

## Context

Production ClickHouse workloads routinely pre-aggregate high-volume tables into `AggregatingMergeTree` rollup tables fed by `MATERIALIZED VIEW`s. Writing `AggregatingMergeTree` DDL and matching `...State` / `...Merge` queries by hand is error-prone:

1. **Exact ClickHouse `AggregateFunction(...)` types:** Mismatches between `...State(...)` expressions and target column `AggregateFunction(...)` declarations (such as `LowCardinality` stripping, `Nullable` wrapping from conditional `.where(...)`, `Decimal` widening, or `avgWeighted` / `quantileExactInclusive` parameter typing) fail at `INSERT` or `CREATE` time.
2. **Semantic parity (L9, S4, S5, S12, S13):** Naive `minMerge` / `avgMerge` / `sumMerge` return `0` or `NaN` over empty groups, whereas `chdf` guarantees `sum = 0` and all other reductions `NULL` over empty groups (S4), `ddof` sample-size guards (S12), exact decimal arithmetic (S13), and canonical float grouping (S5). Ratio measures (`revenue / qty`) must store numerator and denominator states separately and divide post-merge.
3. **Read-only runtime & bundle isolation:** `chdf` never executes DDL at runtime (`SECURITY.md`, L10), and adding offline MV synthesis must add **+0 B** to both core `@chdf/chdf` (`core.gzip`) and compiler-free `@chdf/chdf/sealed` (`sealed.gzip`).

## Decisions

1. **`synthesizeMv(frame, options?)` in `src/mv.ts`, exported exclusively from `@chdf/chdf/seal` (`spec/contracts.ts`, `spec/spec.md` §12.5):**
   - Implement MV synthesis in `src/mv.ts`, imported only by `src/seal.ts` (never by `src/index.ts` or `src/sealed.ts`), keeping `core.gzip` and `sealed.gzip` strictly unchanged (+0 B) and `@chdf/chdf/seal` 100% zero-`node:*` and L10-pure.
   - Accept single-table non-`final()` `scan` -> optional static row transforms (`filter`, `assign`, `select`, `drop`, `rename`) -> single `aggregate` (`groupBy().agg()`, keyless `agg()`, or `resample({ fill: "none" }).agg()`) -> optional post-agg derived transforms (`assign`, `select`, `drop`, `rename`, `filter`, `sortBy`, `limit`), including `createModel().summarize()` ratio-safe derived measures and inline composite measures.
   - Refuse unsupported plan shapes (`join`, `asofJoin`, `union`, `explode`, `final()`, `distinct`, `limitBy`, `latestBy`, nested `aggregate`, non-aggregated frames, `resample` with `fill !== "none"`), window/shift expressions, order-dependent reductions (`first`/`last`/`ewm`), raw SQL / opaque calls, relative time (`ago`/`now`/`last`), and bound or unbound `param(...)` with `ChdfError("E-CAPABILITY")`.
   - Emit L8-quoted `CREATE TABLE IF NOT EXISTS ... ENGINE = AggregatingMergeTree() ...` (`ORDER BY tuple()` for keyless aggregations; automatic `SETTINGS allow_nullable_key = 1` when any `ORDER BY` key is `Nullable`), `CREATE MATERIALIZED VIEW IF NOT EXISTS ... TO ... AS SELECT ...State(...)`, `backfillSql` (emitted commented inside `ddl`), L9-normalized `rollupReadSql`, `columns` metadata, and a valid `CatalogSnapshot` `TableInfo` descriptor (`tableSpec`).
   - Support L8-quoted `onCluster`, validated `orderBy` subsets/permutations, and validated `partitionBy` (group key column name or allow-listed pure time-partitioning function over a group key).

2. **`seal({ target: "mv", mvDatabase? })` & `chdf seal --target mv [--mv-db <db>]` (`src/seal.ts`, `src/cli.ts`, `spec/contracts.ts`):**
   - Extend `SealTarget` with `"mv"`, add optional `mvDatabase?: string` on `SealOptions`, and add optional `artifacts?: Readonly<Record<string, string>>` on `SealOutput`.
   - When `target === "mv"`, synthesize an MV for each exported query and emit `artifacts["mv.sql"]` (also `serverArtifact`), `artifacts["mv-reads.sql"]`, and `artifacts["mv-catalog.json"]` (a valid `CatalogSnapshot` loadable by `catalog()`), while populating `manifest.json` (`sealVersion: "1.0"`, `target: "direct"`) with each entry's content-addressed SHA-256 `rollupReadSql` so frozen v1.0 `verifyManifest()`, `signManifest()`, `createSealedClient()`, `--strip-governance`, `--require-causal`, `--no-assumptions`, `--fail-on-advisory`, and `--sign-key-env` work seamlessly with zero edits to `src/sealed.ts`.

## Consequences

- Teams can take an existing `chdf` aggregation or `createModel().summarize()` query and emit administrator-reviewed ClickHouse `AggregatingMergeTree` + `MATERIALIZED VIEW` DDL with verified multi-batch bit-for-bit parity.
- `@chdf/chdf` (`core.gzip`) and `@chdf/chdf/sealed` (`sealed.gzip`) incur **+0 B**, `@chdf/chdf/seal` remains 100% zero-`node:*` and L10-pure across browsers and edge runtimes, and runtime DDL execution remains forbidden (`SECURITY.md`).
- Closes #445.
