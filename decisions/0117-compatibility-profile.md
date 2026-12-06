# 0117: Add `compatibility=25.5` cell to the conformance matrix (#129)

2026-12-06 · accepted · closes #129

## Context

ClickHouse Cloud and upgraded self-managed deployments frequently pin the `compatibility` server setting to an older minor release (such as `'25.5'`) to preserve legacy defaults across upgrades. Previously, `dogfood/engine.ts` wrote `settingValue("25.5")` as a bare numeric literal (`SET compatibility = 25.5`), which ClickHouse rejected with error 170 (`BAD_GET`), preventing `compatibility=25.5` from running as a conformance matrix cell in `tools/conformance.ts` and `.github/workflows/nightly.yml`.

## Decisions

1. **Quote dotted/non-integer setting values in `dogfood/engine.ts`:** `settingValue()` leaves bare integers (`/^-?\d+$/`) unquoted and quotes all other validated setting values (including version strings like `'25.5'` and decimal settings like `'0.5'`, which ClickHouse accepts as quoted strings in `SET` and `SETTINGS`).
2. **Add `compatibility=25.5` to the §14 conformance matrix:** Include `compatibility=25.5` in `tools/conformance.ts` (`PROFILES`), `.github/workflows/nightly.yml`, `test/support.json`, `README.md`, and `spec/spec.md` §14 so every server (26.8 LTS baseline and newest release) is verified under the Cloud-style compatibility pin alongside the other settings profiles.

## Consequences

- `dogfood/engine.ts`, `tools/conformance.ts`, `.github/workflows/nightly.yml`, `spec/spec.md` (§14), `test/conformance.test.ts`, `test/support.json`, and `README.md` are updated in the same PR.
