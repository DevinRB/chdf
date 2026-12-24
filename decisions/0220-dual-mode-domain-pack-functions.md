# Decision 0220: Dual-Mode Calling for Domain Pack Frame Transforms

- **Date:** 2026-12-24
- **Status:** Accepted
- **Related:** Issue #628, decision 0129, decision 0190, decision 0214, decision 0217
- **Authority:** `spec/contracts.ts`, `spec/spec.md` (§5.6), `LAWS.md` (L1, L2, L7, L8, L10, L11)

## Context

Prior to this change, single-frame transforms across all 8 domain packs (`ts`, `qf`, `macro`, `futures`, `otel`, `analytics`, `genai`, `ops`) were predominantly pipe-only (`frame.pipe(pack.fn(opts))`), while a handful of multi-frame or self-join helpers (`otel.serviceDependencies`, `macro.vintageAsOf`, `qf.stressGrid`, `genai.costAttribution`) already accepted both direct (`pack.fn(frame, ...)`) and piped (`frame.pipe(pack.fn(...))`) forms (decision 0190).

For users and agents writing one-off pack calls or chaining transforms outside `.pipe()`, having to guess which pack functions accept a `Frame` / `LocalFrame` directly versus requiring `.pipe(...)` created unnecessary friction. Furthermore, `otel.serviceDependencies` typed its direct overload as accepting `AnyFrame` returning `Frame<...>`, shadowing `LocalFrame<S>` return-type preservation.

## Decision

1. **Uniform dual-mode calling across all 62 single-frame transforms in all 8 domain packs:**
   - Every single-frame transform accepts both:
     - **Pipe style (preserved 100%):** `frame.pipe(pack.fn(opts))` (and `frame.pipe(pack.fn())` when `opts` is optional), on both `Frame` and `LocalFrame`.
     - **Direct style (new):** `pack.fn(frame, opts)` (and `pack.fn(frame)` when `opts` is optional), immediately returning `Frame<Out>` for `Frame<S>` inputs and `LocalFrame<Out>` for `LocalFrame<S>` inputs, with full static output schema inference and identical lowered SQL (`pack.fn(frame, opts).sql() === frame.pipe(pack.fn(opts)).sql()`).
   - **Inventory (62 single-frame transforms across 8 packs):**
     - `ts` (6): `ohlcv`, `rollingStats`, `returns`, `zscore`, `vwap`, `lagFeatures` (updated in `spec/contracts.ts` as overloaded method signatures on `ts`, keeping `surface()` at 638 / 638 callable contract members, and updated in `spec/spec.md` §5.6).
     - `qf` (20): `withBsGreeks`, `solveRoot`, `impliedVol`, `drawdown`, `realizedVol`, `volRegime`, `parkinsonVol`, `bondYtm`, `zSpread`, `volTargetWeights`, `rollingBeta`, `rollingSharpe`, `rollingSortino`, `portfolioExposure`, `brinsonAttribution`, `periodReturns`, `cvar`, `maxDrawdownDuration`, `portfolioReturns`, `mertonInvert`.
     - `macro` (4): `periodEndSnapshot`, `macroSurprise`, `regimeAttribution`, `maturityWall`.
     - `futures` (5): `continuousReturns`, `panamaAdjust`, `cheapestToDeliver`, `seasonalZScore`, `cotIndex`.
     - `otel` (9): `withDurationMs`, `rootSpans`, `errorSpans`, `slowSpans`, `redMetrics`, `sloSummary`, `traceSummary`, `serviceDependencies` (ordered `LocalFrame<S>` overload ahead of `AnyFrame` so direct `LocalFrame` calls preserve `LocalFrame<...>`), `logSummary`.
     - `analytics` (5): `funnel`, `retention`, `sessionize`, `dauMau`, `abTest`.
     - `genai` (5): `withGenAiAttrs`, `tokenUsage`, `latencyMetrics`, `evalSummary`, `agentTraceTree`.
     - `ops` (8): `queryLogSummary`, `slowQueries`, `fullScanQueries`, `partHealth`, `columnCompression`, `stuckMutations`, `activeMerges`, `refreshableViewHealth`.
   - Pure expression/aggregate builders, role helpers (`traceRoles`, `logRoles`, `genaiRoles`, `eventRoles`, `vintageRoles`, `balanceSheetRoles`), and multi-frame functions (`qf.executionVsMid`, `qf.stressGrid`, `macro.vintageAsOf`, `macro.convertCurrency`, `otel.correlateLogs`, `analytics.attribution`, `genai.costAttribution`) remain unchanged.

2. **Runtime dispatch & tree-shaking (`src/packs/_cols.ts`, `src/packs/ts.ts`):**
   - Extract `isFrameLike(v)` (duck-typing `typeof v.untyped === "function" && typeof v.assign === "function"`, reused by `requireFrame()` and re-exported by `src/packs/_shared.ts`) and `dualFrame(what, keys, build)` in `src/packs/_cols.ts` (never imported by `src/index.ts`), plus a tiny self-contained `dualTs` helper in `src/packs/ts.ts`.
   - Every exported transform wraps its builder with `/* @__PURE__ */ dualFrame(...)` (or `/* @__PURE__ */ dualTs(...)`) to preserve dead-code elimination (`packs.qf.single.gzip` unaffected).
   - Runtime dispatch enforces strict arity (`<= 2`) and strict option-key validation (`given()`) in both modes:
     - `0` args → `build()` (pipe mode; optional-opts transforms return `FrameFn`, required-opts transforms throw `E-TYPE`).
     - `1` arg → if `isFrameLike(a0)`, return `build()(a0)` (direct mode with default options; required-opts transforms throw `E-TYPE`); otherwise validate `given(a0, what, ...known)` and return `build(a0)` (pipe mode).
     - `2` args → validate `requireFrame(a0, what)` and `given(a1, what, ...known)`, then return `build(a1)(a0)` (direct mode).
     - `>2` args → throw `E-TYPE` via `atMost(what, 2, args.length)`.

3. **O(1) TypeScript overloads (`FrameLike`, `SchemaOfFrame`, `SameFrame`):**
   - Separate `Frame<S>` and `LocalFrame<S>` direct overloads force TypeScript to structurally infer `S` by comparing all 45+ generic methods of `LocalFrame<S>` against `Frame<S>` (or vice versa), causing severe type-checker latency and memory growth on direct calls.
   - Instead, every dual-mode transform declares a single direct overload constrained by the lightweight structural guard `FrameLike = { readonly untyped: () => unknown; readonly assign: (...args: never[]) => unknown }`, dispatching on the single-property server discriminator `F extends { readonly sql: unknown }` to extract `S` via `SchemaOfFrame<F>` (`FrameSchemaOf<F>` in `spec/contracts.ts`) and preserve `Frame<Out>` vs `LocalFrame<Out>` via `SameFrame<F, Out>` in O(1), followed by the curried pipe overload (`(opts?) => FrameFn<S, Out>`).
   - Plain option objects miss `FrameLike` in O(1) and fall through cleanly to pipe mode; passing a `Frame` or `LocalFrame` to an optional-opts transform always resolves to direct mode.
   - All overloads compile cleanly and quickly on both TypeScript 5.0 (`contracts (floor)`, `tools/build.ts --verify`) and TypeScript 7.0 (`contracts (current)`, `typecheck`, `type cost`).

## Evidence

- Static type tests in `spec/contracts.test-d.ts` covering direct (`Frame` + `LocalFrame`) and pipe modes for all 6 `ts.*` transforms plus `@ts-expect-error` checks.
- Runtime, SQL-equivalence, `LocalFrame` parity, and `E-TYPE` rejection tests across all 8 pack test suites (`test/packs-ts.test.ts`, `test/qf.test.ts`, `test/macro.test.ts`, `test/futures.test.ts`, `test/otel.test.ts`, `test/analytics.test.ts`, `test/genai.test.ts`, `test/ops.test.ts`) and `test/builders.test.ts`.
- Live ClickHouse 26.8 and 26.12 execution verifying direct-mode and pipe-mode result parity across packs.
- Exercised in `dogfood/queries.ts`.
- Verified with `node tools/build.ts --verify`, `npm run laws`, and gates (`spec lock`, `typecheck`, `contracts (floor)`, `contracts (current)`, `rejections`, `xref`, `size`, `type cost`).

## Consequences

- Every single-frame domain pack transform can be called either directly (`pack.fn(frame, opts)`) or inside pipelines (`frame.pipe(pack.fn(opts))`), with identical SQL, static schema inference, `LocalFrame` preservation, and strict runtime validation.
- Zero new IR nodes, zero new error/advisory codes (still 48), zero runtime dependencies, and no raised `BUDGETS.md` ceilings.
