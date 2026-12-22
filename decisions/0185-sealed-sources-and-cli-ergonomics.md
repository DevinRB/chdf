# 0185. Sealed client terminals, unified duration timeouts, source symmetry, and CLI ergonomics

**Status:** Accepted  
**Date:** 2026-12-22  
**Related:** #579, decisions 0083, 0120, 0134, 0135, 0147, 0170, 0174, 0176, 0180

## Context

Audit of `v0.4.0-beta.0` (Wave 3, #579) identified ergonomics and consistency gaps across three user-facing surfaces:

1. **`@chdf/chdf/sealed` & `@chdf/chdf/seal`:**
   - `Frame` and `LocalFrame` expose `.one()`, `.maybeOne()`, and `.scalar()` terminals, whereas `SealedClient<M>` only exposed `.run()` and `.stream()`, forcing sealed callers to unpack single-row and scalar queries manually.
   - Timeout options were inconsistent across entry points: `ConnectOptions` accepted `FixedDurationInput` (`idleTimeout`, `headerTimeout`, `timeout`), `EndpointTransportOptions` and `SealedClientOptions` mixed `idleTimeoutMs: number` with `headerTimeout`/`timeout: FixedDurationInput`, and `SealedHandlerOptions` used raw millisecond numbers (`timeoutMs`, `headerTimeoutMs`, `idleTimeoutMs`).
   - `SealOutput` exposed `serverArtifact` only as a serialized string, forcing programmatic callers of `seal(..., { target: "endpoints" })` to `JSON.parse(sealed.serverArtifact)` before passing specs to `createSealedHandler()` or `signManifest()`.
   - Example gateway clients (`examples/nextjs-sealed-gateway/client.ts`, `examples/grafana-and-dbt/grafana-proxy.ts`) still carried defensive `...(x !== undefined ? { x } : {})` spreads even though `BindValue` and `sealedTypesOf()` allow `undefined` for optional parameters (including under `exactOptionalPropertyTypes: true`).
2. **`@chdf/chdf/sources` & `LocalConnection`:**
   - `s3()`, `r2()`, and `icebergS3()` supported both pure 1-arg offline `Frame` building (L10) and 2-arg connected `Promise<Frame>` opening, whereas `file()`, `url()`, `sqlite()`, `postgres()`, `mysql()`, `iceberg()`, and `deltaLake()` only accepted a live connection, and `s3Tables()` / `catalogTable()` only accepted offline options.
   - `s3()` required `{ url: "..." }` even for simple HTTPS object paths, unlike `file(path)` and `url(targetUrl)`.
   - `LocalConnection` (`connectLocal()`) lacked direct `.file()`, `.s3()`, and `.sqlite()` helpers, requiring users to import and pass `conn` into `@chdf/chdf/sources` on every call.
3. **`chdf` CLI:**
   - Users inside a scaffolded project (`chdf init`, which writes `./catalog.json`) still had to pass `--snapshot ./catalog.json` on every `info`, `describe`, `check`, `seal`, `head`, `run`, or `explain` invocation, and `CHDF_SNAPSHOT` / `CHDF_DATABASE` environment variables were ignored (`explain` also omitted `"snapshot"` from its flag allow-list).
   - `chdf init` defaulted `--type-name` to `"Chdf"` while `chdf pull --types` defaulted to `"Catalog"` (which also collides with `@chdf/chdf`'s `Catalog` interface).
   - `chdf run --json` silently truncated results at 20 rows unless `--limit` was passed, unlike `--csv` and `--ndjson`.
   - Common short flags (`-u`, `-f`, `-n`, `-o`, `-p`, `-j`) were missing.

## Decision

1. **`SealedClient<M>` single-row and scalar terminals:** Add `.one(aliasOrHash, params?, options?)`, `.maybeOne(aliasOrHash, params?, options?)`, and `.scalar(aliasOrHash, params?, options?)` to `SealedClient<M>` (`spec/contracts.ts`, `src/sealed.ts`), preserving static parameter, row (`RowJs<M[K]["row"]>`), and column (`options.column?: C`) inference from `M`. Runtime checks match `Frame` and `LocalFrame` semantics (`E-LAW` on 0 or >1 rows in `one()` / `scalar({ strict: true })`, `E-LAW` on >1 rows in `maybeOne()`, early manifest column validation in `scalar()`).
2. **Unified `FixedDurationInput` timeouts:** Accept `idleTimeout?: FixedDurationInput`, `headerTimeout?: FixedDurationInput`, and `timeout?: FixedDurationInput` uniformly across `EndpointTransportOptions`, `SealedClientOptions`, and `SealedHandlerOptions` (parsed via the zero-compiler `parseOptionalTimeoutMs()` helper in `src/http-wire.ts`, keeping `chdf/sealed` compiler-free, Arrow-free, and Node-free). Retain `idleTimeoutMs`, `headerTimeoutMs`, and `timeoutMs` as `@deprecated` aliases for backward compatibility, rejecting conflicting pairs (e.g. setting both `timeout` and `timeoutMs`) with `E-TYPE`.
3. **`SealOutput.endpoints` and `exactOptionalPropertyTypes` verification:** Expose frozen parsed `readonly endpoints?: readonly EndpointSpec[]` on `SealTargetOutput` and top-level `SealOutput` whenever `"endpoints"` is compiled (single-target or multi-target). Keep `sealedTypesOf()` emitting `| undefined` on optional parameter properties (verified with `exactOptionalPropertyTypes: true` on both TypeScript 5.0 and 7.0) and remove defensive optional-parameter spreads in `examples/`.
4. **Symmetric source builders, `s3(url)` shorthand, and `LocalConnection` helpers:**
   - Support both pure offline `Frame` (L10) and connected `Promise<Frame>` overloads symmetrically across `file`, `url`, `sqlite`, `postgres`, `mysql`, `iceberg`, `deltaLake`, `s3Tables`, and `catalogTable` (`src/sources.ts`, `tools/build.ts`).
   - Add `s3("https://...", options?)` and `s3(conn, "https://...", options?)` (and `s3Expr("https://...", options?)`) string URL shorthands alongside `{ url }` options.
   - Expose `.file(path, options?)`, `.s3(urlOrOptions, options?)`, and `.sqlite(path, table, options?)` on `LocalConnection` (`src/chdb.ts`, preserved through `.annotate()` and `.observe()`), delegating cleanly to `src/sources.ts`.
5. **CLI ergonomics (`src/cli.ts`):**
   - Auto-discover `./catalog.json` when present in `cwd` (without overriding explicit `--url`/`--local`/`--file` targets) and respect `CHDF_SNAPSHOT` and `CHDF_DATABASE` across `info`, `describe`, `check`, `seal`, `head`, `run`, and `explain` (plus `CHDF_DATABASE` on `pull` and `audit`, and add missing `"snapshot"` to `ALLOWED_FLAGS.explain`).
   - Unify default `--type-name` on `chdf pull` to `"Chdf"` (matching `chdf init`) and validate `--type-name` as a legal TypeScript identifier.
   - Exempt `chdf run --json` from the default 20-row preview cap (matching `--csv` and `--ndjson`) while honoring explicit `--limit` / `-n`.
   - Support short flags `-u` (`--url`), `-f` (`--file`), `-n` (`--limit`), `-o` (`--out`), `-p` (`--param`), and `-j` (`--json`, including JSON error envelopes), while continuing to reject unknown short flags with `E-TYPE`.
