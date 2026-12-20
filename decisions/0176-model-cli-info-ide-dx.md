# Decision 0176: Semantic Layer `toJsonSchema`/`matches`/`select`/`recordedAt`, CLI Workflows (`diff`, `pull --check`, `explain`, `--types-dir`, `--json`), `info()`/`infer()` Metadata, and IDE/VS Code Sync

- **Date:** 2026-12-19
- **Status:** Accepted
- **Related:** Issue #538, Decisions 0082, 0092, 0119, 0121, 0131, 0136, 0137, 0159
- **Authority:** `spec/spec.md` (§4.3, §4.4, §4.6, §8.5, §12), `spec/contracts.ts`, `LAWS.md` (L5, L8, L10, L11, L14)

## Context

Feedback across semantic-layer APIs, large-catalog CI/CLI workflows, offline inspection (`info()` / `inferRoles()`), and TypeScript/VS Code tooling identified concrete DX gaps:

1. **Semantic Layer & JSON Schema:**
   - `toJsonSchema()` (`@chdf/chdf/io`) only accepted `CompiledQuery`, `SealedEntry`, and `EndpointSpec`, leaving `Frame`, `Table`, and `SemanticModel` without direct OpenAI/MCP-ready schema emission.
   - `ModelDescription` (`model.describe()`) exposed bare column names only, omitting per-column type/domain/role metadata, view/RMV lineage, and measure additivity roles.
   - `WhereOp` lacked `"matches"` (RE2), `"like"`, and `"ilike"`.
   - `AnalyticalRequest` rejected detail / drill-through queries without `measures` or `rollup`.
   - Dual-clock `recordedAt` cutoffs on `Frame.asofJoin()` (decision 0159) were not exposed through `AsofRelationDef`, `TableRelation`, `summarize()`, `rollup()`, or `fromRequest()`.
2. **CLI, `info()`, `infer()`, and Large-Catalog Workflows:**
   - CI pipelines lacked `chdf diff <a.json> <b.json>` and `chdf pull --check` for non-destructive schema-drift checks, `chdf explain` for `EXPLAIN PLAN`/`PIPELINE`/`AST`/`SYNTAX`/`ESTIMATE`, and `--types-dir` (`typesDirOf()`) for splitting 500+ table catalogs per database.
   - `init`, `guide`, `doctor`, and `seal` lacked consistent `--json` output and JSON stderr error envelopes.
   - `parseParamEntries()` eagerly coerced >53-bit integers and numeric-looking strings via `Number()`, `chdf run --csv`/`--ndjson` silently capped at `--limit 20`, and `formatCatalogInfoText()` printed `"undefined"` for unopened table column counts.
   - `frame.info()` / `catalog.info()` omitted `identifiers` schemes, `concordance`, `projections`, `skipIndexes`, and RMV `viewMeta` cadence, while `inferRoles()` did not inspect `ReplacingMergeTree(ver)` / `CollapsingMergeTree(sign)` / `VersionedCollapsingMergeTree(sign, ver)`.
3. **IDE & VS Code Tooling:**
   - `ts-plugin` stripped nominal ID brands (`TStr<Hint, Brand>`) to bare `String`, picked only the first matching table in `CatalogCache` on bare column name collisions, lacked recent `Frame` verbs in `FRAME_VERB_METHODS`, and omitted schema hover cards for `SemanticTable` / `SemanticModel`.
   - `editors/vscode/syntaxes/chdf-formula.tmLanguage.json` missed 13 bare built-ins plus `argMax`/`argMin`, and `editors/vscode/src/core.ts` rejected factory exports `(cat) => Frame` and `CompiledQuery` (`insertInto()`) exports.

## Decision

1. **Semantic Layer (`spec/contracts.ts`, `src/model.ts`, `src/io.ts`, `src/catalog.ts`, `src/pull.ts`):**
   - Extend `toJsonSchema()` (`@chdf/chdf/io`) to accept `Frame`, `Table`, and `SemanticModel` (emitting OpenAI/MCP-ready `AnalyticalRequest` parameter schemas constrained by optional `RequestPolicy` allow-lists, plus output row schemas).
   - Enrich `ModelDescription` with optional `columnMeta` (`ModelColumnDescription`), `isView`, `viewKind`, `rmvSourceView`, and measure `role` while keeping `columns: readonly string[]` backward compatible.
   - Add `"matches"`, `"like"`, and `"ilike"` to `WhereOp` (parameterized via `str.match`, `str.like`, and `str.lower().str.like(lower)`, preserving L8).
   - Allow governed drill-through `AnalyticalRequest` queries via `select: readonly string[]` (mutually exclusive with `measures`/`rollup`), enforcing all `RequestPolicy` rules (`requiredFilters` RLS, `allowDimensions`, `allowRelations`, `maxHops`, `requireTimeRange`, `maxWindow`, `maxLimit`, `maxWhereClauses`).
   - Add `recordedAt` to `AsofRelationDef`, `TableRelation`, `SummarizeSpec`, `RollupSpec`, and `AnalyticalRequest`, forwarding dual-clock `recordedAt` cutoffs to `Frame.asofJoin()`.
2. **CLI, `info()`, `infer()`, and Large-Catalog Workflows (`spec/contracts.ts`, `src/cli.ts`, `src/pull.ts`, `src/info.ts`, `src/infer.ts`):**
   - Add pure `diffCatalogs()` and `typesDirOf()` in `src/pull.ts`, plus `chdf diff`, `chdf pull --check`, `chdf pull --types-dir`, `chdf explain`, and uniform `--json` + JSON stderr error envelopes across CLI commands.
   - Fix `parseParamEntries()` to preserve >53-bit integers (exact `bigint`), leading-zero strings, and target parameter types from `frame.sql().unbound`; remove the implicit 20-row cap on `chdf run --csv`/`--ndjson`; render unopened table column counts cleanly in `formatCatalogInfoText()`.
   - Surface `identifierScheme` on `Field`, `concordance` on `FrameInfo`/`TableSummary`, and `viewMeta`, `projections`, `skipIndexes`, and `identifiers` on `FrameSourceInfo`/`TableSummary`.
   - Extend `inferRoles()` and `InferredFact` to recognize `ReplacingMergeTree(ver)` / `SharedReplacingMergeTree(ver)` / `ReplicatedReplacingMergeTree` (inferring `recordedAt` for temporal `ver` or `tieBreakSeq` for numeric `ver` when `eventTime` is present), `CollapsingMergeTree(sign)` (inferring `sign` as an `additive` collapsing weight), and `VersionedCollapsingMergeTree(sign, ver)`.
3. **IDE & VS Code Sync (`src/ts-plugin.ts`, `editors/vscode/`):**
   - Preserve nominal ID `Brand` in `cleanChdfTypeAtoms()` (`String<"figi">`), disambiguate `CatalogCache` bare-column collisions with table-qualified metadata, synchronize `FRAME_VERB_METHODS`, and render schema hover cards for `SemanticTable` / `SemanticModel`.
   - Sync `chdf-formula.tmLanguage.json` with all bare built-ins and `argMax`/`argMin`, accept factory exports and `CompiledQuery` in `compileChainPreview`/`runChainPreview`, and respect `chdf.catalog` in `buildCliCommand()`.

## Consequences

- Zero runtime dependencies are added to core `chdf`, all synchronous APIs remain pure (L10), and all new filter operators and CLI parameters remain parameterized (L8).
- Existing `ModelDescription.columns`, `FrameInfo`, `CatalogInfo`, and `toJsonSchema()` callers remain 100% backward compatible.
