# 0168: Playground exports, fresh declaration bundling, provenance rendering, `explode` formatting, and docs/spec sync

- **Date:** 2026-12-17
- **Status:** Adopted
- **Issues:** Closes `#527` (extends decisions `0158`, `0159`, `0160`, `0161`, `0166`)
- **Evidence:** `spec/spec.md` (§5.7, §13), `spec/data/docs.json`, `spec/data/errors.json`, `spec/data/fixes.json`, `src/format.ts`, `src/guide.ts`, `src/local.ts`, `demo/build.ts`, `demo/src/editor.ts`, `demo/src/sandbox.ts`, `demo/src/format.ts`, `demo/src/app.ts`, `site/generate.ts`, `README.md`, `test/demo.test.ts`, `npm run gates`

## Context

After landing `#495`–`#526`, four synchronization and UX defects existed across the Playground, formatter, and specification/docs:

1. **Missing exports in Playground Monaco types and sandbox runtime (`demo/src/editor.ts`, `demo/src/sandbox.ts`):** `subquery`, `toJsonSchema`, `ntile`, `percentRank`, `cumeDist`, `nthValue`, `coalesce`, `greatest`, `least`, `build`, `wireParams`, and `ChdfError` were missing from `SANDBOX_ENV_DTS`, `CHDF_SANDBOX_GLOBALS`, `buildSandboxBindings`, and `createDevToolsRepl` (`semanticOverlay` and `createSealedHandler` were also absent from `CHDF_SANDBOX_GLOBALS`).
2. **Stale `dist/*.d.ts` reuse in `demo/build.ts`:** `demo/build.ts` previously rebuilt `dist/` only when `!existsSync(...)`, embedding outdated `.d.ts` declarations and stale `BUDGETS.md` constants into `demo/src/generated-libs.ts` whenever an older `dist/` directory was present.
3. **Broken law rendering, incomplete provenance, inline subquery cache aliasing, and `explode` formatter loop:**
   - `formatLawText()` rendered `law.causal("time")`, which is invalid call syntax because `law.causal()` takes an options object (`{ granularity?, allowLookahead?, recordedAsOf?, vintagePolicy? }`).
   - `compileFrameDetails()` omitted `recordedAsOf` and `vintagePolicy` when forwarding declared causal laws to `checkCausal()`, and `hasInlineNode()` did not recurse into `subquery()` expressions inside plan nodes.
   - The Provenance panel omitted `recordedAt`, `concordance`, `tieBreakSeq`, `assumptions`, `identifiers`, `assumedLag`, `lateness`, `appendOnly`, per-column `f.roles`, declared `domain.range` / `domain.pattern`, and `frame.info().sources` (including View/RMV lineage); `labelForPlanNode()` also lacked explicit labels for `view`, `inline`, `rawQuery`, and `explode`.
   - `planSteps()` in `src/format.ts` omitted `case "explode"` and a `default` branch, causing an infinite `while (cur)` loop when formatting any `explode` plan.
4. **Invalid doc example and stale `toLocal()` / budget docs:** `spec/data/docs.json` had an invalid `withRoles` example (`measures: { avgPrice: { kind: "ratio", num, den } }` instead of tuple arrays with `numerator`/`denominator`) and omitted `law.between`/`law.matches` from `expect`; `src/guide.ts` omitted `validInterval`, `dimensions`, `identifiers`, `concordance`, and `assumptions` from `withRoles`; `spec/spec.md` (§5.7 & §13 `E-UNSUPPORTED-LOCAL`), `spec/data/errors.json`, `spec/data/fixes.json`, `src/local.ts`, `spec/data/docs.json` (`toLocal`), and `site/generate.ts` understated `toLocal()` support (`expect`, `asofJoin`, all 71 built-ins); and `site/generate.ts` and `README.md` carried stale gzipped bundle sizes relative to `BUDGETS.md` and `@chdf/chdf/guide/packs`.

## Decision

1. Expose `subquery`, `toJsonSchema`, `ntile`, `percentRank`, `cumeDist`, `nthValue`, `coalesce`, `greatest`, `least`, `build`, `wireParams`, and `ChdfError` across Playground Monaco types (`SANDBOX_ENV_DTS`), sandbox runtime bindings (`buildSandboxBindings`), global lookup (`CHDF_SANDBOX_GLOBALS`, including `semanticOverlay` and `createSealedHandler`), and DevTools REPL (`window.chdf`).
2. Update `demo/build.ts` to compare max source/spec/budget mtimes (`src/**`, `spec/contracts.ts`, `tools/build.ts`, `package.json`, `BUDGETS.md`) against required `dist/*.d.ts` files (`findStaleDistReason`) and rebuild automatically unless `--skip-dist` is passed.
3. Move pure provenance/plan formatting helpers (`labelForPlanNode`, `formatLawText`, `formatDurationLabel`, `formatClockRole`, `formatDomainSummary`, `formatRmvSourceSummary`, `formatFrameSourceSummary`) into `demo/src/format.ts`, render all active roles, column roles, declared domain bounds/patterns, and `frame.info().sources` / `rmvSourceView` metadata in `demo/src/app.ts`, forward `recordedAsOf` and `vintagePolicy` in `compileFrameDetails`, walk `subquery()` plan graphs in `hasInlineNode`, and handle `case "explode"` (with an exhaustive `default` guard) in `src/format.ts`.
4. Fix `withRoles` and `expect` docs in `spec/data/docs.json` and `src/guide.ts`, align `spec/spec.md` (§5.7 `expect` support and §13 `E-UNSUPPORTED-LOCAL` fix column), `spec/data/errors.json`, `spec/data/fixes.json`, `src/local.ts`, and `site/generate.ts` (`toLocal()`, `Roles`/`Laws`/`RMVs`, dynamic `${sealedKb}`, fallback sizes), and update `README.md` entry-point sizes from `BUDGETS.md` (and measured `@chdf/chdf/guide/packs` size).

## Consequences

- Playground Monaco type-checking, runtime execution, and DevTools REPL support the full `#495`–`#526` core and I/O user-facing API with freshly generated `.d.ts` bundles.
- `formatFrameSummary()` terminates cleanly on `explode()` plans, and Playground provenance accurately renders `law.causal({ granularity, ... })`, `recordedAt`/vintage roles, declared domain constraints, and RMV source lineage.
- `guide()`, `spec/spec.md`, `errors.json`, `fixes.json`, the docs site, and `README.md` agree with the implementation and `BUDGETS.md`.
