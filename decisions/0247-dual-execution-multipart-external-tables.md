# 0247: Dual execution via HTTP multipart external tables and `chdb` zero-IPC

2027-01-01 · accepted · issue #750

**Context.** Analytical workflows frequently need to enrich, filter, or point-in-time join a large remote ClickHouse table against a small local dataset (a `Table`, a `LocalFrame`, or an array of JS row objects) without requiring `CREATE TABLE` DDL permissions, temporary database management, or client-side pulls of the entire remote table. Live probing against both ClickHouse `26.8.51.4` (`ch268`) and ClickHouse `26.12.3.7` (`chnew`) verified that:

- HTTP `multipart/form-data` external temporary tables (`<name>_structure`, `<name>_format`, file part `<name>`) work identically under `readonly=1`, `readonly=2`, and `min_count_to_compile_expression=0` with **zero `CREATE TABLE` DDL**.
- External tables must be referenced by **bare quoted identifier** (`` `name` ``), not `` `default`.`name` `` (`Code: 60 UNKNOWN_TABLE`) and not `` `_temporary_and_external_tables`.`name` `` (`Code: 291 DATABASE_ACCESS_DENIED`).
- `JSONEachRow` round-trips `Int64` (as JSON strings), `Decimal(18, 4)` (as JSON strings), `Date32`, `DateTime64(3, 'UTC')`, `Nullable(...)`, empty 0-row payloads, and hostile strings (single/double quotes, backslashes, newlines, tabs, CR, literal `\N`, UTF-8 / emoji) losslessly on both servers.
- Embedded `chdb` 3.6 exposes `registerArrowTable(name, columns, { session })` (`arrowstream('<name>')`) for zero-IPC in-process registration of `Int32`, `Int64`, `Float64`, `Bool`, and `String` columns (with optional validity masks), and supports `CREATE TEMPORARY TABLE ... ENGINE = Memory` + `session.insert({ format: "JSONEachRow" })` for richer types, empty tables, and multi-scan SQL.

**Decision.**

1. **Public API (`externalTable` + `joinLocal`):**
   - Export `externalTable(name, data, schemaOrOptions?, options?)` from `@chdf/chdf`, returning `ExternalTable<S>` (a branded subtype of `Frame<S>`). Accepts a `Table<S>`, `LocalFrame<S>`, `ExternalTable<S>`, or JS row array (inferring schema via `inferInlineSpecs` or validating explicit `SchemaSpec` via `resolveSchemaSpec`, reusing `validateAndPackRows` and `encodeJsonEachRow` from `src/insert.ts`).
   - Add fluent `joinLocal(localData, on, options?)` on both `Frame` and `LocalFrame`. It creates a deterministic external table (named `ext_<hash12>` when `options.name` is omitted, pure under L10, deterministic under L15, and non-reserved under `loadPlan` §10) and desugars to `.join()`, `.semiJoin()`, `.antiJoin()`, `.crossJoin()`, or `.asofJoin()` (when `options.kind === "asof"`), defaulting `how` to `"left"`.
   - `ExternalTable<S>` works directly as the right side of `.join()`, `.leftJoin()`, `.fullJoin()`, `.crossJoin()`, `.semiJoin()`, `.antiJoin()`, and `.asofJoin()` on both remote `Frame`s and `LocalFrame`s, and is accepted by `toLocal(ext)`.
2. **Remote HTTP multipart lowering (`src/wire.ts`, `src/sql.ts`, `src/transport.ts`, `src/connect.ts`):**
   - External table `scan` nodes use ClickHouse's reserved virtual database `_temporary_and_external_tables` in IR (so `loadPlan` / `parseSource` round-trips preserve bare `` `<name>` `` SQL compilation under L11, since ClickHouse forbids direct access with `Code: 291`), stay tracked in a `WeakMap` (`EXTERNAL_TABLES`) for payload lookup, print as bare `` `<name>` `` in `sql.ts`, include `[name, hash]` in `planHash` input so query caches never collide across different local payloads, and emit `CompiledQuery.externalTables` (omitted when empty).
   - `encodeHttpRequest` forces `multipart/form-data` whenever `externalTables` is non-empty, attaching `<name>_structure`, `<name>_format` (`"JSONEachRow"`), and a `Blob` file part `<name>`.
   - `runChecks` forwards any referenced external tables so `expect`/`validate` checks execute live on external joins.
   - `seal()` refuses plans containing external table payloads with `E-CAPABILITY`, because in-memory payloads cannot be frozen into static SQL manifests.
3. **L8 validation & `E-BUDGET` caps:**
   - External table names must match `/^[A-Za-z_][A-Za-z0-9_]{0,63}$/` and must not collide with reserved HTTP field names (`query`, `query_id`, `database`, `user`, `password`, `readonly`, `session_*`, `quota_key`, `role`, `format`, `default_format`, `extremes`, prototype keys), `param_*` prefixes, or ClickHouse `_structure` / `_format` / `_types` suffixes (`E-NAME`).
   - Column names are validated via `userName()`, and column types via `typeText()` before entering `<name>_structure`.
   - Conflicting external tables sharing a name with different content hashes in one query throw `E-NAME`; identical name + hash deduplicate cleanly.
   - Cumulative serialized bytes and row counts are capped at `DEFAULT_MAX_EXTERNAL_BYTES = 16 MiB` and `DEFAULT_MAX_EXTERNAL_ROWS = 100,000` (configurable on `connect()`, `externalTable()`, and `joinLocal()`), throwing `E-BUDGET` when exceeded.
4. **Embedded `chdb` execution (`src/chdb.ts`):**
   - Uses `chdb.registerArrowTable` + token-aware `FROM`/`JOIN` rewriting to `arrowstream('<name>')` when the external table is non-empty, referenced at most once in the query (single-pass stream semantics), and all columns are `Int32`/`Int64`/`Float64`/`Bool`/`String` (including `Nullable` / `LowCardinality`).
   - Falls back cleanly to `CREATE TEMPORARY TABLE ... ENGINE = Memory` + `session.insert({ format: "JSONEachRow" })` for richer ClickHouse types (`Decimal`, `Date`, `Date32`, `DateTime64`, `Array`, `Map`, `Tuple`, etc.), empty tables, or multi-scan references, closing handles and dropping temp tables in `finally` for both buffered and streaming queries.
5. **In-memory `toLocal()` parity (`src/local.ts`):**
   - `toLocal()` unwraps `ExternalTable` via `localFrameData()`, allowing `toLocal(ext)` and `localFrame.join/semiJoin/antiJoin/asofJoin(ext)` plus `localFrame.joinLocal(...)` to run identically in-memory.

**Evidence.** Live verified against ClickHouse `26.8.51.4` (`127.0.0.1:28123`) and `26.12.3.7` (`127.0.0.1:28141`) under default settings, `min_count_to_compile_expression=0`, and read-only users (`readonly=1` and `readonly=2`), plus embedded `chdb` 3.6 and `toLocal()` parity tests in `test/dual-exec.test.ts`.

**Consequences.** Users can enrich remote ClickHouse queries with small local datasets with zero DDL and full L8/budget safety, while `src/sealed.ts` stays compiler-free, Arrow-free, and Node-free, and `core.gzip` stays well within budget by reusing existing encoding helpers.
