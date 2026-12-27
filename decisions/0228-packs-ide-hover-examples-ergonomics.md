# Decision 0228: Curried Multi-Frame Pack Overloads, `ts-plugin` 0.4.0 Inlay Hints, Shared Hover Simplifier, `ts.*` Upfront Validation, and 0.4.0 Examples Ergonomics

- **Date:** 2026-12-27
- **Status:** Accepted
- **Related:** Issue #676, decision 0097, decision 0119, decision 0190, decision 0220, decision 0223, issue #668, issue #669, issue #670, issue #671
- **Authority:** `spec/spec.md` (§5.6), `spec/data/pack-docs.json`, `src/packs/{qf/microstructure,qf,macro,otel,analytics,ts,_cols}.ts`, `src/hover-format.ts`, `src/ts-plugin.ts`, `demo/src/{format,editor}.ts`, `examples/`

## Context

The v0.4.0-beta.1 comprehensive audit (Tier-2 Wave 6-E, issue #676, items #27–#31) identified five ergonomics and maintainability gaps across domain packs, IDE tooling, Playground hover formatting, and runnable examples:

1. **Multi-frame curried composition gap (#27):** After decisions 0190, 0220, and 0223, all 56 single-frame pack transforms supported dual-mode direct + curried `.pipe()` calling, and 3 of 7 multi-frame pack transforms (`qf.stressGrid`, `macro.vintageAsOf`, `genai.costAttribution`) supported curried `left.pipe(fn(right, opts?))`, but the remaining 4 multi-frame transforms (`qf.executionVsMid`, `macro.convertCurrency`, `otel.correlateLogs`, `analytics.attribution`) only accepted direct `(left, right, opts?)` calls.
2. **Stale `ts-plugin` inlay hints (#28):** `proxy.provideInlayHints` in `src/ts-plugin.ts` only recognized `.assign()`, `.agg()`, and `.select()`, skipping 14 schema-changing 0.4.0 verbs (`selectMatching`, `dropMatching`, `renameWith`, `assignEach`, `fillNull`, `dropNull`, `cast`, `unpivot`, `countBy`, `withTotals`, `withRollup`, `withCube`, `pivot`, `unionByName`) as well as classic schema-changing verbs (`drop`, `rename`, `explode`, `nanToNull`, `Grouped.count`, joins, `distinctValues`, `valueCounts`).
3. **`src/packs/ts.ts` duplication and late column errors (#29):** `src/packs/ts.ts` duplicated `isFrameLike`/`requireFrame`/`dualTs` instead of sharing `dualFrame`/`requireFrame` from `src/packs/_cols.ts`, and skipped upfront `requireCol` diagnostics (causing misspelled or non-numeric column names to surface later inside internal `assign()`/`resample()` calls rather than naming the `ts.*` option and closest matching column eagerly).
4. **Duplicated hover-type simplification (#30):** `src/ts-plugin.ts` and `demo/src/{format,editor}.ts` maintained separate copies of generic-balancing, type-atom cleaning, container simplification, and guide-doc selection logic, causing drift (such as issue #670 / M-34).
5. **Pre-0.4.0 examples (#31):** `examples/` did not yet demonstrate 0.4.0 ergonomics (`toLocal(rows, schema)`, direct-mode and curried multi-frame packs, role-defaulted `latestBy()`/`asofJoin()`, `windowFunnel()`, `quantiles()`, `topK()`).

## Decision

1. **Complete curried `left.pipe(pack.fn(right, opts?))` overloads across all 7 multi-frame pack transforms (#27):**
   - Add dual-mode direct `(left, right, opts?)` and curried `(right, opts?) => FrameFn` overloads to `qf.executionVsMid`, `macro.convertCurrency`, `otel.correlateLogs`, and `analytics.attribution`, exporting `ExecutionVsMidFn`, `ConvertCurrencyFn`, `CorrelateLogsFn`, and `AttributionFn`.
   - Each curried overload preserves both `Frame<Out>` and `LocalFrame<Out>` via `FrameLike` + `MatchingFrame` + `SameFrame` (decision 0223), rejects mixed `Frame`/`LocalFrame` pairs at compile time, validates options eagerly at curried call time (`E-TYPE`), and keeps static literal `takes()` descriptors and `/* @__PURE__ */` annotations so published pack tree-shaking (#668) remains intact.
   - Update `spec/spec.md` §5.6 and `spec/data/pack-docs.json` (all 63 frame transforms: 56 single-frame + 7 multi-frame) to document both direct and `.pipe()` invocations.

2. **Expand `ts-plugin` inlay hints to all schema-changing Frame and Grouped verbs (#28):**
   - Partition schema-changing verbs in `src/ts-plugin.ts` into full-schema previews (`agg`, `select`, `selectMatching`, `renameWith`, `unpivot`, `countBy`, `pivot`, `count`, `distinctValues`, `valueCounts`) and schema-diff hints (`assign`, `assignEach`, `fillNull`, `dropNull`, `cast`, `drop`, `dropMatching`, `rename`, `explode`, `nanToNull`, `withTotals`, `withRollup`, `withCube`, `unionByName`, `join`, `leftJoin`, `fullJoin`, `crossJoin`, `asofJoin`).
   - Render `+col: Type` for added columns, `~col: Type` for type-changed / narrowed / widened columns, `-col` for dropped columns, `→ { dynamic }` for `Frame<DynamicSchema>` / `LocalFrame<DynamicSchema>`, and subtotal key diffs via `Grouped<S, Keys>` / `LocalGrouped<S, Keys>` type arguments for `withTotals()` / `withRollup()` / `withCube()`.
   - Guard strictly against expression-level `.fillNull()` / `.cast()`, `Frame.count()` (`Promise<bigint>`), and non-chdf methods like `Array.prototype.join()` so zero false-positive inlay hints are emitted.

3. **Deduplicate `dualFrame` and add upfront `requireCol` diagnostics in `src/packs/ts.ts` (#29):**
   - Import shared `dualFrame`, `requireFrame`, and `requireCol` from `src/packs/_cols.ts` (avoiding any `src/packs/_shared.ts` dependency in core `src/index.ts`), removing the duplicated `dualTs` / `isFrameLike` / `requireFrame` boilerplate.
   - Validate all column-name options (`on`, `price`, `size`, `value`, `by`, string `orderBy`) eagerly via `requireCol` (enforcing `numeric: true` on numeric series inputs while preserving non-numeric `lagFeatures.value`), plus eager `E-TYPE` validation on `by` and `returns({ periods })`.

4. **Extract a single browser-safe shared hover-format module `src/hover-format.ts` (#30):**
   - Consolidate balanced generic rewriting, method/call-signature type-parameter stripping, `CoreOps` intersection collapsing, `cleanChdfTypeAtoms`, `simplifyChdfTypeDisplay`, `cleanTsHoverText`, `simplifyTypeSignature`, and `pickGuideDoc` into a single dependency-free, zero-`node:*` internal module `src/hover-format.ts`.
   - Delegate both `src/ts-plugin.ts` and `demo/src/{format,editor}.ts` to `src/hover-format.ts`, preserving `ts-plugin`'s declaration-prefix / `SameFrame` display and Playground's stripped-prefix / `Frame` display via explicit options (`stripDeclarationPrefix`, `collapseSameFrameTo`).

5. **Update `examples/` for 0.4.0 ergonomics (#31):**
   - Update `examples/arrow-python/export-arrow.ts` (`toLocal(rows, schema)`), `examples/chdb-parquet/index.ts` (direct-mode `ts.ohlcv(trades, ...)` + zero-arg role-defaulted `latestBy()`), `examples/object-storage/iceberg-s3-timetravel.ts` (role-defaulted `latestBy()` + `asofJoin()` + curried `macro.convertCurrency()`), `examples/grafana-and-dbt/mv-synthesis.ts` (core `windowFunnel()` + `synthesizeMv()`), `examples/node-quickstart/index.ts` (`quantiles()` + `topK()`), and `examples/README.md`, while preserving the `endpoints.sig` signing fixes in `examples/cloudflare-worker/` and `examples/nextjs-sealed-gateway/`.

## Evidence

- Unit, `LocalFrame` parity, curried-vs-direct `planHash` equality, `@ts-expect-error` mixed-frame rejection, and eager `E-TYPE`/`E-NAME` diagnostic tests across `test/qf.test.ts`, `test/macro.test.ts`, `test/otel.test.ts`, `test/analytics.test.ts`, `test/packs-ts.test.ts`, and `test/guide.test.ts`.
- Live `ts-plugin` `LanguageService` tests covering all 14 0.4.0 inlay-hint verbs, `Grouped` subtotal keys, negative expression/non-chdf guards, and shared `src/hover-format.ts` parity in `test/ts-plugin.test.ts` and `test/demo.test.ts`.
- Offline execution of updated examples (`arrow-python`, `grafana-and-dbt/mv-synthesis`, `object-storage/iceberg-s3-timetravel`, `node-quickstart`), `tools/xref.ts`, `test/speclock.test.ts`, `test/budgets.test.ts` (including `#668` published pack tree-shaking), `measureSize()` bundle budget verification, and browser/Node esbuild bundle checks for `src/hover-format.ts`.

## Consequences

- Every single-frame (56) and multi-frame (7) domain pack transform now supports both direct and `.pipe()` composition uniformly across `Frame` and `LocalFrame`.
- Hover simplification changes apply once in `src/hover-format.ts` and stay automatically in sync across `ts-plugin` and the browser Playground.
- Core bundle size (`core.gzip`) remains within budget with zero new runtime dependencies and zero tree-shaking regressions.
