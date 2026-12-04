# 0109: Close milestone M2

- **Date:** 2026-12-04
- **Status:** Adopted
- **Issues:** Closes milestone M2 (following #269, #50, #60, #77, #250, #195, #211, #73)
- **Evidence:** `LAWS.md`, `tools/laws-checked.txt`, `dogfood/golden/surface.txt`, `test/support.json`, decisions 0057–0108

## Context

`LAWS.md` records milestone completion on a single authoritative line (`**Last milestone closed: …**`), advancing in roadmap order (`M0`, `M1A`, `M1B`, `M1C`, `M2`, `M3`, `M4`, `M5`) once every law due at or before that milestone passes at its required evidence level and all milestone deliverables are complete. Decision 0105 closed M0 through M1C (`**Last milestone closed: M1C.**`).

## Evidence

1. **All M2 packages, performance work, and ergonomics items are complete:**
   - Core M2 packages (A17–A18, J2–J4, T1–T5, V1, SYN1–SYN3, CORE 0015, DOC1) shipped and are backed by decisions 0057–0100.
   - PERF2 (#269) shipped in decision 0106 (`experiments/E21/README.md`: size-bounded inline `let1`/`let2` lowering verified across ClickHouse `26.8.51.4` and `26.11.6.4`).
   - Expression ergonomics (#50 `dt.diff`, #60 `round`, #77 `str.concat`, #250 `now`) shipped in decision 0107.
   - Final M2 friction items (#195 `Roles.uniqueKeys`, #211 numbered `t.Enum` / `t.Enum8` / `t.Enum16`, #73 `laws` total row) ship in decision 0108 alongside this record, leaving zero open issues in Milestone M2.
2. **All 48 / 48 rows in `LAWS.md` pass at their required evidence levels, including all 8 M2-due rows:**
   - `L12/time` (property), `S10` (fixture + property), `S15/buckets` (fixture + property), `S16` (fixture + property), `S17` (fixture + property), `S18` (fixture), `S20` (fixture + property), and `S21` (fixture + property) are all passing and pinned in `tools/laws-checked.txt` (45 due through M2, 0 missing; all 3 remaining M3 rows also passing).
3. **Full conformance matrix green across ClickHouse `26.8 LTS` and `latest`:**
   - Every gate (`spec lock`, `size`, `typecheck`, `contracts (current)`, `contracts (floor)` on TypeScript 5.0, `rejections`, `xref`, `type cost`, `tests`, `laws`), demo build, release bundle verification, and the 22-cell `nightly.yml` conformance matrix pass with zero failures.

## Decision

Advance `LAWS.md` from `**Last milestone closed: M1C.**` to `**Last milestone closed: M2.**` so the `laws` gate permanently enforces every law and semantic rule due through M2 on every commit.

## Consequences

- `npm run laws` enforces all 45 rows due through M2 (48 / 48 total passing and pinned in `tools/laws-checked.txt`).
- Milestone M2 is closed; roadmap work advances to M3 (`M3` discovery/advice/polish).
