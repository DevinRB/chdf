# Changelog

All notable changes to the **chdf — ClickHouse Typed Analytics** VS Code / OpenVSX extension are documented in this file.

## [0.5.0-beta.0] — 2027-01-01

### Added

- **Top-level non-exported `const` previews (`#709`, `#736`):** `Preview SQL` and `Preview Rows` CodeLenses now detect, compile, and execute both exported and top-level non-exported `const` chdf query chains cleanly in an isolated subprocess without mutating workspace files.
- **Zero-ceremony `catalog.ts` & Wave D4 pack support (`#734`, `#736`, `#744`):** Added `workspaceContains:**/catalog.ts` activation, Wave D4 pack macro detection across `ops`/`otel`/`genai`/`analytics`, `after()`/`tail()` verb recognition in `@chdf/chdf/ts-plugin`, `defineTable()`/`fromStandardSchema()` chain hints, nominal `Row*Expr`/`Agg*Expr` hover formatting (`#713`), and refreshed offline bundled `@chdf/chdf/guide` + `@chdf/chdf/guide/packs` docs.

## [0.4.0-beta.1] — 2026-12-26

### Added

- **Synced `@chdf/chdf/ts-plugin` and TextMate formula grammar with `0.4.0-beta.1` DSL** (`#568`, `#576`, `#580`, `#619`, `decisions/0187`, `decisions/0211`): Added completions, hovers, and formula syntax highlighting for SQL infix `is [not] null` / `[not] like` / `[not] ilike`, `??` nullish coalescing, `cast()`, `not(...)`, in-formula `.over()` / `.cum()` / `.roll(preceding, following)`, `quantiles`, `topK`, `windowFunnel`, `lag`, `lead`, `eqNullSafe`, `inRange`, `widen`, `dt.parse({ type, tz, format })`, `sample()`, `unpivot()`, `withTotals()`, `withRollup()`, `withCube()`, `pivot()`, and dual-mode domain pack transforms.
- **Updated `UnopenedTable` & `ts-plugin` verb parity** (`#568`): Added missing 0.4.x verbs to `UnopenedTable` and `ts-plugin` completion/hover providers, aligned `LocalFrame` and `Table` serialization completions (`toSerializableRows`, `toJson`, `toCsv`, `toNdjson`), and updated offline bundled guide docs (`chdf.guide`).

## [0.4.0-beta.0] — 2026-12-21

### Added

- **Synced `@chdf/chdf/ts-plugin` and TextMate formula grammar with `0.4.0-beta.0` DSL** (`decisions/0176`): Added completions, hovers, and formula syntax highlighting for `dedup()`, `qualify()`, `unionByName()`, `subquery()`, `argMax()`/`argMin()`, `groupArray`/`groupUniqArray`/`stringAgg`/`any`/`anyLast`, `nullIf`, `clamp`, `mapValues`, extended `between`, calendar/string/array/map/tuple/JSON built-ins, `formula.ts` parity constructs (`if`/`when`/`in`/`between`/`dictGet`/`ago`/`subquery`/`.where()`/`.distinct()`), and `expr.unbrand()`.
- **Updated `chdf` CLI and docs awareness**: Aligned extension helpers with `chdf diff`, `chdf explain`, `chdf pull --table`/`--exclude`, and `chdf seal --types`.

### Fixed

- **Compact `StringKernels` hover formatting** (`#531`): Handled `StringKernels` and skipped TypeScript `& ... N more ...` truncation clauses in hover collapse logic so completion details and QuickInfo stay readable.

## [0.3.0-beta.0] — 2026-12-10

### Added

- **100% offline `chdf: Open DSL Guide / Function Help`** (`chdf.guide`): Bundled `@chdf/chdf/guide` and `@chdf/chdf/guide/packs` directly into the extension host so DSL guides, exact symbol lookups, pack wildcards (`qf.*`, `macro.*`, `futures.*`, `otel.*`, `analytics.*`, `genai.*`, `ops.*`), and `?search` queries work instantly offline without spawning `npx`.
- **Marketplace & OpenVSX metadata**: Added 128×128 extension icon (`icon.png`), dark Tufte Slate `galleryBanner`, `homepage`, `bugs`, `qna`, and extension `CHANGELOG.md`.
- **Updated formula grammar & ts-plugin intelligence**: Added syntax highlighting, completions, hovers, and `CHDF_CHAIN_HINT` CodeLens detection for Wave B3/C3 DSL features (`null`, `isNull`, `notNull`, `fillNull`, `jsonPath`, `tupleAt`, `.final()`, `.explode()`).

### Fixed

- **Lexer-aware SQL Preview formatting**: Replaced the regex clause line-breaker in `formatPreviewSql` with chdf's lexer-aware `formatSql()` so SQL keywords inside string literals or quoted identifiers are never split across lines and `ARRAY JOIN` / `LEFT ARRAY JOIN` / `QUALIFY` / subqueries indent cleanly.
- **Preview subprocess & status bar hardening**: Added `chdf.nodePath` setting, Electron `PATH` Node resolution, workspace `cwd` forwarding, Node `>= 22.18` TypeScript import guard, `BoundParam[]` / unbound parameter tables, human-readable `Date`/`Instant`/`Decimal` cells, and gated status bar display to chdf workspaces.

## [0.2.0-beta.2] — 2026-12-09

- Expanded bundled `@chdf/chdf/ts-plugin` hover and completion coverage across financial packs (`qf`, `macro`, `futures`, `otel`) and core scalar math built-ins (`ln`, `exp`, `sqrt`, `erf`, `erfc`).

## [0.2.0-beta.1] — 2026-12-07

- Added `chdf: Preview Result Rows` (`chdf.previewRows`) command, **Preview Rows** CodeLens, and interactive webview toolbar rendering sticky-header HTML tables with ClickHouse column types, completeness warnings, scan telemetry, and collapsible SQL details.

## [0.2.0-beta.0] — 2026-12-07

- Initial zero-config VS Code / OpenVSX companion extension bundling `chdf-ts-plugin` (`contributes.typescriptServerPlugins`), TextMate injection grammar for ``expr`...` `` / ``where`...` ``, live side-by-side **Preview Compiled SQL** webview & CodeLens, `catalog.json` status bar, and `chdf pull` / `doctor` / `guide` commands.
