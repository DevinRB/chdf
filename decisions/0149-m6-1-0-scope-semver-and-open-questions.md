# 0149: Owner Ruling — Milestone M6 (1.0) Scope, SemVer Policy, and Overdue Open Questions (O-6, O-14, O-18, O-23)

- **Date:** 2026-12-13
- **Status:** Adopted (owner ruling)
- **Issues:** Closes #462; Refs #460
- **Evidence:** `LAWS.md`, `spec/spec.md` (§2, §7, §10, §12.2, §12.4, §15, §16), `docs/semver.md`, `tools/laws.ts`, `tools/laws-checked.txt`, `spec/data/rules.json`, `dogfood/catalog.json`, `dogfood/catalog.d.ts`, `test/laws.test.ts`, `test/guide.test.ts`, `test/m6.test.ts`, `npm run gates`, `node tools/build.ts --verify`

## Context

Ahead of `1.0.0` (Wave I, `#460`), three specification gaps blocked release planning:

1. **No M6 (1.0) milestone definition (`#462`):** `spec/spec.md` §15 and `LAWS.md` stopped at Milestone M5 (`Last milestone closed: M5.`, closed in decision 0114), leaving `1.0.0` exit criteria uncodified in `LAWS.md` and `tools/laws.ts`.
2. **No published SemVer or deprecation policy (`#462`):** `CHANGELOG.md` referenced SemVer 2.0.0 without specifying which of the 17 `package.json` subpath exports are stable at `1.0.0` vs. experimental, whether compiled SQL text, `planHash`, and `compilerVersion`-pinned sealed hashes are SemVer-covered, or what support and deprecation windows apply.
3. **Overdue §16 open questions (`O-6`, `O-14`, `O-18`, `O-23`):** Four `spec/spec.md` §16 questions still carried `"Decide at: M1"` or `"After M1"` tags even though M1–M5 have closed and implementation behavior is settled in code and prior ADRs.

On `#462`, the repository owner ruled:
> Define M6 for 1.0 — core + `sealed`/`seal`/`arrow`/`guide`/`cli` stable; packs + `chdb`/`sources`/`ts-plugin` marked experimental (0.x-style). Semver covers public contracts, CLI, and error codes, not exact SQL text or `compilerVersion`-pinned sealed hashes.

## Decisions

### 1. Define Milestone M6 (1.0) in `spec/spec.md` §15, `LAWS.md`, and `tools/laws.ts` (keep M5 as last closed)

- Keep `**Last milestone closed: M5.**` in `LAWS.md` (M6 will close only via a dedicated closure ADR once every M6 readiness law passes and `1.0.0` is ready to tag).
- Extend `MILESTONES` in `tools/laws.ts` (and `LAWS.md` roadmap order, plus `dogfood/tables.ts` `due` enum via `node tools/pull.ts`) to include `M6`.
- Add five concrete `Due M6` laws (`L16`–`L20`) to both `spec/spec.md` §2 and `LAWS.md`:
  - **`L16` (`laws/L16-wire-versions`, fixture, M6):** `CatalogSnapshot.snapshotVersion` (`"1.0"`), `Plan.irVersion` (`"1.0.0"`), `SealManifest.sealVersion` (`"1.0"`), and `EndpointSpec.schemaVersion` (`"1.0"`) are frozen with verified backward-compatible migration from `0.5`. *(Remains pending until the `snapshotVersion` / `irVersion` 1.0 freeze lands.)*
  - **`L17` (`laws/L17-semver-policy`, fixture, M6):** `docs/semver.md` is published and linked from `README.md`, `CHANGELOG.md`, and `spec/spec.md`, classifying every `package.json` export as stable or experimental alongside excluded compiler outputs, support windows, and deprecation rules. *(Passing and pinned in `tools/laws-checked.txt` by `test/m6.test.ts`.)*
  - **`L18` (`laws/L18-security-policy`, fixture, M6):** `SECURITY.md` defines active version support, private vulnerability reporting, response SLAs, and documented `L8`/`L11` security boundaries. *(Passing and pinned in `tools/laws-checked.txt` by `test/m6.test.ts`.)*
  - **`L19` (`laws/L19-docs-site`, fixture, M6):** The VitePress documentation site builds with generated API reference and stable per-error-code URLs covering every code in `spec/data/errors.json`. *(Remains pending until the VitePress site PR lands.)*
  - **`L20` (`laws/L20-release-gates`, fixture, M6):** CI workflows enforce offline Playground E2E, VS Code `.vsix` packaging, cross-OS packed-tarball smoke checks across all 17 subpath exports and CLI, and release-tag conformance verification. *(Passing and pinned in `tools/laws-checked.txt` by `test/m6.test.ts`.)*
- Add the **M6 — 1.0 release readiness** roadmap section to `spec/spec.md` §15 consolidating those exit gates, DX onboarding deliverables (`README.md` quickstart, `chdf init`, `examples/`, `docs/ide.md`), and resolution of overdue §16 open questions.

### 2. Publish SemVer & Deprecation Policy (`docs/semver.md`)

Created [`docs/semver.md`](../docs/semver.md) and linked it from `README.md`, `CHANGELOG.md`, and `spec/spec.md` §12.4:

- **Stable at `1.0.0`:** `@chdf/chdf` (core + folded tree-shakeable helpers), `@chdf/chdf/sealed`, `@chdf/chdf/seal`, `@chdf/chdf/arrow`, `@chdf/chdf/guide`, `@chdf/chdf/guide/packs`, `@chdf/chdf/io`, `chdf` CLI (subcommands, flags, exit codes, `--json` shapes, `chdf pull --types` `.d.ts` structure), public `spec/contracts.ts` types, `ErrorCode`/`AdvisoryCode` values (`spec/data/errors.json`), and frozen wire/manifest contracts (`spec/spec.md` §12.4).
- **Experimental (`0.x`-style) at `1.0.0`:** all 7 domain packs (`@chdf/chdf/packs/{qf,macro,futures,otel,analytics,genai,ops}`), `@chdf/chdf/chdb`, `@chdf/chdf/sources`, and `@chdf/chdf/ts-plugin` (plus `editors/vscode/`). Minor `1.x` releases may evolve experimental surfaces with release-note callouts.
- **Excluded from SemVer breaking-change guarantees:** exact formatted SQL text (`sql`, `wireSql`), internal `_chdf_*` aliases, `planHash` across compiler/IR upgrades, `compilerVersion`-pinned sealed query hashes (`hash` / `q_<hash>`), and human-readable diagnostic prose. Documents the additive zero-downtime re-sealing, `migrateManifest()`, and `chdf seal --prune` upgrade workflow.
- **Support windows:** Node.js `>= 22.18`, TypeScript `>= 5.0` (`ts-floor`) through current TypeScript 7 native (`tsgo`), ClickHouse `26.8 LTS` through latest (default analyzer, decision 0075), and evergreen browsers.
- **Deprecation policy:** `@deprecated` JSDoc + replacement notice (plus runtime/advisory notice where observable); kept for at least one minor release pre-1.0 / on experimental subpaths, or one major release post-1.0 for stable APIs.

### 3. Resolve overdue §16 open questions (`O-6`, `O-14`, `O-18`, `O-23`)

Moved all four questions from the §16 open table into `**Decided**` (consistent with implemented code and prior ADRs, leaving zero `"Decide at M1"` items in §16):

- **`O-6` (Checked 64-bit integer arithmetic):** Keep ClickHouse native wrapping 64-bit integer arithmetic (`+`, `-`, `*`, `sum`) paired with static compiler advisory `A-INT-WRAP` (`src/bind.ts`). Callers needing overflow-free promotion use `.widen()`, `exact.*` (`Int256` exact integer statistics for ≤64-bit inputs, decision 0043), or exact checked `Decimal` arithmetic (`S13`, decision 0045).
- **`O-14` (Decimal division rounding modes beyond half-away and truncation):** Drop remainder-aware decimal division rounding modes beyond `"half_away_from_zero"` and `"truncate"` (`DecimalRounding` in `spec/contracts.ts`, S13, decision 0045) for 1.0. Callers requiring half-to-even (banker's) rounding on `Decimal` values use `.round(decimals)` (`roundBankers()`, decision 0107).
- **`O-18` (Machine-checked proofs):** Defer formal theorem-prover integration (`proof` evidence) as non-blocking post-1.0 research. Canonical serialization, wire parameter encoding (`L8/wire`), and S13 decimal arithmetic remain verified by property-based fuzzing, the pure-`BigInt` reference oracle (`test/reference.ts`), and the 22-cell multi-server conformance suite (`tools/conformance.ts`), keeping `"proof"` reserved as the highest evidence rank in `LAWS.md`.
- **`O-23` (Optional-parameter presence flags on `endpoints`):** Finalize single-route optional-parameter presence flags (`_chdf_set_*`) for self-managed `endpoints` (`seal({ target: "endpoints" })`, `bindSealedParams()`, and `createSealedHandler()` in `src/seal.ts` / `src/sealed.ts`, backed by Cloud HTTP interface validation in E12 / decision 0032), while `views` and `handlers` continue rejecting guarded disjunctions until verified there (decision 0032). Live verification of a hosted ClickHouse Cloud managed Query Endpoint URL remains tracked as an additive Cloud follow-up in `#264` (`E4-cloud`) per decision 0075 rather than an open §16 blocker.

## Consequences

- `npm run laws` continues passing at `Last milestone closed: M5.` (`51/53` rows checked and pinned in `tools/laws-checked.txt`: all 48 M0–M5 rows plus M6 rows `L17`, `L18`, `L20`).
- `node tools/laws.ts --at M6` cleanly surfaces the exact two remaining 1.0 readiness blockers (`L16` wire/IR `"1.0"` freeze and `L19` live VitePress docs site).
- `spec/data/rules.json`, `dogfood/catalog.json`, and `dogfood/catalog.d.ts` are updated cleanly (`node tools/data.ts --write` and `node tools/pull.ts`) with zero changes to public runtime bundles.
- Closes #462; advances #460.
