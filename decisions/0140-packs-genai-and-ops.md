# Decision 0140: `@chdf/chdf/packs/genai`, `@chdf/chdf/packs/ops`, and `chdf top` / `chdf audit` CLI

**Status:** Accepted  
**Date:** 2026-12-10  
**Package:** Wave C4 (#424)  
**Affects:** `src/packs/genai.ts`, `src/packs/ops.ts`, `src/cli.ts`, `package.json`, `tools/build.ts`, `src/guide.ts`, `spec/data/pack-docs.json`, `src/ts-plugin.ts`, `README.md`, `demo/`

## Context

Two high-frequency ClickHouse production workloads benefit directly from typed, composable, role-guarded analytics packs without adding any bytes to core `@chdf/chdf` or standalone `@chdf/chdf/guide`:

1. **LLM / GenAI observability (`@chdf/chdf/packs/genai`)**: Teams store OpenTelemetry GenAI semantic-convention spans (`gen_ai.*` inside `otel_traces.SpanAttributes` `Map(String, String)` or flattened LLM telemetry tables) in ClickHouse and repeatedly hand-write fragile map extractions, zero-division-prone cache-hit and TPS formulas, non-causal pricing joins, and unsafe averages of eval scores.
2. **ClickHouse operational diagnostics (`@chdf/chdf/packs/ops` + `chdf top` / `chdf audit`)**: Operators inspect `system.query_log`, `system.parts`, `system.columns`, `system.mutations`, and `system.merges` to diagnose hot queries (including chdf queries tagged via `log_comment = 'chdf:<planHash>'`), full table scans, MergeTree part explosions, poor column compression, and stuck mutations.

## Decision

Add two optional subpath exports (`@chdf/chdf/packs/genai` and `@chdf/chdf/packs/ops`) — bringing the package to 17 verified subpath exports with **0 B added to `core.gzip`** and all 14 new doc entries hosted in `spec/data/pack-docs.json` (`@chdf/chdf/guide/packs`) — plus `chdf top` and `chdf audit` CLI commands sharing `dist/packs/ops.js` chunks cleanly.

### Part 1: `@chdf/chdf/packs/genai` (`src/packs/genai.ts`)

Exports both the frozen `genai` namespace (`GenAiNamespace`) and individual named functions, compiling 100% to pure core chdf IR (zero `fn.*` escape hatches, round-tripping cleanly through `loadPlan(..., { mode: "safe" })`):

1. **`genaiRoles(opts?) -> ScopedRoles<never>`** — Semantic role preset for OTel GenAI / LLM span tables (`eventTime`, `entityKeys` for trace/span or custom entity, `dimensions` for `model`/`system`/`operation`/`promptVersion`, additive `measures` for token counts & `cost` with optional `currency`/`currencyColumn`, and `nonAdditive` guards for `ttft`/`tps`/`evalScore`).
2. **`withGenAiAttrs(opts?) -> FrameFn`** — Extracts standard OTel `gen_ai.*` keys (`gen_ai.request.model`, `gen_ai.system`, `gen_ai.operation.name`, `gen_ai.usage.input_tokens`, `gen_ai.usage.output_tokens`, `gen_ai.usage.cache_read_input_tokens`, `gen_ai.response.finish_reasons`, `gen_ai.server.time_to_first_token` scaled via `ttftUnit`, plus `custom` attribute specs) from a `Map(String, String)` column via core `.at(key)` with safe `NULL` and empty-string handling, or passes through untouched when the frame already carries flattened columns.
3. **`tokenUsage(opts?) -> FrameFn`** — Aggregates `calls`, `input_tokens`, `output_tokens`, `cached_tokens`, `total_tokens`, zero-guarded `cache_hit_rate` (`cached / input`, `ratio`), `avg_input_tokens` (`ratio`), `avg_output_tokens` (`ratio`), and `error_rate` (`nonAdditive`) grouped by `model` (plus optional `by` dimensions and `every` time bucket).
4. **`costAttribution(spans, pricing, opts?) -> Frame`** — Two-frame causal function (`requireFrame(..., { serverOnly: true })` on both frames) joining LLM spans to versioned model pricing (`model`, `effective_at`, `input_per_1m`, `output_per_1m`, optional `cache_read_per_1m`) via causal backward `asofJoin` (`checkCausal().ok === true`), computing `input_cost`, `output_cost`, `cache_cost`, `total_cost`, and `cache_savings` per span (or aggregated by `by` with `cost_per_call` when `summarize: true`), preserving `currency` / `currencyColumn` and `ratio`/`additive` roles.
5. **`latencyMetrics(opts?) -> FrameFn`** — Computes `calls`, `duration_p50_ms`, `duration_p95_ms`, `duration_p99_ms`, optional `ttft_p50_ms` / `ttft_p95_ms`, and zero-guarded decode throughput `tokens_per_sec` (`sum(output_tokens) / sum(decode_sec)` where `decode_sec = (duration_ms - ttft_ms) / 1000` when TTFT is valid, else `duration_ms / 1000`), tagging all latency and throughput metrics `nonAdditive`.
6. **`evalSummary(opts?) -> FrameFn`** — Aggregates LLM judge / quality scores into `eval_count`, `mean_score`, `pass_rate` (`score >= passThreshold`), `p10_score`, `p50_score`, `p90_score`, and `std_score`, tagging all 6 score/rate outputs as `nonAdditive` so downstream `rollup()` refuses unsafe re-averaging with `E-ROLE`.
7. **`agentTraceTree(opts?) -> FrameFn`** — Rolls up multi-step agent/tool spans per `TraceId` into `span_count`, `llm_calls`, `tool_calls`, `max_depth` (using `depth` column or uniquely keyed parent-chain hops `0..4+`), `root_operation`, `total_tokens`, `total_duration_ms`, `has_error`, `first_ts`, and `last_ts`.

### Part 2: `@chdf/chdf/packs/ops` (`src/packs/ops.ts`) & CLI (`src/cli.ts`)

Exports both the frozen `ops` namespace (`OpsNamespace`) and individual named functions in 100% pure core IR:

1. **`queryLogSummary(opts?) -> FrameFn`** — Groups `system.query_log` (default `type = 'QueryFinish'`, optional `window` via `ago()`, optional `chdfOnly: true` matching `log_comment` prefix `'chdf:'`, optional `includeErrors: true`) by `"hash"` (`normalized_query_hash`), `"chdf"` (extracted `chdf_plan_hash` via 1-based `str.slice(6, 32)` matching `src/transport.ts`'s `chdf:<planHash>` tag), `"user"`, or custom `by`, emitting `executions`, `total_duration_ms`, `p50_ms`, `p95_ms`, `p99_ms`, `total_read_rows`, `total_read_bytes`, `peak_memory_bytes`, `avg_read_rows`, `error_count`, and `error_rate`, sorted descending by cost.
2. **`slowQueries(opts?) -> FrameFn`** — Filters `system.query_log` for queries exceeding `thresholdMs` (default `1000`), `minReadRows`, or `minMemoryBytes`, projecting clean diagnostic columns sorted slowest-first.
3. **`fullScanQueries(opts?) -> FrameFn`** — Detects high-read / low-selectivity scans (`read_rows >= minReadRows` and `result_rows / read_rows <= maxSelectivity`), tagging zero-guarded `selectivity` and `scan_ratio` as `nonAdditive`, sorted by `read_rows` descending.
4. **`partHealth(opts?) -> FrameFn`** — Aggregates active `system.parts` (`active = 1`) by `(database, table)` into `active_parts`, `total_rows`, `bytes_on_disk`, `uncompressed_bytes`, zero-guarded `compression_ratio` (`nonAdditive`), `compact_parts`, `wide_parts`, `avg_rows_per_part` (`ratio`), and `part_explosion_warning` (`active_parts >= warnParts`, default `300`), sorted by `active_parts` descending.
5. **`columnCompression(opts?) -> FrameFn`** — Aggregates `system.columns` or `system.parts_columns` by `(database, table, name, type)`, emitting `data_compressed_bytes`, `data_uncompressed_bytes`, zero-guarded `compression_ratio` (`nonAdditive`), and `pct_of_table_bytes` via `.over({ by: ["database", "table"] })` (`nonAdditive`), sorted by `data_compressed_bytes` descending.
6. **`stuckMutations(opts?) -> FrameFn`** — Filters incomplete `system.mutations` (`is_done = 0`), computing `age_seconds` via pure `now().dt.diff(create_time, "s")` (`nonAdditive`), sorted by `parts_to_do` descending.
7. **`activeMerges(opts?) -> FrameFn`** — Projects active `system.merges` (`database`, `table`, `elapsed`, `progress`, `num_parts`, `total_size_bytes_compressed`, `memory_usage`, `is_mutation`) sorted by `elapsed` descending.
8. **CLI subcommands (`src/cli.ts`)**:
   - `chdf top (--url <url> | --local) [--window 1h] [--limit 20] [--by hash|chdf|user] [--chdf-only] [--table <db.table>] [--json]`
   - `chdf audit (--url <url> | --local) [--database <db>] [--warn-parts 300] [--limit 20] [--json]`
   - `tools/build.ts` externalizes `./packs/ops.ts` -> `./packs/ops.js` inside `dist/cli.js` so the CLI reuses the built ops pack chunk with zero duplication and zero core bloat.

## Validation & Consequences

- Every export uses `takes(name, "<arity> <keys...>", fn)` with exact 1:1 option-key allowlists matching its TypeScript `Options` interface and validates frames/columns via `requireFrame()` / `requireCol()` / `requirePrefix()` (zero raw `TypeError`s).
- `tools/build.ts` builds `dist/packs/genai.js` and `dist/packs/ops.js`, auto-emits JSDoc `.d.ts` files via `emitPackDeclarations()`, and verifies 17/17 subpath exports in `verifyDist()`.
- All 14 new pack exports are indexed in `spec/data/pack-docs.json` (`@chdf/chdf/guide/packs`), recognized for dotted hover in `src/ts-plugin.ts`, and pre-wired in the interactive Playground (`demo/`) with two new recipes.
- Every export is verified end-to-end against embedded ClickHouse (`chdb`) under both default and JIT (`min_count_to_compile_expression = 0`) settings in `test/genai.test.ts` and `test/ops.test.ts`, and `chdf top` / `chdf audit` are verified in `test/cli-preview.test.ts`.
