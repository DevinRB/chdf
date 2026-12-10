# Decision 0138: `@chdf/chdf/packs/analytics` — Product, Web & Event Analytics Pack

**Status:** Accepted  
**Date:** 2026-12-10  
**Package:** Wave C2 (#422)  
**Affects:** `src/packs/analytics.ts`, `package.json`, `tools/build.ts`, `src/guide.ts`, `src/ts-plugin.ts`, `spec/data/docs.json`, `README.md`, `demo/`

## Context

ClickHouse is widely deployed for product analytics, web/mobile telemetry, conversion funnels, cohort retention, sessionization, DAU/WAU/MAU stickiness, marketing attribution, and A/B experimentation. Wave B3 (decision 0136) delivered parametric `aggFn.<name>.with(...params)(...args)` (enabling native ClickHouse `windowFunnel`), and earlier waves established core `sqrt()`/`erfc()` math (decision 0127), causal `shift()`/`cum()`/`asofJoin` verification (`checkCausal()`), and role-aware `withRoles()`/`rollup()` protection.

Shipping these workflows as an optional subpath export `@chdf/chdf/packs/analytics` adds **0 B** to `core.gzip` while giving analysts composable, typed, ClickHouse-verified building blocks that never silently average conversion rates, p-values, or unique-user counts on downstream roll-ups.

## Decision

Add a new optional subpath export `@chdf/chdf/packs/analytics` (`src/packs/analytics.ts` -> `dist/packs/analytics.js` + auto-emitted JSDoc `dist/packs/analytics.d.ts` via `emitPackDeclarations()`) exporting both the frozen `analytics` namespace and individual named functions:

1. **`eventRoles(opts?) -> ScopedRoles<never>`** — Semantic role preset for event tables setting `eventTime` (default `"timestamp"`), `entityKeys` (default `["user_id"]`), optional `tieBreakSeq` / `uniqueOrder`, `dimensions` (`event`, `channel`, `variant`, `dimensions`), and `measures` (additive `measure`/`measures` with optional currency/unit, plus `nonAdditive`). Composes directly with `frame.withRoles(analytics.eventRoles(...))` and `createModel(..., { roles: analytics.eventRoles(...) })`.
2. **`funnel(opts) -> FrameFn`** — Multi-step conversion funnel built on ClickHouse's native parametric `windowFunnel(window[, mode])(ts, step1, step2, ...)`.
   - Supports 2–32 steps specified as event-name strings, custom predicates `(r) => BoolValue`, or `{ name, match }`, plus `window: FixedDurationInput`, optional `by`, and ClickHouse modes (`"default"`, `"strict_deduplication"`, `"strict_order"`, `"strict_increase"`).
   - Normalizes `DateTime64` (via millisecond `dt.diff` cast to `UInt64`, preserving sub-second precision for `strict_increase`) and `Date` (via day `dt.diff * 86400` cast to `UInt64`) because ClickHouse's `windowFunnel` accepts only unsigned integers, `Date`, or `DateTime`. Null-guards every step predicate with `.fillNull(false)`.
   - Marks its internal `windowFunnel` `aggCall` node in `allowedCalls` (matching `src/packs/qf.ts`) so `tableRef()` frames compile offline while catalog frames still validate `windowFunnel` against `catalog.functions.aggregate` and `loadPlan(..., { mode: "safe" })` still requires `allowFunctions: ["windowFunnel"]` (L11).
   - Outputs `<step>_users` (`additive`), `<step>_rate` (`ratio` over `<step1>_users`), `<step>_conv` (`ratio` over `<prev>_users`), and `<step>_dropoff` (`nonAdditive`), all zero-guarded.
3. **`retention(opts) -> FrameFn`** — N-period (`1..60`) cohort retention matrix (`cohort`, `cohort_size`, `p0..pN`, `r0..rN`) in 100% pure core IR (zero `aggFn.*`).
   - Computes each entity's first qualifying `startEvent` bucket (`every`, default `"1d"`), left-joins deduplicated `returnEvent` activity buckets so entities that never return remain in `cohort_size` and produce `0` (never `NULL`), counts each entity at most once per offset via `nunique().where(...)`, and tags `r0..rN` as `ratio` measures (`pK / cohort_size`).
4. **`sessionize(opts?) -> FrameFn`** — 100% causal inactivity-gap sessionization (`checkCausal().ok === true`, zero opaque nodes) using pure `shift(1)` + `cum()` window functions.
   - Starts a new session when `prev_ts IS NULL` or `(ts - prev_ts) > gap` (default `"30m"`), emits 1-based causal `session_num` and deterministic `session_id`, and optionally aggregates (`summarize: true`) into per-session `session_start`, `session_end`, `duration_s` (`nonAdditive`), and `event_count` (`additive`).
5. **`dauMau(opts?) -> FrameFn`** — Daily, trailing 7-day (`wau`), and trailing 30-day (`mau`) active user counts plus stickiness ratios (`dau_wau_ratio`, `dau_mau_ratio`) in 100% pure core IR.
   - Deduplicates to unique `(by..., day, entity)` rows first, joins active days to trailing `[day - 29d, day]` activity, and computes exact (`uniqExact`) or approximate (`approx: true` -> `uniq`) distinct counts in one aggregation pass. Tags `dau`, `wau`, `mau`, `dau_wau_ratio`, and `dau_mau_ratio` as `nonAdditive`.
6. **`attribution(touches, conversions, opts?) -> Frame`** — Two-frame causal marketing attribution (`requireFrame(..., { serverOnly: true })` on both inputs) supporting:
   - `"last_touch"` (default): causal backward `asofJoin` (`direction: "backward"`, `tolerance: window`, `checkCausal().ok === true`) matching each conversion to its most recent prior touch with zero post-conversion leakage.
   - `"first_touch"`: causal filter `touch_time <= conv_time` and `conv_time - touch_time <= window`, picking the earliest qualifying touch per conversion via `first({ orderBy: [asc(touchTime), asc(channel)] })`.
   - `"time_decay"`: exponential weights `exp(-ln(2) * (conv_time - touch_time) / halfLife)` normalized per conversion via `.sum().over({ by: conversionKey })` so credits sum to 100% of every attributed conversion and value.
   - Outputs `[...by, channel, attributed_conversions, attributed_value, conversion_share]` with `conversion_share` tagged `nonAdditive`.
7. **`abTest(opts?) -> FrameFn`** — Two-sample proportion (`converted`) and continuous Welch (`metric`) A/B test statistics built purely on core `sqrt()` and `erfc()` (zero `fn.*` escape hatches).
   - Broadcasts control-arm statistics per `by` stratum via single-pass `max().over(...)`, computes `lift`, `relative_lift`, `se`, `z_score`, two-sided `p_value = erfc(|z| / sqrt(2))`, `(1 - alpha)` confidence bounds `[ci_low, ci_high]` using Acklam's inverse normal quantile, and `significant`.
   - Tags `rate` as `ratio` (conversion mode) and all statistical outputs (`control_rate`/`control_mean`, `lift`, `relative_lift`, `se`, `z_score`, `p_value`, `ci_low`, `ci_high`, `mean`, `variance`) as `nonAdditive`.

## Validation & Integration

- Every export uses `takes(name, "<arity> <keys...>", fn)` with exact 1:1 allowlists matching its TypeScript `Options` interface, and validates frames/columns via `requireFrame()` and `requireCol()` (zero raw `TypeError`s).
- `src/guide.ts` indexes `analytics.*` from concise `spec/data/docs.json` entries while keeping `guide.gzip` strictly below the `35,000 B` ceiling.
- `src/ts-plugin.ts` adds `analytics.` dotted hover lookup and `AnalyticsNamespace` recognition.
- `tools/build.ts` builds `dist/packs/analytics.js`, auto-emits `dist/packs/analytics.d.ts`, and verifies 14/14 subpath exports in `verifyDist()`.
- `demo/` exposes `analytics` in the Monaco editor, browser sandbox, snippet palette, and two Playground recipes (`analytics-funnel-conversion` and `analytics-ab-test`).

## Consequences

- `core.gzip` remains unchanged (0 B added).
- `package.json` gains `./packs/analytics` (14 subpath exports total), verified by `tools/build.ts --verify`, `test/pack.test.ts`, and `test/guide.test.ts`.
- All 7 exports are verified end-to-end against embedded ClickHouse (`chdb`) under both default and JIT (`min_count_to_compile_expression = 0`) settings in `test/analytics.test.ts`.
