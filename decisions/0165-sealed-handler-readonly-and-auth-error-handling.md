# 0165: Sealed handler readonly=1 settings gating and authorize() error isolation

- **Date:** 2026-12-17
- **Status:** Adopted
- **Issues:** Closes `#523` (extends decisions `0135`, `0141`, `0147`)
- **Evidence:** `spec/contracts.ts`, `spec/contracts.test-d.ts`, `spec/spec.md` (§12.2), `src/sealed.ts`, `test/sealed.test.ts`, live `readonly=1` ClickHouse verification on 26.8 (`ch268`) and 26.11 (`chnew`), `npm run gates`

## Context

Two production runtime defects existed in `createSealedHandler()` (`src/sealed.ts`):

1. **Unconditional non-readonly upstream settings:** Decision `0147` added `cancel_http_readonly_queries_on_client_close=1` and structured JSON `log_comment` attribution to every upstream ClickHouse request in `createSealedHandler()`. On ClickHouse `readonly = 1` and ClickHouse Cloud profiles where those settings are locked (not marked `CHANGEABLE_IN_READONLY`), empirical checks against ClickHouse 26.8 and 26.11 fail every query with `Code: 164 (READONLY)` (`Cannot modify '...' setting in readonly mode`).
2. **Uncaught `authorize()` exceptions/rejections:** `await authorize(request, endpoint)` sat outside any `try/catch`, so a thrown error or rejected promise bypassed `onError` and rejected the Web-Fetch handler promise directly instead of returning a sanitized HTTP JSON error response.

## Decisions

1. **Readonly-safe upstream settings gating & cached `Code: 164` fallback (`SealedHandlerOptions.readonlyProfile`, `src/sealed.ts`):**
   - Add optional `readonlyProfile?: boolean` to `SealedHandlerOptions` (`spec/contracts.ts`, `src/sealed.ts` `takes` shape):
     - When `readonlyProfile: true`, `createSealedHandler()` omits handler-injected `cancel_http_readonly_queries_on_client_close` and `log_comment` from the very first upstream request (matching `waitEndOfQuery: false` for zero cold-start retry overhead on serverless/Edge runtimes).
     - When `readonlyProfile: false`, `createSealedHandler()` sends both handler-injected settings strictly without `Code: 164` fallback.
     - When omitted (`undefined`, default), `createSealedHandler()` preserves full attribution and close-cancellation on normal servers (`readonly = 0` / `readonly = 2` / `CHANGEABLE_IN_READONLY`) and automatically detects ClickHouse `Code: 164 (READONLY)` setting rejections on error responses (reading up to 8 KiB, ignoring query-level `Cannot execute query in readonly mode` errors, and streaming/preserving prefetched error bytes if `exposeUpstreamErrors: true`). Rejected handler-injected settings are cached per handler instance (`blockedSettings`) and retried cleanly so subsequent requests incur zero retry overhead.
   - Explicit `endpoint.settings` entries baked into a sealed `EndpointSpec` remain governed by the endpoint specification rather than handler-injected fallback.
2. **Guarded `authorize()` execution (`src/sealed.ts`):**
   - Wrap `await authorize(request, endpoint)` in `try/catch`, catching both synchronous throws and asynchronous rejections.
   - Emit `onError` (`SealedHandlerAuditEvent` via `emitAudit`, which isolates exceptions thrown by `onError` itself) with the underlying `error` and resolved HTTP status.
   - Return a sanitized JSON error response: HTTP `401` (`Unauthorized.`) or `403` (`Forbidden.`) when the thrown value carries an explicit safe `httpStatus` or `status` equal to `401` or `403`, and HTTP `500` (`Authorization check failed.`) otherwise (`err.code` when `err instanceof ChdfError`, else `"E-INTERNAL"` for `500` or `"E-AUTH"` for `401`/`403`), never leaking thrown error messages or stack traces to clients.

## Consequences

- `createSealedHandler()` works out of the box against strict `readonly = 1` ClickHouse profiles without manual configuration while retaining `cancel_http_readonly_queries_on_client_close=1` and JSON `log_comment` on servers that allow them, and offers `readonlyProfile: true` for zero-retry cold starts.
- Server-side `authorize()` exceptions never crash the gateway response or leak secrets/stacks to callers, while still reporting full error context to `onError`.
- `@chdf/chdf/sealed` stays 100% compiler-free, Arrow-free, and Node-free within `sealed.gzip` budget tolerances.
