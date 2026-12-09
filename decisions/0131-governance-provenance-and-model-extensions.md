# 0131: Governance Provenance in `meta.ledger`/`advise()`/`SealManifest`, Strict CLI Gates, and `rollup()`/`createModel()` Extensions

- **Date:** 2026-12-09
- **Status:** Adopted
- **Issues:** #396
- **Evidence:** `test/qf.test.ts`, `test/macro.test.ts`, `test/futures.test.ts` (pack assumption provenance in `ledger()` and `advise()`, `A-MODEL-ASSUMPTION` and `A-NONCAUSAL`); `test/sealed.test.ts` (`SealManifest` `governance` summary, `verifyManifest` backward-compatibility and L11 deep-freeze validation, `chdf check` advisory code printing, and `--require-causal` / `--no-assumptions` / `--fail-on-advisory` on both `chdf check` and `chdf seal`); `test/model.test.ts` (single-date cross-entity `snapshot` sums in `rollup()` with preserved `currencyColumn` safety, `roles` overlay and `asof` relation support in `createModel()` / `summarize()` / `fromRequest()` on ClickHouse).

## Context

An institutional risk and governance review (#396) identified three provenance and semantic-modeling gaps:

1. **Financial modeling assumptions were invisible to investment committees and auditors:** `LedgerSource` lacked a `"model"` source and `AdvisoryCode` lacked codes for financial modeling approximations (`A-MODEL-ASSUMPTION`) and explicit non-causal display adjustments (`A-NONCAUSAL`). Key pack shortcuts—`qf.volTargetWeights` diagonal zero-correlation volatility proxy, `qf.zSpread` bond-mode flat `zeroRate` G-spread scalar, `futures.panamaAdjust` backward roll shift using future roll gaps, and `macro.vintageAsOf` auto-annotated `knownAt` on an unannotated `macroSeries`—produced no ledger entry or advisory.
2. **`SealManifest` and `chdf check`/`chdf seal` lacked governance metadata and CI gates:** `SealManifest` entries omitted `ledger`, `causal`, `advisories`, and `roles` summaries; `chdf check` printed only `advisories=<count>` without listing advisory codes; and neither `chdf check` nor `chdf seal` (nor programmatic `seal()`) offered `--require-causal`, `--no-assumptions`, or `--fail-on-advisory` gates.
3. **`rollup()` and `createModel()` had institutional reporting gaps:**
   - `rollup()` refused single-date cross-entity `snapshot` sums even when `eventTime` was grouped in `by` or pinned by a filter—contradicting core `roles.ts` (§8.1, decision 0057), which admits `sum()` on a `snapshot` at a single instant while still requiring companion columns (`currencyColumn`, `unitColumn`, `qualifiedBy`).
   - `createModel()` / `TableSemanticDef` / `TableSemanticsOverlay` could not accept table-level `roles` presets (such as `macro.balanceSheetRoles(...)` and `macro.vintageRoles(...)`) or declare point-in-time `asof` relations (`kind: "asof"`) for governed macro/FX lookups in `summarize()` and `fromRequest()`.

## Decisions

1. **Extend `Roles`, `LedgerSource`, and `AdvisoryCode` for structured model assumptions (`spec/contracts.ts`, `spec/spec.md`, `spec/data/errors.json`):**
   - Add `"model"` to `LedgerSource`.
   - Add `"A-MODEL-ASSUMPTION"` and `"A-NONCAUSAL"` to `AdvisoryCode` (and `spec/data/errors.json` / `spec/data/fixes.json`).
   - Add optional `assumptions?: readonly string[]` to `Roles` (validated by `loadPlan` in safe mode and round-tripping through `canonicalize()`, `planHash()`, and `toSource()`/`parseSource()` on `annotate` nodes with zero new IR node kinds).
   - Emit `{ verdict: "assumed", source: "model", what, verb }` into `proof.entries` (`frame.ledger()` and `meta.ledger`) for every claim in `annotate.roles.assumptions` (`src/evidence.ts`).
   - Emit `A-MODEL-ASSUMPTION` in `advise()` for each `"model"` ledger entry, and emit `A-NONCAUSAL` when a `"model"` assumption explicitly marks non-causality (such as `futures.panamaAdjust`) or when an assumed `law.causal()` fails causality verification (`src/bind.ts`). Also flag non-causal model assumptions as violations in `checkCausal()` (`src/causal.ts`) even when `eventTime` is not declared.
   - Emit structured model assumptions from packs (`src/packs/{qf,macro,futures}.ts`):
     - `qf.volTargetWeights` (when `targetVol` is set): `"qf.volTargetWeights: diagonal (zero-correlation) portfolio volatility proxy used for targetVol scaling"`
     - `qf.zSpread` (bond mode with scalar `zeroRate`): `"qf.zSpread(bond): flat zeroRate scalar (G-spread approximation rather than term zero curve)"`
     - `futures.panamaAdjust`: `"futures.panamaAdjust: backward additive roll shift uses future roll gaps (non-causal display series)"`
     - `macro.vintageAsOf` (when auto-annotating `knownAt` on an unannotated `macroSeries`): `"macro.vintageAsOf: auto-annotated knownAt on unannotated macroSeries table"`

2. **Embed `SealedGovernance` in `SealManifest` and add strict governance gates to `seal()`, `chdf check`, and `chdf seal` (`spec/contracts.ts`, `src/seal.ts`, `src/sealed.ts`, `src/cli.ts`):**
   - Add `SealedGovernance` (`{ ledger, causal: { ok, violations, opaque, allowLookahead }, advisories: readonly { code, message }[], roles }`) as an optional `governance?: SealedGovernance` field on `SealedEntryBase`.
   - Populate `governance` in `seal()` for every sealed query without altering `entry.hash` (which remains the SHA-256 of `{ sql, parameters, settings }`).
   - Validate optional `governance` strictly and deeply freeze it in `verifyManifest()` (`src/sealed.ts`, L11-safe, backward-compatible with manifests omitting `governance`, zero compiler/Arrow imports). To preserve Law L14 ("Observed values are advisory only and never enter types, plans, versions, or manifests"), `A-VALUE-OUTSIDE` advisories derived from observed value lists are excluded from `governance.advisories` in `SealManifest` (while declared-dimension `A-VALUE-OUTSIDE` and all other advisories are recorded).
   - Add optional `requireCausal?: boolean`, `noAssumptions?: boolean`, and `failOnAdvisory?: boolean` to `SealOptions` (`seal()`), and corresponding `--require-causal`, `--no-assumptions`, and `--fail-on-advisory` flags to both `chdf check` and `chdf seal`.
   - Print advisory codes in `chdf check` output whenever advisories are present (e.g., `advisories=2 [A-KEY-FILTER, A-MODEL-ASSUMPTION]`).

3. **Align `rollup()` single-date `snapshot` sums with §8.1 and extend `createModel()` with `roles` and `asof` relations (`spec/contracts.ts`, `src/roles.ts`, `src/model.ts`, `src/catalog.ts`, `src/pull.ts`):**
   - Admit `sum()` on a `snapshot` measure when `eventTime` is either a group key or pinned to a single constant value (`src/roles.ts`, `src/model.ts`), allowing `rollup()` to sum balance-sheet stocks across entities at a single reporting date while preserving `E-ROLE` refusals for multi-period `snapshot` sums and ungrouped/unpinned `currencyColumn` / `unitColumn` / `qualifiedBy` companions.
   - Add optional `roles?: ScopedRoles<keyof S & string>` to `TableSemanticDef` and `roles?: Roles` to `TableSemanticsOverlay`, applied via `withRoles()` in `createModel()` and serialized by `toOverlay()` / `semanticOverlay()` / `snapshotOf()`.
   - Extend `RelationDef` (`EquiRelationDef | AsofRelationDef`) and `TableRelation` to support `kind: "asof"` relations (`to`, optional `on`, `time: [left, right]`, optional `direction`, `tolerance`, `allowExact`, `how`, `tieBreak`), validated in `createModel()`, `catalog()`, and `parseOverlay()` and expanded cleanly via `asofJoin()` in `summarize()`, `rollup()`, and `fromRequest()`.

## Consequences

- Auditors and investment committees can inspect every modeling assumption, non-causal display adjustment, causal check result, advisory code, and active role set directly from `frame.ledger()`, `frame.advise()`, `SealManifest.queries[*].governance`, and `chdf check` / `chdf seal` CI gates.
- Existing `SealManifest` consumers remain backward-compatible because `governance` is optional in `verifyManifest()` and excluded from `entry.hash`.
- Institutional balance-sheet and bitemporal macro/FX semantic models compose cleanly with `macro.balanceSheetRoles()`, `macro.vintageRoles()`, single-date cross-entity `rollup()`, and governed `asof` relations without hand-writing `asofJoin()` pipelines.
- Closes #396.
