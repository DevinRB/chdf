# 0259: Automated `.d.ts` emission, type-parity verification, and single-source subpath manifest

**Status:** Accepted  
**Date:** 2027-01-01  
**Issues:** #792  

## Context

An audit of `tools/build.ts`, `tools/xref.ts`, `tools/data.ts`, and repository documentation identified three systemic drift traps across the published package surface:

1. **Hand-written `.d.ts` templates drifted silently from `src/*.ts`.** Fifteen subpath declarations in `tools/build.ts` were maintained as ~2,700 lines of manual template strings. Five live drifts accumulated while passing all CI gates:
   - `dist/sources.d.ts` `ObjectFormat` omitted `"Vortex"`.
   - `dist/ddl.d.ts` erased `MigrationPlan.diff` to `unknown` instead of `CatalogDiff`.
   - `dist/parquet.d.ts` erased `ParquetFileMetadata.raw` to `unknown`.
   - `dist/seal.d.ts` omitted `SealedStaticEntry`, `StaticSealBundle`, and `StaticSealedDataset` (while re-exporting 5 types not exported by `src/seal.ts`).
   - `dist/ts-plugin.d.ts` omitted `JoinFormulaSides` and the 5th `joinSides` parameter on `analyzeFormulaTemplate`.
   - `dist/arrow.d.ts`, `dist/sealed.d.ts`, and `dist/react.d.ts` re-exported Stable/adapter contract types missing explicit `export type` lines in `src/*.ts`, and `dist/seal.d.ts` leaked 5 unexported types.
   - Thirteen of the manual templates also stripped JSDoc comments.
2. **`verifyDist()` checked runtime value names only.** Exported type names, interface properties, and function signatures were never compared against `src/*.ts`.
3. **Subpath registries, counts, and stability tiers were duplicated across 10+ files.** `LAWS.md` (`L17`, `L20`) and `spec/spec.md` (`§3.2`, `§12.4`, `§15`) still cited `"17"` / `"five"` exports; `docs/semver.md` cited `"20"` / `"19"` module-format counts; and `site/generate.ts` classified `@chdf/chdf/io` as `Experimental` while `docs/semver.md` classified it as `Stable`. Additionally, `spec/data/pack-docs.json` had no 1:1 export parity check against `src/packs/*.ts`.

## Decision

1. **Single-source subpath manifest (`spec/data/subpaths.json`).** All published `package.json` `exports` entries are recorded in `spec/data/subpaths.json` with their `subpath`, `importPath`, `src`, `distJs`, `distDts`, `tier` (`"stable" | "experimental"`), `kind` (`"core" | "pack" | "integration"`), optional `cjsRequire`, `runtime`, `role`, `summary`, `budgetKey`, `defaultSize`, and bundle isolation flags.
   - `docs/semver.md` is authoritative for stability tiers: **`@chdf/chdf/io` is `Stable`** at `1.0` (updating `site/generate.ts` to read tiers directly from `spec/data/subpaths.json`).
   - Hardcoded export counts in `LAWS.md` (`L17`, `L20`) and `spec/spec.md` (`§3.2`, `§12.4`, `§15`) are replaced by manifest-governed wording backed by `spec/data/subpaths.json` and `xref` enforcement.
2. **Generate all subpath `.d.ts` declarations via `tsc --declaration --emitDeclarationOnly`.** Replace the 15 hand-written templates in `tools/build.ts` with automated declaration emit preserving JSDoc comments, rewriting `../spec/contracts.ts` to `./contracts.js` and sibling subpath type imports (`./sources.js`, `./ddl.js`, `./receipt.js`), and inlining non-subpath internal helper types via TypeScript AST rewriting.
   - `src/parquet.ts` defines structural exported types (`AsyncBuffer`, `ParquetCompressors`, `ParquetRawMetadata`) so `dist/parquet.d.ts` carries zero `hyparquet` imports.
   - `src/sealed.ts`, `src/arrow.ts`, and `src/react.ts` explicitly re-export their Stable/adapter contract types (keeping `src/` and `dist/*.d.ts` 1:1 without dropping Stable types), while `dist/seal.d.ts`'s unexported `AnyFrame`, `Catalog`, `ParameterOptions`, `SealManifest`, and `SealedGovernance` leaks are eliminated and `src/lineage.ts` references contract `Plan`/`PlanNode` directly.
   - `src/ts-plugin.ts` exports `CatalogFunctions` and `TemplateSegments`, and `tools/build.ts` rewrites its `ts-floor` type import to `typescript` so consumers never reference the `ts-floor` devDependency alias.
3. **Verify `src/*.ts <-> dist/*.d.ts` exported-symbol and type-shape parity in `verifyDist()`.** Using a single TypeScript program, `verifyDist()` checks 1:1 exported value and type symbol sets and verifies exported declarations have matching structural property keys / bidirectional type compatibility (catching omitted fields, widened `unknown` types, and phantom re-exports).
4. **Extend `tools/data.ts` & `tools/xref.ts`:**
   - `subpathsProblems()` validates `spec/data/subpaths.json` 1:1 against `package.json` `exports`, `docs/semver.md` stability sections, and `src/guide.ts` subpath listings (zero `guide.gzip` overhead).
   - `packDocsProblems()` validates `spec/data/pack-docs.json` 1:1 against the AST-extracted runtime exports of every `src/packs/<pack>.ts` module.
5. **Harden local `tools/gates.ts` ergonomics:** Bound Phase-1 concurrency to `Math.max(2, availableParallelism())` so 2-vCPU hosts do not thrash parallel `tsc` processes, expand `HEAVY_TESTS` LPT scheduling with newer slow suites, and make `npm run golden` also verify `test/reference.test.ts`'s dogfood check.

## Consequences

- Adding or updating a subpath or exported interface updates declarations automatically; any drift fails `node tools/build.ts --verify` or `npm run gates -- xref` immediately.
- `dist/*.d.ts` retains full JSDoc comments for IDE and Playground Monaco users.
- Zero runtime dependencies are added, and `guide.gzip` gains 0 B because `xref` validates `src/guide.ts` statically rather than bundling `subpaths.json` into `dist/guide.js`.
- All 5 live `.d.ts` drifts and stale re-exports from #792 are eliminated.
