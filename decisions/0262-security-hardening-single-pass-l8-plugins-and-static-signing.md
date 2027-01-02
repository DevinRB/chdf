# 0262: Security Hardening — Single-Pass L8 Inlining, Unified Plugin Isolation, Signed Static Datasets, and Multi-Tenant MCP

Date: 2027-01-01
Status: Accepted
Issues: #799, #800, #801

## Context

A comprehensive security and correctness audit across `src/seal.ts`, `src/mv.ts`, `src/lineage.ts`, `src/contracts-odcs.ts`, `src/ddl.ts`, `src/plugins.ts`, `src/connect.ts`, `src/result.ts`, `src/sealed.ts`, and `src/mcp.ts` identified three systemic classes of security and integrity defects:

1. **Sequential L8 placeholder inlining & DDL snapshot injection (#799):**
   - Four independent helpers (`src/seal.ts`, `src/mv.ts`, `src/lineage.ts`, `src/contracts-odcs.ts`) substituted `{name:Type}` placeholders sequentially against an accumulated SQL string. A string parameter containing the literal text of a later placeholder (for example `"{_chdf_p1:String}"`) caused the later loop iteration to splice unescaped SQL inside the already-quoted literal.
   - `src/ddl.ts` interpolated `skipIndex.granularity` and non-alphanumeric `table.engine` strings directly from untrusted `CatalogSnapshot` inputs into generated DDL without validation.
2. **Plugin execution pipeline ordering & `tenantRlsPlugin` / `camelCasePlugin` bypasses (#800):**
   - `exec.terminal` ran `applyFramePlugins` before 10 non-`collect` terminals called `bindExecParams`, allowing `{ params: { _chdf_rls_<col>: "other" } }` to overwrite tenant bindings.
   - `conn.insert(Table | Arrow)`, `conn.observe()`, `conn.exec()`, `runDataChecks()`, and `tableDiff()` bypassed connection plugins.
   - `tenantRlsPlugin` skipped `view` nodes, `raw` expressions, several `PlanNode`/`Node` child expression positions, missing `tbInfo` on insert, and rejected legitimate `externalTable()`/`joinLocal()` scans.
   - `stream()` and non-`collect` terminals omitted `transformQuery`, per-batch `transformResult`, and `afterQuery`; `camelCasePlugin` dropped `readBytes`/`extraBuffers`/renamed roles, broke `Table.nextCursor()` → `Frame.after()`, retained consumed `aliases`, and collided with `tenantRlsPlugin` on insert.
3. **Static bundle dataset authentication & multi-tenant MCP enforcement (#801):**
   - `StaticSealBundle` signed `manifest` alone without binding per-dataset content digests into the signed manifest; `bundleHash` was an unkeyed SHA-256 over `{ manifest, datasets }`, allowing forged datasets to pass signature verification with a recomputed `bundleHash`. External `baseUrl` fetches also lacked digest verification.
   - `createMcpHandler` shared one `ReceiptLedger` across tenants on `chdf://receipts/chain`, `run_sealed_query` dropped `serverParams` on `sealedClient`/`sealedUrl` and `serverOnly` params on `direct` manifests, `requiredFilters` / `maxLimit` / multi-table `redactColumns` were inconsistently enforced, `mergeRequestPolicies` dropped stricter `maxWindow` and global `requiredFilters`, `callTool` could leak receipt-write errors or mis-record `REFUSE`, and L6 `truncated`/`complete` indicators had false positives/negatives.

## Decision

1. **Shared Single-Pass Quote-Aware L8 Slot Inliner & DDL Validation (#799):**
   - Export `inlineSqlSlots(sql, replacements)` and `inlineSqlParams(sql, params)` alongside `bakedLiteralSql` in `src/mv.ts`. The scanner skips ClickHouse single-quoted strings (`'...'` with `\'` and `''`), backtick/double-quoted identifiers, and `--` / `/* ... */` comments, replacing `{name:Type}` tokens in a single left-to-right pass so substituted literals are never rescanned.
   - Route `finalizeSealedSql` (combining `compiled.params` and `compiled.relative` in one pass), `inlineBakedParams`, `checkMvLatencyGuard`, `tableDiff`, and `compileDataChecks`/`runDataChecks` through the shared inliner.
   - Add `formatGranularity()` (`Number.isSafeInteger(g) && g >= 1`) and `SAFE_ENGINE_RE` validation in `src/ddl.ts` across `defineTable`, `renderTableDefDdl`, `renderTableInfoDdl`, and `planMigration`.

2. **Unified Plugin Execution Pipeline & Exhaustive Tenant Isolation (#800):**
   - Unify all connection terminals onto `prepareFrame(frame, execOptions) = applyFramePlugins(bindExecParams(frame, execOptions))`, wiring `applyQueryPlugins` and `applyAfterQueryPlugins` through `execAndRead`, `executeStream`, `executeSchema`, `executeEstimate`, and `executeExplain`, applying `applyResultPlugins` per yielded batch in `executeStream`, and wrapping `executeStream` setup inside the async generator so plugin errors reject iteration cleanly.
   - Add internal `[RENAME_COLUMNS](names)` on `TableImpl` preserving `readBytes`, `extraBuffers`, `validity`, `storage`, `meta`, renamed `TableSemantics` (roles/proof), and original SQL column names so `Table.nextCursor()` emits SQL column keys compatible with `Frame.after()`.
   - Make `tenantRlsPlugin` exhaustively traverse every `PlanNode` and `Node` variant (enforced with TypeScript `never` exhaustiveness helpers), handle `view` and `raw` expressions fail-closed, exempt verified `externalTable()`/`joinLocal()` scans via `getExternalTableNode()`, enforce `transformInsert` fail-closed on missing `tbInfo`/`aliases` and auto-append the tenant column to `opts.columns`, order non-RLS `transformInsert` plugins before RLS plugins, route `sendTable`/`sendArrowBytes` through `sendRows` when `transformInsert` plugins are active, enforce frame plugins in `observe()`, `tableDiff()`, and `runDataChecks()`, and refuse raw `conn.exec()` when a strict `tenantRlsPlugin` (`!allowRawQuery`) is active.

3. **Authenticated `StaticSealBundle` Entries & Multi-Tenant MCP Hardening (#801):**
   - Add optional `readonly contentHash?: string` to `SealedStaticEntry` in `spec/contracts.ts` (backward-compatible with existing `sealVersion: "1.0" | "1.1"` manifests).
   - `seal(..., { target: "static" })` computes `sha256Hex("chdf-static-dataset-v1\n" + canonicalStaticJson(dataset))` (or raw Arrow bytes / canonical JSON array for standalone file artifacts) and writes `contentHash` into each `SealedStaticEntry` before `verifyManifest()` and `signManifest()`.
   - `createStaticSealedClient` verifies every embedded dataset and every `baseUrl`-fetched artifact against `entry.contentHash`, rejects unexpected extra keys in `datasets`, and fails closed with `E-MANIFEST` if `verifyKey`/`publicKey` is configured while any served entry lacks `contentHash`.
   - Fix `createStaticSealedClient` (`execOptions.params`, `cache: "refresh"`, `budget.maxResultRows`, scientific-notation `Decimal` & nested `Array`/`Map`/`Tuple` coercion), disable default caching in `createSealedClient` when dynamic `auth.token`/`auth.headers` callbacks lack an explicit `cache.identity`, and fix bracket-depth parsing in `parseWireArray`.
   - Isolate `ReceiptLedger` instances per tenant in `createMcpHandler` (and guard `chdf://receipts/chain` against cross-tenant reads), enforce `serverParams` and fail closed on unenforceable `serverOnly` params in `run_sealed_query`, enforce `requiredFilters`, `maxLimit`, and multi-table `redactColumns` across all MCP tools, make `mergeRequestPolicies` monotonically narrowing (`maxWindow` via `fixedDuration`, global `"*"` wildcard `requiredFilters` honored in `src/model.ts`), isolate `recordToolReceipt` errors in `callTool`, use `+1` probe rows + `Table.meta.complete` for exact L6 `truncated`/`complete`, handle malformed `decodeURIComponent` URIs cleanly, and isolate line errors in `serveMcpStdio`.

## Consequences

- L8 parameter inlining is immune to second-order placeholder injection across every compiler consumer.
- Tenant isolation plugins cannot be bypassed via terminal parameter overrides, non-`collect` terminals, `Table`/`Arrow` inserts, `observe`, `exec`, `tableDiff`, `runDataChecks`, `view`, `raw` expressions, or nested subquery positions.
- Signed `StaticSealBundle` payloads cryptographically authenticate both manifest metadata and dataset rows/bytes, including external `baseUrl` fetches.
- Existing unsigned v1.0/v1.1 static bundles without `contentHash` remain readable when no signature verifier is supplied, while signed verification fails closed.
- No budget ceilings change (`core.gzip.max`, `guide.gzip.max`, `packs.qf.single.gzip.max` unchanged).
