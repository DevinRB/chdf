# Decision 0208: Signed `endpoints.json` (`endpointsSignature` / `endpoints.sig`), Gateway Parameter Collision Safety, `cacheableGet` `maxResponseBytes` Cap, and Collision-Free `nowName`

- **Date:** 2026-12-24
- **Status:** Accepted
- **Related:** Issue #616, Decisions 0135, 0141, 0142, 0170, 0185
- **Authority:** `LAWS.md` (L8, L10, L11), `spec/contracts.ts`, `spec/spec.md` (§12.2, §12.4)

## Context

Issue #616 identified four correctness and hardening defects across `src/seal.ts`, `src/sealed.ts`, `src/cli.ts`, and `spec/contracts.ts`:

1. **Unsigned `endpoints.json`:** `seal({ q }, { target: "endpoints", signKey })` computed `SealOutput.signature` over `manifest` (`chdf-manifest-v1`) but never signed `endpoints` (`chdf-endpoints-v1`). Passing `out.signature` to `createSealedHandler(out.endpoints, { url, signature, verifyKey })` therefore failed with `E-MANIFEST: createSealedHandler() signature verification failed`. Similarly, `chdf seal --target endpoints --sign-key-env` and `--sign-ed25519-env` wrote `manifest.sig` but never wrote `endpoints.sig`.
2. **Gateway parameter-name collisions and 0-param JSON `{ format }`:**
   - `createSealedHandler` unconditionally intercepted `rawKey === "format"` in query strings, `application/x-www-form-urlencoded`, and `multipart/form-data`, causing endpoints declaring `param("format", ...)` to reject friendly calls such as `?format=pdf` with `E-TYPE: Unsupported format "pdf"`.
   - `POST` JSON `{ "format": "ArrowStream" }` on a 0-parameter (or all-optional-parameter) endpoint failed with `E-PARAM` because envelope detection required `"params" in parsedBody`.
   - Friendly callers passing `?query_id=...` (or form/multipart `query_id=...`) to an endpoint declaring `param("query_id", ...)` had `query_id` unconditionally dropped, failing with `E-UNBOUND`, even though wire `param_query_id` worked.
3. **Unbounded `cacheableGet` response buffering:** When `cacheableGet: true | "buffer"` was enabled, `createSealedHandler` buffered the entire upstream ClickHouse response into memory with no size cap, risking gateway OOM on large results.
4. **Fixed 3-name `nowName` fallback:** `finalizeSealedSql()` in `src/seal.ts` chose among only `"now"`, `"as_of"`, and `"chdf_now"`, colliding with a duplicate parameter (`E-IR`) whenever a query declared all three names alongside an unresolved relative time (`ago(...)` / `now()`).

## Decision

1. **Detached `endpointsSignature` and `endpoints.sig` (`spec/contracts.ts`, `src/seal.ts`, `src/cli.ts`, `spec/spec.md`):**
   - Add `readonly endpointsSignature?: ManifestSignature` to `SealTargetOutput` and `SealOutput` in `spec/contracts.ts`.
   - Whenever `"endpoints"` is sealed (single-target or multi-target) and `signKey` is provided, `seal()` computes `endpointsSignature = signManifest(endpoints, { key: signKey, ...(signKeyId !== undefined ? { keyId: signKeyId } : {}) })` (using the `chdf-endpoints-v1` canonical envelope verified by `createSealedHandler` and `verifyManifestSignature`) and hoists it onto top-level `SealOutput.endpointsSignature` alongside `SealOutput.endpoints`.
   - `chdf seal` writes sibling `endpoints.sig` whenever `"endpoints"` is included in `--target` and `--sign-key-env` (HMAC-SHA256) or `--sign-ed25519-env` (WebCrypto Ed25519 via `signManifestAsync`) is set, for both single-target and multi-target builds.

2. **Collision-free parameter and format parsing in `createSealedHandler` (`src/sealed.ts`, `spec/spec.md`):**
   - In query strings, `application/x-www-form-urlencoded`, and `multipart/form-data`:
     - Bare `format` selects the output wire format only when the endpoint does **not** declare a SQL parameter named `"format"`. When `"format"` is declared, bare `format` binds the SQL parameter; callers can still override output format via the `Accept` header, the non-colliding `_format` control parameter (when `!paramByName.has("_format")`), or a JSON envelope `{ params: { format: ... }, format: ... }`.
     - Client-supplied transport `query_id` is never forwarded to ClickHouse (preserving #452; upstream always uses a fresh server-generated `query_id`). When an endpoint declares a SQL parameter named `"query_id"`, bare `query_id` values are captured as a fallback for friendly REST callers and bound only when wire `param_query_id`, `param__chdf_set_query_id`, JSON `query_id`, and `authorize()` `query_id` are absent. Wire clients sending `?query_id=<client>&param_query_id=<sql>` continue to ignore the transport `query_id` without mixing errors.
   - In `application/json` POST bodies:
     - Recognize `{ format, queryId? }` as a format-selecting envelope (with empty `params`) whenever `"format" in parsedBody`, `!paramByName.has("format")`, and every key is `"format"` or a non-declared `"queryId"`. Flat bodies trying to smuggle unknown keys (including `{ ..., queryId }` or `{ queryId }` alone) still fail closed with `400 E-PARAM`.
     - If the endpoint declares `param("format", ...)`, flat `{ "format": "pdf" }` binds the SQL parameter `"format"` directly.
   - All user SQL parameters continue to be sent upstream to ClickHouse strictly prefixed with `param_<name>`, never colliding with ClickHouse HTTP transport query parameters (`query_id`, `database`, `user`, `password`, `default_format`, etc.).

3. **Bounded `cacheableGet` response buffering (`spec/contracts.ts`, `src/sealed.ts`, `spec/spec.md`):**
   - Add `readonly maxResponseBytes?: number` to `SealedHandlerOptions` (validated as a positive safe integer; default `16_777_216` / 16 MiB, matching `DEFAULT_CACHE_MAX_BYTES`).
   - During `cacheableGet: true | "buffer"` buffering, enforce `maxResponseBytes` via a `Content-Length` pre-check (when no `Content-Encoding` is set) and incrementally per chunk before accumulating chunks into memory.
   - When exceeded, immediately cancel the upstream reader, abort the upstream request, trigger best-effort parameterized `KILL QUERY`, invoke `onError` with `status: 413` and `ChdfError("E-BUDGET", ..., { httpStatus: 413 })`, and return HTTP `413` JSON `{ code: "E-BUDGET", message }` with `Cache-Control: no-store`. Returning `413` matches `maxBodyBytes` and is non-retryable in `createEndpointTransport` (`RETRYABLE_HTTP_STATUS` contains `429, 502, 503, 504`), avoiding useless retries of oversized results. Streaming (non-buffered) responses remain unbounded in memory because they stream chunk-by-chunk in O(1) memory.

4. **Deterministic `nowName` and date-relative `pName` collision avoidance (`src/seal.ts`):**
   - Replace the 3-entry ternary in `finalizeSealedSql()` with a deterministic search: try `"now"`, `"as_of"`, `"chdf_now"`, then `"chdf_now_1"`, `"chdf_now_2"`, ... until a name absent from `used` is found, and add it to `used`.
   - Apply the same collision-free counter check (`${pName}_1`, `${pName}_2`, ...) and `used.add(pName)` for non-DateTime relative parameters.

## Consequences

- `createSealedHandler(out.endpoints, { url, signature: out.endpointsSignature, verifyKey })` and CLI-produced `endpoints.json` + `endpoints.sig` verify cleanly out of the box for both HMAC-SHA256 and Ed25519.
- Endpoints with user parameters named `format`, `query_id`, `database`, `user`, or `password` work across GET, POST JSON, form-urlencoded, multipart, and `createSealedClient` without collisions.
- `cacheableGet` gateways are protected against OOM by default at 16 MiB with an explicit `maxResponseBytes` knob.
- `chdf/sealed` retains zero compiler, Arrow/Flechette, and `node:*` imports (L10/isolation verified by `node tools/build.ts --verify`).
