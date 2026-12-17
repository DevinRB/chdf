# Decision 0172: `toLocal()` Parity Closure (`ewm`, Computed `select`/`groupBy`, `resample`, `join` `where`, `relativeTime`) and Pack Local Execution

- **Date:** 2026-12-17
- **Status:** Accepted
- **Related:** Issue #532, Decisions 0097, 0118, 0122, 0129, 0133, 0139, 0151, 0158, 0159, 0168
- **Authority:** `spec/spec.md` (§5.7, §13), `spec/contracts.ts`, `LAWS.md` (L8, L10, L11)

## Context

`toLocal(table)` (`src/local.ts`) already covered the majority of core `Frame` verbs, scalar built-ins, joins, windows, and ASOF joins, yet several missing capabilities forced high-value analytical pipelines and nearly every domain pack (`macro`, `qf`, `futures`, `analytics`, `genai`, `ops`) to stay `{ serverOnly: true }` and reject `LocalFrame` inputs with `E-UNSUPPORTED-LOCAL`:

1. **Missing `toLocal()` verbs, kernels, and options:**
   - `"ewm"` was excluded from `ALLOWED_KERNELS` (blocking S18 exponentially weighted moving averages across `agg`, `groupBy`, `over`, `cum`, `roll`).
   - `LocalFrame.select()` only accepted column names rather than computed callback projections or rename/alias records, and `LocalFrame.groupBy()` lacked computed key callbacks/records and `{ dropNull: true }`.
   - `LocalFrame` omitted `resample(every, options).agg(...)` (S16 bucketing, `tz`, `label`, and `"none" | "locf" | "zero" | "linear"` + `stalenessCap` fills), `nanToNull()` (S3), `distinctValues()`, `valueCounts()`, `last()`, `{ where }` on `join()`/`leftJoin()`, `relativeTime` (`ago()` / `NOW` / `relativeDate`) evaluation, and compile-time `& CheckJoinBrands<...>` on `LocalFrame.asofJoin`.
2. **Unnecessary `{ serverOnly: true }` across packs:** Once those `toLocal()` gaps close, domain pack pipelines in `macro`, `qf`, `futures`, `analytics` (except `analytics.funnel`, which lowers to ClickHouse `windowFunnel`), `genai`, and `ops` execute natively on `LocalFrame`, provided pack helpers guard role metadata with `safeRoles()` / `withOptionalRoles()` instead of calling `.roles()` / `.withRoles()` unconditionally.

## Decision

1. **Extend `LocalFrame` and `toLocal()` contracts and runtime parity (`spec/contracts.ts`, `src/local.ts`, `spec/spec.md`):**
   - **S18 `ewm()`:** Add `"ewm"` to `ALLOWED_KERNELS` and implement exact fixed-time and `{ rows }` halflife recursion matching `src/sql.ts` and `test/reference.ts` in `agg()`, `groupBy().agg()`, `over()`, `cum()`, and `roll()`.
   - **Computed `select()` and `groupBy()`:** Support callback projections `select(r => ({ ... }))` and alias/spec records `select({ alias: "col" | expr })`, plus computed `groupBy(r => ({ ... }))` / `groupBy({ ... })` and `{ dropNull: true }`.
   - **Missing verbs and join predicates:** Add `resample(every, options).agg(...)` (implementing S16 calendar/sub-day bucketing, `tz`, `label: "left" | "right"`, and `"none" | "locf" | "zero" | "linear"` with optional `stalenessCap`), `nanToNull()`, `distinctValues()`, `valueCounts()`, `last()`, and `{ where }` on `join()` / `leftJoin()`.
   - **L10-pure `relativeTime` evaluation via explicit `{ now }`:** Support `ago()`, `NOW`, and `relativeDate()` in filter predicates, `assign`/`select`, `last()`, and `asofJoin({ recordedAt: { cutoff } })` strictly via explicit deterministic ISO UTC `now?: string` (`LocalFrameOptions` on `toLocal(table, options?)`, `last(back, options?)`, and terminal `head`/`show`/`describe`/`collect` options). `toLocal()` never calls `Date.now()` or reads the system clock (preserving L10 synchronous purity); evaluating any `relativeTime` node without an explicit `now` fails loudly with `E-PARAM`, and invalid `now` strings fail with `E-TYPE`.
   - **Brand check on `LocalFrame.asofJoin`:** Enforce `& CheckJoinBrands<S, S2, On>` on `LocalFrame.asofJoin` in `spec/contracts.ts` matching `Frame.asofJoin`.

2. **Enable `LocalFrame` execution across domain packs (`src/packs/`):**
   - Remove `{ serverOnly: true }` and replace unconditional `.roles()` / `.withRoles()` calls (and server-only join cardinality hints like `expect: "m:m"`) with `safeRoles()` / `withOptionalRoles()` across `macro` (`vintageAsOf`, `convertCurrency`), `qf` (`executionVsMid`, `volTargetWeights`, `portfolioReturns`, `stressGrid`), `futures` (`continuousReturns`, `cheapestToDeliver`), `analytics` (`retention`, `sessionize`, `dauMau`, `attribution`, `abTest`), `genai` (`tokenUsage`, `costAttribution`, `latencyMetrics`, `evalSummary`, `agentTraceTree`), and `ops` (all 7 functions).
   - Keep `analytics.funnel` marked `{ serverOnly: true }` (`E-UNSUPPORTED-LOCAL`), because ClickHouse `windowFunnel` has no local runtime counterpart.

## Consequences

- Pipelines built over in-memory tables (`toLocal(tbl)` or `toLocal(tbl, { now })`) gain parity across S3 `nanToNull`, S16 `resample`, S18 `ewm`, computed `select`/`groupBy`, `distinctValues`/`valueCounts`, filtered joins, `last`, and almost all domain packs without sacrificing L10 purity or ClickHouse parity.
- `analytics.funnel`, `expect(law.causal())`, `final`, and custom server `fn`/`aggFn`/`dictGet` remain `E-UNSUPPORTED-LOCAL`.
