# Decision 0225: Connect, Local, I/O & `Table` Ergonomics (`conn.database` & Unqualified `conn.table()`, `fromRows()` Validation, `latestBy()` Non-NULL-Winning Default, `scalar({ strict: true })` Guidance, `values()` Advisory/ReadAt Hygiene, and Zero-Copy `Table.slice()`/`head()`)

- **Date:** 2026-12-27
- **Status:** Accepted
- **Related:** Issue #673, decisions 0086, 0121, 0186, 0191, 0212, 0214, 0218, 0219
- **Authority:** `spec/contracts.ts`, `spec/spec.md` (§4.1, §5.2, §6.3, §7 S10), `LAWS.md` (L1, L2, L4, L5, L6, L8, L10, S2, S10)

## Context

Comprehensive audit Wave 6-B (Issue #673, Tier-2 ergonomics items #9–#14) identified six concrete friction points across connections, in-memory ingestion, row selection, scalar terminals, discovery metadata, and result tables:

1. **Unqualified `conn.table("orders")` & `conn.database` (#9):** Even when `connect({ database })` configured a default database—or when `connectLocal()` created an isolated `:memory:` database (`chdf_mem_1`, etc.) or defaulted to `"default"`—`Connection` did not expose `conn.database` and `conn.table("orders")` rejected every unqualified table name.
2. **Silent option drops in `fromRows()` (#10):** `fromRows(rows, options?)` (and `fromJson` / `fromNdjson` forwarding to it) did not validate `options` via `given()`. Passing a bare schema object (`fromRows(rows, { id: t.Int64 })`, copying `toLocal(rows, schema)`) or mistyped option keys (`{ column }`, `{ schema }`, `{ columns: null }`) was silently ignored and fell back to type inference.
3. **`latestBy({ key, orderBy: "ts" })` picking `NULL` over non-`NULL` timestamps (#11):** Because `sortKey()` defaults omitted `nulls` to `"last"` (for `sortBy()` per S2) and `latestBy()` selects the **last** row in `orderBy` order (`argMax` for ascending, `argMin` for descending), calling `latestBy({ key: "id", orderBy: "ts" })` or role-defaulted `latestBy()` over a `Nullable` timestamp ordered `[t1, t2, NULL]` and picked `NULL` over every real timestamp.
4. **Misleading `E-LAW` suggestion on `scalar({ strict: true })` (#12):** When `scalar({ strict: true })` failed on 0 or >1 rows, it threw `E-LAW` without an explicit `suggestion`, causing `ChdfError` to append the generic `expect()` fix (`"Provide evidence that proves the law, or pass { check: true } or { assume: true } to expect()."`).
5. **Internal `A-NONUNIQUE-ORDER` noise in `values()` & empty `LocalFrame.values().readAt` (#13):**
   - Bounded discovery queries (`frame.values()` and `frame.describe()` under default `scan: "bounded"`) inject an internal `limit(discoveryRows)` row cap; compiling `meta.advice` on that bounded plan emitted a spurious `A-NONUNIQUE-ORDER: "limit() has no preceding sortBy()..."` advisory even when the user's frame had no unsorted `limit()`.
   - `LocalFrame.values()` (and `LocalFrame.describe()`) always emitted `readAt: ""`, even when an explicit deterministic `{ now }` clock was passed to `toLocal(..., { now })` or `values(..., { now })` or when the source `Table` already carried `meta.asOf`.
6. **Missing public zero-copy `Table.slice()` / `Table.head()` (#14):** `TableImpl` already implemented internal zero-copy prefix slicing (`[SLICE]`), but users had no public `table.slice(start?, end?)` or `table.head(n?)` helpers to take cheap columnar sub-views of a materialized `Table` without copying buffers or round-tripping through JS objects.

## Decision

### 1. `Connection.database` & Unqualified `Connection.table(name)` (`spec/contracts.ts`, `spec/spec.md` §4.1, `src/connect.ts`, `src/chdb.ts`)
- Add `readonly database?: string;` to `Connection<C>` (always present as an own property on runtime `Connection` and `LocalConnection` objects so surface coverage sees it; value is `undefined` when unset).
  - On `connect({ database })` / `connectFromEnv()` (single `CHDF_DATABASE`): `conn.database` is the validated configured `database`; when omitted (or when only multi-database `databases` is supplied), `conn.database` is `undefined`.
  - On `connectLocal()`: `conn.database` is the configured `database` if passed; `undefined` if only `databases` was passed; otherwise the active embedded session database (`chdf_mem_<N>` for isolated `:memory:` sessions, or `"default"` for file-backed or custom-module sessions). Preserved across `refresh()`, `loadTable()`, `annotate()`, and `observe()`.
- Add a 3rd overload `table(table: string): TableHandle;` on `Connection<C>` after the existing `QualifiedTableName` and `(database, table)` overloads (preserving O(1) static `LookupQualifiedTable` / `LookupCatalogTable` typing for known `"db.table"` and `(db, tbl)` literals and keeping `Connection<C> extends Catalog<C>` valid).
- At runtime in `Connection.table(name)`:
  - When `name` contains no `"."` and is non-empty: resolve against `(this.database, name)` if `this.database !== undefined`; otherwise fail with **`E-NAME`** (preserving decision 0191 compatibility and `Catalog.table` / `tableRef` consistency) stating that the name is unqualified and no default database is configured, suggesting `"database.table"`, `(database, table)`, or `connect({ database })`.
  - `"database.table"` and 2-arg `(database, table)` continue to behave identically; malformed dotted strings (`".orders"`, `"shop."`, `"a.b.c"`, `""`) continue to fail with **`E-NAME`**.

### 2. Strict Option Validation in `fromRows()` (`src/io.ts`)
- Enforce `atMost("fromRows", 2, arguments.length)` (and matching 2-arg guards on `fromJson` and `fromNdjson`) and validate `options` via `given(options, what, "columns")`:
  - Reject bare misplaced `SchemaSpec` objects (any plain object containing `t.*` `TypeSpec` values at top level, including `{ columns: t.Int64 }`) with **`E-TYPE`** and a clear suggestion to wrap the schema under `{ columns: { ... } }`.
  - Reject unknown option keys (such as `{ schema }` or `{ column }`), non-plain-object options (`null`, arrays, primitives), and non-plain-object `{ columns }` values (`null`, arrays, primitives) with **`E-TYPE`** (with nearest-key suggestions from `given()`).
  - Preserve `fromRows([])` returning a 0-row `DynamicSchema` table when `options` is omitted.

### 3. `latestBy()` Non-NULL-Winning Default (`spec/contracts.ts`, `spec/spec.md` §5.2 & S10, `spec/data/{verbs,docs}.json`, `src/expr.ts`, `src/frame.ts`, `src/local.ts`)
- Add an optional `defaultNulls: "first" | "last" = "last"` parameter to `sortKey()` and `Fr.#order()`.
- Both `Frame.latestBy()` and `LocalFrame.latestBy()` pass `defaultNulls = "first"` when normalizing `orderBy` keys (both explicit `orderBy` without an explicit `nulls` property and role-defaulted `[eventTime, tieBreakSeq]`).
- Because `latestBy()` keeps the **last** row in `orderBy` order (S10), `nulls: "first"` places `NULL` at the lowest-priority end of the sort order—so non-`NULL` values win over `NULL` in both ascending (`argMax`, `isNotNull(col)`) and descending (`argMin`, `isNull(col)`) orderings, while groups where every row has `NULL` still deterministically retain one row.
- Explicit `{ nulls: "last" }` (or `asc("ts", { nulls: "last" })` / `desc("ts", { nulls: "last" })`) continues to opt into `NULL` winning.
- Zero IR schema or grammar changes: `SortKey` always stores explicit `nulls: "first" | "last"`, so `toSource()`, `parseSource()`, `loadPlan()`, `src/sql.ts`, `src/local.ts`, and `test/reference.ts` all agree with zero divergence. `sortBy()`, `first()`, `last()`, `ewm()`, and `asofJoin()` keep the S2 default `nulls: "last"`.

### 4. Actionable `E-LAW` Suggestions on `scalar({ strict: true })` (`src/connect.ts`, `src/local.ts`, `src/sealed.ts`)
- Provide tailored `suggestion` text on `scalar({ strict: true })` `E-LAW` errors instead of falling back to the generic `expect()` fix:
  - For >1 row: suggest filtering to a single row, aggregating with `.agg(...)`, calling `.limit(1)`, or calling `scalar()` without `{ strict: true }` (with sealed-client phrasing on `SealedClient`).
  - For 0 rows: suggest ensuring the query produces a row or calling `scalar()` without `{ strict: true }` to return `null` when empty.

### 5. `values()` Advisory Noise Suppression & Pure `LocalFrame.values()` `readAt` (`src/frame.ts`, `src/bind.ts`, `src/connect.ts`, `src/local.ts`)
- Track internal discovery-cap `limit(discoveryRows)` nodes created by `boundFrame()` / `boundLimitFrame()` in an internal `WeakSet<PlanNode>` (`INTERNAL_BOUND_LIMITS`) with zero IR changes.
- In `src/bind.ts`, suppress `A-NONUNIQUE-ORDER` for nodes in `INTERNAL_BOUND_LIMITS` so `Frame.values()` and `Frame.describe()` under default `scan: "bounded"` never emit spurious `limit()` advisories, while still preserving any real user-authored `A-NONUNIQUE-ORDER` (e.g. `frame.limit(50).values("col")`) and all other advisories.
- In `LocalFrame.values()` and `LocalFrame.describe()`, populate `readAt` purely without violating **L10** (never reading `Date.now()` or zero-arg `new Date()`):
  1. If an explicit deterministic `{ now }` timestamp was supplied on the call or on `toLocal(..., { now })`, format it via pure arithmetic `instantISO` (`YYYY-MM-DDTHH:MM:SS.mmmZ` for millisecond-aligned instants, nanosecond precision otherwise).
  2. Otherwise, if the underlying source `Table` carries a non-empty `meta.asOf`, reuse `source.meta.asOf`.
  3. Otherwise, return `""` (preserving L10 purity).

### 6. Public Zero-Copy `Table.slice(start?, end?)` & `Table.head(n?)` (`spec/contracts.ts`, `spec/spec.md` §6.3, `src/result.ts`, `src/arrow.ts`)
- Add `slice(start?: number, end?: number): Table<S>` and `head(n?: number): Table<S>` to `Table<S>` (and returning `AnyTable` on `AnyTable`), registered in `strict(TableImpl.prototype, { ..., slice: 2, head: 1 })`.
- `slice(start?, end?)`:
  - Validates `start` and `end` (when provided) as safe integers (`E-TYPE` otherwise) and normalizes negative/out-of-range bounds with standard `Array.prototype.slice` semantics.
  - Zero-copy slices all typed-array storages (`int8`..`float64`, `wide`, `utf8` offsets, `dictionary` codes) and byte-aligned `bool`/`validity` bitmaps via `.subarray()`, sharing underlying `ArrayBuffer`s. For non-byte-aligned `start` (`(start & 7) !== 0`), bit-packs only the tiny `ceil(count / 8)` byte bitmap for `bool` / `validity` so `storage.bits`, `validity`, `toFloat64Array()`, and `toArrow()` remain exact.
  - Allocates an independent `DetachState` and increments shared buffer refcount (`#shared.refs++`) so detaching a slice never invalidates the parent `Table` (and vice versa), while `detach()` clones buffers only if another live view shares them.
  - Updates `meta.complete = false` and `meta.incomplete = { reason: "limit" }` (preserving any prior `incomplete` reason) whenever `count < this.numRows`, keeping `meta` unchanged when all rows are retained (L6).
- `head(n = 10)`: validates `n` as a non-negative safe integer (`E-TYPE` on negatives/non-integers) and delegates to `this.slice(0, n)`.
- In `src/arrow.ts`, when `encodeStorage()` serializes a `utf8` column whose `offsets[0] > 0` (from a non-zero-start `Table.slice()`), rebase offsets to 0 and slice `bytes.subarray(baseOff, endOff)` so emitted Arrow IPC streams stay compact and universally compliant with external Arrow readers.

## Evidence

- Unit, local, I/O, catalog, terminal, advisory, builder, and spec-lock tests across `test/catalog.test.ts`, `test/chdb-sources.test.ts`, `test/io.test.ts`, `test/local.test.ts`, `test/terminals.test.ts`, `test/advisories.test.ts`, `test/builders.test.ts`, `test/sql.test.ts`, `test/sealed.test.ts`, `test/speclock.test.ts`, and `spec/contracts.test-d.ts`.
- Live ClickHouse verification of `latestBy()` with `Nullable` timestamps, `Float64` (`NaN`/`NULL`), all-`NULL` groups, `asc`/`desc`, role-defaulted `latestBy()`, and explicit `{ nulls: "last" }` against both ClickHouse `26.8` (`http://127.0.0.1:28123`) and `26.12` (`http://127.0.0.1:28141`), matching `LocalFrame` row-for-row.
- Dogfood query exercising `fromRows()`, `Table.head()`/`Table.slice()`, `LocalFrame.values({ now })`, and `latestBy()` over nullable timestamps in `dogfood/queries.ts`.
- `node tools/xref.ts` passes with zero cross-reference discrepancies.

## Consequences

- `Connection` gains `database?: string` and unqualified `table(name)` while preserving `Catalog` literal typing and `E-NAME` diagnostics when no default database is configured.
- `fromRows()` / `fromJson()` / `fromNdjson()` fail fast with `E-TYPE` instead of silently dropping misplaced schemas or mistyped options.
- `latestBy()` picks non-`NULL` timestamps over `NULL` by default across SQL, `LocalFrame`, and the reference interpreter (fixing nullable `merged_at` ordering in `dogfood/golden/doing.sql` as well).
- `scalar({ strict: true })` surfaces actionable `E-LAW` suggestions; `values()` / `describe()` omit spurious internal `A-NONUNIQUE-ORDER` noise; `LocalFrame.values()` / `describe()` surface deterministic `readAt` under L10.
- `Table` and `AnyTable` expose zero-copy `slice()` and `head()` with independent detach lifecycles and full Arrow/local/serialization round-trip support.
- Zero new error/advisory codes (remains 48) and zero IR schema or EBNF grammar changes.
