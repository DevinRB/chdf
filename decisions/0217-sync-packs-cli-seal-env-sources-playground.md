# Decision 0217: Sync Domain Packs, Sealing/CLI Ergonomics, `connectFromEnv`, `LocalConnection` Sources, and Playground SPA with Core

- **Date:** 2026-12-24
- **Status:** Accepted
- **Related:** Issue #626, decision 0083, decision 0097, decision 0120, decision 0170, decision 0186, decision 0190, decision 0212, decision 0214
- **Authority:** `spec/contracts.ts`, `spec/spec.md` (§5.6, §12.2), `LAWS.md` (L1, L7, L8, L10, S1)

## Context

Issue #626 identified four clusters of ergonomics and surface drift across domain packs, sealing/CLI tooling, environment/local connection helpers, and the interactive Playground SPA:

1. **Domain packs (`src/packs/ts.ts`, `src/packs/genai.ts`):**
   - `ts.ohlcv({ on: "ts", every: "1m", price: "price" })` left `orderBy` unset when omitted, delegating to `first()` / `last()` which required an `eventTime` role and threw `E-ORDER` even though the caller already passed `on: "ts"`.
   - `genai.latencyMetrics()` and `genai.evalSummary()` hardcoded `by = ["model"]` without accepting an optional `model` column-name option (unlike `genai.tokenUsage()` and `genai.costAttribution()`).
2. **Sealing & CLI (`src/seal.ts`, `src/pull.ts`, `src/cli.ts`):**
   - `sealedTypesOf()` emitted internal `${alias}__options__${param}` option-query aliases as top-level keys of `SealedQueries`, polluting autocomplete on `client.run(...)` even though option queries are already exposed via nested `options: { [param]: { params, row } }`.
   - `chdf seal` lacked `--allow-unsafe-static-keys` for explicit opt-in to static S3/R2 keys (`seal({ allowUnsafeStaticKeys: true })`).
   - `chdf seal --target endpoints,views --prune <deployed.json>` only inspected `[output.manifest]` (the primary target), falsely flagging hashes from secondary targets in `output.outputs` as dead.
   - `chdf pull` overwrote repeated `--db`, `--table`, and `--exclude` CLI flags (last-one-wins) instead of merging them; `chdf pull --file` silently ignored `--profile`, `--profile-rows`, `--no-stats`, and `--overlay`; and `parseOverlay()` did not accept raw `TableSemanticsOverlay[]` arrays returned directly by `semanticOverlay()`.
3. **`connectFromEnv()` & `LocalConnection` (`src/connect.ts`, `src/chdb.ts`, `tools/build.ts`):**
   - `connectFromEnv()` ignored `CHDF_SNAPSHOT` and passed comma-separated `CHDF_DATABASE=db1,db2` as a single invalid database name rather than matching CLI multi-database splitting.
   - `Frame.show()` defaulted to 10 rows (inheriting `head()`), diverging from `LocalFrame.show()`, `formatTablePreview`, and CLI `head` (all 20 rows).
   - `LocalConnection` (`@chdf/chdf/chdb`) exposed `.file()`, `.s3()`, and `.sqlite()`, omitting `.r2()`, `.url()`, `.postgres()`, `.mysql()`, `.iceberg()`, `.icebergS3()`, and `.deltaLake()`.
4. **Playground SPA (`demo/src/sandbox.ts`, `demo/src/editor.ts`, `demo/build.ts`):**
   - `demo/src/sandbox.ts` carried a stale ~440-line browser fork of `seal()` hardcoded to `sealVersion: "1.0"` lacking `approximate`, multi-target `targets`, `endpointsSignature`, and `allowUnsafeStaticKeys` even though `src/seal.ts` itself is already browser-safe with zero `node:*` imports.
   - Sandbox bindings, DevTools REPL, Monaco `SANDBOX_ENV_DTS`, and `CHDF_SANDBOX_GLOBALS` omitted recently added core, IO, and source exports (`agoDate`, `all`, `any`, `concat`, `concatWs`, `safeValidateRequest`, `windowFunnel`, `toSerializableRows`, `toMarkdown`, `file`, `url`, `sqlite`, `postgres`, `mysql`, `iceberg`, `deltaLake`, and `*Expr` helpers).
   - Offline terminal preview did not specialize `one`, `maybeOne`, `count`, or `exists`, and previewed `show()` with 10 rows instead of 20.

## Decision

1. **Domain packs:**
   - In `ts.ohlcv()`, when `orderBy` is omitted and `on` is specified, default `orderBy` to `[on, tieBreakSeq]` when a distinct `tieBreakSeq` role is declared on the frame, and otherwise to `on`. Explicit `orderBy` and omitted-`on` (`eventTime` role) behavior are preserved; S1/L7 uniqueness checking on `first()` / `last()` remains fully enforced (non-unique timestamps still require a tie-breaker or `uniqueOrder` role).
   - Add optional `model?: Model` (with default type parameter `Model extends string = "model"` placed last for backward compatibility) to `genai.latencyMetrics()` and `genai.evalSummary()`, defaulting `by` to `[opts.model ?? "model"]` when `by` is omitted while preserving explicit `by` (including `by: []`).
2. **Sealing & CLI:**
   - In `sealedTypesOf()`, exclude internal `${entry.alias}__options__${param.name}` aliases referenced by `param.options` from top-level `SealedQueries` while keeping all entries indexed for nested `options: { [param]: { params, row } }` generation (and preserving any user query alias that happens to share an option query's hash).
   - Add `--allow-unsafe-static-keys` to `chdf seal` forwarding `allowUnsafeStaticKeys: true`, merge repeated `--target` values, and collect manifests across all targets in `output.outputs` for `--prune`.
   - Merge repeated `--db`/`--databases`, `--table`, and `--exclude` CLI flags in `src/cli.ts`.
   - In `chdf pull --file`, reject inapplicable flags (`--profile`, `--profile-rows`, `--no-stats`, `--exclude`, multiple `--db`/`--table`) with actionable `E-TYPE` errors, and apply `--overlay` via `snapshotOf()`.
   - Update `parseOverlay()` in `src/pull.ts` to accept both `core-chdf-overlay/v1` / plain overlay objects and raw `TableSemanticsOverlay[]` arrays from `semanticOverlay()`.
3. **`connectFromEnv()`, `Frame.show()`, & `LocalConnection`:**
   - In `connectFromEnv()`, honor `CHDF_SNAPSHOT` asynchronously via runtime-neutral file reading (`Deno.readTextFile`, `Bun.file().text()`, or `process.getBuiltinModule("node:fs/promises")` — zero `node:*` imports in `dist/index.js`, throwing `E-CAPABILITY` where unavailable), and split comma-separated `CHDF_DATABASE` (1 entry -> `database`, >1 entries -> validated `databases`). Explicit `options.snapshot` / `options.database` / `options.databases` always override env vars.
   - Align `Frame.show()` default row limit to `20` (matching `LocalFrame.show()`, `formatTablePreview`, and CLI), keeping `Frame.head()` at `10`.
   - Expose `.r2()`, `.url()`, `.postgres()`, `.mysql()`, `.iceberg()`, `.icebergS3()`, and `.deltaLake()` on `LocalConnection` in `src/chdb.ts` and sync `dist/chdb.d.ts` + verification in `tools/build.ts`.
4. **Playground SPA:**
   - Delete the forked `seal()` in `demo/src/sandbox.ts` and re-export `seal` directly from `src/seal.ts`.
   - Sync `buildSandboxBindings`, `createDevToolsRepl`, `SANDBOX_ENV_DTS`, and `CHDF_SANDBOX_GLOBALS` with core, IO, and source exports, and include `sources.d.ts` in `demo/build.ts`'s `REQUIRED_DIST_DTS`.
   - Add offline SQL preview capture for `one`/`maybeOne` (`LIMIT 2`), `count` (`agg({ n: count() })`), `exists` (`SELECT 1 AS \`_chdf_exists\` FROM (...) AS \`_chdf_e\` LIMIT 1`), and `show` (default 20 -> `LIMIT 21`), and forward merged `ExecOptions` for those four terminals in `executeLiveCode`.

## Evidence

Verified by unit and integration tests across `test/packs-ts.test.ts`, `test/genai.test.ts`, `test/sealed.test.ts`, `test/cli.test.ts`, `test/transport.test.ts`, `test/chdb-sources.test.ts`, `test/demo.test.ts`, `test/builders.test.ts`, `test/dogfood.test.ts`, `test/reference.test.ts`, live ClickHouse 26.8 & 26.12 execution for `ts.ohlcv` and `genai.latencyMetrics`/`evalSummary`, `node tools/build.ts --verify`, `npm run check:demo`, and gates (`spec lock`, `size`, `type cost`, `xref`, `contracts (current)`, `contracts (floor)`, `rejections`, `typecheck`).

## Consequences

- `ts.ohlcv()` and `genai` pack functions behave consistently without redundant role or grouping boilerplate while preserving S1/L7 ordering guarantees.
- `sealedTypesOf()` autocomplete surfaces only callable top-level query aliases while retaining full `client.options(alias, param)` type safety.
- `chdf seal`, `chdf pull`, `connectFromEnv()`, `LocalConnection`, and the Playground SPA stay aligned with core capabilities without duplicating `seal()` logic or introducing any `node:*` imports into core bundles.
- No new error/advisory codes (still 48) and no raised `BUDGETS.md` ceilings.
