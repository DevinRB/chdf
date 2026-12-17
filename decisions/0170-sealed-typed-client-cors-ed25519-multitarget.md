# Decision 0170: Typed `createSealedClient<M>()`, CORS & Cacheable GET Gateway, Ed25519 Runtime Verification, and Multi-Target `seal()`

- **Date:** 2026-12-17
- **Status:** Accepted
- **Related:** Issue #535 (`feat(sealed)`), Decisions 0083, 0135, 0141, 0142, 0143, 0147, 0165
- **Authority:** `spec/spec.md` (§12.2, §12.4, §12.5), `spec/contracts.ts`, `LAWS.md` (L8, L10, L11)

## Context

`chdf seal` already compiles sealed query parameters, columns, parameter-options references, and server artifacts, and `verifyManifestSignatureAsync()` already validates WebCrypto Ed25519 signatures. However, three production friction points remained across `chdf/seal`, `chdf/sealed`, and the `chdf seal` CLI:

1. **Untyped sealed clients (`createSealedClient()`):** `seal()` knows every query's alias, parameter types, required/optional/array flags, parameter-options queries, and output schema, yet `createSealedClient()` accepted untyped `string` aliases and returned untyped `Table<DynamicSchema>`, and lacked a `stream()` method.
2. **Gateway CORS, cacheable `GET`, and `logComment` gaps:** `createSealedHandler()` rejected `OPTIONS` preflight requests with `405` and omitted `Access-Control-*` / `x-chdf-endpoint` / `x-chdf-hash` headers. Meanwhile `createEndpointTransport()` only issued `POST` requests (and dropped `ExecOptions.logComment`), while `cacheTtlSeconds > 0` remained inert unless explicitly paired with server-buffered `waitEndOfQuery`.
3. **Ed25519 runtime verification, single-target `seal()`, and endpoint validation gaps:** `createEndpointTransport()`, `createSealedClient()`, and `createSealedHandler()` threw `E-MANIFEST` whenever given an Ed25519-signed manifest (violating async subtlety without a synchronous workaround under L10), `chdf seal` only signed with HMAC (`--sign-key-env`) and only accepted one `--target`, and `verifyEndpointSpecs()` neither validated `parameter.options` hash references nor migrated legacy `"0.5"` `EndpointSpec.schemaVersion`.

## Decision

1. **End-to-end typed `createSealedClient<M>()` & `sealedTypesOf()` (`chdf/seal` + `chdf seal --types`):**
   - Export `sealedTypesOf(manifest, typeName?, contractsModule?, options?)` from `chdf/seal` (zero `node:*`, L10 pure) mirroring `typesOf()` in `chdf/chdf`. It parses parameter and column ClickHouse type strings via `parseDtype()` to emit a typed manifest map (`params`, `row` with `ColType<...>` specs, and `options` parameter lookups).
   - Wire `--types <file.d.ts>`, optional `--type-name <Name>`, and optional `--contracts <module>` into `chdf seal`.
   - Parameterize `SealedClient<M extends SealedQueriesMap = DynamicSealedQueries>` and `createSealedClient<M extends SealedQueriesMap = DynamicSealedQueries>(...)`, adding `SealedClient.stream(...)` (chunked Arrow batch streaming or single-table RowBinary fallback matching `Connection.stream()`). Untyped callers default `M = DynamicSealedQueries` for 100% backward compatibility while typed callers get strict compile-time checking and autocomplete on aliases, parameters, `options()`, `stream()`, and typed `Table<Row>`.

2. **First-class CORS, cacheable `GET`, `x-chdf-*` headers, and `ExecOptions.logComment` forwarding:**
   - Add `CorsOptions` and `cors?: boolean | CorsOptions` on `SealedHandlerOptions`: handle `OPTIONS` preflights (`204`, respecting `allowMethods`, `allowHeaders`, `maxAge`), enforce origin allowlists/predicates (`Access-Control-Allow-Origin`, `Access-Control-Allow-Credentials`, never combining `credentials: true` with wildcard `"*"`), merge `Origin` into `Vary`, and emit `Access-Control-Expose-Headers` (including `x-clickhouse-summary`, `x-clickhouse-query-id`, `x-clickhouse-exception-code`, `x-clickhouse-format`, `x-chdf-endpoint`, `x-chdf-hash`, plus any custom `exposeHeaders`) on every response including error responses.
   - Emit `x-chdf-endpoint` and `x-chdf-hash` headers on matched endpoint responses in `createSealedHandler()`.
   - Add `method?: "POST" | "GET" | "auto"` on `EndpointTransportOptions` and `SealedClientOptions` (`"POST"` default for backward compatibility; `"GET"` uses URL query parameters; `"auto"` selects `GET` when `!paramsInBody` and the URL stays `<= 1800` bytes and falls back to `POST` otherwise).
   - Add `cacheableGet?: boolean | "buffer" | "wait"` on `SealedHandlerOptions` alongside existing `waitEndOfQuery`: preserves safe `Cache-Control: no-store` unbuffered defaults from decision 0141, while allowing either `waitEndOfQuery: true` / `cacheableGet: "wait"` (upstream `wait_end_of_query=1`) or `cacheableGet: true` / `"buffer"` (handler-side buffered response checking `findExceptionBlock` before returning HTTP `200`, compatible with strict `readonly = 1` profiles) to emit `Cache-Control: public|private, max-age=<ttl>`.
   - Forward sanitized single-line `ExecOptions.logComment` through `createSealedClient()` -> `createEndpointTransport.execute()` (`log_comment` on `views`/`direct`, `x-chdf-log-comment` header on `endpoints`/`handlers`, safely captured into `createSealedHandler()`'s structured JSON `log_comment` when `!blockedSettings.has("log_comment")`).

3. **L10-pure lazy Ed25519 runtime verification, CLI Ed25519 signing, multi-target `seal()`, and `EndpointSpec` hardening:**
   - Add `publicKey?: CryptoKey | string | Uint8Array` to `EndpointTransportOptions`, `SealedClientOptions`, `SealedHandlerOptions`, and `VerifyManifestSignatureAsyncOptions` (supporting `CryptoKey`, SPKI PEM strings, base64/hex keys, and 32-byte raw or SPKI DER keys via pure WebCrypto). Synchronous constructors stay strictly L10-pure (`withoutEffects()`) by validating option types synchronously and deferring SubtleCrypto Ed25519 signature verification into a cached once-per-instance promise awaited before dispatching the first query or serving the first gateway request, failing closed with `E-MANIFEST`.
   - Extend `chdf seal` CLI with `--sign-ed25519-env <VAR>` and `--sign-algorithm <hmac-sha256|ed25519>` using WebCrypto Ed25519 `signManifestAsync()` from PKCS#8 PEM/base64/hex/seed env keys.
   - Extend `SealOptions` with `targets?: readonly SealTarget[]` (and array `target`) plus multi-target `--target a,b` CLI parsing, returning `SealOutput.outputs` keyed by target, merged non-colliding `artifacts` (plus `manifest.<target>.json` / `manifest.<target>.sig`), and keeping primary non-`mv` manifest in top-level `manifest.json`.
   - Pass `optionRefs` validation into `verifyEndpointSpecs()` and support `"0.5"` -> `"1.0"` `schemaVersion` normalization on `EndpointSpec` after detached signature verification.

## Consequences

- Typed browser dashboards can run `chdf seal --types` -> `createSealedClient<MyQueries>(...)` with compile-time safety and zero compiler bytes shipped to the browser (`sealed.gzip` remains compiler-free, Arrow-free, Node-free).
- CORS, cacheable GETs (`readonly = 1`-compatible handler buffering as well as upstream `wait_end_of_query`), Ed25519 manifests, and joint `endpoints,mv` deployments work out of the box without weakening any existing L8/L10/L11 invariants or decision 0141 caching defaults.
