# 0114: `@chdf/chdf/packs/otel`, M5 polish (`#151`, `#161`, `#347`), and Milestone M5 closure (`#49`)

2026-12-06 · accepted · closes #49, #151, #161, #347

## Context

`spec/spec.md` §3.2 and §5.6 specify `@chdf/chdf/packs/otel` as the final M5 demand-driven pack alongside `toLocal` (decision 0097), persistent OPFS caching (PR #348), and `@chdf/chdf/packs/qf` (decision 0113, PR #349). With all four M5 capabilities built and verified across embedded ClickHouse and live ClickHouse `26.8` / `26.11` servers, and all `48 / 48` rows of `LAWS.md` passing at their required evidence levels, Milestone M5 is ready to close.

## Decisions

1. **Standalone subpath export (`@chdf/chdf/packs/otel`):** Exported via `package.json` `"./packs/otel"` (`dist/packs/otel.js` and `dist/packs/otel.d.ts`), built in `tools/build.ts` alongside the core entry points with **0 B overhead** in `@chdf/chdf` and `@chdf/chdf/sealed`.
2. **100% pure core IR expansion (zero `fn.*` escape hatches):** Every helper in `@chdf/chdf/packs/otel` expands strictly to core `Frame`, `Expr`, `Agg`, `Roles`, and `dt.floor` primitives — zero prototype patching, zero custom IR nodes, and every generated plan passes `loadPlan(..., { mode: "safe" })` with zero `allowFunctions`.
3. **Pack API surface (ClickHouse standard `otel_traces` & `otel_logs` schemas, with full column overrides):**
   - **Roles & duration normalization:** `traceRoles`, `logRoles`, `withDurationMs`.
   - **Span filters:** `rootSpans`, `errorSpans`, `slowSpans` (global `limit` and deterministic per-service top-K via `rowNumber`).
   - **RED metrics:** `redMetrics` (time-bucketed `requests`, `rps`, `errors`, `error_rate`, `avg_ms`, `p50_ms`, `p95_ms`, `p99_ms`).
   - **SLO & Apdex:** `apdex` (`Agg<TFloat, true>`), `sloSummary` (`total`, `good`, `bad`, `sli`, `burn_rate`, `error_budget_remaining`).
   - **Trace & call graph:** `traceSummary`, `serviceDependencies` (parent-child self-join over `TraceId` + `ParentSpanId == SpanId`, excluding self-calls by default).
   - **Log analytics & trace-log correlation:** `logSummary`, `correlateLogs` (pre-aggregated per `TraceId` or `(TraceId, SpanId)` and left-joined with `0` defaults to prevent span row duplication).
4. **Integrated polish & conformance fixes:**
   - **#347 (Nightly conformance matrix):** ClickHouse `26.8.56+` and `26.11.11+` fixed raw `ORDER BY false` so it no longer raises `Code: 36: Positional argument`. Updated the raw-SQL hazard probe in `test/engine.test.ts` to assert `ORDER BY 0` (the live positional-argument hazard across all versions) while keeping every `chdf` lowering assertion untouched.
   - **#161 (Multi-part sort-order preservation):** Pinned a multi-part `MergeTree` fixture (4 parts, 4,000 rows sorted by a hash key distinct from storage order) under `max_threads = 1` and `max_threads = 8` in `test/engine.test.ts` verifying that outer stages re-emitting `ORDER BY` (decision 0091) preserve §5.2 order across stage boundaries; documented the pinned fixture in `spec/spec.md` §10.
   - **#151 (`E-TYPE` / `E-COMBO` suggestions):** Added tailored `suggestion` text on non-value `E-TYPE` errors (`atMost`, `given`, `slice`, `dt.hour`/`minute`/`second` on `Date`, `Enum` ordering) and the `arr.map`/`arr.filter` over-rows `E-COMBO` error, without modifying §13 `errors.json`.
5. **Milestone M5 closure (`LAWS.md`):** Updated `Last milestone closed: M5.` in `LAWS.md`.

## Consequences

- `package.json`, `tools/build.ts`, `spec/spec.md` (§3.2, §10), `LAWS.md`, `src/packs/otel.ts`, `src/takes.ts`, `src/expr.ts`, `test/otel.test.ts`, `test/engine.test.ts`, `test/guide.test.ts`, and `test/pack.test.ts` are updated in the same PR.
- Core `@chdf/chdf` and `@chdf/chdf/sealed` bundle sizes remain unchanged (`0 B` added by `@chdf/chdf/packs/otel`).
- `#49`, `#151`, `#161`, and `#347` close on merge; `#264` (`E4-cloud`) remains open and additive per decision 0075.
