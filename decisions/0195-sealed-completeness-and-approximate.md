# Decision 0195: Honest Sealed Completeness and `sealVersion: "1.1"` Approximate Columns

- **Date:** 2026-12-23
- **Status:** Accepted
- **Related:** Issue #595, Decisions 0135, 0142, 0149
- **Authority:** `LAWS.md` (L6, L8, L10, L11, L16), `spec/contracts.ts`, `spec/spec.md` (§12.2, §12.4)

## Context

Issue #595 reproduced two Law L6 defects in the compiler-free sealed client (`chdf/sealed`):

1. **Silent truncation reported as `complete: true`:** `createSealedClient().run()` and `stream()` hardcoded `complete: true` even when the ClickHouse login enforced `max_result_rows` with `result_overflow_mode = 'break'` (or similar non-throwing overflow modes). Under a strict `readonly = 1` profile, sending `result_overflow_mode = 'throw'` per request fails with ClickHouse `Code: 164 (READONLY)` (decision 0135), and a sealed client cannot inspect `system.settings` (especially behind `endpoints`/`handlers`).
2. **Lost `meta.approximate` metadata:** Both `run()` and `stream()` hardcoded `approximate: Object.freeze([])`, dropping approximate-reduction provenance (e.g. `median({ approx: true })`, `nunique({ approx: true })`) that `connect()` computes from the plan IR. Because `SealManifest` entry keys are closed sets (`src/sealed.ts`), adding a field to a `"1.0"` entry breaks already-deployed `"1.0"` clients with `E-IR: Unexpected key "approximate"`.

In addition, the recommended `CREATE SETTINGS PROFILE` SQL emitted by `seal()` for `views` and `direct` set `read_overflow_mode = 'throw'` but omitted `result_overflow_mode = 'throw'` (and `timeout_overflow_mode = 'throw'` on `views`).

## Decision

1. **Shared pure `approximateColumns(root, cols)` helper (`src/evidence.ts`):**
   - Extract `approximateColumns` (and `exprIsApprox`) from `src/connect.ts` into `src/evidence.ts` and reuse it from both `src/connect.ts` and `src/seal.ts` (`compileOne`).
   - `src/evidence.ts` is never imported by `src/sealed.ts`, preserving `chdf/sealed` compiler-free isolation.

2. **Honest sealed completeness (`L6`, `spec/contracts.ts`, `src/sealed.ts`):**
   - Add `| { readonly reason: "unverified" }` to `ResultMeta["incomplete"]` in `spec/contracts.ts`.
   - Add `readonly assumeThrowOverflow?: boolean` to `SealedClientOptions` (validated as a boolean if supplied, failing with `E-TYPE` otherwise).
   - In `execSealed` (`run`, `one`, `maybeOne`, `scalar`) and `stream`, emit:
     - `complete: assumeThrowOverflow ? true : "unknown"`
     - `incomplete: { reason: "unverified" }` whenever `assumeThrowOverflow` is omitted or `false` (omitted when `true`)
     - `approximate: entry.approximate ?? Object.freeze([])`

3. **Manifest version step `"1.1"` (`spec/contracts.ts`, `src/seal.ts`, `src/sealed.ts`, `spec/data/errors.json`):**
   - Add optional `readonly approximate?: readonly string[]` to `SealedEntryBase`.
   - Widen `SealManifest` to `sealVersion: "1.0" | "1.1"`, keeping `LegacySealManifest` `"0.5"` migrating to `"1.0"` with `migratedFrom: "0.5"`.
   - `seal()` attaches `approximate` on entries where `approximate.length > 0` (omitting it when empty) and emits `sealVersion: "1.1"` **only** when at least one entry carries `approximate`. Queries without approximate reductions continue emitting `sealVersion: "1.0"` for full backward compatibility with deployed v1.0 clients.
   - `verifyManifest()`, `migrateManifest()`, and `canonicalManifestPayload()` accept `"1.1"`, `"1.0"`, and legacy `"0.5"`. `"1.1"` stays `"1.1"` and must not carry `migratedFrom` (`E-MANIFEST` otherwise).
   - Entry key `"approximate"` is allowed **only** on `"1.1"` manifests (rejected with `E-IR` on `"0.5"` and `"1.0"`). When present, it must be an array of unique non-empty single-line strings, each present in `entry.columns` (when `columns.length > 0`), and is deeply frozen.
   - Update `E-MANIFEST` fix text in `spec/data/errors.json` and `spec/spec.md` to reference `"1.1"`, `"1.0"`, and legacy `"0.5"`.

4. **Recommended settings profiles (`src/seal.ts`):**
   - Include `result_overflow_mode = 'throw'` on both `views` and `direct` recommended `CREATE SETTINGS PROFILE` statements, and `timeout_overflow_mode = 'throw'` on `views`.

## Consequences

- Callers relying on `meta.complete === true` from `createSealedClient()` must now opt in with `{ assumeThrowOverflow: true }` after ensuring their ClickHouse profile enforces throwing overflow modes (documented in `CHANGELOG.md`).
- Deployed v1.0 clients continue accepting all exact manifests emitted by `seal()` (`sealVersion: "1.0"`). Operators using approximate reductions in sealed queries upgrade clients before deploying `"1.1"` manifests.
- `SealedEntry.approximate` flows through canonical manifest signing (HMAC-SHA256 and Ed25519) so tampering with approximate-column metadata invalidates detached signatures.
