# Decision 0232: Zero-Ceremony Schema Hydration (`chdf pull`, `@chdf/chdf/sources`, `fromDdl`, `fromStandardSchema`)

- **Date:** 2026-12-31
- **Status:** Accepted
- **Related:** Issue #707, decision 0033, decision 0082, decision 0120, decision 0160, decision 0176, decision 0192, decision 0217
- **Authority:** `spec/contracts.ts`, `spec/spec.md` (§4.1, §4.6), `src/{viewmeta,catalog,pull,sources,cli}.ts`, `tools/build.ts`

## Context

`chdf pull` generates static `.d.ts` type definitions alongside `CatalogSnapshot` JSON, yet several friction points remained across schema hydration workflows:

1. `chdf pull --types` defaulted to off, forcing an explicit opt-in and a two-file `catalog.json` + `catalog.d.ts` ritual.
2. `typesOf()` (referenced in `snapshotFromSource()`'s JSDoc in `src/sources.ts`), `typesDirOf()`, and a single-file `moduleOf()` generator were not exported from `@chdf/chdf/sources`.
3. `chdf pull` lacked `--module`, `--merge`, `--watch`, `--ddl`, remote source flags (`--s3`, `--r2`, `--gcs`, `--iceberg`, `--delta-lake`, `--source-url`), stable `pulledAt` preservation when canonical schema content is unchanged, and a pure-TS fallback for `--file` CSV/TSV/JSON/NDJSON/Arrow when optional `chdb` is unavailable.
4. Generated `.d.ts` declarations omitted dictionaries and `ParameterizedView` parameters.
5. No pure offline `fromDdl()` ClickHouse DDL parser or dependency-free `fromStandardSchema()` converter (Standard Schema v1 JSON Schema, plain JSON Schema, Zod/Valibot object shapes) existed.

## Decision

1. **Extend `ViewMeta` with `parameters` (`spec/contracts.ts`, `src/catalog.ts`, `src/viewmeta.ts`, `src/pull.ts`):**
   - Add optional `readonly parameters?: readonly (readonly [name: string, typeText: string])[];` to `ViewMeta` (validated via `PAIRS` in `src/catalog.ts`).
   - Parse ClickHouse `{param:Type}` placeholders from view query definitions in `parseViewMeta()` (deduplicated in declaration order) and surface them in `typesOf()` / `typesDirOf()` / `moduleOf()` JSDoc.
2. **Emit dictionary declarations (`src/pull.ts`):**
   - When `snapshot.dictionaries.length > 0`, emit `export type <Name>Dictionaries = { ... };` (grouped by database, mapping each dictionary to `{ readonly keys: ...; readonly attributes: ...; }` with optional JSDoc) in `typesOf()`, `typesDirOf()` (including dictionary-only databases), and `moduleOf()`, keeping `<Name>` strictly compatible with `CatalogTypes`.
3. **Export zero-ceremony schema hydration helpers from `@chdf/chdf/sources` (`src/pull.ts`, `src/sources.ts`, `tools/build.ts`):**
   - Export `typesOf`, `typesDirOf`, `moduleOf`, `fromDdl`, and `fromStandardSchema` from `@chdf/chdf/sources`.
   - `typesOf` and `typesDirOf` accept `(snapshot, options?)` (defaulting `typeName: "Chdf"`, `contracts: "@chdf/chdf"`, `docs: true`) while preserving the legacy `(snapshot, name, contracts, options?)` overload in both `src/pull.ts` and `src/sources.ts`.
   - `moduleOf(snapshot, options?)` emits a single self-contained `catalog.ts` module exporting the generated types, `snapshot`, `db`, and `connectCatalog()`.
   - `fromDdl(ddlSql, options?)` parses ClickHouse `CREATE TABLE` / `CREATE [MATERIALIZED|LIVE|WINDOW] VIEW` / `CREATE DICTIONARY` (plus `USE <db>`) purely offline (L10, deterministic default `pulledAt: "1970-01-01T00:00:00Z"`), normalizing type spacing, handling `EPHEMERAL` columns cleanly by omitting them from readable `columns`, and reusing `snapshotOf()`.
   - `fromStandardSchema(database, name, schema, options?)` converts Standard JSON Schema v1 (`~standard.jsonSchema`), plain JSON Schema, Zod v3/v4 shapes, and Valibot object schemas into a typed offline `Frame` via `tableRef()` with zero runtime dependencies.
4. **Upgrade `chdf pull` (`src/cli.ts`, `src/pull.ts`):**
   - Emit `<out-stem>.d.ts` by default whenever writing `--out` (disable with `--no-types`, override with `--types <path>`; omit single default `.d.ts` when `--types-dir` is given or when `--module` is passed without `--out`).
   - Support `--module <path.ts>`, `--merge` (via pure `mergeSnapshots()`), `--watch [ms]` (polling mode with `AbortSignal`/`SIGINT` shutdown), `--ddl <schema.sql>`, and remote source flags (`--s3`, `--r2`, `--gcs`, `--iceberg`, `--delta-lake`, `--source-url`, `--named-collection`, `--nosign`) built via L8-safe source descriptors.
   - Preserve `pulledAt` from an existing `--out` snapshot when canonical content excluding `pulledAt` is unchanged (`sameSnapshotContent()`), unless `--now` is explicitly passed.
   - When `--file` targets an uncompressed CSV/TSV/JSON/NDJSON/Arrow file and `chdb` is unavailable (no `--url`), infer the schema purely in TypeScript via `@chdf/chdf/io` (+ registered Arrow codec); fail Parquet and other binary formats cleanly with `E-CAPABILITY` and an actionable hint.

## Evidence

- Unit, DDL, schema-hydration, and CLI tests in `test/pull.test.ts`, `test/sources.test.ts`, and `test/cli.test.ts`, plus `spec/contracts.test-d.ts` assertions for `ViewMeta.parameters`.
- `node tools/data.ts --write` and `npm run golden` (where applicable), with full 9-job CI matrix (including TS 5.0 floor, size, type cost, and build verification).

## Consequences

- `chdf pull` produces ready-to-use TypeScript types in one command by default, keeps git diffs clean on unchanged pulls, and works offline from DDL files or local CSV/TSV/JSON/Arrow files without native `chdb`.
- Applications can adopt a single self-contained `catalog.ts` module via `--module` or `moduleOf()`, and derive typed offline `Frame`s directly from existing Standard Schema / JSON Schema / Zod / Valibot validators without adding runtime dependencies.
- `ViewMeta.parameters` preserves parameterized view signatures from ClickHouse DDL in snapshots and hover documentation.
