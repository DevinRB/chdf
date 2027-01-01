# 0252: `@chdf/chdf/lake` — Pure-JS Edge/Browser Apache Iceberg Engine

2027-01-01 · accepted · issue #755

**Context.** Teams querying Apache Iceberg v1–v3 tables on S3, Cloudflare R2, Amazon S3 Tables, and Iceberg REST catalogs (Polaris, Lakekeeper, Nessie, Cloudflare Basin) often want zero-server browser/edge exploration for small, tightly pruned slices, with automatic escalation to ClickHouse when a scan exceeds edge memory or CPU budgets. Core `@chdf/chdf` must remain at **zero runtime dependencies**, retain **0 B delta to `core.gzip`**, ship **zero Wasm / zero `node:*` built-ins**, and keep `guide.gzip` well below `64,000 B`.

**Decision.**

1. **Dev-only MIT `icebird@0.10.10` dependency (zero runtime `dependencies`):**
   - Installed `icebird@^0.10.10` (`0.10.10`, MIT, Hyperparam) in `devDependencies` only and attributed it in `NOTICE` alongside `hyparquet` and `hyparquet-writer`.
   - Extracted shared WebCrypto AWS SigV4 signing (`signAwsSigV4`), OAuth2 client-credentials token exchange (`resolveOAuth2Token`), `IcebergRestAuth`, and Iceberg-to-ClickHouse type mapping (`mapIcebergType`) from `src/sources.ts` into internal `src/iceberg-shared.ts` so both `@chdf/chdf/sources` and `@chdf/chdf/lake` reuse one implementation with zero duplicated SigV4 logic and zero changes to `dist/sources.{js,d.ts}` public surface.

2. **Bundler aliasing in `tools/build.ts` (zero `hyparquet-compressors`, zero Wasm, zero `fs`):**
   - Added `hyparquet-compressors-alias` (virtual namespace `chdf-edge-codecs`) redirecting `^hyparquet-compressors$` imports from `icebird` to pure-TS `src/compress.ts` codecs (`decodeZstd`, `decodeLz4Block`, `decodeLz4Hadoop`) and explicit `E-CAPABILITY` guards for sync `GZIP`, `BROTLI`, `SNAPPY` (so `hyparquet` uses its built-in pure-JS `SNAPPY` decoder instead of Wasm `hysnappy`), and sync Avro `gunzip` (`deflate`).
   - Extended `hyparquet-browser-entry` to redirect bare `^hyparquet-writer$` imports to `node_modules/hyparquet-writer/src/index.js` so `icebird/src/fetch.js` never pulls `hyparquet-writer/src/node.js` (`fs`).
   - Added a `dist/lake.js` dependency-graph guard rejecting any `node:*`, `fs`, `hyparquet-compressors`, `hysnappy`, `fzstd`, `wasm`, `@aws-sdk`, or Arrow/Flechette import.

3. **New experimental subpath `@chdf/chdf/lake` (`src/lake.ts`, `dist/lake.{js,d.ts}`):**
   - **`openIcebergTable(target, options?)`**:
     - Accepts direct metadata JSON URLs (`http(s)://`, `s3://`, `s3a://`), table root URLs (via `metadata/version-hint.text`), `{ metadataLocation }`, `{ tableUrl }`, or REST catalogs (`{ catalogUrl, warehouse?, prefix?, namespace, table }`, honoring vended `config` `s3.endpoint` and SigV4 credentials).
     - Supports Iceberg v1 (inline `schema`, `partition-spec`, and `snapshot.manifests` normalized on load), v2 (manifest lists, partition specs, position & equality deletes), and v3 (`next-row-id`, row lineage, `initial-default`, Puffin deletion vectors). Format version `> 3`, encrypted tables (`encryption-keys`), non-Parquet data files, and sync Avro `deflate` manifests fail explicitly with `E-CAPABILITY`.
     - Executes authenticated HTTP Range reads over `fetch` (skipping `HEAD` when manifest lengths / file sizes are known, falling back on `HEAD` `403`/`405`/`501` to `GET Range: bytes=0-0` and `200` full-buffer caching) using shared WebCrypto SigV4 (`s3` for object storage, `s3tables` / `execute-api` for REST catalogs), Bearer, or OAuth2 auth.
     - Supports lossless 64-bit time travel (`snapshotId`, `asOfMs`, or `asOf` ISO/Date; mutually exclusive).
     - Performs manifest-list pruning (`manifestMightMatch`), partition pruning (`partitionMightMatch`), column min/max bounds pruning (`fileMightMatch`), column projection pushdown (`columns`), and Parquet row-group / bloom-filter / page-index pruning (`icebird`'s `readDataFile` over `hyparquet`).
     - Returns a non-thenable `IcebergLocalFrame` (`Proxy` over `LocalFrame` preserving L1 `then === undefined`) exposing `snapshotId`, `formatVersion`, `metadataLocation`, `tableUrl`, `schema`, `totalManifests`, `prunedManifests`, `totalDataFiles`, `prunedDataFiles`, `scannedDataFiles`, `scannedBytes`, `rowCount`, `partitionFilterApplied`, `warnings`, `stats`, and `table`.
   - **`adaptiveExecute(target, planOrBuild?, options?)`**:
     - Evaluates edge budgets (`maxFiles`: default `16`, `maxBytes`: default `64 MiB`, `maxRows`: default `500_000`, `preferEdge`: default `true`) after manifest/partition/file pruning.
     - Within budget and edge capabilities, materializes and executes `planOrBuild` locally via `LocalFrame` (`mode: "edge"`).
     - Above budget, when `preferEdge: false`, or on unsupported features (`E-CAPABILITY` / `E-BUDGET` / `E-UNSUPPORTED-LOCAL`), transparently escalates to ClickHouse via L8-safe `icebergS3()` (with hoisted `use_iceberg_partition_pruning` and `iceberg_snapshot_id`/`iceberg_timestamp_ms` returned in `escalationSettings`) or `s3Tables()` (when `clickhouseDatabase` is supplied on a REST target), returning `{ mode: "clickhouse", table, stats, escalatedReason, escalationSql, escalationSettings }`.
     - Throws actionable `E-BUDGET` (with contract `Estimate`) or `E-CAPABILITY` when `onEscalate: "error"` or no `connection` is supplied.
     - Never leaks inline SigV4 storage keys into ClickHouse escalation SQL; defaults to `namedCollection`, explicit `chAuth`, `nosign` (when `auth.kind === "none"`), or `hostChain`.

4. **Packaging & governance:**
   - Registered `"./lake"` across all subpath integration points (`package.json` `24 -> 25` exports, `tools/build.ts` entry + `.d.ts` + graph guard + TS 5.0/7.0 ESM/CJS checks + neutral edge smoke test, `test/guide.test.ts`, `site/generate.ts`, `docs/semver.md` as `Experimental`, `test/m6.test.ts`, `test/pack.test.ts`, `tools/smoke-tarball.ts`; `demo/build.ts` untouched).
   - Added concise 1-sentence `openIcebergTable` and `adaptiveExecute` entries to `spec/data/docs.json`.
   - Zero changes to `src/index.ts`, `spec/contracts.ts`, `spec/spec.md`, or `LAWS.md`.

**Consequences.**
- `core.gzip`: **`520,600 B`** (**+0 B delta**; `core.typical.gzip`: **`337,702 B`**, +0 B).
- `guide.gzip`: **`59,315 B`** (**+160 B**, `4,685 B` under `64,000 B` ceiling).
- `dist/lake.js` split entry: `133,158 B` raw / **`30,436 B` gzip**; standalone minified `@chdf/chdf/lake` bundle (including `icebird`, `hyparquet`, pure-TS codecs, `LocalFrame`, and `sources`): `1,247,716 B` raw / **`384,930 B` gzip**.
- Zero runtime `dependencies`, zero Wasm, zero `node:*`, zero `hyparquet-compressors`, zero `@aws-sdk`, zero Arrow/Flechette in `dist/lake.js`.
- Verified in Node ESM, CJS `require()`, TypeScript 5.0/7.0, and the Node-global-stripped neutral edge smoke test.
- Reopen if `icebird` exposes root type exports or ships native async Web `DecompressionStream("deflate-raw")` support for deflate-compressed Avro manifests, or when Iceberg v4 enters standardization.
