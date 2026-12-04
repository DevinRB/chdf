# 0105: Finalize E11 budgets and close milestones M0, M1A, M1B, and M1C

- **Date:** 2026-12-03
- **Status:** Adopted
- **Issues:** #22 (closes E11), closes milestones M0, M1A, M1B, and M1C
- **Evidence:** `BUDGETS.md`, `experiments/E11/README.md`, `tools/laws-checked.txt`, `dogfood/golden/surface.txt`, `test/support.json`, decisions 0010, 0095, 0097, 0102, 0103, 0104

## Context

`LAWS.md` records milestone completion on a single authoritative line (`**Last milestone closed: …**`), advancing in roadmap order (`M0`, `M1A`, `M1B`, `M1C`, `M2`, `M3`, `M4`, `M5`) once every law due at or before that milestone passes at its required evidence level and the milestone's prerequisite experiments and deliverables are complete.

Until now, `Last milestone closed` remained `none` because three M0 experiments (`#15` E4, `#21` E10, `#22` E11), owner rulings (`#70`, `#170`, `#171`, `#178`, `#293`), and law `L9`'s explicit pin in `tools/laws-checked.txt` were still open.

## Evidence

1. **All local/self-managed M0 experiments are complete:**
   - E1–E3, E5–E9, E12–E20 were completed and backed by earlier decision records.
   - E4 (#15) is completed by decision 0103 (`experiments/E4/README.md`: 42/42 settings verified under `readonly = 0, 1, 2` on ClickHouse `26.8.51.4` and `26.11.6.4` with zero discrepancies; `http_wait_end_of_query` probe bug fixed).
   - E10 (#21) is completed by decision 0104 (`experiments/E10/README.md`: O-7 bearer auth, O-9 1 MB framed-transfer crossover, §9.2 4,096 B multipart URL switch, and O-15 `BigUint64Array` wide limb storage verified).
   - E11 (#22) is finalized here: all `304 / 304` v0.5 contract members are built (`dogfood/golden/surface.txt`) across the five shipped subpath entry points (`@chdf/chdf`, `@chdf/chdf/sealed`, `@chdf/chdf/arrow`, `@chdf/chdf/seal`, `@chdf/chdf/guide`, decisions 0097 and 0101), and `BUDGETS.md` holds measured, gate-enforced pins for every built browser entry point (`core.gzip` 192 KB vs. finalized 256 KB ceiling, `guide.gzip` 25.2 KB, `arrow.gzip` 29.9 KB, `sealed.gzip` 19.6 KB) plus deterministic wide-catalog type-check instantiations (`300,973` on TypeScript 7.0 `--singleThreaded`). Only unbuilt M3/M4 entry points (`@chdf/chdf/advise` and `@chdf/chdf/console`) keep `[HYP M3]` / `[HYP M4]` tags.
   - Per decision 0075 and owner ruling, ClickHouse Cloud-only probes (custom Cloud settings profiles, live Cloud JWT bearer tokens, Cloud query endpoints) remain spun out into #264 so they never block self-managed/local milestones.
2. **All owner rulings blocking M1A–M1C are recorded:** Decision 0102 closed `#70` (error/verb copy review), `#170` (`L13` wording), `#171` (nightly failure alerts), `#178` (`[fixture]` evidence from owner-reviewed `fixtures/`), and `#293` (`O-11`).
3. **All 48 / 48 rows in `LAWS.md` pass at their required evidence levels:**
   - `test/conformance.test.ts` adds explicit `L9 [fixture]` verification executing representative queries across every matrix profile in `PROFILES` plus non-UTC `session_timezone` overrides and verifying zero failing cells on `baseline` (`26.8 LTS`) and `newest` (`26.11+`) in `test/support.json`.
   - `tools/laws-checked.txt` pins all **48 / 48** laws and semantic rules (including every row due at `M1A`, `M1B`, `M1C`, plus all `M2` and `M3` rows already passing).
4. **Release pipeline verified:** `@chdf/chdf@0.1.0-beta.1` is published to npm via GitHub Actions OIDC Trusted Publishing with Sigstore provenance (closing `#9`).

## Decision

1. **Close E11 (#22):** Remove `[HYP]` from `@chdf/chdf`'s 256 KB core bundle ceiling in `spec/spec.md` §3.2 and `BUDGETS.md`. Retain `[HYP M3]` and `[HYP M4]` solely on the unbuilt `@chdf/chdf/advise` and `@chdf/chdf/console` entry points.
2. **Close milestones M0, M1A, M1B, and M1C:** Update `LAWS.md` to `**Last milestone closed: M1C.**` so the `laws` gate permanently enforces every law due through M1C on every commit.

## Consequences

- `npm run laws` now enforces every M0–M1C law as due (48 / 48 passing and pinned in `tools/laws-checked.txt`).
- Milestone work advances cleanly into M2 (starting with `#269` PERF2 and ergonomics polish).
