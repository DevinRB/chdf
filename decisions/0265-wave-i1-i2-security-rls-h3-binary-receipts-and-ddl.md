# 0265: Wave I1 & I2 Security Hardening (`inline` L8/L11, `RAW_WIRE`-Free `wireParams`, `tenantRlsPlugin`, `SemanticModel` RLS), `H3Index` Scalars, Binary Parity, Receipts & DDL Keys

Date: 2027-01-02
Status: Accepted
Issues: #820, #821

## Context

The pre-`0.6.0-beta.0` adversarial release-readiness audit (`#820`, `#821`) identified security, tenant-isolation, type-lowering, and binary-fidelity defects across core compilation, wire serialization, RLS plugins, `SemanticModel`, `LocalFrame`, static sealing, cryptographic table receipts, spatial distance, DDL key expressions, and MV latency guards:

1. **L8 / L11 `inline` parameter canonicalization, `bakedLiteralSql()`, and `RAW_WIRE` elimination (`#820`):**
   - `loadPlan(..., { mode: "safe" })` and `parseSource(..., { mode: "safe" })` permit `inline` plan nodes, while `resolveBindings()` bound `inlineParams` via raw `String(value)` without canonical validation, `bakedLiteralSql()` interpolated composite strings directly into `CAST(... AS ...)` (and emitted invalid self-casts for `Geo`, `Tuple`, and `Map`), and `src/wire.ts` trusted `{ [RAW_WIRE]: value }` objects while returning unfrozen `{ [RAW_WIRE]: "..." }` from public `wireParams()`.
2. **`tenantRlsPlugin` DDL/write coverage and schema-source resolution (`#820`):**
   - `LocalConnection.loadTable()` and `seedCatalog()` bypassed `tenantRlsPlugin` via direct `transport.exec()` calls; `frame.insertInto(target)` + `conn.exec()` bypassed `tenantRlsPlugin` on both the `SELECT` source and `INSERT` target when `allowRawQuery: true`; and `findTableCols()` / `transformInsert()` missed `sourceKey(database, table)` schemas from `tableRef()` and opened lazy tables.
3. **`SemanticModel` `RequestPolicy.requiredFilters` propagation & `1:m` `how: "inner"` (`#820`):**
   - `RequestPolicy.requiredFilters` (both global `"*"` / flat lists and per-table filter maps) were applied only to root `req.from`, omitting related `m:1`, `1:1`, `asof`, `1:m`, and `m:n` tables, and `1:m` relations ignored `how: "inner"`.
4. **`TH3Index` (`"h3"`) scalar classification & `LocalFrame` `Uint8Array` binary parity (`#820`):**
   - `SCALAR` (`src/sql.ts`) and `SCALAR_DICT_ATTR` (`src/expr.ts`) omitted `"h3"`, causing `explode(..., { outer: true })` on `Array(H3Index)` to emit non-nullable `0n` instead of `NULL` (L3/L4/S8) and `nthValue()` / nullable dictionary lookups on `H3Index` to fail.
   - `LocalFrame` string/byte builtins coerced `Uint8Array` via `String(v)` (`"255,0,254"`), and `groupKeyIdentity()` / `joinScalarKey()` / `evalCast()` / `castFullKeyVal()` diverged between UTF-8 `string` and `Uint8Array` cells.
5. **Static seal JSON binary encoding, `parseOverlay()` `cardinality`, `StaticSealBundle.receipt`, and string cursor tokens (`#820`):**
   - `seal({ target: "static", staticFormat: "json" })` replaced non-UTF-8 `String` / `FixedString` bytes with `\uFFFD`; `parseOverlay()` rejected `"1:m"` and `"m:n"` relation cardinalities emitted by `model.toOverlay()`; `StaticSealBundle` lacked an optional `receipt?: unknown` envelope slot; and `SummarizeSpec.cursor`, `RollupSpec.cursor`, and `AnalyticalRequest.cursor` rejected opaque base64url cursor tokens from `Table.nextCursor()`.
6. **`TableReceipt` binary hashing, null-safe `geo.haversineM`, DDL key canonicalization, and `checkMvLatencyGuard` (`#821`):**
   - `createTableReceipt` / `verifyTableReceipt` hashed `table.toObjects()`, colliding distinct non-UTF-8 binary payloads (e.g. WKB geometries, MVT tiles) that decoded to identical `\uFFFD` strings.
   - `geo.haversineM()` lowered with ClickHouse `least(1.0, x)`, which swallows `NULL` into `1.0` (`\pi R \approx 20015109.36` m instead of `NULL`), corrupting outer `spatialJoin` and `spatialAccessibility`.
   - `fromDdl`, `defineTable`, and `planMigration` mishandled `ORDER BY tuple()`, `tuple(a, b)`, parameterized `::Type(...)` casts, lambdas, `EXTRACT`/`TRIM(... FROM ...)`, column/type identifier collisions, and `CAST` spelling normalization.
   - `checkMvLatencyGuard()` used untyped 2-arg `format(JSONEachRow, ...)` on `sampleRows` and unscoped `FROM` regex replacement across CTEs and `EXTRACT(YEAR FROM ...)`.

## Decision

1. **Canonical `Array(Tuple(...))` `inline` bindings, `parseDtype`-driven `bakedLiteralSql()`, and `RAW_WIRE`-free `wireParams()` (`src/value.ts`, `src/bind.ts`, `src/connect.ts`, `src/wire.ts`, `src/mv.ts`, `src/chdb.ts`, `src/dev.ts`):**
   - Canonicalize all `inline` bindings (including `loadPlan` / `parseSource` safe-mode plans) through `canonicalizeInlineRows()` as frozen canonical `Array(Tuple(...))` structures, rejecting raw strings/non-arrays and parameter-name collisions between `inline` and expression `param` nodes with `E-TYPE`.
   - Drive `bakedLiteralSql()` from `parseDtype(type)` so `Geo`, `Tuple`, `Map`, and `Array` emit valid typed ClickHouse SQL literals with zero raw string splicing.
   - Delete `RAW_WIRE` completely. Quote composite string scalars in `compositeWire()` with doubled single quotes (`''`) and raw control/backslash characters so `paramText()` and `chdb.queryBind()` escape once without double-escaping, return frozen `Readonly<Record<string, WireParamValue>>` from `wireParams()`, and pass pre-decoded `chdf dev` parameters via a module-private `WeakMap` (`attachPredecodedChdbParams`).

2. **Exhaustive `tenantRlsPlugin` DDL/write & schema-source enforcement (`src/plugins.ts`, `src/frame.ts`, `src/connect.ts`, `src/chdb.ts`):**
   - Refuse `LocalConnection.seedCatalog()` and `loadTable()` with `E-ROLE` under strict `tenantRlsPlugin` (`allowRawQuery: false`); when `allowRawQuery: true`, verify non-exempt `loadTable()` schemas include the tenant column before DDL and route row writes through `conn.insert()` whenever insert plugins are active.
   - Resolve `sourceKey(database, table)` in `findTableCols()` and `transformInsert()`, passing verified pre-`DESCRIBE` target schemas from `resolveInsertTarget()` so `tableRef()` and opened lazy tables work while untracked string table names still fail closed (`E-ROLE`).
   - Re-compile `frame.insertInto(target)` inside `conn.exec()` through `applyFramePlugins` + `applyQueryPlugins`, verify target table & tenant column on non-exempt targets, auto-append missing tenant columns with a bound L8 parameter, reject mismatched literal tenant projections synchronously (`E-ROLE`), and guard dynamic tenant projections with `throwIf(ifNull(_chdf_ins.<col> != {p:Type}, 1), ...)` mapped to `E-ROLE`.

3. **`SemanticModel` RLS propagation & `1:m` `how: "inner"` (`src/model.ts`):**
   - Propagate explicit per-table `RequestPolicy.requiredFilters` strictly to every related table (failing with `E-NAME` on missing columns during both `validateRequest` and `query`) and propagate global (`"*"` / flat array) clauses to every `m:1`, `1:1`, `asof`, `1:m`, and `m:n` related table containing the referenced columns (with cycle guard and shared-lookup skip).
   - Honor `how: "inner"` on `1:m` / `m:n` relations by semi-joining parent rows against the RLS-filtered target frame prior to Path 0 / 1a / 1b / 2 aggregation and using inner joins on grouped fact branches.

4. **`TH3Index` scalar parity & `LocalFrame` `Uint8Array` binary parity (`src/sql.ts`, `src/expr.ts`, `src/builtins.ts`, `src/local.ts`):**
   - Include `"h3"` in `SCALAR` (`src/sql.ts`) and `SCALAR_DICT_ATTR` (`src/expr.ts`).
   - Handle `Uint8Array` binary cells natively across `LocalFrame` (`bytes.len`, `bytes.slice`, binary `str.concat`, `str.*`, `compareNonNull`, `groupKeyIdentity`, `evalCast`, `joinScalarKey`, and `castFullKeyVal`) so UTF-8 `string` and `Uint8Array` keys unify while non-UTF-8 byte sequences remain collision-free.

5. **Lossless static JSON binary cells, `parseOverlay()` `cardinality`, `StaticSealBundle.receipt`, and string cursor tokens (`spec/contracts.ts`, `src/seal.ts`, `src/sealed.ts`, `src/pull.ts`, `src/model.ts`, `src/jsonschema.ts`, `src/mosaic.ts`):**
   - Encode non-UTF-8 `Table` byte cells and `Uint8Array` row values as `{ $chdf: "bytes", base64 }` in `staticFormat: "json"` and decode them back to raw `Uint8Array`-backed UTF-8 column storage in `@chdf/chdf/sealed` (zero `node:*`, compiler, or Arrow imports).
   - Accept `"1:1" | "m:1" | "1:m" | "m:n"` in `parseOverlay()`.
   - Add `readonly receipt?: unknown` to `StaticSealBundle` and widen `cursor` on `SummarizeSpec`, `RollupSpec`, and `AnalyticalRequest` (plus JSON Schema and Mosaic URL search-params) to `string | Readonly<Record<string, BindValue>>`, validating base64url tokens via `decodeCursor()`.

6. **Lossless binary `TableReceipt`, null-safe `geo.haversineM`, DDL key parity, and typed `checkMvLatencyGuard` (`src/receipt.ts`, `src/geo-ops.ts`, `src/pull.ts`, `src/ddl.ts`, `src/mv.ts`):**
   - Hash raw `col.getBytes(row)` payloads in `TableReceipt` whenever bytes are non-UTF-8 so single-byte WKB/MVT mutations always invalidate `rowsHash` and `receiptHash`.
   - Guard `geo.haversineM` with `if(isNull(...), NULL, ...)` (and `NaN` propagation) so ClickHouse and `LocalFrame` agree on `NULL` coordinates across outer spatial joins.
   - Normalize case-insensitive `tuple()` / `tuple(...)`, `::Type(...)` casts, lambdas, `EXTRACT`/`TRIM(... FROM ...)`, type-safe identifier quoting, and `CAST` canonicalization across `fromDdl`, `defineTable`, and `planMigration`.
   - Pass explicit ClickHouse schema strings and normalized L5 values to 3-arg `format(JSONEachRow, schema, data)` in `checkMvLatencyGuard()` and scope `FROM` source rewriting to table-reference clauses only.

## Consequences

- `spec/contracts.ts` gains purely additive field/union widenings (`StaticSealBundle.receipt?: unknown` and `string` cursor tokens on `SummarizeSpec`, `RollupSpec`, and `AnalyticalRequest`); `RAW_WIRE` is removed internal-only while public `wireParams()` returns frozen string/array records.
- Zero runtime dependencies added; `@chdf/chdf/sealed` and `@chdf/chdf/receipt` remain strictly compiler-free, Arrow-free, and Node-free.
