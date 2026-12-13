# 0144: Subpath Pack Tree-Shaking (`@__PURE__`), Pack Budget Rows, and `@uwdata/wk-geojson` Stub (Wave E5)

- **Date:** 2026-12-13
- **Status:** Adopted
- **Issues:** #455
- **Evidence:** `BUDGETS.md`, `tools/budgets.ts`, `tools/build.ts`, `tools/guide.ts`, `test/budgets.test.ts`, `test/arrow.test.ts`, `node tools/build.ts --verify`, `npm run check:demo`, `npm run gates`.

## Context

Three bundle-size and tree-shaking gaps remained across domain packs and Arrow bundling:

1. **Missing `/* @__PURE__ */` annotations across domain packs:** Unlike `src/index.ts`, `src/packs/ts.ts`, and `src/packs/exact.ts`, the seven domain packs (`src/packs/{qf,macro,futures,otel,analytics,genai,ops}.ts`) lacked `/* @__PURE__ */` markers on module-level `takes(...)`, `Object.freeze(...)`, `new Set(...)`, `f64Lit(...)`, and `Math.sqrt(...)` expressions. Importing a single export (`import { sharpe } from "@chdf/chdf/packs/qf"`) retained the entire `qf` pack (~52.4 kB gzip) instead of tree-shaking unused definitions (~21.4 kB gzip).
2. **Untracked pack sizes:** `BUDGETS.md` and `tools/budgets.ts` measured only `core`, `guide`, `arrow`, and `sealed`, leaving individual domain pack sizes and subpath tree-shaking unguarded against future regressions.
3. **Unreachable GeoArrow parser (`@uwdata/wk-geojson`):** `@uwdata/flechette` imports `wkbToGeoJSON` and `wktToGeoJSON` from `@uwdata/wk-geojson` (~1.7 kB gzip in `core` and `chdf/arrow`), even though `src/arrow.ts` never enables Flechette's `useGeoJSON` option.

## Decisions

1. **Mark all pure module-level allocations in all 7 domain packs with `/* @__PURE__ */`:**
   - Annotate every pure module-level `takes(...)`, `Object.freeze(...)`, `new Set(...)`, `f64Lit(...)`, and `Math.sqrt(...)` expression in `src/packs/{qf,macro,futures,otel,analytics,genai,ops}.ts`.
   - Every annotated call has zero observable side effects (returning closures, frozen plain objects, immutable `Set` tables, literal AST nodes, or numeric constants).

2. **Add `packs.*` rows and single-function tree-shaking ceiling to `BUDGETS.md` and `tools/budgets.ts`:**
   - Extend `ENTRY_POINTS` with `"packs.qf"`, `"packs.macro"`, `"packs.futures"`, `"packs.otel"`, `"packs.analytics"`, `"packs.genai"`, and `"packs.ops"` (enforcing `±10%` margin tracking via `packs.<name>.gzip`).
   - Add `bundlePackSingle()` measuring `export { sharpe } from "./src/packs/qf.ts"` (`packs.qf.single.gzip` with `±10%` margin) plus a hard ceiling `packs.qf.single.gzip.max` set to `25 000 B` (`ceiling`, matching `core.gzip.max` / `guide.gzip.max` ceiling governance) to fail loudly if pack tree-shaking regresses.

3. **Alias `@uwdata/wk-geojson` to a throwing stub in bundle builds:**
   - Export `wkGeoJsonStubPlugin` from `tools/budgets.ts` and enable it in `tools/build.ts` (`dist/` ESM build), `tools/budgets.ts` (`bundleEntry`, `bundlePackSingle`), and `tools/guide.ts` (`guideSize`).
   - Any call to `wkbToGeoJSON`, `wktToGeoJSON`, `geoJSONToWKB`, or `geoJSONToWKT` in the stub throws explicitly, while `src/arrow.ts` keeps `useGeoJSON` unset so normal Arrow IPC encode/decode (even over payloads with GeoArrow extension metadata) never invokes `@uwdata/wk-geojson`.

## Consequences

- Importing `{ sharpe }` from `@chdf/chdf/packs/qf` tree-shakes from ~52.4 kB gzip down to ~21.4 kB gzip (and is locked below the `25 000 B` ceiling in `BUDGETS.md`).
- Dropping `@uwdata/wk-geojson` removes ~1.7 kB gzip from both `core.gzip` (`chdf`) and `arrow.gzip` (`chdf/arrow`), while leaving runtime Arrow IPC behavior completely intact and verified in `test/arrow.test.ts`.
- Closes #455.
