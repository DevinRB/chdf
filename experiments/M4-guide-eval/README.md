# M4 Guide Evaluation: Single-Pass Agent Task Completion & Context Footprint (O-19)

Issue #48 (Milestone M4), for open question **O-19** (`spec/spec.md` §3.2, §14).

**Question (O-19).** Can `chdf guide` remain complete across the full DSL surface (`305 / 305` v0.5 contract members) while fitting comfortably in a single AI context read and enabling an agent given **only** `guide()` and catalog/table `info()` to complete realistic analytical tasks on the first pass?

**Answer.** **Yes.**
- **Footprint:** After fixing two genuine documentation defects discovered during the first blind run, the complete `guide()` output is **53,283 chars (~13,321 tokens at 4 chars/token, 18,522 B gzip)**, and the standalone `chdf/guide` bundle is **26,506 B gzip** with **0 B overhead** in core `@chdf/chdf`. At ~13.3k tokens, it fits comfortably in a single context read (well under 10% of modern 128k–1M context windows).
- **Task completion:** Across a fixed 12-task analytical suite over a multi-table ClickHouse fixture (`market.trades`, `market.quotes`, `market.venues_src` + `market.venues` dictionary), a blind agent given **only** `guide()` and `info()` (strictly zero repo/source/spec reads, zero shell execution, zero retries):
  - **Run 1 (baseline `guide()`):** **11 / 12 (91.7%)** on the first pass, failing only `T07` (`asofJoin`), and surfacing a direct signature contradiction on `round()` (`round(decimals?: number)` vs `round({ decimals?: number })`) plus missing destructured option shapes for `asofJoin`, `resample`, `roll`, `cum`, `withRoles`, and `dictGet`.
  - **Run 2 (after fixing `round()` rendering and adding a 9-line `## Option Shapes` section in `src/guide.ts`, +375 tokens / +559 B gzip):** **12 / 12 (100%)** on the first pass, matching reference ClickHouse execution row-for-row across every task including optional parameter omission/binding and causal certification.

## Methodology

- **Harness:** `experiments/M4-guide-eval/tasks.ts` and `experiments/M4-guide-eval/eval.ts`.
- **Fixture database (`market`, embedded ClickHouse `chdb`):**
  - `market.trades`: 9 rows, `DateTime64(3, 'UTC')`, `LowCardinality(String)`, `Enum8('buy' = 1, 'sell' = 2)`, `UInt32` foreign key `venue_id`, `Float64` `px` and `fee` (including an IEEE `NaN` value), `UInt64` `qty`, `String` `note`.
  - `market.quotes`: 6 rows, `DateTime64(3, 'UTC')`, `LowCardinality(String)`, `bid`, `ask`.
  - `market.venues_src` + `market.venues` ClickHouse `FLAT()` dictionary (`PRIMARY KEY venue_id`, attributes `name`, `region`).
- **Blind protocol:**
  1. `node experiments/M4-guide-eval/eval.ts --prompt <packet.md>` emits a self-contained prompt packet containing **only**: the 12 task statements, `conn.info()`, per-table `table.info()`, and the verbatim `guide()` output.
  2. A fresh subagent is spawned with strict constraints: read **only** `<packet.md>`, read **zero** repository files (`src/`, `spec/`, `test/`, `dogfood/`, `README.md`), run **zero** shell commands, and emit a single-pass `solutions(cat, chdf)` module.
  3. `node experiments/M4-guide-eval/eval.ts --check <solutions.ts>` executes every submitted frame against embedded ClickHouse and compares normalized rows (and `CausalCertificate.ok` / violation counts for T06, and both omitted `{}` and bound `{ sym: "AAPL" }` bindings for T03) against hand-verified reference solutions (`--check-reference`, 12/12).

### Reproduce

```bash
# Verify reference solutions pass 12/12 on embedded ClickHouse
node experiments/M4-guide-eval/eval.ts --check-reference

# Re-grade the recorded Run 2 blind agent submission
node experiments/M4-guide-eval/eval.ts --check experiments/M4-guide-eval/blind-solutions-v2.ts

# Regenerate a blind prompt packet for a fresh agent run
node experiments/M4-guide-eval/eval.ts --prompt /tmp/blind-prompt.md
```

## Results

### Size & Token Footprint (`npm run guide -- --size`)

| Metric | Run 1 (Baseline) | Run 2 (Post-fix) | Delta |
| :-- | --: | --: | --: |
| `guide()` text (chars) | 51,784 | 53,283 | +1,499 (+2.9%) |
| Estimated tokens (`chars / 4`) | ~12,946 | ~13,321 | +375 |
| `guide()` text (gzip) | 17,963 B | 18,522 B | +559 B (+3.1%) |
| `chdf/guide` entry bundle (gzip) | 25,805 B | 26,506 B | +701 B (+2.7%) |
| Core `@chdf/chdf` guide overhead | 0 B | 0 B | 0 B |

### Per-Task Scorecard (Single-Pass, Zero Retries)

| Task | Capabilities Tested | Run 1 | Run 2 | Notes |
| :-- | :-- | :--: | :--: | :-- |
| `T01` | `filter` / `select` / `sortBy` / `limit` | PASS | PASS | Closed `Enum8` literal, multi-key sort |
| `T02` | `groupBy` / `agg` / `count` / `sum` / `wavg` / `round` | PASS | PASS | Run 1 spotted contradiction in `guide()` on `round(decimals)` vs `round({ decimals })` |
| `T03` | `param.optional` / closed `Enum8` | PASS | PASS | Verified both omitted `{}` and bound `{ sym: "AAPL" }` |
| `T04` | `withRoles` / `resample` / `fill: "zero"` | PASS | PASS | 1h UTC gap-filled bucket (`11:00` zero-filled) |
| `T05` | `withRoles` / `cum` / `roll` | PASS | PASS | Partitioned cumulative sum + 2-row trailing mean |
| `T06` | `checkCausal()` | PASS | PASS | Certified `ok=true, granularity=time, 0 violations` |
| `T07` | `asofJoin` (backward) | **FAIL** | **PASS** | Run 1 failed (`time: "ts"` instead of `time: ["ts", "ts"]`, missing `tieBreak`); Run 2 passed with `## Option Shapes` |
| `T08` | `sortBy` / `limitBy(1, { by })` | PASS | PASS | Top-1 per symbol with tie-break |
| `T09` | `latestBy` | PASS | PASS | Latest quote per symbol |
| `T10` | `str.lower` / `str.contains` / `dt.hour` | PASS | PASS | Accessor chaining & UTC extraction |
| `T11` | `dictGet` / `groupBy` / `agg` | PASS | PASS | Typed dictionary lookup (`market.venues`) |
| `T12` | `nanToNull` / `notNull` / `valueCounts` | PASS | PASS | IEEE `NaN` -> `NULL` filter + value counts |
| **Total** | | **11 / 12 (91.7%)** | **12 / 12 (100%)** | |

## Findings & Recommendation for O-19

1. **Defect fixed from Run 1:** `builtinSig()` in `src/guide.ts` previously rendered `round` as `round({ decimals?: number })` (contradicting `spec/contracts.ts` and `## Operators & Reductions`), and omitted destructured option shapes for `asofJoin`, `resample`, `roll`, `cum`, `withRoles`, and `dictGet`. Fixing `builtinSig()` and adding the 9-line `## Option Shapes` section raised single-pass blind completion from **91.7% to 100%** for only +375 tokens (+559 B gzip).
2. **Remaining minor polish items noted in Run 2 (non-blocking):** `rename({ old: "new" })` key direction, `enum.is` / `enum.values` operator docs, and `asofJoin` default `how: "left"` / `on` shape — all tracked as minor non-blocking follow-ups.
3. **Recommendation for O-19:** Close **O-19** as **YES** — keep `guide()` complete in one pass inside standalone `@chdf/chdf/guide` (`0 B` core overhead), remove `[HYP M4]` from `chdf guide` in `spec/spec.md` §3.2, and pin an enforced ceiling in `BUDGETS.md` (for example, `guide.gzip.max` = **35 KB** vs current **26.5 KB** bundle / **18.5 KB** text gzip, keeping ~25% headroom while guarding against unbounded growth).
