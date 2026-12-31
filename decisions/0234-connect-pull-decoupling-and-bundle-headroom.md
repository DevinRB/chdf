# 0234: Decouple pull.ts/viewmeta.ts from connect() and widen bundle headroom

2026-12-31 · accepted · issue #710

**Context.** `src/connect.ts` statically imported `STATEMENTS` and `snapshotOf` from `src/pull.ts`, pulling `src/pull.ts` (~23.1 kB min) and `src/viewmeta.ts` (~9.9 kB min) into every `connect({ url, snapshot })` bundle even when a committed snapshot was supplied (contradicting the comment at the top of `src/pull.ts`). At `main` (`bb5bd40`), `core.gzip` stood at `479,600 B` (against a `512,000 B` ceiling and `448,648 B` pin), `core.typical.gzip` at `323,486 B`, and `packs.qf.single.gzip` at `39,027 B` (only `973 B` below the `40,000 B` ceiling) due to `src/expr.ts` retaining `88,447 B` min even for a single-function `sharpe` import. `src/infer.ts` (~6.0 kB min) remains statically required in `core.typical` because `src/bind.ts` (`bareKeyCol`, `extractRefs`) and `src/info.ts` (`describeInferred`) import it directly.

**Decision.**
1. **Lazy introspection via a tree-shakeable shim (`src/pull-runtime.ts`).** Convert `src/connect.ts`'s static import from `src/pull.ts` to `import type { Row as PullRow } from "./pull.ts"`, and dynamically `await import("./pull-runtime.ts")` inside `introspectSnapshot()`. A naive `await import("./pull.ts")` disables esbuild tree-shaking on `src/pull.ts`, retaining `typesOf`, `typesDirOf`, and `src/model.ts` (+192 kB min / +58 kB gz in `core.typical` single-file; +116 kB min / +32 kB gz in split static closure). Re-exporting only `{ STATEMENTS, snapshotOf }` from `src/pull-runtime.ts` keeps the lazy chunk minimal (`32,960 B` min / `11,926 B` gz containing only `src/pull.ts` and `src/viewmeta.ts`, zero bytes of `src/model.ts`). Snapshot-provided `connect({ url, snapshot })` never loads the chunk, while snapshot-less `connect(url)`, `UnopenedTable.open()`, and `connectLocal().refresh()` preserve 100% behavioral parity.
2. **Code-split static-closure measurement for `core.typical.gzip`.** Update `bundleCoreTypical()` in `tools/budgets.ts` to bundle with `splitting: true`, walk static `import-statement` edges from the entry output (excluding `dynamic-import` lazy chunks), and gzip the concatenated static closure. Keep `bundleEntry("core")` single-file (`splitting: false`) so `core.gzip` continues to measure the full package conservatively.
3. **`/* @__PURE__ */` annotations and helper deduplication.**
   - **`src/expr.ts`:** Annotate `nodeType`, `DEFERRED`, `UNBOUND`, `UNBOUND_NODE`, `OMITTED_BY`, `OMITTED_ON`, `BINDS`, `SCOPED`, `CLOSED`, and `LOCAL_SUBQUERY_PLAN` with `/* @__PURE__ */`; reuse `paramNode()` across `clamp`, `nullIf`, `at`, `shift`, `#shiftCalendar`, `str.*`, `dt.format`, `arr.*`, `map.contains`, `coerceConcatPart`, `concatWs`, `dictGetImpl`, and `multiBuiltin`; extract `#strPatArg`, `#strArr`, `#needJson`, `strPred`, `strBin`, `arrBoolCb`, `arrSearch`, `#calCall`, `#shiftCall`, and `#checkDateTz`; and reuse `#def()` across deferred guards in `Ex`.
   - **`src/builtins.ts`:** Inside `BUILTIN_SQL`, extract `sqlStr1`, `sqlStrPred`, `sqlStrPos`, `sqlStr3`, `d32Of`, `yrOf`, and `tryGuard` (inside `tryCast`). Inside `BUILTIN_LOCAL`, extract `localPad`, `localYmd`, `localShiftCal`, and `localExtreme`.
   - **`src/frame.ts`:** Annotate `sqlCache`, `templateCache`, `FORBIDDEN_SETTING_KEYS`, `RESERVED_SETTINGS`, `LISTED`, `STATUS`, `DECLARED`, `INTERNAL_BOUND_LIMITS`, and `EXEC_OPT_KEYS` with `/* @__PURE__ */`.
   - **`src/arrow.ts`:** Annotate `EMPTY_U8` with `/* @__PURE__ */` and share the `fixed16` encoding helper between `uuid` and `ipv6` in `encodeStorage()`.
   - Leave `src/sql.ts`, public contracts, and all `*.max` ceilings untouched.

**Evidence.** Measured with esbuild 0.28.2 (`target: "es2022"`, `platform: "neutral"`, `minify: true`, default Node zlib gzip):

| Bundle | Before (min / gzip) | After (min / gzip) | Delta (min / gzip) |
| :-- | --: | --: | --: |
| `core.gzip` (single-file, `splitting: false`) | 1,568,439 B / 479,600 B | 1,557,250 B / 480,408 B | -11,189 B / +808 B |
| `core` (split static closure, concat; w/o wk-geojson stub) | — | 1,527,630 B / 469,563 B | -40,809 B / -10,037 B vs single-file |
| `core.typical.gzip` (split static closure, w/ wk-geojson stub) | 1,035,272 B / 323,486 B | 993,460 B / 310,884 B | -41,812 B / -12,602 B |
| `core.typical` (single-file, `splitting: false`, w/ wk-geojson stub) | 1,035,272 B / 323,486 B | 1,033,629 B / 325,702 B | -1,643 B / +2,216 B |
| `pull-runtime` lazy chunk (core / typical) | inlined | 32,960 B / 11,926 B (typical: 32,958 B / 11,923 B) | loaded on demand |
| `guide.gzip` | 193,685 B / 51,918 B | 193,685 B / 51,918 B | 0 B / 0 B |
| `arrow.gzip` | 130,869 B / 42,208 B | 130,513 B / 42,205 B | -356 B / -3 B |
| `sealed.gzip` | 165,986 B / 53,916 B | 165,986 B / 53,916 B | 0 B / 0 B |
| `packs.qf.gzip` | 266,954 B / 77,022 B | 261,865 B / 76,457 B | -5,089 B / -565 B |
| `packs.qf.single.gzip` | 132,280 B / 39,027 B | 127,230 B / 38,505 B | -5,050 B / -522 B |
| `packs.macro.gzip` | 177,047 B / 51,400 B | 171,999 B / 50,841 B | -5,048 B / -559 B |
| `packs.futures.gzip` | 162,237 B / 46,779 B | 157,190 B / 46,250 B | -5,047 B / -529 B |
| `packs.otel.gzip` | 154,801 B / 45,564 B | 149,756 B / 45,046 B | -5,045 B / -518 B |
| `packs.analytics.gzip` | 167,651 B / 49,430 B | 162,602 B / 48,940 B | -5,049 B / -490 B |
| `packs.genai.gzip` | 163,687 B / 47,666 B | 158,638 B / 47,169 B | -5,049 B / -497 B |
| `packs.ops.gzip` | 160,787 B / 46,540 B | 155,738 B / 46,016 B | -5,049 B / -524 B |

The `+808 B` single-file `core.gzip` delta (and `+2,216 B` single-file `core.typical` delta) occurs solely because esbuild injects `__esm()` lazy-init thunks across the module closure shared with a dynamic `import()` when `splitting: false`; in code-split builds (`dist/` via `tools/build.ts`, Vite, Rollup, webpack, and `bundleCoreTypical()`), no `__esm()` wrapper is emitted and the static closure drops by `10.0 kB`–`12.6 kB` gzip. Per-chunk gzip sums for split static closures (without the `wkGeoJsonStubPlugin`) are `469,954 B` (core) and `313,113 B` (typical), closely matching concatenated gzip (`469,563 B` and `312,549 B`).

**Consequences.** Consumers supplying `{ snapshot }` no longer download or parse `src/pull.ts` or `src/viewmeta.ts` in code-split builds, `packs.qf.single.gzip` gains `1,495 B` of headroom under its `40,000 B` ceiling, and all seven domain packs shrink by ~5.0 kB min (~0.5 kB gz) from `src/expr.ts` deduplication. `BUDGETS.md` lowers the eight pack pins that dropped below their previous pins; existing `core.gzip`, `core.typical.gzip`, `guide.gzip`, `arrow.gzip`, `sealed.gzip` pins and all `*.max` ceilings remain unchanged. Note that `src/connect.ts` retains `dist/` integrity with zero top-level `await` (dynamic `import()` is inside `async function introspectSnapshot()`), so Node CJS `require(esm)` remains supported. Reopen if a future bundler target forbids dynamic `import()` or if `src/infer.ts` needs to be split between schema binding (`bind.ts`) and provenance descriptions (`info.ts`).
