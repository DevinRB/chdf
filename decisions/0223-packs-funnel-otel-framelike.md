# Decision 0223: Domain Pack Correctness, Native `analytics.funnel()`, and Multi-Frame `LocalFrame` Typing

- **Date:** 2026-12-27
- **Status:** Accepted
- **Related:** Issue #669, decision 0113, decision 0114, decision 0124, decision 0125, decision 0132, decision 0138, decision 0140, decision 0190, decision 0193, decision 0214, decision 0217, decision 0220
- **Authority:** `spec/spec.md` (§5.6, §5.7, §15), `src/packs/_types.ts`, `src/packs/{analytics,otel,ts,macro,genai}.ts`, `src/packs/qf/{diff,helpers,microstructure,portfolio,tail,vol}.ts`, `LAWS.md` (L1, L8, L9, L10, L11, L12, S15)

## Context

The v0.4.0-beta.1 comprehensive audit (Wave 5-B, issue #669) identified eight correctness, typing, and option-validation defects across the official domain packs:

1. **H-35 (`analytics.funnel()`):** Still lowered via legacy `serverCall("windowFunnel", ...)` + `.as(t.UInt64)` and `requireFrame(..., { serverOnly: true })` even though core `windowFunnel(...)` (decision 0193) is a first-class reduction with full ClickHouse, `LocalFrame`, and Safe Mode (`L11`) support. This contradicted `funnel`'s `SameFrame<F, ...>` signature, rejected `LocalFrame` with `E-UNSUPPORTED-LOCAL`, required `allowFunctions: ["windowFunnel"]` in Safe Mode, and emitted an unnecessary `.as()` assumption into `ledger()`.
2. **H-36 (`otel.sloSummary()` & `otel.apdex()`):** `notErrorPred()` evaluated `col != code1 AND col != code2`, which yields SQL `NULL` under 3-valued logic when `StatusCode` is `NULL`. Both `sloSummary()` and `apdex()` therefore misclassified spans with `NULL` `StatusCode` as errors/frustrated, contradicting `otel.redMetrics()`, `otel.errorSpans()`, `otel.traceSummary()`, and `otel.serviceDependencies()`.
3. **H-37 (Multi-frame pack `LocalFrame` typing):** All 7 multi-frame pack transforms (`qf.executionVsMid`, `qf.stressGrid`, `macro.vintageAsOf`, `macro.convertCurrency`, `otel.correlateLogs`, `genai.costAttribution`, `analytics.attribution`) typed their inputs as `AnyFrame` and returned `Frame<...>` instead of using `FrameLike` + `SameFrame`, rejecting `LocalFrame` arguments at TypeScript compile time despite working at runtime.
4. **M-27 (`otel.redMetrics()` & `otel.logSummary()`):** Called `r[timeCol].dt.floor(every)` directly instead of routing through shared `floorExpr()`, throwing `E-TYPE` (`S15`) when `every: "1d"` (or wider) was requested over unzoned `DateTime64(9)` columns.
5. **M-28 (`ts.zscore()`):** Divided `(x - mean)` by bare `col.std().roll(...)`, emitting `NaN` (`0 / 0`) instead of `NULL` on constant windows where rolling `std === 0`.
6. **M-29 (`qf.diff()`):** Handled `log2` and `log10` only under `case "call"` and not under `case "builtin"`, throwing `E-TYPE` when differentiating core `r.x.log2()` or `r.x.log10()`.
7. **L-11 (`qf` rolling transforms):** Six rolling transforms (`qf.realizedVol`, `qf.parkinsonVol`, `qf.volTargetWeights`, `qf.rollingBeta`, `qf.rollingSharpe`, `qf.rollingSortino`) accepted `{ window, rows }` simultaneously and silently ignored `rows`.
8. **L-12 (`genai.latencyMetrics()` & `genai.evalSummary()`):** Silently ignored `opts.model` when `opts.by` was also provided (refining decision 0217).

## Decision

1. **Migrate `analytics.funnel()` to core `windowFunnel(...)` (H-35):**
   - Replace `serverCall("windowFunnel", ...)`, `allowedCalls.add(...)`, manual epoch conversion, `.as(t.UInt64)`, and `{ serverOnly: true }` in `src/packs/analytics.ts` with chdf's core `windowFunnel({ window, on, conditions, mode? })` reduction.
   - `analytics.funnel()` now runs identically on ClickHouse and `LocalFrame`, round-trips through `loadPlan(..., { mode: "safe" })` with zero `allowFunctions`, and emits zero `ledger()` assumptions.
   - Remove `analytics.funnel` from the server-only lists in `spec/spec.md` §5.7 and §15.

2. **Consistent 3-valued `NULL` `StatusCode` semantics and `floorExpr()` in `otel` (H-36, M-27):**
   - Define `notErrorPred()` as `errorStatusPred(r, statusCol, errorCodes).fillNull(false).not()`, making it the exact boolean complement of `errorStatusPred()` so `NULL` `StatusCode` spans are non-errors across `sloSummary()`, `apdex()`, `redMetrics()`, `errorSpans()`, `traceSummary()`, and `serviceDependencies()`.
   - Route `otel.redMetrics()` and `otel.logSummary()` time bucketing through `floorExpr()` (with `requireTz`, `requireTemporalCol`, and positive-duration / sub-day `Date` validation matching `genai.tokenUsage()`), applying the S15 UTC fallback for `every >= 1d` on unzoned `DateTime`/`DateTime64` columns.

3. **O(1) `FrameLike` + `MatchingFrame` + `SameFrame` typing for all 7 multi-frame pack transforms (H-37):**
   - Broaden `FrameLike` in `src/packs/_types.ts` to `{ readonly untyped: () => unknown; readonly info: () => unknown }` so `Frame<S>`, `LocalFrame<S>`, and `AnyFrame` all match in O(1), and add `MatchingFrame<F>` (`F extends { readonly sql: unknown } ? FrameLike & { readonly sql: unknown } : FrameLike & { readonly sql?: never }`).
   - Update all 7 multi-frame pack transforms (`qf.executionVsMid`, `qf.stressGrid`, `macro.vintageAsOf`, `macro.convertCurrency`, `otel.correlateLogs`, `genai.costAttribution`, `analytics.attribution`) to accept `FrameLike` + `MatchingFrame` pairs and preserve `Frame<Out>` vs `LocalFrame<Out>` via `SameFrame<L, Out>` (and `LocalFrame`-preserving curried overloads on `qf.stressGrid`, `macro.vintageAsOf`, and `genai.costAttribution`), rejecting mixed `Frame`/`LocalFrame` arguments at compile time.
   - Document this in `spec/spec.md` §5.6.

4. **Null-safe `ts.zscore()`, `qf.diff()` log built-ins, and eager option conflict guards (M-28, M-29, L-11, L-12):**
   - Wrap the rolling standard deviation denominator in `ts.zscore()` with `.nullIf(0)` so constant windows (`std === 0`) emit `NULL` (`Nullable(Float64)`, matching `ZScoreSchema`) instead of `NaN` with zero window duplication.
   - Add `log2` (`du / (u * ln(2))`) and `log10` (`du / (u * ln(10))`) symbolic differentiation rules under `case "builtin"` in `src/packs/qf/diff.ts`.
   - Reject simultaneous `{ window, rows }` eagerly with `E-TYPE` across all 6 rolling `qf` transforms (`realizedVol`, `parkinsonVol`, `volTargetWeights`, `rollingBeta`, `rollingSharpe`, `rollingSortino`).
   - Reject simultaneous `{ model, by }` eagerly with `E-TYPE` in `genai.latencyMetrics()` and `genai.evalSummary()` (refining decision 0217 so callers never have an explicit `model` option silently dropped).

## Evidence

- Unit, `LocalFrame` parity, Safe Mode (`L11`), `ledger()`, static type (`Frame` + `LocalFrame` + `@ts-expect-error` mixed-frame rejection), and option-conflict tests across `test/analytics.test.ts`, `test/otel.test.ts`, `test/qf.test.ts`, `test/macro.test.ts`, `test/genai.test.ts`, and `test/packs-ts.test.ts`.
- Live ClickHouse verification on both baseline `26.8.51.4` and latest `26.12.3.7` covering `analytics.funnel()`, `otel.sloSummary()`/`apdex()`/`redMetrics()`/`logSummary()`, `ts.zscore()`, and `qf.diff()` (`log2`/`log10`).
- Pack tree-shaking verification (`test/budgets.test.ts`), `tools/speclock.ts`, and `tools/xref.ts`.

## Consequences

- Every official domain pack frame transform now runs cleanly on both ClickHouse `Frame` and in-memory `LocalFrame` with static type preservation, zero `as never` casts, and Safe Mode (`L11`) compatibility.
- Passing conflicting `{ window, rows }` in `qf` rolling transforms or conflicting `{ model, by }` in `genai.latencyMetrics()`/`evalSummary()` now fails fast with actionable `E-TYPE` diagnostics rather than silently discarding an option.
- Zero new IR nodes, zero new error/advisory codes, zero runtime dependencies, and published pack tree-shaking invariants (#668) are preserved.
