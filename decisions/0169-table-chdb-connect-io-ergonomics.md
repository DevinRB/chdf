# 0169: Table/Value/Frame JS interop, `connectLocal()` isolation & `.exec()`, and HTTP `database`/session settings & live catalog parity

- **Date:** 2026-12-17
- **Status:** Adopted
- **Issues:** Closes `#534` (extends decisions `0091`, `0120`, `0121`, `0134`, `0146`, `0147`, `0166`)
- **Evidence:** `spec/contracts.ts`, `spec/contracts.test-d.ts`, `spec/spec.md` (§4.1, §5.2, §5.6, §5.7, §6.3, §9.2), `src/format.ts`, `src/result.ts`, `src/frame.ts`, `src/local.ts`, `src/io.ts`, `src/chdb.ts`, `src/wire.ts`, `src/transport.ts`, `src/connect.ts`, `src/index.ts`, `tools/build.ts`, `examples/grafana-and-dbt/grafana-proxy.ts`, `test/printers.test.ts`, `test/io.test.ts`, `test/wire.test.ts`, `test/chdb-sources.test.ts`, `test/transport.test.ts`, `test/terminals.test.ts`, `test/local.test.ts`, `test/engine.test.ts`, live verification against ClickHouse 26.8 (`ch268`) and latest (`chnew`), `npm run gates`

## Context

Three ergonomic and parity friction clusters existed across query results, `@chdf/chdf/chdb`, `@chdf/chdf/io`, HTTP settings, and live catalog introspection (`#534`):

1. **`Table` / `Column` / Value wrapper / `Frame` / `@chdf/chdf/io` interop:**
   - `DecimalValue`, `InstantValue`, and `DateValue` lacked JS/JSON conversion helpers (`toNumber()`, `toFixed(digits?)`, `toDate()`, `epochMs`, `toJSON()`).
   - `Table` lacked `[Symbol.iterator]()`, `toObjects()` (plain `{}` prototype objects where `hasOwnProperty` works), `toArrays()`, `toMarkdown(options?)`, and customizable `toString(options?)`; `Column` lacked `toArray()` and `[Symbol.iterator]()`; `AnyTable` lacked `.col(name)`.
   - `Frame`, `AnyFrame`, and `LocalFrame` lacked single-row `one()` and optional-row `maybeOne()` terminals, and `scalar()` conflated empty (0 rows) with a row-0 `NULL`.
   - `@chdf/chdf/io` kept `toJsonFriendly` private, lacked `toSerializableRows()` and `toMarkdown()`, and ignored `domain.pattern?.regex` in `toJsonSchema()`.
2. **`connectLocal()` (`src/chdb.ts`):**
   - Returned `Connection<C>` without `.exec(statement, params?)`, preventing setup DDL/DML directly on the local connection.
   - Shared a single global `sharedMemorySession` across independent `connectLocal()` calls (skipping cleanup on `close()` and leaking tables/settings), restricted `settings` to `Record<string, string>`, and ran `SET ... = DEFAULT` in `finally` without catching cleanup errors (masking upstream query failures).
3. **HTTP settings & live catalog parity (`src/wire.ts`, `src/transport.ts`, `src/connect.ts`):**
   - `ConnectOptions` lacked a top-level `database?: string` option while `RESERVED_SETTINGS` rightly blocked `settings.database`.
   - `createDirectTransport` and `gatedUserSettings` dropped valid ClickHouse HTTP protocol/session parameters (`session_id`, `session_check`, `session_timeout`, `quota_key`, `role`) because they are not rows in `system.settings`.
   - Live `introspectSnapshot()` duplicated a subset of metadata parsing (`constraints: []`, missing `projections`, `skipIndexes`, `system.functions`/`system.aggregate_function_combinators`), and `UnopenedTable.open()` never cached opened tables back into `conn.table()`.

## Decisions

1. **`Value`, `Column`, `Table`, `AnyTable`, `Frame`, `LocalFrame`, and `@chdf/chdf/io` ergonomics (`spec/contracts.ts`, `src/result.ts`, `src/format.ts`, `src/frame.ts`, `src/connect.ts`, `src/local.ts`, `src/io.ts`):**
   - Add `toNumber(): number`, `toFixed(digits?: number): string` (pure exact `bigint` half-away-from-zero rounding), and `toJSON(key?: string): string` on `DecimalValue` (accepting `JSON.stringify`'s `key` argument under L5 strict arity).
   - Add `readonly epochMs: number`, `toDate(): Date`, and `toJSON(key?: string): string` on `InstantValue` (floored toward `-Infinity` to whole milliseconds) and `DateValue`.
   - Add `toArray(): JsOf<C>[]` and `[Symbol.iterator](): IterableIterator<JsOf<C>>` on `Column<C>`.
   - Add `col(name: string): Column<ColType<ValidType, boolean>>` on `AnyTable`, plus `[Symbol.iterator]()`, `toObjects()`, `toArrays()`, `toMarkdown({ maxRows? })`, and `toString({ maxRows?, maxColWidth? })` on `AnyTable` and `Table<S>`. `toObjects()` constructs plain `{}` objects via `Object.defineProperty` (prototype-pollution safe while supporting `hasOwnProperty` and `assert.deepStrictEqual`).
   - Add `one()` (throws `ChdfError` `"E-LAW"` if row count `!== 1`), `maybeOne()` (`undefined` on `0` rows, throws `"E-LAW"` if `> 1` rows), and `scalar(column?, { strict? })` (`{ strict: true }` distinguishes `0` rows from row-0 `NULL` by throwing `"E-LAW"` when row count `!== 1`, while leaving default `scalar()` 100% backward compatible) across `Frame<S>`, `AnyFrame`, and synchronous `LocalFrame<S>`.
   - Export `toSerializableRows(table, options?)` and `toMarkdown(table, options?)` from `@chdf/chdf/io`, update `examples/grafana-and-dbt/grafana-proxy.ts` to use `toSerializableRows`, and emit JSON Schema `pattern` from `domain.pattern?.regex` in `toJsonSchema()` (including `Nullable` and row/param domains).
2. **`connectLocal()` (`src/chdb.ts`):**
   - Return `LocalConnection<C>` (`Connection<C> & { exec(statement: string, params?: Readonly<Record<string, unknown>>): Promise<void> }`) preserving `.exec()` across `annotate()` and `observe()`.
   - Because `libchdb` enforces one active data directory path per Node process, manage a refcounted temporary `:memory:` directory where each `connectLocal()` / `createChdbTransport()` opens its own isolated `Session(dir)` and isolated ephemeral database (`_chdf_mem_<N>`) unless `database` is specified, drops its database and closes its session (`session.close()`) on `close()`, and removes the temporary directory when the refcount reaches zero.
   - Widen `ConnectLocalOptions.settings` and `ChdbTransportOptions.settings` to `Readonly<Record<string, string | number | boolean>>` validated via `validateUserSettings`, support `database`, and wrap `SET ... = DEFAULT` cleanup in `try/catch` inside every `finally` block so cleanup failures never mask upstream query errors.
3. **HTTP `database`, session parameters, and live catalog parity (`src/wire.ts`, `src/transport.ts`, `src/connect.ts`, `src/index.ts`):**
   - Add `readonly database?: string` to `ConnectOptions` (validated by `validateDatabaseName`, forwarded through `connect()`'s `takes` whitelist and `createDirectTransport`, and sent via both HTTP `database` query/form parameter and `X-ClickHouse-Database` header without weakening `RESERVED_SETTINGS` on `settings.database`).
   - Export `HTTP_SESSION_PARAMS` (`session_id`, `session_check`, `session_timeout`, `quota_key`, `role`) with L8 value validation in `validateUserSettings`, allowing them through both `createDirectTransport` (including `probe()`) and HTTP `gatedUserSettings` even when not present in `system.settings` or under `readonly=1`, while serializing concurrent HTTP requests sharing a `session_id` (in `createDirectTransport`, `introspectSnapshot`, and `Scheduler`) so parallel introspection or queries never fail with `SESSION_IS_LOCKED`.
   - Reuse `STATEMENTS` and `snapshotOf()` from `src/pull.ts` inside `introspectSnapshot()` so live `connect()` catalogs populate `constraints`, `projections`, `skipIndexes`, `dictionaries`, `viewKind`/`viewMeta`/`rmvSourceView`, and `functions`/`combinators` identically to `chdf pull` (gracefully degrading on `ACCESS_DENIED (497)` for `system.functions`/`system.aggregate_function_combinators` or `create_table_query`), and cache opened tables in `wrapCatalog` across repeated `.open()` and `conn.table()` calls (clearing in-flight state on rejection).

## Consequences

- Callers can iterate `Column`/`Table` natively, safely convert values to plain JSON/JS/Markdown objects without `JSON.stringify` crashes, and enforce exact `one()`/`maybeOne()`/`scalar({ strict: true })` row cardinality across server and local execution.
- Concurrent and sequential `connectLocal()` calls cleanly isolate schemas, tables, and session settings without tripping `chdb`'s per-process directory restriction, and expose `.exec()` directly.
- Direct HTTP connections cleanly support default `database` scoping, session/quota/role HTTP parameters, full `pull`-parity catalog metadata, and cached lazy table opening.
