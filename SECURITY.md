# Security Policy

## Reporting a vulnerability

Report suspected security vulnerabilities privately rather than opening a public issue:

- Use **GitHub Security Advisories** ("Report a vulnerability" in the repository Security tab) when available, or contact the repository owner (`@DevinRB`) directly.
- Never post ClickHouse credentials, access tokens, internal hostnames, connection strings, or sensitive query payloads in public issues, discussions, or pull requests.

When reporting an issue, include the affected entry point or CLI command, minimal reproduction steps, the compiled SQL or wire payload if relevant, and the observed versus expected behavior.

## Security model and deployment guidance

`chdf` compiles typed TypeScript and JavaScript chains into read-only ClickHouse `SELECT` statements. Safe deployment depends on matching the transport mode to the trust boundary of the caller.

### Direct connections (`connect()`)

Direct HTTP connections are designed for trusted server-side runtimes, internal tools, and intentionally public read-only sandboxes (such as the public ClickHouse Playground). Do not embed privileged ClickHouse credentials in browser bundles or expose direct administrative endpoints to untrusted origins.

### Sealed browser deployments (`chdf seal` and `@chdf/chdf/sealed`)

For browser applications on public origins, seal reviewed queries at build time rather than sending compiled SQL from the client:

- **`chdf seal --target handlers`** emits ClickHouse predefined HTTP handler definitions (`handlers.xml`).
- **`chdf seal --target endpoints`** emits route specifications (`endpoints.json`) for an application gateway or proxy.
- **`chdf seal --target views`** emits `SQL SECURITY DEFINER` views (`views.sql`) paired with a restricted reader role.

Clients then import only `@chdf/chdf/sealed` (~`19.8 kB` gzipped), which contains no SQL generator, compiler, or Arrow codec (apps can opt into Arrow via `@chdf/chdf/arrow`), executes only content-addressed SHA-256 query hashes from `manifest.json`, and requires no direct ClickHouse credentials in browser code. When `--public-origin` is enabled, sealing enforces stricter checks on raw SQL and warns on frequency-disclosure queries unless explicitly acknowledged.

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

### Read-only runtime scope

`chdf` never executes DDL or write statements at runtime. `chdf seal` writes static configuration and DDL files to disk for administrators to review and apply out-of-band.
