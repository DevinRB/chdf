# 0146: Runtime Observability, Custom `fetch`, Trace Context, and Cloud JWT 401 Refresh (Wave G1)

- **Date:** 2026-12-13
- **Status:** Adopted
- **Issues:** Refs #458
- **Evidence:** `spec/contracts.ts`, `spec/contracts.test-d.ts`, `spec/spec.md` (§9.2, §12.3), `spec/xref-allow.txt`, `dogfood/coverage.ts`, `src/wire.ts`, `src/http-wire.ts`, `src/transport.ts`, `src/connect.ts`, `src/frame.ts`, `src/index.ts`, `src/sealed.ts`, `test/transport.test.ts`, `test/wire.test.ts`.

## Context

`chdf` targets serverless runtimes, Node services, and browser applications running against ClickHouse Cloud and self-managed clusters (#458, Wave G1):

1. **Custom `fetch` transport wiring:** `createDirectTransport` in `src/transport.ts` already accepted an optional `fetch` override, yet `ConnectOptions` did not expose `fetch` and `connect()` did not forward it—preventing users from passing pooled `undici` agents, mTLS custom CAs, corporate proxy fetchers, or OpenTelemetry fetch wrappers without manually assembling a custom `Transport`.
2. **Structured query lifecycle observability:** Applications and telemetry adapters need structured timing, retry, row/byte, HTTP status, and `X-ClickHouse-Summary` metrics per query execution without monkey-patching global `fetch`.
3. **Caller `queryId` & W3C Trace Context (`traceparent`):** Server-side correlation across distributed microservices requires letting callers attach an explicit `queryId` and W3C `traceparent` header per execution (verified against ClickHouse 26.8 to populate `system.query_log` and `system.opentelemetry_span_log`), while ensuring L8 header/query-string safety and keeping tracing metadata out of result cache keys.
4. **Cloud JWT `401` single-retry refresh:** `{ auth: { token } }` providers hold short-lived OIDC/JWT tokens that can expire between fetches or race server validation. Wait-free retries on `401` require signaling a forced token refresh to the provider at most once per request, never retrying static credentials (`basic` / `headers`) or infinite-looping on persistent `401`s.

## Decisions

1. **Expose `ConnectOptions.fetch`:**
   - Add `readonly fetch?: typeof globalThis.fetch` to `ConnectOptions` and forward it from `connect()` to `createDirectTransport`. Validate at runtime that `fetch`, when provided, is a function (`E-TYPE`).

2. **Structured lifecycle hook `ConnectOptions.onEvent`:**
   - Add `QueryEventType` (`"start" | "attempt" | "retry" | "headers" | "end" | "error"`), `QuerySummary`, and `QueryEvent` to `spec/contracts.ts`, and `readonly onEvent?: (event: QueryEvent) => void` to `ConnectOptions`.
   - Emit events solely during asynchronous query execution paths (never during synchronous builder calls, preserving L10 purity, and excluding initial `connect()` capability probing / schema introspection).
   - Every invocation of `onEvent` isolates synchronous exceptions inside `try { ... } catch { ... }` so faulty observers never abort or corrupt query execution.
   - `start` -> (`attempt` -> optional `retry` -> ...)* -> `headers` -> `end` (with `bytes`, `rows`, `summary`, `httpStatus`, `attempt`, `elapsedMs`, `queryId`, `planHash`) or `error` (`error`, optional `httpStatus`, `summary`, `attempt`, `elapsedMs`). Cache hits (`MemoryCache` / `PersistentCache`) emit `start` -> `end` without network `attempt` / `headers` events.

3. **`ExecOptions.queryId` and `ExecOptions.traceparent`:**
   - Add `readonly queryId?: string` and `readonly traceparent?: string` to `ExecOptions` (and optional `traceparent` to `TransportRequest`).
   - Validate `queryId` strictly against `/^[A-Za-z0-9._-]{1,120}$/` (leaving headroom up to 128 bytes for `-r<n>` retry and `-diff` verification suffixes) and reject invalid values with `E-TYPE` without echoing raw unsafe strings.
   - Validate `traceparent` strictly against lowercase W3C Trace Context version `00` (`00-<32hex>-<16hex>-<2hex>`) with non-zero trace and parent IDs, rejecting CR/LF/NUL/malformed tokens with `E-TYPE` (L8) and forwarding it as the HTTP `traceparent` header.
   - Exclude `queryId` and `traceparent` from `CacheKey`, in-flight deduplication keys, and `schema()` cache keys so per-request correlation IDs do not fragment caching.

4. **Cloud JWT `401` single-retry refresh:**
   - Widen `Auth` token callback signature compatibly to `(options?: { readonly forceRefresh?: boolean }) => string | Promise<string>`. Initial calls pass no arguments (preserving zero-arg providers); an HTTP `401` on `{ token }` auth triggers **at most one** immediate retry (`delayMs: 0`) calling `auth.token({ forceRefresh: true })`, independent of `retry` backoff limits.
   - A second `401` fails immediately with `E-SERVER` (`httpStatus: 401`, `retryable: false`). Static `{ basic }` and `{ headers }` credentials never retry on `401`.
   - Document single-flight deduplication guidance in `spec/spec.md` and JSDoc so concurrent queries hitting `401` share one upstream IdP token refresh promise.

## Consequences

- `connect()` supports pooled/custom `fetch`, zero-dependency lifecycle observability (`onEvent`), distributed W3C `traceparent` correlation, caller `queryId`s, and automatic one-shot JWT renewal on `401` across both core `direct` and `chdf/sealed` transports.
- Synchronous builder chains remain 100% L10-pure; L8 injection invariants enforce safe `queryId` and `traceparent` values on both `connect()` and `createSealedClient()`.
- `ConnectOptions` gains a callback signature, so `dogfood/coverage.ts` lists `ConnectOptions` alongside `ExecOptions` and `SealedHandlerOptions` as caller-supplied options (contract surface stays `358 / 358`).
