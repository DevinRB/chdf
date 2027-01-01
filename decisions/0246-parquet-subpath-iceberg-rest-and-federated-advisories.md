# 0246: Pure-JS `@chdf/chdf/parquet`, serverless Iceberg REST pull, and federated pushdown advisories

2027-01-01 · accepted · issue #749

**Context.** Users increasingly query Apache Parquet files locally (browsers, Playground, edge workers, Node CLI without `chdb`), inspect Iceberg REST catalogs (Polaris, Lakekeeper, Nessie, Cloudflare Basin Catalog / R2 Data Catalog, AWS S3 Tables REST) without standing up ClickHouse first, and compose federated joins/filters across `postgresql()`, `mysql()`, `sqlite()`, `s3()`, `icebergS3()`, and local MergeTree tables. Core `chdf` must retain **zero runtime `dependencies`** (`tools/budgets.ts`) and keep `core.gzip` under its `512,000 B` ceiling (baseline `498,511 B`–`503,323 B`).

**Decision.**

1. **Shared pure-TS compression decoders (`src/compress.ts`):**
   - Extract `decodeLz4Frame` and bounds-checked RFC 8878 `decodeZstd` from `src/arrow.ts` into `src/compress.ts`, and re-export `decompressZstd` from `src/arrow.ts` to preserve `chdf/arrow` export parity.
   - Add bounds-checked raw LZ4 block decompression (`decodeLz4Block`) and deprecated Hadoop `LZ4` framing support (`decodeLz4Hadoop`) for Parquet `LZ4_RAW` and `LZ4` pages. Tree-shaking keeps `arrow.gzip` unchanged.
2. **New opt-in subpath `@chdf/chdf/parquet` (`src/parquet.ts`, `package.json`, `tools/build.ts`, `NOTICE`):**
   - Add MIT-licensed `hyparquet` (`^1.35.4`) and `hyparquet-writer` (`^0.18.13`) strictly to `devDependencies` (zero runtime `dependencies`; zero `hyparquet-compressors`). Record MIT attribution in `NOTICE`.
   - Import browser/edge entry points (`hyparquet/src/index.js`, `hyparquet/src/thrift.js`, `hyparquet-writer/src/index.js`, `hyparquet-writer/src/thrift.js`) so `dist/parquet.js` contains zero `node:*` built-ins, zero bare `fs` imports, zero Wasm, and zero Arrow/Flechette modules.
   - Wire `src/compress.ts` (`ZSTD`, `LZ4_RAW`, `LZ4`) and built-in `SNAPPY`/`UNCOMPRESSED` into `PARQUET_COMPRESSORS`, plus async pre-decompression via Web `DecompressionStream("gzip")` for `GZIP` pages (`DATA_PAGE`, `DICTIONARY_PAGE`, `DATA_PAGE_V2`).
   - Export `readParquetMetadata(source, options?)`, `readParquet(source, options?)`, `parquetToLocal(source, options?)`, `writeParquet(input, options?)`, `PARQUET_COMPRESSORS`, and `decompressGzipAsync`. HTTP/HTTPS URL sources issue HTTP `Range` requests via `fetch` with `HEAD` -> `GET bytes=0-0` `Content-Range` fallback and do not depend on `res.body !== null` so edge/browser runtimes work cleanly.
   - Preserve lossless `ChDtype` mapping (`Decimal` unscaled `BigInt` via raw schema pass, `Date32`, `DateTime64` millis/micros/nanos, `Int64`/`UInt64`, `Float32`/`Float64`, `Bool`, `String`, `UUID`, `Nullable`). Emit self-contained `dist/parquet.d.ts` with zero devDependency type imports.
   - Add `@chdf/chdf/parquet` to `tools/build.ts` (`buildDist()` isolation checks, `verifyDist()` TS 5.0 floor & TS 7.0 current ESM/CJS checks, and neutral edge/browser smoke test with `process`, `Buffer`, and `global` removed).
3. **Cloudflare Basin Catalog & serverless Iceberg REST pull (`src/sources.ts`, `src/cli.ts`):**
   - Add `basin()`, `basinCatalogEndpoint()`, and `basinCatalogDDL()` for Cloudflare Basin Catalog (formerly R2 Data Catalog) with strict L8 `accountId`/`bucket` validation.
   - Add `pullIcebergRestCatalog(options)` speaking the 4 standard Iceberg REST read endpoints (`/v1/config`, `/v1/{prefix}/namespaces`, `/v1/{prefix}/namespaces/{ns}/tables`, `/v1/{prefix}/namespaces/{ns}/tables/{tbl}`) with Bearer token, OAuth2 client credentials, or pure WebCrypto (`crypto.subtle`) AWS SigV4 signing, returning a validated `CatalogSnapshot` usable directly with `typesOf()` and `catalog()`.
   - Wire `chdf pull --iceberg-rest <url>` (plus `--warehouse`, `--token`/`--env`, `--namespace`, `--prefix`, `--db`, `--out`, `--types`) in `src/cli.ts` with zero ClickHouse server or `chdb` required.
4. **Federated & lake pushdown advisories (`spec/contracts.ts`, `spec/spec.md`, `spec/data/errors.json`, `src/sql.ts`, `src/sources.ts`, `src/bind.ts`):**
   - Add three new `AdvisoryCode` values: `A-FEDERATED-JOIN` (heterogeneous remote/local join without `semi`/`anti` or pre-aggregation), `A-REMOTE-PUSHDOWN` (non-pushdownable predicate/expression over federated `postgres`/`mysql`/`sqlite`), and `A-HIVE-PRUNING-MISSED` (Hive-partitioned S3/R2/URL or Iceberg/Delta Lake source scanned without pruning setting or filter predicate).
   - Attach lightweight `SourceMeta` in `src/sql.ts` (`registerSourceMeta`/`sourceMetaOf`) from `src/sources.ts`, with SQL-text fallback in `src/bind.ts` so advisories survive `loadPlan(q.toIR())` round-trips (L12) while adding minimal bytes to `core.gzip`.
5. **Playground Parquet drag-and-drop (`demo/`):**
   - Register `chdf/parquet` and `parquet.d.ts` in `demo/build.ts` and accept `.parquet` / `.pqt` files in `demo/src/app.ts` drag-and-drop and file picker via `readParquet()` + `toLocal()`.

**Consequences.** Zero runtime dependencies are added, `core.gzip` stays well under `512,000 B`, `arrow.gzip` stays within budget, and browsers/edge workers gain pure-JS Parquet read/write and serverless Iceberg REST introspection. `spec/data/errors.json` grows from 48 to 51 codes (`spec/data/fixes.json` and `spec/data/advisory-fixes.json` regenerated via `node tools/data.ts --write`). Reopen if ClickHouse adds native Parquet compression negotiation or if `hyparquet-writer` adds pure-JS Zstd/GZIP writing.
