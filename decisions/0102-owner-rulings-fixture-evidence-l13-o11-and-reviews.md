# 0102: Owner rulings on `[fixture]` evidence (`#178`), `L13` width (`#170`), `O-11` (`#293`), table review sign-off (`#70`), and scheduled failure alerts (`#171`)

2026-12-03 · accepted · owner rulings (@DevinRB)

## Context

Six owner-labelled decision issues remained open after `@chdf/chdf@0.1.0-beta.1` shipped to npm: `#178` (`fixture` evidence after owner review of `fixtures/`), `#170` (`L13` linearity on wide multi-stage chains), `#293` (`O-11` time-window peer exclusion in `roll()`), `#70` (`reviewed` attestation in `errors.json` and `verbs.json`), `#171` (scheduled repo automation), and `#169` (upstream ClickHouse bug reports). On 2026-12-03 the owner (@DevinRB) ruled on each.

## Decisions

1. **Owner-reviewed `fixtures/` evidence (`#178`, updating decision 0024).**
   - `test/fixtures.test.ts` now declares `[fixture]` evidence directly for every rule covered by an owner-reviewed computed case under `fixtures/` (currently 20 rules: `L14`, `S1`–`S6`, `S8`–`S11`, `S13`–`S17`, `S20`, `S23`–`S25`), verified on both ClickHouse and the independent reference interpreter and guarded by `fixtures/reviewed.json` (decision 0044).
   - `L5` stays anchored to wire-codec tests (`test/wire.test.ts` / `test/arrow.test.ts`), `L9` stays anchored to multi-profile matrix verification, and uncomputed waiting/stated cases claim no evidence.
   - `LAWS.md` narrows the temporary PR-reviewed `[fixture]` clause to tests *outside* `fixtures/` until each remaining rule moves onto an owner-reviewed case under `fixtures/`.

2. **`L13` bounded compilation (`#170`).**
   - `PERF1` projection pushdown (PR #282) made multi-stage chains with pruned intermediates strictly linear (`O(n)`). When every stage adds a column that remains live in the final output, explicit column lists (`SELECT *` is deliberately banned for alias/S9 hygiene, decision 0039) require `O(n × width)` SQL characters.
   - Reword `L13` in `LAWS.md` (and §2 of `spec/spec.md`) to state that compilation runs in a fixed number of passes taking time linear in `n` times the live frame width, preserving both explicit column lists and wide-table support without an artificial column cap.

3. **Close `O-11` as "No" (`#293`).**
   - ClickHouse 26.8 and 26.11 both reject SQL:2011 `EXCLUDE` frame clauses (`Code: 62`) and multi-column `ORDER BY` on `RANGE OFFSET` windows (`Code: 36`).
   - `roll({ window })` stays on native peer-inclusive `RANGE` frames matching `S17` with predictable streaming memory/time; `chdf` does not emit `groupArray` or inequijoin workarounds. Callers requiring strict sequence-level causality use `rows:` frames or `asofJoin`, enforced by `checkCausal({ granularity: "sequence" })`.

4. **Sign off `errors.json` and `verbs.json` (`#70`, decision 0027).**
   - Set `"reviewed": "DevinRB 2026-12-03"` in `spec/data/errors.json` and `spec/data/verbs.json` on the strength of PR #141 (decision 0034) and the live `guide()` / rejection test suite.

5. **Scheduled nightly failure alerts only (`#171`).**
   - Do not add an unattended scheduled coding agent. Add a lightweight `alert` job to `.github/workflows/nightly.yml` that runs only on scheduled cron failures and opens (or comments on) a single `"Nightly conformance matrix failure"` `kind:bug` issue summarizing the failing server, version, profile, and test names.

6. **Upstream ClickHouse & chDB repro drafts (`#169`) and Cloud probes (`#21`, `#264`).**
   - Draft minimal standalone SQL repros for the five bugs that still reproduce under default settings on ClickHouse 26.11 (`avgWeighted(float, int)`, `#130` 3-equality `-0` rewrite, `#136` `LowCardinality` redundant comparison, `divideDecimal` at 76 digits / `-2^255`, `#181` constant `UNION ALL` `-0`) plus chDB `#159` for owner review before filing upstream.
   - Keep ClickHouse Cloud-only probes (readonly settings and live Cloud JWT Bearer tokens) parked in `#264` per decision 0075 so self-managed M0 experiments (`#15`, `#21`, `#22`) and milestone closure (`M0`–`M1C`) proceed unblocked.

## Consequences

- `LAWS.md`, `spec/spec.md`, and `spec/data/rules.json` stay aligned via `node tools/data.ts --write` and the `xref` gate.
- All 47 currently pinned laws remain pinned, with 20 semantic rules now directly backed by owner-reviewed `fixtures/` cases in `test/fixtures.test.ts`.
- Issues `#70`, `#170`, `#171`, `#178`, and `#293` close cleanly on merge.
