# 0147: Sealed handler hardening, secrets hygiene, and chDB async/stream execution

Date: 2026-12-13
Status: Accepted

## Context

Wave G (`#458`) covers production runtime readiness. Following decision 0146 (custom `fetch`, lifecycle `onEvent`, `queryId`/`traceparent` correlation, and Cloud JWT 401 token refresh), three remaining production gaps exist in the runtime, CLI, sources, and embedded `chdb` layers:

1. **Sealed HTTP gateway hardening (`createSealedHandler`):**
   - Client disconnects via `request.signal` and upstream hangs could leave ClickHouse queries running or gateway sockets open without timeouts, structured `log_comment` attribution, or request/response/error audit callbacks.
   - `redirect: "error"` on `fetch()` throws `TypeError` in some Cloudflare Workers (`workerd`) builds when initializing `RequestInit`, requiring a safe runtime fallback that still guarantees redirects are never followed.
2. **Secrets hygiene:**
   - The CLI only documented `--password` / `--token` on `argv`, exposing credentials in process listings (`ps`).
   - `encodeHttpRequest` and `createEndpointTransport` only switched `param_*` parameters to a multipart `POST` body above 4,096 bytes, keeping smaller parameter values (including potential PII/tokens) in URL query strings and HTTP proxy/load-balancer access logs.
   - `chdf/sources` helpers (`s3Expr`, `postgresExpr`, `mysqlExpr`, `icebergExpr`, `deltaLakeExpr`, `urlExpr`) redacted `displaySql` but did not emit a clear advisory recommending `namedCollection` when inline secrets were supplied.
3. **Embedded `chdb` execution:**
   - `createChdbTransport.exec()` used synchronous `session.query(statement, "Null")` without parameter binding (`L8`), and streaming queries buffered whole results via `queryAsync`/`queryBindAsync` rather than streaming chunks via `chdb`'s `queryStream`/`queryStreamBind`.

## Decisions

1. **Error code `E-TIMEOUT` (`spec/contracts.ts`, §13, `spec/data/errors.json`):**
   - Add `"E-TIMEOUT"` to `ErrorCode` for gateway/upstream timeout enforcement (`createSealedHandler` returns HTTP `504` `{ code: "E-TIMEOUT", message }`). Existing `createDirectTransport` / `createEndpointTransport` timeouts continue throwing `E-NETWORK` (`retryable: true`) for strict backwards compatibility (§9.4).
2. **`SealedHandlerOptions` & `SealedHandlerAuditEvent` (`spec/contracts.ts`, `src/sealed.ts`):**
   - Add `timeoutMs?: number`, `headerTimeoutMs?: number`, `idleTimeoutMs?: number`, `logComment?: string | ((request, endpoint, serverParams?) => string | Record<string, unknown> | undefined)`, and audit hooks `onRequest`, `onResponse`, `onError` taking `SealedHandlerAuditEvent` (`endpoint`, `hash`, `serverQueryId?`, `method`, `status?`, `durationMs`, `bytes?`, `error?`). Callback exceptions are caught and ignored cleanly so audit hooks never break responses.
   - Upstream handler queries set `cancel_http_readonly_queries_on_client_close = "1"` (unless explicitly overridden by endpoint settings), attach structured JSON `log_comment` (`{ chdf: "sealed", endpoint, hash, tenant? }` using safe non-secret `serverParams` tenant fields or caller `logComment`, never secrets/PII), and issue a best-effort L8-parameterized `KILL QUERY WHERE query_id = {qid:String} ASYNC` when `request.signal` aborts or an upstream timeout triggers.
   - All `fetch()` calls across `src/wire.ts`, `src/transport.ts`, and `src/sealed.ts` share a redirect-blocking wrapper (`fetchWithRedirectBlock`): it sends `redirect: "error"`, falls back to `redirect: "manual"` only if `fetch` throws a redirect-related `TypeError`, and explicitly blocks any `3xx` or `"opaqueredirect"` response with `E-NETWORK`.
3. **Secrets hygiene (`src/cli.ts`, `src/wire.ts`, `src/transport.ts`, `src/connect.ts`, `src/sealed.ts`, `src/sources.ts`):**
   - CLI adds `--password-stdin` and `--token-stdin` flags alongside `CHDF_PASSWORD` / `CHDF_TOKEN` env support (rejecting simultaneous inline + stdin flags with `E-TYPE`) and warns on `stderr` when `--password` or `--token` is passed on `argv`.
   - `ConnectOptions.paramsInBody?: boolean` and `EndpointTransportOptions.paramsInBody?: boolean` (and `SealedClientOptions.paramsInBody?: boolean`) force `multipart/form-data` whenever parameters are present so zero `param_*` entries appear in URL query strings.
   - `chdf/sources` attaches a non-breaking `SourceDescriptor.advisory` warning whenever inline secrets (`accessKeyId`, `secretAccessKey`, `password`, or sensitive `url` headers) are used instead of a ClickHouse `namedCollection`.
4. **Embedded `chdb` async/parameterized `exec()` and real chunk streaming (`src/chdb.ts`):**
   - `ChdbTransport.exec(statement, params?)` validates parameter names and binds values off the SQL string via `session.queryBindAsync` (or `session.queryAsync` when unparameterized) with `{ format: "Null" }`, keeping a fallback to `session.query` only when an injected test mock omits `queryAsync`.
   - When `!request.small`, the target format is `"ArrowStream"`, and `session.queryStream` / `session.queryStreamBind` is available, `execute()` streams chunks incrementally while normalizing per-chunk ArrowStream EOS boundaries into a single compliant stream and holding the per-session serialization lock cleanly across stream consumption/cancellation.

## Consequences

- `createSealedHandler` stays 100% Web-Fetch zero-`node:*` and compiler-free while supporting Edge/Workers environments, abort propagation, timeouts (`504` `E-TIMEOUT`), attribution, and audit telemetry.
- Parameterized DDL/DML and chunked streaming queries in `chdf/chdb` work asynchronously without SQL string interpolation or full-table buffering.
- Adding `E-TIMEOUT` updates `spec/contracts.ts`, `spec/spec.md` §13, `spec/data/errors.json`, and generated `spec/data/fixes.json`, while the `chdf` public surface count remains unchanged (`358 / 358`).
