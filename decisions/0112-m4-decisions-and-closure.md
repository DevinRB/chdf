# 0112: M4 owner rulings (O-4, O-19, O-25), budget hygiene, and Milestone M4 closure

2026-12-05 · accepted (owner ruling) · closes #48

## Context

All Milestone M4 implementation deliverables from `spec/spec.md` §12, §14, §15, and §16 are merged on `main`:

- **PR #344:** Completed the 7-command `chdf` CLI (`info` and `describe` alongside `pull`, `seal`, `check`, `doctor`, `guide`), the per-seal-target Security Suite (`test/security.test.ts`, verified live on ClickHouse `26.8.51.4` and `26.11.6.4`), and the compiler-free Dogfood Sealed Status Page (`dogfood/sealed-status.ts`, `dogfood/sealed-page.ts` — `0 B` compiler bundled, row-for-row parity across all 15 status sections).
- **PR #345:** Added zero-`eval` Safe Mode and `#plan=<base64url>` inspect-before-run URL permalinks to the interactive console (`demo/src/sandbox.ts`, `demo/src/app.ts`) with fixture tests in `test/security.test.ts`, and executed the **M4 Guide Evaluation** (`experiments/M4-guide-eval/`).

Only the three M4 open questions (`O-4`, `O-19`, `O-25`) and the two remaining `[HYP]` package rows (`chdf/advise`, `chdf/console`) needed owner rulings to close `#48` and Milestone M4.

## Decisions

### 1. O-4 — Retain `views` seal target with `SQL SECURITY DEFINER`

- **Empirical proof (`test/security.test.ts`):** Verified live on both ClickHouse `26.8.51.4` (baseline LTS) and `26.11.6.4` (latest) that `CREATE OR REPLACE VIEW db.q_<hash> DEFINER = <definer> SQL SECURITY DEFINER AS SELECT ...` with typed parameters and `UInt8` presence flags executes cleanly under a least-privilege RBAC user configured with `SETTINGS readonly = 1` and `GRANT SELECT ON viewDb.q_<hash>` exclusively (zero grants on underlying source tables). Direct `SELECT` on the base table fails with `Code: 497 ACCESS_DENIED`, and DDL fails with `Code: 497` / `164`.
- **Decision:** Close **O-4** as **YES**. Retain `views` as a first-class seal target alongside `endpoints`, `handlers`, and `direct`, keeping the documented scope-only caveat that readers granted `SELECT` on the view can still run arbitrary SQL over the view's output.

### 2. O-19 — Keep `chdf guide` complete in one pass and enforce a 35 kB bundle ceiling

- **Empirical proof (`experiments/M4-guide-eval/README.md`):**
  - Blind Run 1 (baseline `guide()`, `51,784` chars / `~12,946` tokens): **11/12 (91.7%)** single-pass completion; surfaced a signature contradiction on `round()` (`round({ decimals })` vs `round(decimals)`) and missing destructured option shapes (`asofJoin`, `resample`, `roll`, `cum`, `withRoles`, `dictGet`).
  - After fixing `builtinSig()` and adding a 9-line `## Option Shapes` section in `src/guide.ts` (+375 tokens, +559 B gzip text, `0 B` core overhead), Blind Run 2 achieved **12/12 (100%)** single-pass completion against embedded ClickHouse with zero repo access and zero retries.
  - Complete post-fix footprint across all 305/305 v0.5 contract members: **53,283 chars (~13,321 tokens)**, **18,522 B gzip text**, **26,506 B gzip** for standalone `@chdf/chdf/guide`, and **0 B overhead** in core `@chdf/chdf`.
- **Decision:** Close **O-19** as **YES**. Keep `guide()` complete in one pass inside standalone `@chdf/chdf/guide`, remove `[HYP M4]` from `chdf guide` in `spec/spec.md` §3.2, and add an enforced `guide.gzip.max` ceiling of **35 000 B** (35 kB) in `BUDGETS.md` and `tools/budgets.ts` alongside the ±10% pin on `guide.gzip`.

### 3. O-25 — Sealable module contract, `ParameterOptions` factories, and auto-detected `searchParam`

- **Module export contract (`src/cli.ts`):** `chdf check` and `chdf seal` load a TypeScript/JavaScript query module using the precedence:
  1. `export const queries: Record<string, SealableQuery>`
  2. `export default` plain object (`Record<string, SealableQuery>`)
  3. Top-level named `Frame` or `(cat: Catalog) => Frame` exports (excluding `default` and `parameterOptions`).
  Exported factory functions receive the offline `Catalog` constructed from `--snapshot` (or `{ snapshot }` / `{ catalog }` passed to `seal()`).
- **Options queries (`ParameterOptions`):** Modules may export `export const parameterOptions: ParameterOptions` mapping `[queryAlias][paramName]` to a `SealableQuery` (`AnyFrame | ((cat: Catalog) => AnyFrame)` — widened from `AnyFrame` in `spec/contracts.ts` to match `seal()`'s runtime support). `seal()` compiles each options query under the deterministic alias `${queryAlias}__options__${paramName}` and links its SHA-256 hash on the parent parameter's `options` field.
- **Search parameter identification (`searchParam`):** When sealing an options query whose IR filters via `distinctValues(col, { search: param(...) })` or `valueCounts(col, { search: param(...) })`, `seal()` automatically detects the search parameter name and records `searchParam?: ParamName` on the sealed options entry in `SealManifest`. `searchParam` is client UI metadata (not hashed into the server execution payload hash), and `verifyManifest()` strictly validates that any present `searchParam` names a declared parameter of that entry (L11).

### 4. Budget & entry-point hygiene + Milestone M4 closure

- **Close stale `[HYP]` rows:** Remove the open `chdf/advise` (`[HYP M3]`, already implemented as `frame.advise()` inside core `@chdf/chdf`) and `chdf/console` (`[HYP M4]`, shipped as the zero-`eval` Safe-Mode interactive console in `demo/` following decision 0097's entry-point consolidation) rows from `BUDGETS.md` and `spec/spec.md` §3.2.
- **Pin updated budgets:** Re-pin `guide.gzip` (26.5 kB) and add `guide.gzip.max` (35 000 B ceiling) in `BUDGETS.md`.
- **Close Milestone M4:** Update `Last milestone closed: M4.` in `LAWS.md` (`48/48` laws checked and passing) and close `#48`. Keep `#264` (`E4-cloud`) additive and non-blocking (decision 0075).

## Consequences

- `spec/spec.md` (§3.2, §12.2, §16), `spec/contracts.ts`, `LAWS.md`, `BUDGETS.md`, `tools/budgets.ts`, `src/seal.ts`, `src/sealed.ts`, and `test/security.test.ts` are updated in the same PR.
- No existing sealed query hashes change (`searchParam` is excluded from `sealedQueryHash`, matching `alias`, `planHash`, and `cacheTtlSeconds`).
