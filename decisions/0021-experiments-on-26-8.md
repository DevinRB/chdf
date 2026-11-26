# 0021: E5, E6, E8, E9 and the float survey on 26.8: one verdict flips, one reason is gone

2026-11-26 · accepted for the measurements; the questions it touches wait for the owner · follows decision 0020

**Context.** Decision 0020 moved the server baseline from ClickHouse 26.3 to 26.8 and said the experiments measured on 26.3 would be re-run. Four of them (E5, E6, E8, E9) had put sentences into the spec that named "26.3 and 26.11", and the float survey behind decision 0014 was about the 26.3 parser. Some of those verdicts were about the baseline as such.

**Decision.**

1. **Each experiment's own script was run again, unchanged, on 26.8.47.5 and 26.11.2.4** (and the embedded 26.11.1.1 where the script uses it). The 26.8 results are in each experiment's `results/`; the 26.3 results are kept beside them in `results/26.3/`, and each README leads with 26.8 and says that 26.3 is below the baseline.
2. **Each decision record has a dated section, "Re-measured on 26.8", appended.** Nothing above that heading was edited. `decisions/README.md` says a record is not edited after it is accepted and that a later decision replaces an earlier one by saying so: this record is that later decision, and the appended sections are where it keeps its detail, beside what they restate.
3. **The spec sentences that named 26.3 now name 26.8**, and say what holds there.

| Experiment | Decision | On 26.3, as recorded | On 26.8 | Flipped? |
| :-- | :-- | :-- | :-- | :-- |
| E5, a row-limited subquery bounds discovery | 0016 | Stops a few blocks past the bound; needs no privilege; bounds rows delivered, not rows read | The same, and the same error for every identity | No. Two rows of one table read less on 26.8, as they do on 26.11 |
| E6, where declared constraints are read | 0017 | `system.constraints` absent (error 60); the definition carries every constraint | `system.constraints` **present**; an identity with only `SELECT` on its table is refused, error 497, as on 26.11; the definition carries every constraint and the parser equals the table exactly | **Yes**, for the hypothesis as worded. Not for what was wanted from it: the definition is still the only source an ordinary identity has |
| E8, presence flags and unset substitutions | 0018 | Both §10 forms fold, analyzer on and off, on `direct`, `views`, `handlers`; error 456; one other spelling does not fold with the analyzer off | The same in every cell, the spelling that does not fold included | No |
| E9, a subplan emitted once | 0019 | Runs once per use; `MATERIALIZED` runs once only under an Experimental setting, and not with the analyzer off | The same in every cell | No |
| Float parameters as text | 0014 | 22 235 of 75 127 `Float64` values arrive as another value | 0 of 75 127, in each of four spellings; 0 of 49 983 `Float32` | **The reason for 0014 is gone.** Decision 0023, taken while this was measured, supersedes it: floats travel as text again |

| Where in the spec | Was | Is |
| :-- | :-- | :-- |
| §3.1, equal subplans (E9) | "Measured on 26.3 and 26.11" | "Measured on 26.8 and 26.11" |
| §4.1, the constraints row (E6) | 26.3 has no such table; 26.11 has it behind a grant | 26.8 and 26.11 both have it, and on both reading it needs `SELECT ON system.constraints`, which `SELECT` on the user's own table does not give; the definition needs no grant beyond the table's |
| §4.5, bounded reads (E5) | "Measured on 26.3 and 26.11" | "Measured on 26.8 and 26.11" |
| §10, pass 3 (E8) | 26.3, three times | 26.8, three times: the versions measured, the analyzer on and off, and the spelling that does not fold |
| §12.2, sealed once (E8) | "measured on 26.3 and 26.11" | "measured on 26.8 and 26.11" |
| §15, the E5 row | true on 26.3 and 26.11; 10.03 to 10.25 million | true on 26.8 and 26.11; 10.04 to 10.24 million, from this run |
| §15, the E6 row | "Measured, and false": 26.3 has no such table | Measured: true on 26.8 as on 26.11, behind a grant of its own (error 497) |
| §15, the E8 row | true on 26.3 and 26.11 | true on 26.8 and 26.11 |
| §15, the E9 row | false on 26.3 and 26.11 | false on 26.8 and 26.11 |

The spec header, `spec/contracts.ts`, `LAWS.md` and `src/` are untouched. No test, rejection or golden file changed.

**Left for the owner.** Nothing tagged **[OPEN]** is resolved here.

- *O-21* (decision 0017). Its premise changed: the table exists on the baseline. The fact that decides it did not: on 26.8, as on 26.11, an identity with only `SELECT` on its table cannot read `system.constraints`. The record sets out three choices (the definition only, the system table only, the system table with the definition as fallback) with the cost of each, and still proposes the first.
- *O-23* (decision 0018). The proposals stand as written, now on evidence from the baseline that applies.
- *O-22* (decision 0016). Evidence restated; still open.
- *Decision 0014* is no longer waiting: the owner took the text slot in decision 0023 while this was being measured. The section appended to 0014 is the survey 0023 cites, and adds that a parameter is exact on 26.8 with `precise_float_parsing = 0` as well.

**Evidence.** `experiments/E5`, `E6`, `E8`, `E9` and `experiments/float-parameters`: each README says how it was run and on what. Servers: `clickhouse/clickhouse-server:26.8` (26.8.47.5) and `:latest` (26.11.2.4), in containers started with the nightly workflow's options, on the machine of the first runs. Checked by hand beside the scripts, and reported as such where they appear: views and handlers with the analyzer off on 26.8 (E8), a column-only identity with a grant on `system.constraints` (E6), three float values under `precise_float_parsing = 0`, and the engine tests over HTTP on 26.8.47.5 (19 of 19): under the default profile before and after decision 0023 merged, and with `precise_float_parsing = 0` after.

**Consequences.**

- The spec's measured statements now describe the two servers the nightly matrix runs.
- Three things that could have been taken for properties of an old baseline are properties of the new one, because the analyzer can still be turned off on 26.8: the spelling of the flag that does not fold with it off (E8), `enable_materialized_cte` doing nothing with it off (E9), and the extra execution of an `IN` subquery (E9). They go only with a baseline on which `enable_analyzer` is obsolete, as it is on 26.11.
- One difference between servers is now inside the supported range: 26.8 shows the whole table definition to an identity with a grant on one column, and 26.11 shows it an empty string (E6).
- What would reopen it: the next change of baseline, which is this work again; or a release on which a control row of one of these experiments changes.
