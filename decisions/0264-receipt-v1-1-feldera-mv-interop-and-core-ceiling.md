# 0264: Receipt v1.1 Algorithm Binding, Feldera/MV VDE Hardening, Interop Fixes, and `core.gzip.max` Ceiling (`560 000 B`)

Date: 2027-01-02
Status: Accepted
Issues: #807, #809

## Context

The post-Wave G4 comprehensive audit identified security, cryptographic, semantic, and interoperability defects across receipts (`@chdf/chdf/receipt`), Feldera/DBSP incrementalization (`@chdf/chdf/seal`), materialized view guards/VDE (`@chdf/chdf/seal`), Apache Ossie (`@chdf/chdf/ossie`), ODCS (`@chdf/chdf/contracts`), Standard Schema / JSON Schema (`@chdf/chdf`, `@chdf/chdf/sealed`), and lineage/table diff (`@chdf/chdf/seal`):

1. **Cryptographic receipts & MCP audit bindings (`#807`):**
   - `computeReceiptHash()` omitted `algorithm` and `inspectReceiptCore()` permitted `keyId` on `algorithm: "none"`, allowing an attacker to strip `signature` and downgrade `algorithm` to `"none"` while preserving a valid `receiptHash` and intact hash-chain linkage.
   - `verifyReceiptAsync()` accepted ambiguous dual `{ key, publicKey }` options without an `expectedAlgorithm` guard, `verifyReceipt*` threw on invalid `key` instead of returning `{ ok: false }`, `resolveEd25519CryptoKey()` blindly cast arbitrary objects as `CryptoKey`, `Date.parse()` accepted loose timestamps like `"1"`, and `verifyReceiptChain*` advanced `expectedPrev`/`headHash` past failed entries.
   - `canonicalJson()` rejected native ClickHouse L5 types (`bigint`, `Date`, `Uint8Array`, `DecimalValue`, `InstantValue`, `DateValue`, `Map`, `NaN`, `±Infinity`), preventing direct hashing of `Table.toObjects()` or `CompiledQuery.params`, while MCP `recordToolReceipt()` omitted `paramsHash`, `rowsHash`, `asOf`, `settingsHash`, `ledgerHash`, and receipt response summaries.

2. **Feldera/DBSP incrementalization & MV latency guard / VDE (`#807`):**
   - `emitFelderaSql()` mismatched chdf's short `dt.diff` units (`"s"`/`"m"`/`"h"`), emitted `DOW` instead of `ISODOW`, omitted S4 `COALESCE(..., 0)` on `sum()`, violated S14 on `DIV`/`INT_DIV_OR_NULL`/`MOD_OR_NULL`, attached `OVER(...)` to binary operators on composite windows, ignored S17 rolling `minPeriods`/`closed: "right"`/`NULL` time keys, put `recordedAt`+`tolerance` inside Calcite `ASOF JOIN MATCH_CONDITION` while dropping `validateMatch.statusAs`, mis-attached `LATENESS` across multi-table plans, and routed fully blocked plans to `"clickhouse-refreshable-mv"` with `undefined` SQL.
   - `checkMvLatencyGuard()` never fed local array `sampleRows` into `selectSql`, discarded `mvSpec.selectSql` on SQL probes, and lacked comment-aware multi-statement rejection in `assertSingleSelectSql()`.
   - `planMvVde()` built `rollbackSql` by substituting the old target table into the *new* version's `rollupReadSql`, breaking rollback across schema/aggregate changes.

3. **Interop codecs & lineage/diff (`#809`):**
   - `src/ossie.ts` read non-existent IR fields (`op`, `left`, `right`, `"un"`) and emitted invalid IR in `parseSimpleSqlToIr()`, downgraded `1:m`/`m:n` cardinalities, collided on duplicate relation names across tables, and bypassed `loadExpr(..., { mode: "safe" })` / `readRoles()` for `nonportable_extensions.chdf`.
   - `src/contracts-odcs.ts` tried to wrap optional `Point`/`Geo` in `Nullable(...)`, emitted illegal `Nullable(LowCardinality(...))`, counted SQL `NULL`s as duplicates in `UniqueCheck`, and used vectorized-UB `assumeNotNull(...)` in statistical/regex checks.
   - `src/standard-schema.ts`, `src/from-standard-schema.ts`, `src/jsonschema.ts`, and `src/sealed.ts` contradicted each other on 64-bit numeric strings, named `Tuple` output schemas, `MATERIALIZED`/`ALIAS` row validation, nested `Array(Array(T))` parameters, OpenAPI 3.0 compliance (`$defs`/`$ref`/`const`/`nullable: true`/`if`/`then`/`else`), and emitted invalid JSON Schema `{ enum: [] }`.
   - `src/lineage.ts` dropped `queryAsync` params on `tableDiff({ sampleLimit })`, used invalid `DESCRIBE TABLE (SELECT ...)`, missed duplicate-key multiplicity mismatches, and omitted `asofJoin`/`join`/`semi`/`union`/collation/brand provenance details.

4. **Core bundle ceiling (`BUDGETS.md`):**
   - Across Waves G2–H4, core `@chdf/chdf` accumulated verified ClickHouse geo/H3 types & wire codecs (`#782`, `#802`, `#803`), single-pass L8 parameter inlining & exhaustive RLS plugin enforcement (`#799`, `#800`), unified multi-fact / `1:m` `SemanticModel` CTE lowering & keyset `.after()` hardening (`#805`), safe `loadExpr(..., { mode: "safe" })`, and Standard Schema / OpenAPI 3.0 / `fromStandardSchema` / `jsonschema` correctness fixes (`#809`).
   - Full `core.gzip` rose from `520,600 B` (decision 0250) to `545,819 B` (+4.8% from pin), crossing the `544,000 B` ceiling by `1,819 B` while `core.typical.gzip` stayed lean at `353,021 B` (+4.5%), `guide.gzip` stayed at `62,444 B` (ceiling `64,000 B`), `packs.qf.single.gzip` stayed at `39,319 B` (ceiling `40,000 B`), and `types.current.instantiations` remained flat at `714,139` (+3.7%).

## Decision

1. **Receipt format v1.1 (`src/receipt.ts`, `src/crypto-shared.ts`, `src/mcp.ts`, `src/cli.ts`):**
   - Bump `RECEIPT_VERSION` from `"1.0"` to `"1.1"` and include `algorithm` inside `computeReceiptHash()`, making algorithm downgrades and signature stripping cryptographically tamper-evident across single receipts and hash chains.
   - Forbid `keyId` on unsigned (`algorithm: "none"`) receipts, add `expectedAlgorithm` to `VerifyReceiptOptions` / `VerifyReceiptChainOptions`, reject dual `{ key, publicKey }` options in `verifyReceiptAsync` / `chdf verify-receipt`, validate `CryptoKey` properties strictly, parse `issuedAt` with a pure strict RFC 3339 nanosecond parser (zero `Date.parse`), stop advancing `verifiedHead` after chain failure, and add lossless `$chdf`-tagged canonical serialization for ClickHouse L5 types.
   - Bind `paramsHash`, `rowsHash`, `asOf`, `settingsHash`, and `ledgerHash` in MCP receipts and attach compact `receipt` summaries to audited MCP tool responses.

2. **Feldera/DBSP blocked routing & semantic parity (`src/incremental.ts`, `src/seal.ts`):**
   - Export `IncrementalizationRoute = IncrementalizationEngine | "blocked"` and set `route: "blocked"` whenever every engine is blocked.
   - Align `emitFelderaSql()` with chdf S4/S14/S17/S20/`ISODOW` semantics, chdf short `dt.diff` units, composite windows, single-inequality `ASOF JOIN` with post-join tolerance & `validateMatch` status output, and per-scan `LATENESS` attribution.

3. **Schema-independent MV VDE read views & real sample evaluation (`src/mv.ts`):**
   - Introduce a per-version read view (`mv_<name>__<hash8>_read`, exposed via `versionedReadView`, `fqVersionedReadView`, `readViewDdl` on `MvVdePlan`) so `promoteSql` and `rollbackSql` switch `<alias>` via `SELECT * FROM <versionedReadView>` independently of schema or aggregate changes, reject `previousHash === hash8`, and drop all three versioned objects per retired hash in `cleanupSql`.
   - Rewrite `checkMvLatencyGuard()` to execute `mvSpec`'s `selectSql` over CTE `_chdf_mv_sample` backed by local `sampleRows` (`format(JSONEachRow, ...)`) or SQL probe queries, guarded by comment/quote-aware `assertSingleSelectSql()`.

4. **Safe-mode `loadExpr`, lossless interop codecs, and multiset `tableDiff` (`src/load.ts`, `src/ossie.ts`, `src/contracts-odcs.ts`, `src/standard-schema.ts`, `src/from-standard-schema.ts`, `src/jsonschema.ts`, `src/sealed.ts`, `src/lineage.ts`):**
   - Extend `loadExpr()` with `{ mode?: "safe" | "trusted", allowFunctions?, maxNodes?, maxDepth? }` and enforce it in `fromOssie()`.
   - Replace `{ enum: [] }` with valid unsatisfiable JSON Schemas, align Standard Schema validation with JSON Schema & OpenAPI 3.0, and add `row_number()` occurrence matching to `tableDiff()` for exact multiset parity.

5. **Raise `core.gzip.max` conservatively to `560 000 B` (`BUDGETS.md`):**
   - Raise `core.gzip.max` from `544 000 B` to **`560 000 B`** (`+16 kB`, leaving ~`14.2 kB` headroom at `545,819 B`) while keeping `guide.gzip.max` (`64 000 B`), `packs.qf.single.gzip.max` (`40 000 B`), and `types.current.seconds.max` (`60 s`) unchanged and keeping all existing measured pins within their ±10% / ±5% bands.

## Consequences

- Receipt v1.0 artifacts created prior to this change must be re-issued under v1.1 (pre-1.0 beta, no compatibility shim needed; downgrade prevention is worth the clean version bump).
- Zero changes to `spec/contracts.ts`, `spec/spec.md`, `spec/expr.ebnf`, `spec/source.ebnf`, or `LAWS.md`; zero runtime dependencies added; `chdf/sealed` and `chdf/receipt` remain strictly compiler-free, Arrow-free, and Node-free.
- `core.gzip` sits at `545,819 B` under the `560,000 B` ceiling with all other bundle and type-cost budgets comfortably within pinned margins.
