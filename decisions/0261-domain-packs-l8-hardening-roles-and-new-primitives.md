# 0261: Domain Pack L8 Hardening, Semantic Bug Fixes, Roles, New Primitives, and CI/CD Hardening

Date: 2027-01-01
Status: Accepted
Issue: #791

## Context

A comprehensive audit across all domain packs (`ts`, `otel`, `ops`, `analytics`, `macro`, `futures`, `qf`) surfaced:
1. An L8 security defect in `ops.sealedQueryStats()`, which interpolated `queryId` and `hash` through a manual `escapeOpsSqlString()` helper instead of binding typed parameters.
2. Eleven silent wrong-answer semantic defects across `otel`, `ops`, `ts`, `analytics`, `futures`, and `qf`, plus missing static output schemas on `ops.{replicaHealth, diskCacheHealth, dictionaryHealth}`, zero `withRoles()` annotations in `src/packs/ts.ts`, and inconsistent `tieBreakSeq` propagation across packs.
3. High-leverage missing primitives: log returns (`ts.returns({ kind: "log" })`), causal EWMA (`ts.ewma()`), multi-window multi-burn-rate SRE alerting (`otel.burnRateAlert()`), live `system.processes` monitoring (`ops.liveQueries()`), and `system.errors` monitoring (`ops.queryErrors()`).
4. Two systemic CI/CD & dev-loop gaps observed during Wave G3 shipping:
   - `laws` ran the full 1,300+ test suite for 3.5–5 minutes before rejecting an unknown `[engine]` evidence tag on a test name (a check that belongs statically in `tools/xref.ts` in <5s).
   - `nightly.yml` ran all 12 settings profiles sequentially per server (~22–27 min wall time), even though the 12 profiles are completely independent once ClickHouse is up.

## Decision

1. **L8 Parameterization in `ops.sealedQueryStats()` & Pack-Wide Ban.**
   - Remove `escapeOpsSqlString()` and validate `queryId`/`hash` with `illFormed()` alongside the existing control-character check.
   - Bind filters as typed parameters across `Connection`/`LocalConnection` (`rawSql(tpl, values)` → `{_0:String}`) and `ChdbSessionLike` (`queryBindAsync`/`queryBind` with `{chdf_query_id:String}`/`{chdf_hash:String}`). Reject raw sessions lacking bind methods with `E-CAPABILITY` whenever a string filter is supplied.
   - Add a static test verifying zero manual SQL string escaping helpers exist anywhere under `src/packs/**/*.ts`.

2. **Systemic Ordering, Roles, Static Schemas, and Bug Fixes.**
   - Add a compact, `/* @__PURE__ */` `resolveOrderSpec()` helper in `src/packs/_shared.ts` (keeping `packs.qf.single.gzip <= 40,000 B`) to unify `tieBreakSeq` propagation across `otel`, `analytics`, `macro`, `futures`, and `qf`. Keep `src/packs/ts.ts` self-contained (since `src/index.ts` folds it without importing `src/packs/_shared.ts`).
   - Fix all 11 semantic bugs documented in `#791` (`otel.histogramQuantiles`, `otel.counterRate`, `otel.traceSummary`, `otel.{rootSpans,errorSpans,slowSpans}`, `ops.{dictionaryHealth,diskCacheHealth,replicaHealth}`, `analytics.{cohortLtv,userPaths}`, `futures.cheapestToDeliver`, `ts.{returns,lagFeatures,rollingStats,zscore,vwap,ohlcv}`, and `qf.solveRoot` + `pack-docs.json` callback order).
   - Upgrade `ops.{replicaHealth, diskCacheHealth, dictionaryHealth}` to exact static schemas and attach complete `withRoles` metadata across all `ts.*` helpers and domain packs.
   - Add a pack-wide test enforcing non-null boolean flags and role metadata.

3. **New Primitives (Spec Contract & Pack Additions).**
   - Extend `ReturnsOptions` / `ReturnsSchema` in `spec/contracts.ts` with `kind: "log"` (`when(cur > 0 && prev > 0, (cur / prev).ln(), NULL)`).
   - Add `ts.ewma(frame, options)` to `spec/contracts.ts` (`EwmaOptions`, `EwmaSchema`, `ts.ewma`), expanding to core `.ewm({ halflife }).cum(...)` with either `halflife` or `rows` shorthand (surface count `758 -> 759`).
   - Add `otel.burnRateAlert()`, `ops.liveQueries()` (common `26.8`/`26.12` `system.processes` columns only), and `ops.queryErrors()` (common `26.8`/`26.12` `system.errors` columns only) with matching `spec/data/pack-docs.json` entries.

4. **Systemic CI/CD Hardening.**
   - Validate all `test("...")` law/rule labels and `[evidence]` tags statically in `tools/xref.ts` (and fix dormant `[engine]` in `test/lineage.test.ts:291`).
   - Shard `nightly.yml` `jobs.server` 3-way across `shard: [0, 1, 2]` while keeping the exact `PROFILES=(...)` list verbatim for `test/conformance.test.ts`, cutting conformance matrix wall time from ~22–27 min to ~8–10 min.

## Consequences

- Zero manual SQL string escaping remains anywhere in `src/packs/`.
- Invalid test evidence tags fail `xref` in seconds rather than after a full Node 22/24 test run.
- Sharded `nightly.yml` uses 6 concurrent runners (4 profiles each) instead of 2 runners (12 profiles each), keeping `mirror.gcr.io` pulls at 6 and merging artifacts cleanly via `pattern: cell-*`.
- Hard ceilings remain unchanged (`core.gzip.max` `544,000 B`, `guide.gzip.max` `64,000 B`, `packs.qf.single.gzip.max` `40,000 B`).
