# 0135: Sealed Production Parity, Governance Stripping & Zero-Dependency Web-Fetch Gateway

- **Date:** 2026-12-10
- **Status:** Adopted
- **Issues:** #419
- **Evidence:** `test/sealed.test.ts` (strict `readonly=1` default omission of `wait_end_of_query=1` on `views`/`direct` + opt-in `waitEndOfQuery: true`; >4 KB `multipart/form-data` fallback on `handlers` and `endpoints`; mid-stream `__exception__` detection, `X-ClickHouse-Summary` stats & row-count check, `headerTimeout`/`timeout`/`idleTimeoutMs`/`retry`, `cacheTtlSeconds` bounded LRU hits with `meta.cache = "memory"`, `governance.ledger` propagation, and `ArrowStream` negotiation; end-to-end Web-Fetch `createSealedHandler()` for GET/POST JSON/multipart, `basePath`, `authorize` tenant override + `403` denial, `400`/`404`/`405` rejection before touching ClickHouse, `Cache-Control`, `ArrowStream` negotiation, and full round-trip with `createEndpointTransport` + `createSealedClient`; `--strip-governance` slim `manifest.json` + sibling `governance.json` and pure-TS `sha256Hex` parity with `node:crypto`); `test/security.test.ts` (`readonly=1` and `createSealedHandler` spoofed-tenant/tampered-spec rejection); `tools/build.ts --verify` (zero compiler, zero Arrow/Flechette, zero `node:*` built-ins in both `dist/sealed.js` and `dist/seal.js`, and 1:1 `.d.ts` parity across TS 5.0 and TS 7.0).

## Context

Pre-`0.2.0` hardening of `@chdf/chdf/sealed` and `@chdf/chdf/seal` (#419) identified four production blockers:

1. **Unconditional `wait_end_of_query=1` broke ClickHouse Cloud & `readonly=1` profiles:** `createEndpointTransport` previously hard-coded `wait_end_of_query=1` on `views` and `direct` targets (`src/sealed.ts:664,671`), which ClickHouse Cloud `stream_reader` and strict `readonly=1` profiles reject with `Code: 164 (READONLY)`.
2. **Protocol gap between `createDirectTransport` (decision 0134) and `createEndpointTransport` / `createSealedClient`:**
   - `endpoints` and `handlers` sent all parameters in the URL query string with no >4 KB `multipart/form-data` fallback, breaking large `isIn(param("ids"))` lists.
   - `createEndpointTransport` did not scan for mid-stream ClickHouse `__exception__` blocks (§9.4 rule 5), did not parse `X-ClickHouse-Summary` into `Table.meta.stats` or verify `result_rows`, used a single total timer instead of true post-header resetting `idleTimeoutMs` + `headerTimeout` + `timeout` + bounded `retry`, and always forced `RowBinaryWithNamesAndTypes` even when `@chdf/chdf/arrow` was registered.
   - `createSealedClient` ignored `entry.cacheTtlSeconds` and always returned empty `ledger: { laws: [], entries: [] }` instead of `entry.governance.ledger`.
3. **No turnkey server gateway for `target: "endpoints"`:** `chdf seal --target endpoints` emitted `endpoints.json`, leaving every team on Next.js App Router, Hono, Cloudflare Workers, Deno, Bun, Fastify, or Node to hand-roll route matching, parameter re-validation, server-side tenant binding, ClickHouse HTTP encoding, `ArrowStream` negotiation, and `Cache-Control` headers.
4. **Heavy governance payloads in browser manifests and unnecessary `node:crypto` in `@chdf/chdf/seal`:** Embedding full `entry.governance` in `manifest.json` inflated browser manifests when governance was only needed for CI/audit logs, and `src/seal.ts` imported `node:crypto` solely for SHA-256 even though `src/sealed.ts` already carried a zero-dependency FIPS 180-4 `sha256Hex`.

## Decisions

1. **Default `waitEndOfQuery: false` on `views` and `direct` (`spec/contracts.ts`, `spec/spec.md` §12.2, `src/sealed.ts`):**
   - Add optional `waitEndOfQuery?: boolean` to `EndpointTransportOptions`, `SealedClientOptions`, and `SealedHandlerOptions`, defaulting to `false` so ClickHouse Cloud and strict `readonly=1` profiles work out of the box without `Code: 164 (READONLY)`.
   - Callers with `readonly=0`/`readonly=2` who explicitly want server buffering for HTTP status codes may pass `waitEndOfQuery: true`. Mid-stream exceptions are always caught via §9.4 rule 5 `findExceptionBlock()` scanning regardless of `waitEndOfQuery`.

2. **Full protocol parity in `createEndpointTransport` & `createSealedClient` (`src/http-wire.ts`, `src/sealed.ts`, `spec/contracts.ts`):**
   - Extract shared zero-dependency wire helpers (`findExceptionBlock`, `parseServerException`, `parseSummaryHeader`, `parseRetryAfterMs`, `validateRetryOptions`, `readChunkWithIdleTimeout`, `parseOptionalTimeoutMs`, `classifyFetchError`, `sleepAbortable`, `throwServerError`, `concatBytes`) into internal `src/http-wire.ts` imported by both `src/transport.ts` and `src/sealed.ts` — keeping `@chdf/chdf/sealed` 100% free of `src/transport.ts`, compiler modules, Arrow, and `node:*` built-ins.
   - **>4 KB multipart fallback:** When `handlers` or `endpoints` request URLs exceed `MULTIPART_THRESHOLD` (`4096` bytes), automatically switch to `POST` with `multipart/form-data` carrying `param_<name>` form fields and `query_id` on the URL (`views` and `direct` already use `encodeHttpRequest`'s multipart fallback).
   - **Mid-stream exceptions, `X-ClickHouse-Summary`, and row-count checks:** Always scan response bytes with `findExceptionBlock(buf, tag)`, parse `X-ClickHouse-Summary` into `Table.meta.stats` (`{ source: "server", elapsedMs?, rowsRead?, bytesRead? }`), and verify decoded `table.numRows === result_rows` when `waitEndOfQuery` is true or `result_rows > 0` (`E-STREAM-TRUNCATED`, `retryable: true` on mismatch).
   - **Timeouts, retries, and headers:** Add `headerTimeout`, `timeout`, `retry`, `headers`, and true post-header chunk-resetting `idleTimeoutMs` (with safe `res.arrayBuffer()` fallback for mocked responses lacking `.body`) matching ADR 0134 (`E-NETWORK`, `E-ABORTED`, `E-SERVER` with `httpStatus` and `retryable`).
   - **Client caching & ledger propagation:** Wire `entry.cacheTtlSeconds > 0` to a bounded in-memory LRU cache in `createSealedClient` (default `true`, max 64 entries / 16 MiB; pass `cache: false` or `{ maxEntries, maxBytes }`), returning `meta.cache = "memory"` on valid non-detached hits and `"none"` on misses. Populate `Table.meta.ledger` from `entry.governance?.ledger` when present.
   - **`ArrowStream` negotiation:** Add optional `arrow?: boolean` (default `true`) on `EndpointTransportOptions` and `SealedClientOptions`, and `format?: "row_binary" | "arrow" | "negotiated"` on `SealOptions` (`--format` on `chdf seal`). When `@chdf/chdf/arrow` is registered (`getArrowCodec()`), `views`/`direct` request `FORMAT ArrowStream`, `endpoints` sends `Accept: application/vnd.apache.arrow.stream, application/octet-stream`, and responses carrying `application/vnd.apache.arrow.stream` or `X-ClickHouse-Format: ArrowStream` are framing-checked and decoded with Arrow while keeping `RowBinaryWithNamesAndTypes` as the zero-Arrow default.

3. **Zero-dependency Web-Fetch server gateway `createSealedHandler()` (`src/sealed.ts`, `spec/contracts.ts`, `spec/spec.md` §12.2, `tools/build.ts`):**
   - Export `createSealedHandler(endpoints: readonly EndpointSpec[] | string, options: SealedHandlerOptions): (request: Request) => Promise<Response>` from `@chdf/chdf/sealed`.
   - Enrich `endpoints.json` (`EndpointSpec`) with optional `cacheTtlSeconds` alongside `hash`, `alias`, `route`, `format`, `sql`, `parameters`, and `settings`.
   - Verify every `EndpointSpec` on initialization (closed key set, valid route, non-opaque param types, and SHA-256 hash match over `{ sql, parameters, settings }`, L8/L11).
   - Accept `GET` (query string) and `POST` (query string, `application/json`, `multipart/form-data`, `application/x-www-form-urlencoded`); reject other methods (`405`) and unknown routes (`404`, honoring optional `basePath`).
   - Invoke optional `authorize(request, endpoint)` to deny (`Response`, e.g. `401`/`403`) or return authoritative server-bound parameters (e.g. `{ tenantId }`) that overwrite and cannot be spoofed by client parameters.
   - Re-validate and coerce all parameters through `bindSealedParams`-grade checks (`E-PARAM`/`E-TYPE`/`E-UNBOUND`/`E-VALUE` -> `400` JSON) before touching ClickHouse.
   - Execute parameterized ClickHouse HTTP requests via `encodeHttpRequest` (automatic >4 KB multipart, headers-only auth, `wait_end_of_query` off by default), negotiate `ArrowStream` when `arrow !== false` and requested via `Accept` or `format=ArrowStream`, emit `Cache-Control: public|private, max-age=<ttl>` (or `no-store`) and `Vary: Accept`, forward ClickHouse diagnostic headers (`X-ClickHouse-Summary`, `X-ClickHouse-Query-Id`, `X-ClickHouse-Exception-Code`, `X-ClickHouse-Exception-Tag`, `X-ClickHouse-Progress`), and stream the response body without buffering.

4. **Governance stripping and zero `node:crypto` in `@chdf/chdf/seal` (`src/sha256.ts`, `src/seal.ts`, `src/cli.ts`, `tools/build.ts`):**
   - Share pure-TS FIPS 180-4 `sha256Hex` in internal `src/sha256.ts` between `src/sealed.ts` and `src/seal.ts`, removing `import { createHash } from "node:crypto"` from `src/seal.ts` and asserting zero `node:*` imports in `dist/seal.js` inside `tools/build.ts`.
   - Add `stripGovernance?: boolean` to `SealOptions`, optional `governance?: Readonly<Record<string, SealedGovernance>>` to `SealOutput`, and `--strip-governance` to `chdf seal` so browser `manifest.json` can omit `entry.governance` while writing a sibling `governance.json` audit artifact.

## Consequences

- Sealed `views` and `direct` clients work out of the box against ClickHouse Cloud and strict `readonly=1` profiles without `Code: 164 (READONLY)`.
- Sealed clients achieve transport/protocol parity with direct connections while keeping `@chdf/chdf/sealed` compiler-free, Arrow-free, and Node-free, and `@chdf/chdf/seal` free of `node:crypto`.
- Teams targeting Next.js App Router, Hono, Cloudflare Workers, Deno, Bun, Fastify, or Node get a single zero-dependency Web-Fetch handler directly from `@chdf/chdf/sealed`.
- `sealed.gzip` reflects the added protocol parity and `createSealedHandler()` gateway; `BUDGETS.md` is re-pinned if the measurement exceeds the ±10% margin, while `core.gzip` and `guide.gzip` remain well below their ceilings.
- Closes #419.
