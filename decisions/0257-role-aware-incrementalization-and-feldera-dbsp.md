# 0257: Role-Aware Incrementalization Planner & Feldera/DBSP ANSI/Calcite SQL Emitter

2027-01-01 · accepted · issue #778

**Context.** ClickHouse incremental materialized views (`AggregatingMergeTree`, ADR 0143) excel for single-source stateless filters, projections, and mergeable aggregate states, while ClickHouse refreshable materialized views (`REFRESH EVERY/AFTER`, ADR 0238) cover bounded scheduled recomputation. However, stateful streaming plans — joins, semi-/anti-joins, `ASOF` joins, windows, shifts, `latestBy`, `dedup`, `qualify`, `distinct`, `union`, `ROLLUP`/`CUBE`, and nested aggregations — cannot run as ClickHouse incremental MVs and benefit from incremental delta maintenance engines such as Feldera/DBSP. All additions must keep `core.gzip` at **+0 B**, add **0 new package subpaths**, carry **zero runtime dependencies**, avoid `node:*` imports, and remain 100% L10-pure.

**Decision.**

1. **Internal module `src/incremental.ts`, re-exported from `@chdf/chdf/seal` (`src/seal.ts`):**
   - Zero changes to `src/index.ts`, `src/sealed.ts`, `spec/contracts.ts`, `spec/spec.md`, `LAWS.md`, or `package.json` `exports`.
   - **`planIncrementalization(frame, options?): IncrementalizationPlan`** (sync, L10-pure, deeply frozen output):
     - Walks the IR iteratively (L13) to detect stateful and ClickHouse-incremental-blocking features (`join`, `semiJoin`, `antiJoin`, `asofJoin`, `window`, `shift`, `latestBy`, `dedup`, `qualify`, `distinct`, `resample`, `union`, `sort`, `limit`, `limitBy`, `explode`, `unpivot`, `subquery`, `inSubquery`, `rollup`, `cube`, `nestedAggregate`).
     - Infers `inferredLateness` deterministically with precedence: explicit `options.lateness` override → `roles.lateness` (with `roles.eventTime`) → conservative `300s` (`INTERVAL '5' MINUTE`) default for `eventTime` / `recordedAt` / `knownAt` roles → `0s` (`INTERVAL '0' SECOND`) when no clock role exists.
     - Routes deterministically to `"clickhouse-incremental-mv"` (reusing `synthesizeMv(..., { mode: "incremental" })`), `"feldera-dbsp"` (reusing `emitFelderaSql(...)`), or `"clickhouse-refreshable-mv"` (reusing `synthesizeMv(..., { mode: "refreshable" })` with default `every: "5 MINUTE"`). Supports explicit `options.prefer` (`"auto" | "clickhouse-incremental" | "clickhouse-refreshable" | "feldera-dbsp"`) with structured `reasons` and `blockers` on fallback.
     - Post-aggregation `sort`/`limit` and `resample({ fill: "none" })` are still recorded in `detectedFeatures` while remaining eligible for `"clickhouse-incremental-mv"` (matching `synthesizeMv` semantics).
   - **`emitFelderaSql(frame, options?): FelderaSqlProgram`** (sync, L10-pure, deeply frozen output):
     - Returns structured `{ dialect: "feldera-calcite-ansi", planHash, viewName, tables, viewDdl, statements, sql, inferredLateness, warnings }` matching `synthesizeMv`'s structured DDL result ergonomics.
     - Emits L8 ANSI/Calcite double-quoted identifiers (`"` escaped as `""`) and single-quoted string literals (`'` escaped as `''`). Never interpolates raw user strings or unquoted identifiers.
     - Emits `CREATE TABLE "..." (...) [WITH ('connectors' = '...')]` DDL attaching `LATENESS INTERVAL ...` to matching temporal columns, with connector plain objects wrapped as JSON arrays per Feldera's connector property schema.
     - Emits `CREATE MATERIALIZED VIEW "..." [WITH ('materialized' = 'true')] AS ...` covering `scan`, `filter` (including `qualify()` lowered portably to derived window columns + outer `WHERE`), `project`, `drop`, `rename`, `aggregate` (including `FILTER (WHERE ...)`, `resample` with `fill: "none"`, `ROLLUP`, `CUBE`), `distinct`, `sort`, `limit`, `limitBy` / `dedup` (`ROW_NUMBER()`), `latestBy` (`ROW_NUMBER()` inverting both `dir` and `nulls`), `join` (`inner`/`left`/`full`/`cross`, plus `semi`/`anti` via `EXISTS`/`NOT EXISTS`), `asofJoin` (`MATCH_CONDITION`), `union`, `window` (`over`/`cum`/`roll`), `shift` (`LAG`/`LEAD`), `subquery`, and `inSubquery`.
     - Refuses unsupported constructs loudly with `ChdfError("E-CAPABILITY", ...)`: `raw`, `rawQuery`, `dictGet`, `windowFunnel`, `call`/`aggCall`, unbound `param`, `relativeTime`, `sample`, non-`"none"` `resample` fill, `explode`, `unpivot`, unsupported aggregate kernels (`ewm`, `topK`, `quantile`, `quantiles`, `anyLast`), non-finite float literals, and ClickHouse-specific builtins without ANSI/Calcite translations.

2. **CLI subcommand `chdf incremental` (`src/cli.ts`):**
   - Loads exported `Frame`s via existing `loadQueryModule()`, accepts `<module> [export]` plus `--export`, `--format plan|feldera|json`, `--prefer`, `--lateness`, `--lateness-column`, `--view`, `--mv-db`, `--mv-table`, `--mv-view`, `--refresh`, `--snapshot`, `--out`, and `--json`.

3. **Docs, declarations, and edge verification:**
   - Added `planIncrementalization` and `emitFelderaSql` entries to `spec/data/docs.json` (required by `test/guide.test.ts` subpath coverage check).
   - Exported declarations in `tools/build.ts` (`dist/seal.d.ts`) and added assertions to the Node-global-stripped neutral edge smoke test.

**Consequences.**
- `core.gzip`: **+0 B** delta; zero new runtime dependencies; zero new package subpaths; zero `node:*` imports in `dist/seal.js`.
- Verified in Node, neutral edge runtime smoke test, `test/incremental.test.ts`, `test/mv.test.ts`, `test/guide.test.ts`, `test/cli.test.ts`, and `test/pack.test.ts`.
- Reopen if Feldera adds native `QUALIFY`, richer quantile/windowFunnel operators, or explicit `TIME ZONE` parameters on `FLOOR`/`DATE_BIN`, or if a live Feldera container conformance cell is added to CI.
