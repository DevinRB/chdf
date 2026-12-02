# 0097: Consolidate package exports from 10 to 5 entry points

2026-12-02 · accepted · pre-release API ergonomics consolidation (`0.1.0-beta.0`)

## Context

Over the M1–M5 development cycle, `chdf` accumulated 10 public subpath exports in `package.json`: `.`, `./guide`, `./source`, `./arrow`, `./model`, `./sealed`, `./seal`, `./packs/ts`, `./packs/exact`, and `./local`. Many of those splits (`./source`, `./model`, `./local`, `./packs/ts`, `./packs/exact`) were originally introduced when the core bundle ceiling was 30–130 KB (decisions 0066, 0076, 0082) or as experimental pack boundaries.

Before the first `0.1.0-beta.0` release, two ergonomics problems stood out:

1. **Fragmented imports for everyday use.** Users had to remember six different import paths (`chdf`, `chdf/model`, `chdf/local`, `chdf/source`, `chdf/packs/ts`, `chdf/packs/exact`) for pure helpers that expand directly to core plan nodes and can be tree-shaken by modern bundlers when unused.
2. **Silent RowBinary fallback footgun.** Requiring a separate side-effect import `import "chdf/arrow"` meant `connect()` silently fell back to buffered `RowBinaryWithNamesAndTypes` (no streaming, no `toArrow()`) whenever a user imported only `chdf`.

Meanwhile, decision 0095 raised the core bundle ceiling to 256 KB gzip, leaving ample headroom to fold the everyday toolkit and automatic `ArrowStream` registration into `chdf` while keeping genuinely distinct runtime boundaries (`chdf/sealed`, `chdf/arrow`, `chdf/seal`, `chdf/guide`) strictly isolated.

## Decisions

### 1. Five public entry points
Consolidate `package.json` `"exports"` from 10 subpaths down to 5:

| Entry point | Role & isolation guarantee |
| :-- | :-- |
| `chdf` (`.`) | Full everyday toolkit: core builders, SQL compiler, `connect()`, `catalog()`, semantic model (`createModel`, `summarize`, `rollup`, `validateRequest`, `fromRequest`, `semanticOverlay`), local execution (`toLocal`), canonical source (`toSource`, `parseSource`), time-series helpers (`ts`), exact integer statistics (`exact`), and automatic `ArrowStream` + LZ4 codec registration (`import "./arrow.ts"`). Pure folded modules remain tree-shakeable when unused. |
| `chdf/sealed` (`./sealed`) | Compiler-free, Arrow-free browser runtime (`verifyManifest`, `bindSealedParams`, `createEndpointTransport`, `createSealedClient`). Must pull zero compiler modules and zero Arrow/Flechette modules (enforced in `tools/build.ts`). |
| `chdf/arrow` (`./arrow`) | Standalone ArrowStream codec and framing utilities (`arrowCodec`, `walkArrowStream`, `checkArrowFraming`, `decodeArrowStream`, `encodeArrowStream`, `createArrowBatchDecoder`). Retained as a separate entry point so `chdf/sealed` apps can opt into `ArrowStream` without pulling the compiler. |
| `chdf/seal` (`./seal`) | Node-only build-time sealer (`seal`, `pruneHashes`). |
| `chdf/guide` (`./guide`) | Standalone programmatic DSL reference (`guide()` and its six `spec/data/` JSON files, decision 0022). |

Remove the five redundant subpath exports: `./model`, `./local`, `./source`, `./packs/ts`, and `./packs/exact`.

### 2. Authoritative contracts for `ts` and `exact`
Promote `ts` (`ohlcv`, `rollingStats`, `returns`, `zscore`, `vwap`, `lagFeatures` and their option/schema types) and `exact` (`wavg`, `var`, `std`, `cov`, `NarrowInt`, `ExactDdofOptions`) into `spec/contracts.ts`, typed identically on TypeScript 5.0.4 (floor) and TypeScript 7.0.2 (current). Wrap all `ts.*` and `exact.*` functions with `takes()` runtime arity and option-key checks so they obey the same contract enforcement as every other `chdf` export, and probe them in `dogfood/coverage.ts` (bringing the tracked built surface from `294 / 294` to `304 / 304`).

### 3. Automatic ArrowStream registration without breaking tree-shaking
- `src/index.ts` imports `./arrow.ts` so importing `chdf` registers `arrowCodec` automatically with zero extra import.
- `package.json` retains `"sideEffects": ["./dist/arrow.js", "./src/arrow.ts"]` (not `./dist/index.js`).
- `tools/build.ts` keeps `import "./arrow.ts"` inside `src/index.ts` as an explicit `import "./arrow.js"` edge in `dist/index.js` while building all five entry points in a single `splitting: true` pass so shared singletons (`ChdfError`, `src/codec.ts` registry, `TableImpl`) remain identical across entry points. Because `registerArrowCodec(arrowCodec)` stays directly inside `dist/arrow.js` (listed in `sideEffects`), downstream bundlers retain automatic Arrow registration even for minimal imports.
- Top-level pure initializers in `src/index.ts`, `src/model.ts`, `src/source.ts`, `src/local.ts`, `src/packs/ts.ts`, and `src/packs/exact.ts` carry `/* @__PURE__ */` annotations, and `src/local.ts` seals its internal class prototypes lazily on first `toLocal()` call so unused folded modules tree-shake cleanly.

### 4. Updated `BUDGETS.md` table (ceiling unchanged)
Retain the existing `256 000 B` ceiling on `core.gzip.max` and reduce the `size` gate's `ENTRY_POINTS` to the four browser/isomorphic entry points (`core`, `guide`, `arrow`, `sealed`), removing the five retired rows (`source.gzip`, `model.gzip`, `local.gzip`, `packs.ts.gzip`, `packs.exact.gzip`).

## Consequences

- **Measured bundle budgets (`BUDGETS.md`, pinned via `npm run budgets -- --pin`):**
  - `core.gzip`: **186,762 B** (73.0% of the unchanged `256,000 B` ceiling).
  - Minimal tree-shaken consumer (`import { tableRef, t } from "./dist/index.js"`): **130,658 B** gzip (−55.9 kB vs. full `dist/index.js`), dropping `model`, `local`, `source`, `ts`, and `exact` while retaining `dist/arrow.js` (`registerArrowCodec`).
  - `sealed.gzip`: **18,269 B** (verified zero compiler modules and zero Arrow/Flechette modules).
  - `arrow.gzip`: **29,814 B** (standalone opt-in for `chdf/sealed`).
  - `guide.gzip`: **14,938 B** (unchanged).
  - `types.current.instantiations`: **300,922** (+0.7% from adding `ts` and `exact` contracts); `types.floor.instantiations`: **343,327**.
- **Built surface (`dogfood/golden/surface.txt`):** `304 / 304 built` (`0 specified`, `0 missing`); the nine folded exports (`toLocal`, `toSource`, `parseSource`, `createModel`, `summarize`, `rollup`, `validateRequest`, `fromRequest`, `semanticOverlay`) move from subpath entries to core `chdf`, and the ten `ts.*` / `exact.*` members join the tracked surface.
- **`spec/spec.md`, `spec/contracts.ts`, and `NOTICE`** are updated in the same PR to document the five-entry-point layout and note that both `chdf` and `chdf/arrow` bundle `@uwdata/flechette`.
