# Security Policy

## Supported versions

During the pre-1.0 beta period, security fixes are delivered on the latest `0.x` beta release and `main`:

| Version | Supported |
| :-- | :-- |
| Latest `0.x` beta (`0.4.0-beta.1`+) & `main` | Yes |
| Older `0.x` beta releases | No — upgrade to the latest release |

## Reporting a vulnerability

Private vulnerability reporting is enabled on this repository. Report suspected security vulnerabilities privately rather than opening a public issue:

- Submit a private report via **[GitHub Security Advisories](https://github.com/DevinRB/chdf/security/advisories/new)** ("Report a vulnerability" in the repository **Security** tab), or contact the repository maintainer (`@DevinRB`) directly if GitHub Security Advisories cannot be used.
- Never post ClickHouse credentials, access tokens, internal hostnames, connection strings, or sensitive query payloads in public issues, discussions, or pull requests.

When reporting an issue, include the `@chdf/chdf` version, affected entry point or CLI command, minimal reproduction steps, the compiled SQL or wire payload if relevant, and the observed versus expected behavior.

## Response SLA

- **Acknowledgment:** within **72 hours** of report receipt.
- **Triage & assessment:** within **7 days**, confirming whether the issue reproduces on `main` or the latest release and assigning severity.
- **Remediation & disclosure:** critical and high-severity issues are prioritized for an expedited patch release and coordinated GitHub Security Advisory (crediting the reporter unless anonymity is requested); medium and low-severity issues follow the regular release cadence.

## Security model and deployment guidance

`chdf` compiles typed TypeScript and JavaScript chains into read-only ClickHouse `SELECT` statements. Safe deployment depends on matching the transport mode to the trust boundary of the caller.

### Direct connections (`connect()`)

Direct HTTP connections are designed for trusted server-side runtimes, internal tools, and intentionally public read-only sandboxes (such as the public ClickHouse Playground). Do not embed privileged ClickHouse credentials in browser bundles or expose direct administrative endpoints to untrusted origins.

### Sealed browser deployments (`chdf seal` and `@chdf/chdf/sealed`)

For browser applications on public origins, seal reviewed queries at build time rather than sending compiled SQL from the client:

- **`chdf seal --target handlers`** emits ClickHouse predefined HTTP handler definitions (`handlers.xml`).
- **`chdf seal --target endpoints`** emits route specifications (`endpoints.json`) for an application gateway or proxy.
- **`chdf seal --target views`** emits `SQL SECURITY DEFINER` views (`views.sql`) paired with a restricted reader role.
- **`chdf seal --target mv`** (`synthesizeMv()`, [decision 0143](decisions/0143-offline-materialized-view-synthesis.md), [decision 0221](decisions/0221-mv-kernels-partitions-and-composite-lit.md)) synthesizes offline `AggregatingMergeTree` + `MATERIALIZED VIEW` DDL (`mv.sql`, with commented backfill SQL), L9-normalized `...Merge()` rollup read queries (`mv-reads.sql`), and a `CatalogSnapshot` (`mv-catalog.json`) for administrators to review and apply out-of-band.

Clients then import only `@chdf/chdf/sealed` (~`57.5 kB` gzipped), which contains no SQL generator, compiler, or Arrow codec (apps can opt into Arrow via `@chdf/chdf/arrow`), executes only content-addressed SHA-256 query hashes from `manifest.json`, and requires no direct ClickHouse credentials in browser code. When `--public-origin` is enabled, sealing enforces stricter checks on raw SQL and warns on frequency-disclosure queries unless explicitly acknowledged.

For `chdf seal --target endpoints`, **`createSealedHandler()`** (`@chdf/chdf/sealed`, [decision 0135](decisions/0135-sealed-parity-and-fetch-gateway.md), [decision 0141](decisions/0141-post-wave-c-security-and-transport-hardening.md), [decision 0170](decisions/0170-sealed-typed-client-cors-ed25519-multitarget.md), [decision 0240](decisions/0240-sealed-rest-streaming-cursors-react-and-packs.md)) provides a zero-dependency Web-Fetch server gateway supporting both binary `SealedClient` callers and lossless JSON (`Accept: application/json`) / streaming NDJSON (`Accept: application/x-ndjson`) REST negotiation with defense-in-depth defaults:

- **Server-side tenant binding (`authorize()`):** Return `{ ok: true, serverParams }` from `authorize(request, match)` to inject non-overridable tenant/auth parameters after verifying the caller; invalid or undeclared `serverParams` fail closed with HTTP `500` (`E-INTERNAL`) without echoing secret values, and `authorize()` exceptions are caught and isolated.
- **Built-in opt-in CORS (`cors`):** Explicit origin allow-list and preflight handling without exposing credentials or wildcard headers unintentionally.
- **Safe `Cache-Control` and `Vary` isolation:** `POST` requests and unbuffered responses (`waitEndOfQuery: false`, the default) always emit `Cache-Control: no-store` so CDNs and browsers never cache mid-stream `__exception__` responses. Responses always include `Vary: Accept` for JSON/NDJSON/binary format isolation, and buffered `GET` responses with `cacheTtlSeconds > 0` emit `Cache-Control: private, max-age=<ttl>` (never `public`) whenever `authorize` is configured or the request carries `Authorization` or `Cookie` headers, include `Authorization, Cookie` in `Vary`, and bound buffered `cacheableGet` and encoded JSON/NDJSON payloads via `maxResponseBytes`.
- **Body size DoS cap (`maxBodyBytes`):** Incoming `POST` payloads are bounded to `1 MiB` (`1_048_576` bytes) by default before parsing, returning HTTP `413` (`E-BUDGET`) on oversized bodies and HTTP `415` on unknown `Content-Type` headers.
- **Upstream error sanitization (`exposeUpstreamErrors: false`):** Raw network failures and ClickHouse 4xx/5xx error bodies (which can reveal SQL, table names, or ClickHouse usernames) are suppressed by default in favor of sanitized JSON `E-NETWORK` / `E-SERVER` responses (mapping upstream `401`/`403` to `502` while forwarding numeric `X-ClickHouse-Exception-Code`, `X-ClickHouse-Query-Id`, and `Retry-After`).
- **Detached manifest & endpoint signing ([decision 0142](decisions/0142-wire-v1-and-manifest-signing.md), [decision 0170](decisions/0170-sealed-typed-client-cors-ed25519-multitarget.md), [decision 0208](decisions/0208-sealed-endpoints-signature-param-collisions-and-cacheable-cap.md)):** `chdf seal --sign-key-env <VAR> [--sign-key-id <id>]` (or `--sign-ed25519-env <VAR>`) reads a signing key exclusively from the named environment variable (never argv) and emits detached `manifest.sig` (and `endpoints.sig` for `endpoints` targets) alongside `manifest.json` (`sealVersion: "1.0"` / `"1.1"`). `@chdf/chdf/sealed` provides pure-TS constant-time `signManifest()` / `verifyManifestSignature()` (`hmac-sha256`), async WebCrypto `signManifestAsync()` / `verifyManifestSignatureAsync()` (`ed25519` and `hmac-sha256`), and load-time verification via `{ signature, verifyKey, publicKey, keyId }` on `verifyManifest()`, `createEndpointTransport()`, `createSealedClient()`, and `createSealedHandler()` (throwing `E-MANIFEST` on tamper, version downgrade, or `keyId` mismatch).

### Server-side query cancellation (`KILL QUERY`) and cache isolation

- **Cancellation ([decision 0134](decisions/0134-transport-streaming-and-cache-resilience.md)):** When a server allows `cancel_http_readonly_queries_on_client_close=1`, `connect()` enables disconnect-based cancellation automatically; when that setting is unchangeable (`cancel: "kill-query"`), aborting an in-flight query (`AbortSignal`, latest-wins slot supersession, timeout, or early `stream()` `break`) dispatches a best-effort, L8-parameterized `KILL QUERY WHERE query_id = {qid:String} ASYNC` using a strictly validated `query_id`.
- **Per-user cache and OPFS isolation ([decision 0141](decisions/0141-post-wave-c-security-and-transport-hardening.md)):** In-memory cache keys and in-flight deduplication keys partition on canonicalized per-request `headers` and `settings`. When `auth` uses a bearer `{ token }`, persistent OPFS caching requires an explicit `cache.identity` so a post-reload session for another user cannot read a previous user's cached rows.

### Semantic Layer v2 multi-tenant RLS (`validateRequest()` and `fromRequest()`)

When exposing `createModel()` to dashboards or untrusted AI agents ([decision 0137](decisions/0137-semantic-layer-v2-and-agentic-bi.md)), pair `validateRequest()` / `fromRequest()` with a strict `RequestPolicy`:

- **Non-overridable row-level security (`requiredFilters`):** Tenant predicates declared in `policy.requiredFilters` are injected server-side before user `where` filters and cannot be bypassed, loosened, or shadowed by client input.
- **Closed dimension & measure allow-lists:** Separate `allowFilterDimensions` from `allowGroupDimensions` (alongside `allowTables` and `allowMeasures`) so callers can filter on high-cardinality or sensitive keys without grouping or exfiltrating distinct values.
- **Bounded time windows and complexity caps:** Enforce `requireTimeRange`, `maxWindow`, `maxGroupBy`, `maxMeasures`, `maxFilters`, `maxRelationHops`, `maxLimit`, and `allowTotals` / `allowCompare` before compiling SQL.

### Guardrailed AI & MCP (`@chdf/chdf/mcp`, `chdf mcp`)

When connecting LLM agents or MCP clients via `@chdf/chdf/mcp` or `npx @chdf/chdf mcp` ([decision 0237](decisions/0237-guardrailed-mcp-server-and-llm-tools.md)), every tool invocation routes through default-closed guardrails rather than raw text-to-SQL:

- **Safe-mode IR disabled by default (`allowSafePlans: false`):** `query_safe_plan` is omitted unless explicitly opted in; even when enabled, incoming plans are validated strictly through `loadPlan(ir, { mode: "safe", allowFunctions })` (`L11`), rejecting `raw`/`rawQuery` fragments and non-allowlisted functions while binding all values with `L8` parameterization.
- **Pre-flight scan & row caps (`maxScanRows`, `maxScanBytes`, `maxRows`):** Runs `EXPLAIN ESTIMATE` before touching MergeTree data parts and enforces hard result row limits across queries, column samples, and table profiles.
- **Causality, PII redaction, and tenant RLS (`requireCausal`, `redactColumns`, `RequestPolicy`):** Rejects look-ahead leakage (`E-LAW`), scrubs listed sensitive columns from schemas, samples, profiles, and results, and applies `RequestPolicy` (`requiredFilters`, allow-lists, time-window/cardinality caps) on every `query_semantic_model` call.
- **HTTP gateway authorization (`createMcpHandler({ authorize })`):** Streamable HTTP MCP endpoints support an `authorize(request)` hook (short-circuiting unauthorized callers with `401`/`403` before JSON-RPC dispatch), bounded `maxBodyBytes`, and explicit opt-in `cors`.

### Parameterization, quoting, and raw SQL (`L8`, `L11`)

- All user-supplied values travel out-of-band as typed ClickHouse query parameters (`{name:Type}`); values are never interpolated into SQL text.
- Identifiers are validated against the identifier grammar and backtick-quoted.
- Raw `sql\`...\`` fragments are explicitly marked as opaque nodes in the plan IR and are refused when loading external plans or source text in safe mode (`loadPlan(raw, { mode: "safe" })`, `parseSource(text, { mode: "safe" })`).

### Local files, federated sources, and client-side I/O

- **`@chdf/chdf/sources`** escapes all file paths, URLs, format names, and arguments under `L8`, rejects NUL bytes and invalid identifiers, and provides `redactSourceSql()` (and `descriptor.displaySql`) so secrets never appear in logs. For S3, PostgreSQL, MySQL, Iceberg, and Delta Lake, prefer ClickHouse **named collections** over inline credentials.
- **`@chdf/chdf/chdb`** executes embedded ClickHouse in-process in Node with local filesystem access; treat `connectLocal()` like any local server-side database driver and do not pass untrusted file paths directly into `file()` or `sqlite()`.
- **`@chdf/chdf/io`** parses and serializes CSV, TSV, JSON, NDJSON, and Arrow buffers purely in memory (`L10`) with zero network, shell, or filesystem access.

### Untrusted plans and catalog snapshots (`L11`, `L13`)

`loadPlan()`, `parseSource()`, and `catalog()` treat serialized plans and catalog snapshots as untrusted external data:

- Plans are validated against a closed node vocabulary and are never executed on load; derived metadata is recomputed rather than trusted.
- Snapshots have their `catalogVersion` hash recomputed and verified on load.
- Bounded node counts, entry counts, and nesting depths are enforced prior to compilation (`E-IR`, `E-CATALOG-SIZE`).

### Read-only queries & explicit opt-in writes / DDL

`Frame` query chains remain strictly read-only `SELECT` statements; offline compilation (`.sql()`), `toLocal()`, `seal()`, `synthesizeMv()`, `synthesizeBackfill()`, and `planMigration()` never perform writes or execute DDL implicitly (`L10`). Explicit write and DDL paths ([decision 0238](decisions/0238-typed-inserts-exec-refreshable-mv-and-backfill.md), [decision 0239](decisions/0239-schema-as-code-ddl-migrations-and-seeding.md)) are strictly opt-in, L8-quoted/parameterized calls:

- **Typed writes:** `Connection.insert()` validates schemas/domains before streaming batches with zero automatic retry and invalidates matching `conn.cache` table tags; `Frame.insertInto()` compiles an L8-quoted `INSERT INTO ... SELECT` purely offline for explicit execution via `Connection.exec()`.
- **Schema-as-code DDL, migrations, and seeding:** `@chdf/chdf/ddl` (`seedCatalog()`, `executeDdlStatements()`) and CLI `chdf migrate --apply` / `chdf seed` only modify target databases when explicitly invoked, and `planMigration()` / `chdf migrate` block destructive drops (`DROP TABLE`, `DROP COLUMN`, narrowing `MODIFY COLUMN`) by default until `allowDestructive: true` / `--allow-destructive` is explicitly supplied.
- **Build-time sealing:** `chdf seal` (including `chdf seal --target mv` / `mv.sql`) only writes static configuration and DDL files to disk for administrators to review and apply out-of-band.
