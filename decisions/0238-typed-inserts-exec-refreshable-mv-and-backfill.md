# Decision 0238: Typed Write Path (`Connection.insert`, `Connection.exec`), Refreshable MV Synthesis, and Partition Backfills (Wave D2)

- **Date:** 2026-12-31
- **Status:** Accepted
- **Related:** Issue #715, Decision 0143, Decision 0147, Decision 0150, Decision 0221, Decision 0224
- **Authority:** `LAWS.md` (L8, L9, L10, L11, L13), `spec/contracts.ts`, `spec/spec.md` (§4.1, §9.2, §12.5, §12.6, §14)

## Context

Prior to Wave D2:

1. `Connection` exposed read-only terminals and `frame.insertInto()` was compile-only, leaving applications with no typed write path (`ch.insert(...)`) or statement executor (`ch.exec(compiledInsert | { sql, params })`) over HTTP `connect()` or embedded `connectLocal()` (`chdb`).
2. `synthesizeMv()` (`@chdf/chdf/seal`, decision 0143) synthesized only incremental `AggregatingMergeTree` + `MATERIALIZED VIEW` (`*State`/`*Merge`) rollups, refusing joins, `asofJoin`, windows, `latestBy`, `qualify`, and domain-pack queries that ClickHouse Refreshable Materialized Views (`REFRESH EVERY ...` / `REFRESH AFTER ...`) execute natively.
3. Historical partition backfills had no deterministic, L8-parameterized partition-chunking synthesizer (`INSERT` or atomic staging-table `REPLACE PARTITION`).

## Verified ClickHouse `26.8.51.4`, `26.12.3.7`, & `chdb` `3.6.0` Behavior

All write formats and DDL clauses were probed live before implementation:

1. **`INSERT INTO ... FORMAT ArrowStream` (HTTP):**
   - Verified bit-for-bit round-trip equality (`EXCEPT` returned zero rows) across 21 ClickHouse types (`Int32`, `Nullable(Int64)`, `UInt64`, `Int128`, `Float64` including `NaN`, `Bool`, `String`, `LowCardinality(String)`, `FixedString(4)`, `Decimal(18, 4)`, `Date`, `Date32` including `1969-12-31`, `DateTime('UTC')`, `DateTime64(9, 'UTC')` including pre-1970, `Enum8`, `UUID`, `IPv4`, `IPv6`, `Array(Int32)`, `Map(String, Int32)`, `Tuple(a Int32, b String)`) plus `JSON` on both `26.8.51.4` and `26.12.3.7`.
   - `X-ClickHouse-Summary` reports `written_rows` and `written_bytes`.
2. **`chdb` `3.6.0` embedded writes:**
   - `Session.insert({ table, values, format })` rejects `"ArrowStream"` (`Unsupported raw insert format "ArrowStream"`), and accepts `"JSONEachRow"` with `Uint8Array` / `Buffer` payloads returning `{ rowsWritten, bytesWritten, rowsSent, bytesSent, elapsed }`.
   - Embedded `insert()` therefore encodes validated batches as lossless `JSONEachRow` (decoding incoming raw `ArrowStream` `Uint8Array` inputs via `decodeArrowStream` when the Arrow codec is registered).
3. **Refreshable Materialized View DDL grammar (`26.8.51.4` & `26.12.3.7`):**
   - `REFRESH EVERY <interval>` and `REFRESH AFTER <interval>` are mutually exclusive (`REFRESH EVERY 1 HOUR AFTER 5 MINUTE` fails with `Code: 62 SYNTAX_ERROR` on both servers).
   - Verified exact clause order accepted on both servers:
     `CREATE MATERIALIZED VIEW IF NOT EXISTS <view> [ON CLUSTER <c>] REFRESH (EVERY <interval> [OFFSET <interval>] | AFTER <interval>) [RANDOMIZE FOR <interval>] [DEPENDS ON <db.tbl>, ...] [SETTINGS ...] [APPEND] TO <target> [EMPTY] AS <select_sql>;`
   - Confirmed `SYSTEM REFRESH VIEW <view>` + `SYSTEM WAIT VIEW <view>` populates `<target>` from a multi-table join.
4. **Atomic partition replacement (`26.8.51.4` & `26.12.3.7`):**
   - Verified `CREATE TABLE <stg> AS <tgt>` → `INSERT INTO <stg> SELECT ... WHERE ...` → `ALTER TABLE <tgt> REPLACE PARTITION <id> FROM <stg>` → `DROP TABLE IF EXISTS <stg>`.

## Decision

1. **First-class write methods on `Connection<C, Sem>` (`src/connect.ts`, `src/insert.ts`, `src/transport.ts`, `src/chdb.ts`, `src/http-wire.ts`, `src/frame.ts`):**
   - **`Connection.insert(table, data, options?)`:**
     - Accepts qualified `"db.tbl"` (or unqualified `"tbl"` when `conn.database` is set), `[db, tbl]`, `TableName` / `TableInfo`, or base-table `Frame<S>` (`tableRef` / catalog table), typed against `CatalogTypes`.
     - Accepts a `Table`, `readonly Row[]`, `AsyncIterable<Table | readonly Row[] | Uint8Array>`, or raw `Uint8Array` `ArrowStream` bytes.
     - Resolves target schema from the frame, `TableInfo`, catalog snapshot, or on-demand `DESCRIBE TABLE` (for tables created after connect).
     - Validates column names (`E-NAME`), duplicate columns (`E-DUPCOL`), nullability (`E-TYPE`), `Enum8`/`Enum16` domains (`E-VALUE`), and raw `ArrowStream` IPC framing (`E-STREAM-TRUNCATED`) before sending.
     - Streams batches (`batchRows`, default `10_000`) via `ArrowStream` over HTTP POST (or `JSONEachRow` fallback when `format: "json"`, Arrow codec is absent, or executing against `chdb`), honoring `asyncInsert`, `waitForAsyncInsert`, `queryId`, `signal`, `settings`, `headers`, `headerTimeout`, `timeout`, `logComment`, and `traceparent`.
     - L8-quotes every database, table, and column identifier with `quote()`; **never auto-retries writes**.
     - Invalidates `conn.cache` entries matching the exact target table alias (`"db.tbl"`, or `"tbl"` when no database is known) whenever at least one batch is sent (including partial multi-batch failures so committed batches never serve stale cache hits).
     - Returns `InsertResult` (`{ table, rowsWritten, bytesSent, batches, format, queryIds, queryId? }`).
   - **`Connection.exec(statement, options?)`:**
     - Executes `CompiledQuery` from `frame.insertInto(target)` (validating no unbound required params with `E-UNBOUND` and recovering the target table via an internal `WeakMap` populated by `Frame.insertInto()`) and explicit parameterized `ExecStatement` (`{ sql, params }`) over HTTP POST (`encodeHttpRequest`) and embedded `chdb`.
     - Preserves backwards-compatible `LocalConnection.exec(statement: string, params?)` returning `Promise<void>`.
     - L8-binds every parameter; **never auto-retries writes**; invalidates target table cache tags on `CompiledQuery` inserts; returns `ExecResult` (`{ queryId, rowsWritten, bytesWritten, elapsedMs, invalidatedTables }`).
   - Internal writer registry (`registerTransportWriter` / `getDirectWriter`) leaves the public `Transport` interface unchanged so `endpoint`, `gateway`, and `mock` transports remain unaffected (`src/transport.ts` adds shared zero-retry write helpers so `sealed.gzip` measures `53 947 B`, within the 10% margin of `49 417 B`).
   - `parseSummaryHeader` (`src/http-wire.ts`) surfaces optional `writtenRows` and `writtenBytes` alongside existing `resultRows` and `summary` fields.
   - `QueryOperation` adds `"insert"` for `onEvent` observability.

2. **Refreshable MV synthesis (`synthesizeMv(..., { mode: "refreshable", refresh })`, `src/mv.ts`, `src/seal.ts`):**
   - `MvSynthesisOptions` adds optional `mode?: "incremental" | "refreshable"` (default `"incremental"`) and `refresh?: MvRefreshOptions` (`every`, `after`, `offset`, `randomize`, `dependsOn`, `settings`, `append`, `empty`).
   - Strictly validates ClickHouse intervals (L8), `every` XOR `after`, `offset` only with `every`, `dependsOn` identifiers, and `settings` keys/values.
   - Supports multi-table joins, `asofJoin`, windows, `latestBy`, `qualify`, unions, `distinct`, `limitBy`, `explode`, `unpivot`, `resample({ fill })`, `relativeTime`, and domain packs (`qf`, `futures`, `otel`, `genai`, `analytics`, `macro`, `ops`).
   - Bound `param(...)` values are safely inlined as typed literals via `inlineBakedParams`; unbound parameters are rejected with `E-CAPABILITY`; raw SQL (`raw`) remains rejected with `E-CAPABILITY`.
   - Emits target `MergeTree` DDL + RMV DDL + `backfillSql` + `ddl` + `rollupReadSql` + `columns` + `tableSpec` + `mode: "refreshable"` + typed `readFrame` referencing the target table.
   - Incremental MVs remain strictly unchanged in behavior and emit `mode: "incremental"`.

3. **Partition backfill synthesis (`synthesizeBackfill(frame, target, options)`, `src/mv.ts`, re-exported from `@chdf/chdf/seal`):**
   - Exported from `@chdf/chdf/seal` alongside `synthesizeMv` (no new `package.json` subpath is introduced in this wave to avoid overlapping with concurrent packaging PRs).
   - Supports `mode: "insert"` (chunked L8-parameterized `INSERT INTO ... SELECT ... WHERE ...`) and `mode: "replacePartition"` (per-partition staging table `DROP` + `CREATE ... AS` + L8-parameterized `INSERT` + `ALTER TABLE ... REPLACE PARTITION <validatedId> FROM <stg>` + `DROP`).
   - Accepts discrete partition values or `{ id, value? | from?, to? }` slices, optional `partitionBy` expression (`toYYYYMM(col)`, etc.), `stagingDatabase`, `stagingTablePrefix`, `settings`, `onCluster`, and `parameterized` (default `true`).
   - Emits deterministic `BackfillStep[]` (`{ index, partition, sql, statements, params }`) executable directly via `conn.exec(stmt)`, plus a combined reviewable `script`.

## Evidence

- Unit tests in `test/wire.test.ts` (HTTP mock `fetch` verifying L8 quoting, zero auto-retry on 500/503/network error, `ArrowStream` & `JSONEachRow` batching, `Enum`/nullability/missing-column validation, `AsyncIterable`, `Uint8Array` framing check, `asyncInsert`/`waitForAsyncInsert`, `exec(compiledInsert)` & `exec({ sql, params })`, cache tag invalidation), `test/chdb-sources.test.ts` (embedded `chdb` writes), and `test/mv.test.ts` (RMV clause/interval validation, joins/`asofJoin`/windows/`latestBy`/`qualify`/domain packs, `synthesizeBackfill` `insert` & `replacePartition`, L8 safety).
- Live verification in `test/engine.test.ts` against ClickHouse `26.8.51.4` (`:28123`), ClickHouse `26.12.3.7` (`:28141`), and embedded `chdb` `3.6.0` (rows, `Table`, `AsyncIterable`, raw `ArrowStream` bytes, cache tag invalidation, `Enum`/missing-column rejection, `ch.exec(frame.insertInto(...))`, `synthesizeMv({ mode: "refreshable" })` creation + `SYSTEM REFRESH VIEW` + readback, and `synthesizeBackfill` `insert` + `replacePartition`).
- Bundle size pins (`BUDGETS.md`, zero ceilings raised): re-pinned `core.gzip` from `448 648 B` to `495 197 B` (96.7% of the unchanged `512 000 B` ceiling) and `core.typical.gzip` from `305 445 B` to `321 286 B` (+5.2%), reflecting `Connection.insert()` / `Connection.exec()` / `src/insert.ts` / `src/transport.ts` zero-retry write helpers alongside cumulative Waves A–D growth (`guide.gzip` `53 469 B`, `arrow.gzip` `42 205 B`, and `sealed.gzip` `53 947 B` all remain within their 10% margins).

## Consequences

- `chdf` now provides an end-to-end typed write path, safe non-retrying DDL/DML execution, Refreshable MV DDL synthesis for arbitrary analytic frames, and deterministic partition-chunked backfill plans—all while leaving the public `Transport` interface unchanged, preserving L8 parameterization/quoting and L10 purity for offline builders (`synthesizeMv`, `synthesizeBackfill`), and staying under the unchanged `512 000 B` `core.gzip.max` ceiling.
- `spec/spec.md` §14 is updated to reflect that explicit runtime writes (`Connection.insert()`, `Connection.exec()`) are opt-in operations on live connections while `frame.insertInto()`, `synthesizeMv()`, and `synthesizeBackfill()` remain 100% pure and side-effect-free (L10).
