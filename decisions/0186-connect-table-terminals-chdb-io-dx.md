# Decision 0186: Connection, Execution, Result Table, `chdb`, and I/O Ergonomics (`Symbol.asyncDispose`, Inline `params`, `connect(url)`/`connectFromEnv()`, Static Auth, `exists()`/`count()`, `Table` Accessors & `.toLocal()`, `CatalogSnapshotInput`, `fromRows` Key Inference, Typed `inline()`, and `LocalConnection.refresh()`/`.loadTable()`)

- **Date:** 2026-12-22
- **Status:** Accepted
- **Related:** Issue #575, Decisions 0083, 0097, 0120, 0121, 0134, 0141, 0146, 0169, 0174, 0181, 0183
- **Authority:** `spec/spec.md` (§4.1, §5.2, §5.7, §9.2, §9.3, §12.2), `spec/contracts.ts`, `LAWS.md` (L1, L2, L5, L8, L10, L11)

## Context

An everyday-ergonomics audit (Wave 3, Issue #575) identified recurring friction across connection setup, resource cleanup, parameterized query execution, existence/count queries, result table consumption, offline snapshot loading, row ingestion, and embedded `chdb` workflows:

1. **Resource cleanup (`await using`):** `Connection`, `LocalConnection`, `ChdbTransport`, and `SealedClient` required manual `try { ... } finally { await conn.disconnect(); }` boilerplate because none implemented `[Symbol.asyncDispose]()`.
2. **Inline execution/compilation parameters:** Running or compiling a parameterized query always required chaining `.bind(params)` first rather than accepting `{ params }` directly on `ExecOptions` (`q.one({ params })`, `q.collect({ params })`, etc.) and `SqlOptions` (`q.sql({ params })`).
3. **Connection and auth boilerplate:** `connect()` and `connectLocal()` rejected string shorthands (`connect("http://localhost:8123")`, `connectLocal("./warehouse.chdb")`); `Auth` forced nested `{ basic: { user, password } }` and thunk-only `{ token: () => "..." }`; and there was no runtime-neutral `connectFromEnv()` helper reading `CHDF_URL`/`CHDF_USER`/`CHDF_PASSWORD`/`CHDF_KEY`/`CHDF_TOKEN`/`CHDF_DATABASE`.
4. **Existence and row-count terminals:** Checking whether a frame yields any rows or counting its rows required verbose `.limit(1).collect()` or `.agg({ n: count() }).scalar()` chains instead of `.exists()` and `.count()` on `Frame` and `LocalFrame`.
5. **Result `Table` inspection & chaining into `LocalFrame`:** Reading single rows, checking emptiness, mapping/filtering rows, or pivoting directly from a fetched `Table` into `LocalFrame` required calling `toObjects()` or importing standalone `toLocal(table)` separately.
6. **JSON snapshot imports, `fromRows()` key inference, typed `inline()`, and embedded `chdb` table workflows:**
   - Importing a pulled `catalog.json` via JSON modules required `as unknown as CatalogSnapshot` because JSON literals widen string/number/tuple types.
   - `fromRows(rows)` without `{ columns }` returned `Table<DynamicSchema>`, losing static `keyof Row` autocomplete.
   - `Connection.inline(rows, columns)` typed row cell values as `unknown` instead of checking them against `Spec[K]`, and always required explicit `columns` even for simple JS primitive rows.
   - `LocalConnection` lacked `.refresh()` to re-introspect `conn.db` after DDL/DML and `.loadTable()` to materialize a `Table` or JS rows into an embedded ClickHouse `Memory` table safely (L8).

## Decision

1. **`[Symbol.asyncDispose]()` (`await using`):**
   - Declare a TS 5.0-compatible `SymbolConstructor.asyncDispose` global augmentation in `spec/contracts.ts` and add `[Symbol.asyncDispose](): Promise<void>` to `Connection`, `SealedClient`, `ChdbTransport`, and `LocalConnection` (guarded at runtime by `"asyncDispose" in Symbol`).
   - `Connection` and `LocalConnection` delegate to `disconnect()`; `ChdbTransport` delegates to `close()`; `SealedClient` clears its in-memory cache and closes any closable underlying transport while remaining 100% compiler-free, Arrow-free, local-free, and Node-free.
2. **Inline `params` on `ExecOptions` & `SqlOptions`:**
   - Export `SqlOptions` (`{ codec?, now?, rewrites?, params? }`) and add `readonly params?: { readonly [param: string]: BindValue }` to `ExecOptions`.
   - `Frame.sql({ params })` and every `Frame` execution terminal bind `options.params` onto a derived immutable frame before compiling/executing without mutating the receiver (preserving L10 purity on `sql()`).
3. **`connect()`, `connectLocal()`, `connectFromEnv()`, and `Auth` ergonomics:**
   - Extract `ConnectUrlOptions` (shared by `ConnectOptions extends ConnectUrlOptions` and `ConnectFromEnvOptions extends ConnectUrlOptions`) and add string-shorthand overloads `connect(url, options?)` and `connectLocal(path, options?)` while preserving strict rejection of URL-embedded credentials (L8, §9.2).
   - Extend `Auth` with concise `{ readonly user: string; readonly password: string }` and static `{ readonly token: string }` (alongside function token providers; static tokens do not trigger 401 refresh retries and use a deterministic non-plaintext `hash128` cache identity partition).
   - Export async `connectFromEnv(options?)` from core `src/index.ts` (async, preserving L10; reads `globalThis.process?.env` / `globalThis.Deno?.env` with zero `node:*` imports) supporting `CHDF_URL`, `CHDF_USER`, `CHDF_PASSWORD`, `CHDF_KEY`, `CHDF_TOKEN`, and `CHDF_DATABASE` (with explicit `options` taking precedence and auth precedence `CHDF_TOKEN` > `CHDF_KEY` > `CHDF_USER`/`CHDF_PASSWORD`).
4. **`.exists()` and `.count()` terminals on `Frame`, `AnyFrame`, and `LocalFrame`:**
   - `Frame.exists(options?: ExecOptions): Promise<boolean>` executes `SELECT 1 AS _chdf_exists FROM (<compiled>) AS _chdf_e LIMIT 1` (respecting `params`, runtime law checks, budgets, slots, signals, and telemetry) and returns `true` iff at least one row is returned.
   - `Frame.count(options?: ExecOptions): Promise<bigint>` delegates to `agg({ n: count() }).scalar("n", ...)` and returns the exact `bigint` row count.
   - `LocalFrame.exists(options?: LocalFrameOptions): boolean` and `LocalFrame.count(options?: LocalFrameOptions): bigint` evaluate synchronously (L10).
   - Register `"exists"` and `"count"` on `UnopenedTable` (`E-UNOPENED` traps), `FRAME_VERB_METHODS` in `src/ts-plugin.ts`, `terminalNames` in `tools/data.ts`, `TERMINALS` in `dogfood/coverage.ts`, and `spec/data/docs.json`.
5. **`Table` accessors and `.toLocal()`:**
   - Add `readonly isEmpty: boolean`, `at(index)`, `first()`, `last()`, `one()`, `maybeOne()`, `map(fn)`, `filter(fn)`, and `toLocal(options?)` to `Table<S>` and `AnyTable` (with `Table.one()` / `Table.maybeOne()` raising `E-LAW` on 0 or >1 rows, matching `Frame.one()`/`LocalFrame.one()`, and `at(index)` supporting negative indices like `Array.prototype.at`).
   - Implement `Table.toLocal()` via a thin registration hook (`registerToLocal` / `getToLocal` in `src/codec.ts`) registered by `src/local.ts` so `chdf/sealed` stays 100% local-free and `core.typical.gzip` retains tree-shaking of unused `src/local.ts`; calling `table.toLocal()` without core loaded raises `E-CAPABILITY`.
6. **`CatalogSnapshotInput`, `fromRows` key inference, typed `Connection.inline()`, and `LocalConnection.refresh()`/`.loadTable()`:**
   - Add structural `CatalogSnapshotLike` and `CatalogSnapshotInput = CatalogSnapshot | CatalogSnapshotLike`, accepted by `catalog()`, `ConnectOptions.snapshot`, `rolesOf()`, and `SealOptions.snapshot`, while retaining full runtime schema validation (`walk<CatalogSnapshot>`).
   - Add a `Row extends object` overload on `fromRows(rows)` inferring `Table<{ readonly [K in keyof Row & string]: ColType<TAny, boolean> }>` when `columns` is omitted (falling back to `DynamicSchema` for `never[]` and preserving explicit `fromRows<S>()` and `{ columns }` overloads).
   - Type-check `Connection.inline(rows, columns)` cell values via `InlineInputOf<Spec[K]>` / `InlineRowOf<Spec>` (making `Nullable` columns optional or `null | undefined`) and add a 1-arg `Connection.inline(rows)` overload that infers basic ClickHouse primitive schemas from JS values.
   - Add `LocalConnection.refresh(): Promise<void>` (re-introspecting embedded `chdb` into live `conn.db` / `catalogVersion` / `info()` getters while keeping the connection object and namespaces frozen per L2, using §10-valid `chdf_mem_*` isolated `:memory:` database names) and `LocalConnection.loadTable(name, tableOrRows, options?)` (creating/replacing a `Memory` table using L8-quoted identifiers and batched columnar `arrayJoin(arrayZip(...))` parameterized insertion, refreshing `conn.db`, and returning the ready-to-query `Frame`).

## Consequences

- Everyday connection, execution, result-inspection, JSON-snapshot, row-ingestion, and embedded `chdb` scripts require significantly less boilerplate and gain tighter compile-time safety without breaking TypeScript 5.0 floor compatibility, tree-shaking, `chdf/sealed` isolation, L1, L2, L5, L8, L10, or L11.
- The built contract surface grows by 14 members (`524` -> `538` built members in `dogfood/golden/surface.txt`: `connectFromEnv`, `Frame.exists`, `Frame.count`, `LocalFrame.exists`, `LocalFrame.count`, `Table.isEmpty`, `Table.at`, `Table.first`, `Table.last`, `Table.one`, `Table.maybeOne`, `Table.map`, `Table.filter`, `Table.toLocal`).
