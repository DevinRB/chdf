# 0129: Pack Indexing in `@chdf/chdf/guide`, Stale `ts.*` Docs Fix, and Local Quant Execution in `toLocal()`

- **Date:** 2026-12-08
- **Status:** Adopted
- **Issues:** #393
- **Evidence:** `test/guide.test.ts` (automated `ts.*` doc-vs-runtime `takes()` parity, pack `help()`/`lookupDoc()`/`searchDocs()` coverage, `chdf/guide` gzip budget under 35.0 kB ceiling); `test/local.test.ts` (cell-for-cell ClickHouse parity for `round`, `dt.*`, `std`, `var`, `cov`, `corr`, `wavg`, `.over()`, `arr.*`, plus end-to-end local execution of `qf`, `macro`, and `futures` workflows with zero network traffic).

## Context

Issue #393 identified three friction gaps blocking REPL scientists and AI agents:

1. **Zero pack discoverability in `@chdf/chdf/guide`:** All 90 functions across the four optional subpath packs (`@chdf/chdf/packs/{qf,macro,futures,otel}`) were absent from `spec/data/docs.json` and `src/guide.ts`. Calling `guide()`, `help("qf.bsGreeks")`, `searchDocs("vintage")`, or `searchDocs("crackSpread")` returned zero hits.
2. **Four stale `ts.*` entries in `spec/data/docs.json`:** `ts.ohlcv` documented `volume?` instead of `size`; `ts.returns` documented `on` and `kind: "log"` instead of `orderBy` and `kind: "simple" | "diff"`; `ts.vwap` documented `volume`/`every?`/`tz?` instead of `size`/`window`/`rows`/`orderBy`; and `ts.lagFeatures` documented `on` instead of `orderBy`. Copy-pasting those signatures threw `E-TYPE`.
3. **`toLocal()` fragmentation for local quant workflows:** `LocalFrame` lacked `.pipe()`, `.untyped()`, `.typed()`, `info()`, `describe()`, and `cols` schema metadata, so zero pack `FrameFn` transforms could run locally over CSV/Arrow/JS `Table`s. Furthermore, `toLocal()` threw `E-UNSUPPORTED-LOCAL` on `.round()`, `dt.*` date/time accessors, `arr.*` array operations (`arr.len`, `arr.at`, `arr.contains`, `arr.map`, `arr.filter`, `arr.sum`), `std`/`var`/`cov`/`corr`/`wavg` reductions, and partition `.over()` windows.

## Decisions

1. **Add `"pack"` to `FunctionCategory` (`spec/contracts.ts`, `spec/data/docs.json`, `src/guide.ts`, `tools/data.ts`):**
   - Extend `FunctionCategory` with `"pack"` so optional subpath pack entries remain cleanly distinguished from core `"helper"` entries while integrating with `functionDocs()`, `lookupDoc()`, `searchDocs()`, `help()`, `src/ts-plugin.ts`, and `demo/src/editor.ts`.
   - Store all 90 optional pack exports (`qf.*`, `macro.*`, `futures.*`, `otel.*`) in a dedicated `packs` section of `spec/data/docs.json` (zero bytes in core `@chdf/chdf`), validated by `docsProblems()` in `tools/data.ts`.
   - Synthesize subpath import examples in `src/guide.ts` for `"pack"` entries and emit a compact `## Optional Domain Packs` summary section in `guide()` listing all four subpath imports and their exported names while keeping `chdf/guide` comfortably below its 35.0 kB gzip ceiling (`BUDGETS.md`).
   - Teach `lookupDoc()` / `candidateNames()` in `src/guide.ts` to support pack wildcard queries (`help("qf.*")`, `help("macro.*")`, `help("futures.*")`, `help("otel.*")`) and fallback bare-name pack resolution (`help("bsGreeks")`, `help("crackSpread")`, `help("vintageAsOf")`, `help("redMetrics")`) without shadowing core operators/verbs.
2. **Fix all four stale `ts.*` entries in `spec/data/docs.json` and enforce doc-vs-runtime parity:**
   - Update `ts.ohlcv`, `ts.returns`, `ts.vwap`, `ts.lagFeatures` (and align `ts.rollingStats` / `ts.zscore`) to match `src/packs/ts.ts` `takes()` definitions verbatim.
   - Add a regression test in `test/guide.test.ts` verifying every `ts.*` option key documented in `docs.json` against runtime `ts.*` `takes()` validation.
3. **Extend `LocalFrame` and the local evaluator (`spec/contracts.ts`, `spec/spec.md` §5.7, `src/local.ts`):**
   - Add synchronous pure methods (L10) to `LocalFrame`:
     - `pipe()` with overloads supporting both `(frame: LocalFrame<S>) => Out` and core/pack `FrameFn<S, Out>` (preserving `LocalFrame<Out>` return type).
     - `untyped()` and `typed<S2>()` (erased zero-cost schema casts matching `Frame`).
     - `info(): FrameInfo` returning column metadata and formatted table text without network or clock access.
     - `describe(options?): Profile<K>` computing exact synchronous per-column summary statistics (`nulls`, `nans`, `distinct`, `min`, `max`, `mean`, `top`) with `readAt: ""` (pure L10, no clock access).
     - Internal `cols` property matching `Frame.cols` so pack schema validators (`src/packs/_cols.ts`) work identically on `LocalFrame`.
   - Expand `toLocal()` evaluator support with full ClickHouse parity (S2, S3, S4, S5, S12, S13, S14, S19):
     - Reductions: `std`, `var`, `cov`, `corr`, and `wavg` (including post-agg built-in composition such as `.round(2)` inside `.agg()`).
     - Built-ins: `round` (half-to-even matching ClickHouse & `test/reference.ts`), date/time accessors (`dt.year`, `dt.month`, `dt.day`, `dt.hour`, `dt.minute`, `dt.second`, `dt.diff`), and array operations (`arr.len`, `arr.at`, `arr.contains`, `arr.map`, `arr.filter`, `arr.sum` with `lambda`/`var` nodes).
     - Partition windows: `.over()` / `.over({ by })` over supported reductions inside `.assign()` (enabling `macro.maturityWall` and partition-share calculations locally).

## Consequences

- `LocalFrame` gains 5 contract members (`pipe`, `untyped`, `typed`, `info`, `describe`); `dogfood/golden/surface.txt`, `test/builders.test.ts`, and `test/reference.test.ts` update in the same PR.
- `chdf/guide` indexes all 90 optional pack exports with zero bytes added to core `@chdf/chdf`, while remaining strictly below the 35.0 kB `guide.gzip.max` ceiling (`BUDGETS.md` pin updated via `npm run budgets -- --pin`).
- Local CSV/Arrow/JS `Table` pipelines can run `qf.bsGreeks`, `qf.withBsGreeks`, `qf.sharpe`, `qf.informationRatio`, `qf.bondYtm`, `qf.zSpread` (both bond and cash-flow modes), `macro.maturityWall`, `macro.regimeAttribution`, `futures.crackSpread`, `futures.rollYield`, `.round()`, `dt.*`, `info()`, and `describe()` in memory with zero network calls.
- Closes #393.
