# 0120 — Embedded local ClickHouse transport (`@chdf/chdf/chdb`) and typed external source builders (`@chdf/chdf/sources`)

**Status:** Accepted
**Date:** 2026-12-07
**Issues:** #360, #361

## Context

`chdf` compiles to ClickHouse SQL and enforces strict semantic parity (`S1`–`S27`), while core `@chdf/chdf` stays zero-dependency and browser-pure (`L10`). Two practical ecosystem gaps remained for local files and federated databases:

1. **Zero-server local execution (#360):** The repository already used embedded in-process ClickHouse (`chdb`) internally in `dogfood/engine.ts`, but end users had no public adapter to run `chdf` locally without starting a ClickHouse server or Docker container.
2. **Typed local files & federated external databases (#361):** Opening local Parquet, CSV, TSV, JSON/NDJSON, Arrow, ORC, Avro, or SQLite files—or federated PostgreSQL, MySQL, S3, URL, Iceberg, and Delta Lake tables—required hand-writing raw `conn.query(sql\`...\`)` strings with no schema discovery, format detection, or L8 safety helpers.

## Decision

1. **Publish `@chdf/chdf/chdb` (`src/chdb.ts`) as an optional subpath export:**
   - Declare `chdb` as an optional peer dependency (`peerDependencies` + `peerDependenciesMeta.chdb.optional = true`) and mark it external in esbuild so core `@chdf/chdf` remains strictly zero-dependency and browser-safe.
   - Export `createChdbTransport(options?)` (implementing `Transport` over in-process `chdb` with serialized query execution, `PROBE_SQL`, `ArrowStream`/`RowBinaryWithNamesAndTypes` decoding, `exec()`, and `close()`) and `connectLocal(options?)`.
2. **Publish `@chdf/chdf/sources` (`src/sources.ts`) as a zero-dependency subpath export:**
   - Export pure L8-safe SQL table-function builders (`fileExpr`, `urlExpr`, `s3Expr`, `sqliteExpr`, `postgresExpr`, `mysqlExpr`, `icebergExpr`, `deltaLakeExpr`, `detectFileFormat`, `redactSourceSql`) that validate identifiers, safely escape string literals, reject NUL bytes and lone surrogates, and support ClickHouse `namedCollection` references so credentials stay out of SQL.
   - Export schema-discovering async `Frame` openers (`openSource`, `file`, `url`, `s3`, `sqlite`, `postgres`, `mysql`, `iceberg`, `deltaLake`, `describeSource`, `snapshotFromSource`) that run `DESCRIBE` (or accept explicit `SchemaSpec`) and attach typed `Col` definitions onto the returned `Frame` so every `chdf` verb, join, and discovery terminal works seamlessly with full runtime types.
3. **Extend the `chdf` CLI (`src/cli.ts`):**
   - Support `--local` (and `chdb://` URLs) on `doctor`, `info`, `describe`, and `pull`.
   - Support `--file <path>` (with optional `--format` and `--sqlite-table`) on `info`, `describe`, and `pull` so users can inspect, profile, and generate `.d.ts` autocomplete catalogs directly from local Parquet/CSV/TSV/JSON/Arrow/SQLite files.

## Consequences

- Zero-server local analytics over Parquet, CSV, TSV, JSON/NDJSON, Arrow, ORC, Avro, and SQLite works out of the box in Node.js via `connectLocal()` + `file()` / `sqlite()`, with 100% of ClickHouse's vectorized execution and `chdf`'s `S1`–`S27` semantic guarantees.
- Federated joins across local files, S3/Iceberg/Delta Lake, PostgreSQL, MySQL, and ClickHouse tables compile to one ClickHouse `SELECT`.
- Core bundle (`core.gzip`), `chdf/sealed`, and runtime dependencies remain untouched.
