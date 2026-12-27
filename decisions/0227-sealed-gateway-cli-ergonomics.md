# Decision 0227: Sealing, Gateway, CLI Ergonomics, and Nullable-Array `BindValue`

- **Date:** 2026-12-27
- **Status:** Accepted
- **Related:** Issue #675 (Audit Wave 6-D, Tier-2 items #20–#26), Issue #667 (M-21 follow-up), Decision 0135, Decision 0141, Decision 0143, Decision 0165, Decision 0170, Decision 0176, Decision 0180, Decision 0185, Decision 0208, Decision 0219
- **Authority:** `spec/contracts.ts`, `spec/spec.md` (§12.2, §12.5, §12.6), `LAWS.md` (L5, L8, L10, L11, S23, S25, S26)

## Context

The v0.4.0-beta.1 comprehensive audit identified seven Tier-2 ergonomics gaps across sealing, the sealed gateway, `chdf/sources`, and `diffCatalogs()`, plus one follow-up contract gap from #667 (M-21):

1. **Multi-tenant `authorize()` forced dummy client parameters (#20):** Marking a tenant/RLS filter parameter as required forced `createSealedClient()` callers to pass dummy client values (e.g. `tenant_id: "resolved-server-side"`), polluting request URLs and cache keys even though `createSealedHandler({ authorize })` overwrote the parameter server-side. Moreover, `authorize()` lacked a structured return shape to advertise custom `Vary` headers (e.g. `X-API-Key`) or disable caching (`cache: "no-store"`), and the gateway had no opt-in response cache keyed on resolved server-injected parameters.
2. **`SealedClient.scalar()` lacked options-first / column-first parity (#21):** Unlike `Frame.scalar({ strict: true })` and `LocalFrame.scalar({ strict: true })` (decision 0219), `SealedClient.scalar()` required `client.scalar("totals", undefined, { strict: true })` and did not narrow `{ strict: true }` return types to `JsOf<M[K]["row"][C]>`.
3. **Credential-safe external sources required `allowRaw: true` (#22):** `s3()`, `r2()`, `icebergS3()`, `iceberg()`, `deltaLake()`, `postgres()`, and `mysql()` lower through internal `rawQuery` nodes, forcing authors to pass `allowRaw: true` even when using credential-safe ClickHouse `namedCollection` or `iamRole` references — weakening the sealing posture for the entire module.
4. **`seal({ target: "handlers", format: "negotiated" })` hardcoded RowBinary (#23):** `renderServerArtifact()` ignored `"negotiated"` on `target: "handlers"`, emitting a single `FORMAT RowBinaryWithNamesAndTypes` rule instead of ClickHouse `<http_handlers>` `Accept`-header negotiation rules.
5. **External gateway HTTP `413 E-BUDGET` leaked internal ClickHouse sorting-key advice (#24):** `readCappedBody()` and `responseBudgetErr()` threw default `ChdfError("E-BUDGET", ...)` whose `err.message` embedded `fixFor("E-BUDGET")` (`"Filter on the leading sorting-key columns, or raise the budget for this query."`), leaking internal database schema advice to external API callers.
6. **Multi-target `endpoints,mv` sealing was all-or-nothing (#25):** Passing `targets: ["endpoints", "mv"]` (or CLI `--target endpoints,mv`) on a realistic query module mixing MV-eligible rollup queries with parameterized or joined endpoints failed the entire batch on the first non-MV export.
7. **`diffCatalogs()` classified additive `Enum8`/`Enum16` label additions as `[BREAKING]` (#26):** Adding a new label to an existing `Enum8`/`Enum16` column without removing, renaming, or renumbering existing labels changed `typeText` and was flagged `[BREAKING]`, breaking non-destructive CI drift checks (`chdf diff`).
8. **M-21 `BindValue` follow-up (#27):** Commit #667 fixed `sealedTypesOf()` to emit `readonly (T | null)[]` for `Array(Nullable(T))` parameters, but `BindValue` in `spec/contracts.ts` omitted `null` from its array element union, preventing generated manifest types with nullable-element array parameters from satisfying `SealedQueriesMap` under `strictNullChecks`.

## Decision

### 1. First-class server-injected `authorize()` parameters & tenant-isolated caching (#20)
- **Seal-time declaration (`spec/contracts.ts`, `src/seal.ts`, `src/cli.ts`):**
  - Add `readonly serverParams?: readonly string[]` to `SealOptions` (CLI: repeatable/comma-separated `--server-param <name>`) and optional `readonly serverOnly?: true` on parameter entries in `SealedEntryBase` and `EndpointSpec`.
  - Only `"endpoints"` supports `serverParams` (single-target `"handlers"`, `"views"`, or `"direct"` fails with `E-CAPABILITY`; multi-target builds combining `"endpoints"` with `"mv"` apply `serverParams` to `"endpoints"` and skip parameterized exports on `"mv"`). Passing a `serverParams` name declared by no query fails with `E-PARAM`; combining `parameterOptions` with a `serverParams` parameter fails with `E-TYPE`.
  - When `p.serverOnly === true`, `serverOnly: true` is included in the SHA-256 identity payload (`sealedQueryHash` / `verifySqlPayloadHash`), preventing tampering with `serverOnly` flags without altering existing hashes for manifests without `serverOnly`.
  - `sealedTypesOf()` omits `serverOnly: true` parameters from generated client `params` types (emitting `Readonly<Record<string, never>>` when all parameters are server-only).
- **Client runtime (`src/sealed.ts`):**
  - `verifyParamList()` accepts optional `serverOnly: true`; `validateManifestCore()` rejects `serverOnly` on non-`"endpoints"` targets and forbids `searchParam` targeting a `serverOnly` parameter.
  - `bindSealedParams()`, `createSealedClient()`, and `createEndpointTransport()` do not require `serverOnly` parameters, reject any client attempt to pass them with `E-PARAM`, and omit them (and their presence flags) from client wire URLs and FormData bodies so dummy parameters never pollute URLs or client cache keys.
- **Gateway runtime (`createSealedHandler`, `spec/contracts.ts`, `src/sealed.ts`):**
  - Startup check fails with `E-TYPE` if any `EndpointSpec` declares `serverOnly: true` without an `authorize` callback.
  - Export `SealedAuthorizeResult` (`{ readonly params?: Readonly<Record<string, BindValue>>; readonly vary?: readonly string[]; readonly cache?: "private" | "no-store" }`) and accept both flat `Record<string, BindValue>` and `SealedAuthorizeResult` from `authorize()` (disambiguated cleanly when `"params"` is not an endpoint parameter name).
  - Pre-seed `serverOwned` with every `serverOnly` parameter before reading client inputs (ignoring client query/wire/`_chdf_set_*`/JSON/form values for `serverOwned` parameters so clients can never spoof server-bound parameters). If `authorize()` omits any required `serverOnly` parameter, fail closed with HTTP `500 E-INTERNAL` via `onError`.
  - Merge validated `authorize().vary` header tokens into HTTP `Vary` and honor `authorize().cache === "no-store"`.
  - Add opt-in `SealedHandlerOptions.cache?: boolean | { readonly maxEntries?: number; readonly maxBytes?: number }` (default `false`) providing a bounded in-handler LRU cache for cacheable `GET` responses keyed strictly by `[endpoint.hash, chosenFormat, sealedCall.params]` — incorporating all `authorize()` server-injected parameters so distinct tenants never collide even when client URLs are identical.

### 2. Options-first and column-first `SealedClient.scalar()` with `{ strict: true }` narrowing (#21)
- Update `SealedClient.scalar` in `spec/contracts.ts` and `src/sealed.ts` to support:
  - Options-first on optional-param aliases: `client.scalar(alias, { strict: true, column?, ...execOptions })`.
  - Column-first on optional-param aliases: `client.scalar(alias, columnName, options?)`.
  - Narrowed return type `Promise<JsOf<M[K]["row"][C]>>` whenever `{ strict: true }` is passed across options-first, column-first, and 3-argument forms (non-null for non-nullable columns, preserving `| null` for nullable columns, matching `Frame.scalar()` in decision 0219).
- At runtime, when `arg2 === undefined` and `arg1` is a plain object, treat `arg1` as scalar options iff it is non-empty, every key is a known scalar/exec option, and at least one key is not a declared client parameter of the entry (preventing collisions if a query declares a parameter sharing an option name). Passing a positional column string alongside `options.column` fails with `E-TYPE`.

### 3. Safe `namedCollection` / `iamRole` external source sealing without `allowRaw: true` (#22)
- Add private unforgeable registries (`SAFE_SEAL_DESCRIPTORS` in `src/sources.ts` and `SAFE_SOURCE_NODES` in `src/sql.ts`).
- Register `SourceDescriptor` instances constructed by `s3Expr`/`r2Expr`, `postgresExpr`, `mysqlExpr`, and `icebergExpr`/`icebergS3Expr`/`deltaLakeExpr` using `namedCollection` or `iamRole` without inline secrets (no `staticKeys`, no inline `password`, and no sensitive `headers`/`extraHeaders`), plus 3-part `s3Tables({ enableTableNamespaces: true })`, into `SAFE_SOURCE_NODES`.
- Register any source carrying inline sensitive `headers`/`extraHeaders` (`INLINE_CREDENTIAL_ADVISORY`) alongside `hasStaticKeys` in `UNSAFE_STATIC_KEY_NODES`.
- In `src/seal.ts`, `containsRawSql()` skips `rawQuery` nodes present in `SAFE_SOURCE_NODES` while continuing to refuse user `sql\`...\`` (`raw`/`rawQuery`), inline credentials (`UNSAFE_STATIC_KEY_NODES`), local/anonymous unauthenticated table functions (`file`, `url`, `sqlite`, `nosign`, `hostChain`), and deserialized/forged IR `rawQuery` nodes (L11).

### 4. Genuinely negotiated `seal({ target: "handlers", format: "negotiated" })` (#23)
- When `options.format === "negotiated"` on `target: "handlers"`, `renderServerArtifact()` (`src/seal.ts`) emits two ordered ClickHouse `<http_handlers>` `<rule>` blocks per route:
  1. An Arrow rule gated by `<headers><Accept>regex:(?i).*application/vnd\.apache\.arrow\.stream.*</Accept></headers>` running `FORMAT ArrowStream`.
  2. A fallback rule with no `<headers>` guard running `FORMAT RowBinaryWithNamesAndTypes`.
- In `createEndpointTransport()` (`src/sealed.ts`), send `Accept: application/vnd.apache.arrow.stream, application/octet-stream` on `target: "handlers"` when `wantArrow` is true (preserving omitted `Accept` when `!wantArrow` so Arrow-free clients hit the RowBinary fallback rule cleanly).

### 5. Redact ClickHouse sorting-key advice from external gateway HTTP `413 E-BUDGET` (#24)
- In `createSealedHandler()` (`src/sealed.ts`), all HTTP `413 E-BUDGET` responses (`maxBodyBytes` Content-Length, `maxBodyBytes` streaming, empty Content-Type Content-Length, `cacheableGet` `maxResponseBytes` Content-Length, and `cacheableGet` streaming) invoke server-side `onError` with the full `ChdfError` while returning clean public JSON messages (`Request body exceeds maximum size of <N> bytes.` / `Buffered response exceeds maximum size of <N> bytes.`) with zero internal ClickHouse sorting-key advice or schema details.

### 6. Selective / non-fatal multi-target `endpoints,mv` sealing (#25)
- Add optional `readonly skipped?: readonly { readonly alias: string; readonly reason: string }[]` on `SealTargetOutput`.
- When `"mv"` is compiled as part of a multi-target `seal()` call (`targets.length > 1`), `synthesizeMv()` `E-CAPABILITY` ineligibility errors skip only that export on `"mv"`, recording a warning and a `skipped` entry on `outputs.mv` (and surfacing `skipped` in `chdf seal --json`).
- Fatal non-eligibility errors (invalid frames, raw SQL without `allowRaw`, static credentials, governance gate failures) still fail immediately.
- Single-target `target: "mv"` / `targets: ["mv"]`, and multi-target builds where zero exports are MV-eligible, fail strictly with `E-CAPABILITY`.

### 7. Additive `Enum8`/`Enum16` label additions in `diffCatalogs()` (#26)
- In `src/pull.ts`, classify column `typeText` changes where `a.dtype` and `b.dtype` contain an `Enum8` or `Enum16` and differ solely by adding new `(label, code)` pairs (same bit width 8 vs 16, all existing labels and codes preserved identically without removals, renames, renumberings, code collisions, or nullability/wrapper changes — including inside `Nullable`, `LowCardinality`, `Array`, `Map`, `Tuple`, and `SimpleAggregateFunction`) as non-breaking/additive (`hasDiff: true`, `hasBreaking: false`, no `[BREAKING]` tag).
- Closed-domain CHECK removals continue to be checked even when a column undergoes an additive Enum change.

### 8. Nullable-element arrays in `BindValue` (M-21 follow-up, #27)
- Update `BindValue` in `spec/contracts.ts` to include `null` in its array element union (`readonly (number | bigint | string | boolean | Date | DateValue | InstantValue | DecimalValue | null)[]`), aligning `BindValue` with `sealedTypesOf()` (`Array(Nullable(T))`) and `canonicalScalar()` without adding recursive type instantiations.

## Evidence

- Targeted unit, gateway, MV, catalog-diff, CLI, and spec-lock test suites (`test/cli.test.ts`, `test/pull.test.ts`, `test/mv.test.ts`, `test/speclock.test.ts`, and targeted `test/sealed.test.ts` cases), `node tools/xref.ts`, and `measureSize()` verifying `sealed.gzip` remains cleanly within `BUDGETS.md` tolerances.
- Contract type assertions added in `spec/contracts.test-d.ts` covering `BindValue` nullable arrays, `SealedClient.scalar` options-first/column-first/strict narrowing, `SealOptions.serverParams`, `SealedAuthorizeResult`, `SealedHandlerOptions.cache`, and `SealTargetOutput.skipped`.

## Consequences

- Multi-tenant sealed gateways no longer force dummy client parameters or risk tenant cache collisions, while remaining 100% backward compatible with existing manifests and flat `authorize()` return objects.
- `SealedClient.scalar()` achieves full options-first, column-first, and `strict: true` return-type narrowing parity with `Frame.scalar()`.
- Credential-safe `namedCollection` and `iamRole` external sources seal cleanly without weakening raw-SQL sealing guarantees.
- `handlers.xml` genuinely negotiates `ArrowStream` vs `RowBinaryWithNamesAndTypes` via `Accept`.
- External HTTP `413` responses never leak ClickHouse sorting-key advice while preserving rich `onError` diagnostics.
- Multi-target `endpoints,mv` sealing works smoothly on real mixed query modules, and `diffCatalogs()` / `chdf diff` treat additive `Enum8`/`Enum16` label additions as compatible evolution.
- Zero new error or advisory codes (count remains 48).
