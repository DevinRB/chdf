# 0134: Transport, Streaming & Cache Resilience

- **Date:** 2026-12-10
- **Status:** Adopted
- **Issues:** #418
- **Evidence:** `test/transport.test.ts` (bounded exponential backoff + jitter retries with `Retry-After` and `AbortSignal`, `headerTimeout` and total `timeout`, structured `ChdfError` wrapping for network/abort/auth/HTTP status codes with `httpStatus` and `retryable`, `streamBatches()` early-`break` reader cancellation + abort, `executeStream()` `verifyRowCount` + framed/`X-ClickHouse-Progress` callbacks, parameterized `KILL QUERY` fallback under `cancel: "kill-query"`, custom `logComment`, `headers` CRLF/override protection, and probed `changeable` `settings` gating + cache-key partitioning); `test/opfs-cache.test.ts` (cross-reload OPFS `#trackedSizes` hydration and oldest-first `maxBytes` eviction); `test/build.test.ts` (`dist/index.d.ts` `ChdfError` parity); `spec/contracts.test-d.ts` (TS 5.0 and TS 7.0 contract checks).

## Context

Pre-`0.2.0` production hardening (#418) identified seven resilience and observability gaps across `src/transport.ts`, `src/connect.ts`, `src/errors.ts`, `src/probe.ts`, `src/wire.ts`, and `src/cache.ts`:

1. **No automatic retry on transient HTTP / network errors:** Idempotent read-only `SELECT`s and capability probes failed immediately on transient TCP resets, load-balancer `502`/`503`/`504` responses, or `429` rate limits.
2. **No pre-header or total wall-clock timeout:** `idleTimeout` (§9.4 rule 2) starts only after response headers arrive, leaving pre-header stalls unbounded unless the caller wires a manual `AbortSignal`.
3. **Unwrapped `fetch()` failures and flat HTTP error metadata:** Network failures (`TypeError: fetch failed`, DNS errors) and `AbortError` escaped unwrapped instead of surfacing as `ChdfError`, and HTTP `401`/`403`/`429`/`502`/`503`/`504` plus ClickHouse `164`/`241`/`497` collapsed into bare `E-SERVER` without `httpStatus` or `retryable` classification.
4. **Streaming resource leak and missing row-count check:** Breaking early out of `for await (const b of frame.stream())` released the reader lock without calling `reader.cancel()` or aborting the request controller, leaking the open HTTP body/socket. In addition, `executeStream()` did not verify total yielded rows against `X-ClickHouse-Summary` / framed progress counts on normal completion or forward framed/`X-ClickHouse-Progress` server progress.
5. **Unwired `KILL QUERY` fallback:** `probe()` and `doctor()` advertised `cancel: "kill-query"` when `cancel_http_readonly_queries_on_client_close` is off and unchangeable, and `cancel: "on-disconnect"` when changeable, yet neither emitted `cancel_http_readonly_queries_on_client_close=1` when changeable nor issued `KILL QUERY` on abort under `"kill-query"`.
6. **Missing production request metadata & settings:** Production deployments needed custom `logComment` (trace/tenant attribution alongside `chdf:<planHash>`), custom HTTP `headers` (e.g. `traceparent`, proxy routing headers), and custom ClickHouse `settings` safely gated by probed `changeable` permissions.
7. **Unbounded OPFS cache across reloads:** `PersistentCache` initialized `#trackedSizes` empty on reload, so pre-existing OPFS files were invisible to `maxBytes` eviction after a page reload.

## Decisions

1. **Structured `ChdfError` wrapping and two new error codes (`spec/contracts.ts`, `spec/spec.md` §13, `spec/data/errors.json`, `src/errors.ts`, `tools/build.ts`):**
   - Add `"E-NETWORK"` (network failure or pre-header/total request timeout, `retryable: true`) and `"E-ABORTED"` (request cancelled via `AbortSignal` or superseded by a newer latest-wins slot, `retryable: false`) to `ErrorCode`.
   - Add optional `readonly httpStatus?: number` and `readonly retryable?: boolean` to `ChdfError` (and `dist/index.d.ts` via `tools/build.ts`).
   - Keep HTTP `>= 400` and `X-ClickHouse-Exception-Code` responses on `E-SERVER` per §9.4 rule 3 (preserving full backwards compatibility), enriched with `httpStatus`, accurate `retryable` (`true` for HTTP `429`/`502`/`503`/`504`; `false` for `400`/`401`/`403`/`404`/`500` and SQL/auth/readonly/memory/budget exceptions), and targeted `suggestion` hints for auth (`401`/`403`/`194`/`497`), readonly (`164`), memory (`241`), and transient status codes.
   - Wrap all `fetch()` rejections and aborts in `ChdfError` (`E-ABORTED` for user `AbortSignal` / slot supersession; `E-NETWORK` for pre-header/total timeouts and transport network failures; `E-STREAM-TRUNCATED` with `retryable: true` for §9.4 rule 1/2 post-header read failures and idle stalls).

2. **Bounded retry with exponential backoff + full jitter (`spec/contracts.ts`, `spec/spec.md` §9.2, `src/transport.ts`, `src/connect.ts`):**
   - Add `RetryOptions` (`{ maxAttempts?: number; baseDelayMs?: number; maxDelayMs?: number }`) and `retry?: boolean | RetryOptions` on `ConnectOptions` (default `{ maxAttempts: 3, baseDelayMs: 150, maxDelayMs: 2000 }`; pass `false` to disable).
   - Retry only idempotent read-only `probe()` and `execute()` requests *before* response headers are accepted on transient network errors, pre-header `headerTimeout` expiries (while total `timeout` still allows), and HTTP `429`/`502`/`503`/`504`.
   - Never retry after HTTP 200 headers arrive, never retry `400`/`401`/`403`/`404`/`500` or ClickHouse SQL/budget/auth errors, and never retry `AbortSignal` cancellations or total `timeout` expiries.
   - Respect `Retry-After` response headers (numeric seconds or HTTP-date, clamped to `maxDelayMs`), cancel discarded error response bodies before sleeping, wake immediately with `E-ABORTED` if `AbortSignal` fires during backoff sleep, and suffix retry attempt `query_id`s (`<queryId>-r<n>`) to avoid ClickHouse duplicate-query-id collisions.

3. **Pre-header and total request timeouts (`spec/contracts.ts`, `spec/spec.md` §9.4, `src/transport.ts`, `src/connect.ts`):**
   - Add optional `headerTimeout?: FixedDurationInput` (per-attempt cap before HTTP response headers arrive) and `timeout?: FixedDurationInput` (total wall-clock cap across retries and body transfer) to `ConnectOptions`, `ExecOptions`, and `TransportRequest`.
   - Leave both unset by default so long analytical queries remain governed by `budget.maxSeconds`, `idleTimeout`, and `AbortSignal` unless explicitly configured.

4. **Streaming cancellation cleanup, row-count verification, and progress forwarding (`src/transport.ts`, `src/connect.ts`):**
   - In `streamBatches()`, when the consumer stops early (`break`/`return`/`throw`) before the stream reaches EOF, abort the request controller and `await reader.cancel()` before `reader.releaseLock()` so HTTP sockets never leak and server-side cancellation fires.
   - In `executeStream()`, track total yielded rows across Arrow batches and call `verifyRowCount(response, rowsReceived)` when the stream completes naturally (never on early `break`). Populate `expectedRows` from framed terminal progress or positive `X-ClickHouse-Summary.result_rows`, forward framed progress packets (when `onProgress` is set and `framedResponses` is enabled) and `X-ClickHouse-Progress` header progress when present.

5. **Parameterized `KILL QUERY` fallback and disconnect-cancel setting (`src/transport.ts`):**
   - When `cancel_http_readonly_queries_on_client_close` is probed as `changeable` and not already `"1"`, emit `cancel_http_readonly_queries_on_client_close=1` on `execute()` so `cancel: "on-disconnect"` is active.
   - When `probedCaps.cancel === "kill-query"` and an in-flight query is aborted (via `AbortSignal`, slot supersession, timeout, or early stream `break`), dispatch a best-effort, non-retried, L8-safe parameterized `KILL QUERY WHERE query_id = {qid:String} ASYNC` using `param_qid` (after validating `queryId` matches `/^[A-Za-z0-9._-]+$/`), swallowing permission/already-finished errors cleanly.

6. **Custom `logComment`, HTTP `headers`, and probed `changeable` `settings` (`spec/contracts.ts`, `spec/spec.md` §9.1–§9.2, `src/probe.ts`, `src/wire.ts`, `src/transport.ts`, `src/connect.ts`):**
   - Add optional `logComment?: string`, `headers?: Readonly<Record<string, string>>`, and `settings?: Readonly<Record<string, string | number | boolean>>` on `ConnectOptions` and `ExecOptions` (and `logComment`/`headers` on `TransportRequest`).
   - Compose `log_comment` as `chdf:<planHash> <logComment>` (preserving `chdf` plan attribution) when `log_comment` is probed `changeable`; omit cleanly otherwise.
   - Validate custom `headers` strictly (RFC token names, no `\r`/`\n`/`\0` CRLF injection, disallow overriding `authorization`, `x-clickhouse-user`, `x-clickhouse-key`, `content-type`, `content-length`, `host`, `accept-encoding`) and merge underneath auth/content-type headers.
   - Probe common operational settings (`max_threads`, `max_memory_usage`, `max_block_size`, `priority`) plus any custom setting names declared on `connect({ settings })` via `buildProbeSql(extraSettings)`. Validate setting names/values strictly (forbidding protocol/auth/transport-reserved settings) and gate all user `settings` strictly through the probed `changeable` map — skipping unchangeable/unprobed settings cleanly so `readonly=1` and ClickHouse Cloud profiles never fail with `Code: 164 (READONLY)` (L9). Include gated settings in `CacheKey.settings`.

7. **Cross-reload `PersistentCache` OPFS hydration (`src/cache.ts`):**
   - In `PersistentCache.#ensureDir()`, when the persisted `identity.txt` matches the current connection identity and `dir.entries()` is available, enumerate existing `e_*.bin` files, read their byte sizes and `lastModified` timestamps, populate `#trackedSizes` and `#trackedTotal` in oldest-first order, and immediately evict excess oldest entries if the hydrated total exceeds `maxBytes`.

## Consequences

- Direct HTTP connections recover transparently from transient network resets and `429`/`502`/`503`/`504` responses while keeping non-idempotent/post-header/client/SQL errors fail-fast.
- Every transport failure surfaces as a structured `ChdfError` with explicit `code`, `httpStatus`, and `retryable` metadata while keeping `guide.gzip` under its `35 000 B` ceiling and `core.gzip` under `256 000 B`.
- Early stream breaks cleanly cancel readers and trigger disconnect or parameterized `KILL QUERY` cancellation without leaking sockets.
- Persistent OPFS caches accurately enforce `maxBytes` across page reloads.
- Closes #418.
