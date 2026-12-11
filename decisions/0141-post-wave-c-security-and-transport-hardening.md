# 0141: Post-Wave-C Security & Transport Hardening (Hardening Package H1)

- **Date:** 2026-12-11
- **Status:** Adopted
- **Issues:** #436
- **Evidence:** `test/sealed.test.ts` (safe `Cache-Control` / `Vary` contract for credentialed, `POST`, and unbuffered `!waitEndOfQuery` gateway responses; per-request header cache partitioning in `createSealedClient`; streaming `maxBodyBytes` 413 protection; sanitized upstream ClickHouse/network errors & `authorize()` defect isolation returning 500 `E-INTERNAL`; `Array(DateTime/DateTime64)` wire round-trip; unbuffered multi-block row-count lower-bound check; `basePath` `//`/`%` rejection, mixed `param_<k>`/`<k>` rejection, `415` on unknown POST `Content-Type`, trailing `;` + `\nFORMAT`, and `Accept: application/octet-stream` negotiation); `test/transport.test.ts` (per-request header cache/dedup partitioning, unbuffered multi-block streaming row-count check, throwing `onProgress` capture without unhandled rejection, `readonly` probe enabling unprobed per-query settings when `readonly=0` while compiler settings beat user settings, `KILL QUERY` length cap & per-request header forwarding, abort-responsive `readChunkWithIdleTimeout`, 128 KiB tail `findExceptionBlock` with strict tagless `lengthOk`, and null-proto/forbidden-key validation); `test/opfs-cache.test.ts` (cross-user reload isolation for `{ token }` auth, explicit `cache.identity` persistence, connection-level `headers` OPFS identity partitioning, `#epoch`/serialized `set`/`clear` race safety, `writer.abort()` on write failure, wipe on missing/corrupt `identity.txt`, and `[Symbol.asyncIterator]`/`values()` directory fallback); `test/wire.test.ts` (`Nullable`/`LowCardinality`/`SimpleAggregateFunction` unwrapping for `Date`/`Date32`/`DateTime`/`DateTime64` params, `authHeaders()` CR/LF/NUL rejection, and `validateHeaders()` null-proto/`__proto__` guards); `test/arrow.test.ts` (dictionary ID replacement & delta chaining in `createArrowBatchDecoder`); `test/security.test.ts`; `tools/build.ts --verify`; `npm run gates`.

## Context

Post-Wave-C security and transport auditing (#436) identified two P0 security defects, seven P1 reliability/security gaps, and six P2 hardening issues across `@chdf/chdf/sealed`, `@chdf/chdf/seal`, `@chdf/chdf/arrow`, and core transport/caching modules:

1. **Cross-tenant CDN cache leak & unbuffered mid-stream error caching (`src/sealed.ts`):** `createSealedHandler()` emitted `Cache-Control: public, max-age=<ttl>` even when incoming requests carried `Authorization` or `Cookie` headers (without `authorize` configured), emitted `max-age` on `POST` responses, and emitted `max-age` when `waitEndOfQuery` was `false` (allowing CDNs/browsers to cache HTTP 200 responses that later suffered a mid-stream `__exception__`).
2. **Cross-user cache contamination (`src/sealed.ts`, `src/connect.ts`, `src/cache.ts`):**
   - Per-request `execOptions.headers` were omitted from cache keys in `createSealedClient()` and from `makeCacheKey`/`dedupKey` in `src/connect.ts`, and connection-level `headers` were omitted from the OPFS `identitySeed`.
   - `identityOfAuth({ token })` assigned a process-local incrementing `"token:1"` counter that reset across page reloads, causing User B after a reload to match User A's OPFS `identity.txt` and read User A's cached rows.
3. **Unbounded `POST` body DoS & upstream error / `authorize()` info leaks (`src/sealed.ts`):** `createSealedHandler()` called bare `request.json()`/`text()`/`formData()` without a byte cap, forwarded raw fetch errors and ClickHouse SQL/schema/auth error bodies by default, and validated `authorize()`-returned `serverParams` together with client parameters (returning HTTP 400 with secret values on server defects).
4. **Wire & transport correctness bugs (`src/sealed.ts`, `src/wire.ts`, `src/transport.ts`, `src/connect.ts`, `src/cache.ts`, `src/probe.ts`, `src/arrow.ts`, `src/http-wire.ts`):**
   - `Array(DateTime/DateTime64)` wire arrays failed round-trip in `createSealedHandler()` because `parseWireArray` passed `isWire: false`, suppressing UTC wire timestamp coercion; `src/wire.ts` did not unwrap `Nullable(...)`/`LowCardinality(...)`/`SimpleAggregateFunction(...)` before formatting `Date`/`DateTime` scalars.
   - Unbuffered multi-block streams triggered false-positive `E-STREAM-TRUNCATED` when `X-ClickHouse-Summary`'s initial `result_rows` was smaller than the total rows received across subsequent blocks.
   - A throwing `onProgress` callback inside `progressTask` could reject before being awaited, causing unhandled promise rejections on `collect()` and early-`break` `stream()`.
   - `PersistentCache` had a `set()`/`clear()` race allowing resurrection after `disconnect()`, did not abort writers on failure, did not wipe stale entries when `identity.txt` was missing/corrupt, and assumed `dir.entries()` existed.
   - `PROBED_SETTINGS` omitted `"readonly"`, blocking valid unprobed per-query settings on `readonly=0` connections, while `buildSettings()` merged user settings *after* `compiled.settings`, allowing user settings to override compiler-required L9 settings.
   - Additional P2 hardening: `basePath` `//`/`%` rejection, mixed `param_<k>`/`<k>` rejection, strict `Content-Type` media-type parsing with HTTP `415`, trailing `;` stripping + `\nFORMAT`, `Accept: application/octet-stream` negotiation, null-prototype + `FORBIDDEN_KEYS` guards in header/setting validators, `verifySettingsList` validation, `authHeaders()` CR/LF/NUL rejection, abort listener in `readChunkWithIdleTimeout`, 128 KiB tail slicing + strict tagless `lengthOk` in `findExceptionBlock`, `.unref?.()` + `{1,128}` length cap + per-request headers in `fireKillQuery`, and dictionary ID deduplication in `createArrowBatchDecoder`.

## Decisions

1. **Safe `Cache-Control` & `Vary` contract in `createSealedHandler()` (`src/sealed.ts`, `spec/spec.md` §12.2):**
   - Always emit `Cache-Control: no-store` for `POST` requests and whenever the upstream ClickHouse query is not buffered (`wait_end_of_query !== "1"` and `http_wait_end_of_query !== "1"`), preventing CDNs/browsers from caching mid-stream `__exception__` responses.
   - Only emit `max-age=<cacheTtlSeconds>` on buffered `GET` responses with `cacheTtlSeconds > 0`.
   - Never emit `public` when `options.authorize !== undefined` OR `request.headers.has("authorization")` OR `request.headers.has("cookie")` — emit `private, max-age=<ttl>` and include `Authorization, Cookie` in `Vary` (alongside `Accept` when `arrow !== false`). Also include `Authorization, Cookie` in `Vary` on cacheable `public` GET responses so shared caches never cross-serve anonymous and credentialed callers.
   - Existing `test/sealed.test.ts` assertions for `createSealedHandler()` are updated to verify `no-store` under the default unbuffered (`waitEndOfQuery: false`) configuration and `public`/`private, max-age=120` under explicit buffered `waitEndOfQuery: true`.

2. **Cross-user cache & OPFS isolation (`spec/contracts.ts`, `spec/spec.md` §11.2, `src/cache.ts`, `src/connect.ts`, `src/sealed.ts`):**
   - Add optional `identity?: string` to `ConnectOptions.cache`.
   - Include sorted canonicalized per-request `execOptions.headers` in cache keys (`createSealedClient()`, `makeCacheKey`, in-flight `dedupKey`, `schemaCache`, `estimateCache`) and connection-level `headers` in the OPFS `identitySeed`.
   - Replace the reload-repeatable `"token:1"` counter in `identityOfAuth({ token })` with an ephemeral random nonce when no explicit identity is given, and disable OPFS persistence cleanly when `auth` uses `{ token }` without an explicit `cache.identity` so a post-reload session for User B can never hit User A's OPFS files, while `cache: { persistent: true, identity: "user-123" }` persists safely across reloads.

3. **Gateway DoS protection & error sanitization (`spec/contracts.ts`, `spec/spec.md` §12.2, `src/sealed.ts`):**
   - Add `maxBodyBytes?: number` (default `1_048_576`, 1 MiB) to `SealedHandlerOptions`. Pre-check `Content-Length` and cap incremental body stream reads before parsing JSON/urlencoded/multipart, returning HTTP `413` `{ code: "E-BUDGET", message }`. Return HTTP `415` on unknown non-empty POST `Content-Type`.
   - Add `exposeUpstreamErrors?: boolean` (default `false`) to `SealedHandlerOptions`. When `false`, network failures return a generic `502` `E-NETWORK` JSON body, and upstream ClickHouse 4xx/5xx (or HTTP 200 with `X-ClickHouse-Exception-Code`) errors return a sanitized `E-SERVER` JSON body (mapping upstream `401`/`403` to `502`, forwarding numeric `X-ClickHouse-Exception-Code`, `X-ClickHouse-Query-Id`, and `Retry-After` on `429`/`503`, never echoing SQL, table names, or ClickHouse usernames).
   - Validate `authorize()`-returned `serverParams` independently from client parameters so undeclared or invalid server values return HTTP `500` `{ code: "E-INTERNAL" }` without echoing the secret server value.

4. **Transport, wire, OPFS, probe, and Arrow hardening (`src/wire.ts`, `src/http-wire.ts`, `src/transport.ts`, `src/connect.ts`, `src/cache.ts`, `src/probe.ts`, `src/seal.ts`, `src/sealed.ts`, `src/arrow.ts`):**
   - Split `coerceStringScalar` `isWire` into `{ unescape, wireUtc }` so wire arrays decode UTC timestamps cleanly; unwrap `Nullable`/`LowCardinality`/`SimpleAggregateFunction` via `parseDtype` in `src/wire.ts` before formatting `Date`/`Date32`/`DateTime`/`DateTime64`.
   - Track `expectedRowsExact` separately from `expectedRows`: enforce `numRows === expectedRows` only for buffered (`wait_end_of_query=1`) or framed terminal progress responses, and only `numRows < expectedRows` for unbuffered streams; never assume client `waitEndOfQuery` implies server buffering on `endpoints`/`handlers`.
   - Capture errors inside `progressTask` so throwing `onProgress` callbacks never trigger unhandled rejections, rethrowing cleanly on normal completion.
   - Serialize `PersistentCache` mutations with an `#epoch` counter incremented on `clear()`, abort writers on error, wipe `chdf-cache-v1` whenever `storedIdentity !== #identityToken` (including missing/corrupt `identity.txt`), and support `entries()` / `[Symbol.asyncIterator]()` / `values()` directory iteration.
   - Probe `"readonly"` in `PROBED_SETTINGS` so unprobed per-query settings pass when `readonly === "0"` while remaining gated otherwise, and merge user settings *before* `compiled.settings` so compiler-required L9 settings always take precedence.
   - Apply all bundled P2 hardening controls across `sealed.ts`, `seal.ts`, `wire.ts`, `http-wire.ts`, `transport.ts`, and `arrow.ts`.

## Consequences

- `createSealedHandler()` is safe behind shared CDNs and multi-tenant proxies by default, with explicit opt-in buffering (`waitEndOfQuery: true`) for HTTP caching and `exposeUpstreamErrors: true` for debugging.
- Browser apps using `{ token }` auth are protected from cross-user OPFS contamination after reload and can opt into safe cross-reload persistence via `cache.identity`.
- Core, Arrow, and Sealed bundles retain zero runtime dependencies and zero `node:*` imports in browser/edge bundles while remaining within `BUDGETS.md` ceilings.
- Closes #436.
