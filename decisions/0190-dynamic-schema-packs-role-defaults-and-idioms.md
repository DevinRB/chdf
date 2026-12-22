# 0190. `DynamicSchema` preservation, unified domain pack role defaults & `.pipe()` overloads, and idiom modernization

**Status:** Accepted  
**Date:** 2026-12-22  
**Related:** #573, decisions 0080, 0129, 0132, 0139, 0144, 0162, 0178, 0182, 0183, 0188, 0189, 0193

## Context

Pack authors and domain-pack users encountered three recurring ergonomic papercuts across `chdf` and its eight packs (`ts`, `qf`, `macro`, `futures`, `otel`, `analytics`, `genai`, `ops`):

1. **`DynamicSchema` degradation across frame verbs:** Calling `.assign()`, `.drop()`, `.select()`, `.rename()`, `.renameWith()`, `.fillNull()`, `.dropNull()`, `.cast()`, `.assignEach()`, `.withRoles()`, `.groupBy().agg()`, `.agg()`, `.countBy()`, `.withTotals()`, `.withRollup()`, `.withCube()`, `.resample().agg()`, `.explode()`, `.unpivot()`, `.pivot()`, `.join()`, `.leftJoin()`, `.fullJoin()`, `.crossJoin()`, `.asofJoin()`, or `.unionByName()` on a `Frame<DynamicSchema>` or `LocalFrame<DynamicSchema>` degraded the `[name: string]: ColType<TAny, boolean>` index signature (dropping `readonly` on TS 5.0, intersecting static keys with `TAny`, or rejecting `readonly string[]` spreads in `.select(...cols)`). Across `src/packs/`, this forced 802 defensive `.untyped()` and `as never` casts.
2. **Inconsistent domain-pack role defaults, time-column option names, and `.pipe()` composability:**
   - Several pack functions still required callers to re-specify `by` or time/order columns even when the input frame already declared `entityKeys` or `eventTime` roles (`ts.ohlcv`, `qf.volTargetWeights`, `qf.cvar`, `qf.portfolioReturns`, `qf.brinsonAttribution`, `qf.periodReturns`, `qf.executionVsMid`, `macro.vintageAsOf`, `macro.periodEndSnapshot`, `macro.macroSurprise`, `macro.regimeAttribution`, `macro.maturityWall`, `macro.convertCurrency`, `futures.continuousReturns`, `futures.panamaAdjust`, `futures.cheapestToDeliver`, `futures.seasonalZScore`, `futures.cotIndex`).
   - Time/order column parameter names varied across packs (`on`, `time`, `orderBy`, `date`, `asOf`, `createTimeCol`), forcing callers to memorize per-pack parameter spellings.
   - Four frame-transforming exports (`otel.serviceDependencies`, `macro.vintageAsOf`, `qf.stressGrid`, `genai.costAttribution`) accepted only direct `(frame, ...)` invocation and broke linear `.pipe(...)` chains.
3. **Pre-sugar idioms in packs, lessons, and dogfood:** Older workarounds predating `.qualify()`, `lit(null, t.Float64)`, `.abs()`, `coalesce()`, `greatest()`, `.divOrNull()`, `.assignEach()`, record `.filter({ ... })`, bare `.agg({ ... })`, and `groupBy([])` remained in `src/packs/`, `demo/src/lessons.ts`, and `dogfood/queries.ts`.

## Decision

1. **Preserve `DynamicSchema` across all verbs in `spec/contracts.ts` without degrading static schemas or type-check cost:**
   - Introduce an exact `IsDynamic<S>` type predicate (`0 extends 1 & S ? false : string extends keyof S ? ([S[string]["dtype"]] extends [TAny] ? ([TAny] extends [S[string]["dtype"]] ? true : false) : false) : false`) so that **only** `DynamicSchema` (never `Schema`, `any`, `never`, or static table schemas) short-circuits to `DynamicSchema`, keeping `Frame<ConcreteSchema>` 100% assignable to `Frame<Schema>` and preserving variance/inference in `createModel`, `summarize`, and `subquery`.
   - Use `IsDynamic<S>` (and named `KeepDynamic<S, Out>`) across `Assigned`, `DynamicPick`, `DynamicOmit`, `SelectNames`, `WithRoleHints`, `FillNullSchema`, `DropNull`, `CastSchema`, `AssignEachSchema`, `PivotSchema`, `Exploded`, `UnpivotSchema`, `UnionByName`, `Joined`, `AsofJoined`, `Frame`, `Grouped`, `Resampled`, `LocalFrame`, and `LocalGrouped`.
   - Allow `Frame<DynamicSchema>.select(...cols)` and `LocalFrame<DynamicSchema>.select(...cols)` to accept `readonly string[]` via `SelectNames<S, K>` while keeping `readonly [K, ...K[]]` strict for statically typed schemas.
   - Reorder `LocalFrame.pipe` overloads so `FrameFn<S, Out>` resolves cleanly ahead of `(frame: LocalFrame<S>) => Out` when piping polymorphic pack functions onto `LocalFrame`.
   - Eliminate 624 redundant `.untyped()` / `as never` casts across `src/packs/` (802 -> 178, a 77.8% reduction).

2. **Unify domain pack role defaults, uniform `on` time-column alias, and curried `.pipe()` overloads across all 8 packs:**
   - **Shared helpers in `src/packs/_shared.ts`:** Add `isFrameLike`, `isPlainRecord`, `resolveTimeAlias`, `resolveByRole`, and `byScopeOf` (respecting explicit `by: []` as ungrouped, defaulting omitted `by` from declared `entityKeys`, and rejecting simultaneous `on` + legacy alias with `E-TYPE`).
   - **Role defaults (`entityKeys` / `eventTime`):**
     - `ts`: `ts.ohlcv` makes `on` optional (defaulting to declared `eventTime`, matching `Frame.resample`); `rollingStats`, `returns`, `zscore`, `vwap`, and `lagFeatures` accept uniform `on` alongside `orderBy` (defaulting both `by` from `entityKeys` and order from `eventTime`).
     - `qf`: `volTargetWeights` makes `by` optional (defaulting from `entityKeys`); `orderTimeCol` falls back to declared `eventTime`; `cvar`, `portfolioReturns`, `brinsonAttribution`, `periodReturns`, and `executionVsMid` default omitted `by` from `entityKeys` (preserving explicit `by: []` as ungrouped); `periodReturns` accepts `on` alongside `time`.
     - `macro`: `vintageAsOf` defaults `asOf` from `base`'s `eventTime`, `publishedAt` from `macroSeries`'s `knownAt`/`eventTime`, and `by` from shared `entityKeys`, and accepts `on` as alias for `asOf`; `periodEndSnapshot` accepts `on` alongside `time` and defaults `by` from `entityKeys`; `macroSurprise` uses `byScopeOf`; `regimeAttribution` and `maturityWall` default `by` from `entityKeys`; `convertCurrency` accepts `on` alongside `asOf` and defaults `asOf`/`time` from declared `eventTime`.
     - `futures`: `continuousReturns`, `panamaAdjust`, and `cotIndex` use `byScopeOf` (respecting explicit `by: []` and inheriting `entityKeys`, including `panamaAdjust`'s `overOpts`); `cheapestToDeliver` accepts `on` alongside `date` and defaults `date` from explicit `eventTime`; `seasonalZScore` defaults `by` from `entityKeys`.
     - `otel`, `analytics`, `genai`, `ops`: accept uniform `on` alias alongside `timestamp` / `time` / `createTimeCol` (mutually exclusive with legacy aliases, throwing `E-TYPE` when both are passed).
   - **Curried `.pipe()` overloads (supporting both `Frame` and `LocalFrame`, with eager `given()` option validation):**
     - `otel.serviceDependencies(opts?)` alongside `otel.serviceDependencies(traces, opts?)` (`ServiceDependenciesFn`)
     - `macro.vintageAsOf(macroSeries, opts?)` alongside `macro.vintageAsOf(base, macroSeries, opts?)` (`VintageAsOfFn`)
     - `qf.stressGrid(scenarios, opts?)` alongside `qf.stressGrid(holdings, scenarios, opts?)` (`StressGridFn`)
     - `genai.costAttribution(pricing, opts?)` alongside `genai.costAttribution(spans, pricing, opts?)` (`CostAttributionFn`)

3. **Modernize existing repo idioms with full ClickHouse & `toLocal()` parity:**
   - `src/packs/macro.ts`: replace `when([[lit(false, t.Bool), lit(0, t.Float64)]], null)` with `lit(null, t.Float64)`.
   - `src/packs/analytics.ts`: replace `when([[z.lt(0), z.neg()]], z)` with `z.abs()`; drop redundant `byCols.length > 0` ternary in `funnel`.
   - `src/packs/otel.ts` (`slowSpans`) & `src/packs/futures.ts` (`cheapestToDeliver`): replace 3-step `assign(__rn) -> filter(__rn) -> drop(__rn)` with `.qualify(rowNumber({ by, orderBy })...)`.
   - `src/packs/qf/` & `src/packs/genai.ts`: drop redundant `byList.length > 0 ? groupBy(byList).agg(...) : agg(...)` ternaries where `.groupBy([])` is equivalent.
   - `demo/src/lessons.ts`: modernize record `.filter({ ... })`, bare `.agg({ ... })`, `.assignEach(...)`, `.divOrNull(...)`, role defaults, and curried `.pipe(otel.serviceDependencies())`, `.pipe(macro.vintageAsOf(...))`, `.pipe(qf.stressGrid(...))`, and `.pipe(genai.costAttribution(...))`.
   - `dogfood/queries.ts`: replace `when` idioms with `coalesce()` / `.greatest()`, bare `.agg({ ... })`, drop redundant `{ tz: "UTC" }` on `DateTime('UTC')` columns, and add `ci-pack-role-defaults` exercising role-defaulted `ts.ohlcv`, role-defaulted `qf.cvar`, and `analytics.dauMau({ on: "created_at" })`.

## Consequences

- Zero new `PlanNode` kinds, zero runtime dependencies, zero `source.ebnf` changes, and zero regressions in `type cost` (~715k instantiations vs 714,369 pinned) across TS 5.0 and TS 7.1.
- Existing direct call sites and legacy option names (`time`, `orderBy`, `date`, `asOf`, `timestamp`, `createTimeCol`, `groupBy`) remain 100% backward-compatible.
- SQL output changed slightly in `otel.slowSpans`, `futures.cheapestToDeliver` (`QUALIFY`), `analytics.abTest` (`abs()`), `macro.creditFundamentals` (`CAST(NULL, 'Nullable(Float64)')`), and `dogfood/golden/`; verified against both ClickHouse 26.8 and latest ClickHouse (`26.12.3.7`) under default and `min_count_to_compile_expression=0` settings, plus `toLocal()`.
- `spec/contracts.ts`, `spec/contracts.test-d.ts`, `spec/data/pack-docs.json`, `dogfood/golden/*`, and pack test suites update in the same PR.
