# 0016: A row-limited subquery bounds discovery, and it bounds rows delivered

2026-11-26 · accepted for the measurement; the treatment of narrowed frames and O-22 are proposals that wait for the owner · issue #16

**Context.** Spec §4.5 says `values`, `describe` and `observe` read at most `budget.discoveryRows` rows "through a row-limited subquery, which needs no settings privilege **[HYP M0]**", and §15 lists the hypothesis with its branch: "bound discovery with `max_rows_to_read` where changeable; elsewhere it needs `scan: "full"`". Experiment E5 measured it on the baseline server (26.3.71.3), the newest (26.11.2.4) and the embedded engine (26.11.1.1).

**Decision.**

1. **The form stands.** A discovery read is an aggregate over `(SELECT <columns> FROM <table> LIMIT n)`, sends no setting, and learns that it stopped at the bound from the count of rows the subquery delivered. The hypothesis is true on both servers for a read with no criterion, and §15's branch is not taken.
2. **"At most" is "about".** The server stops a few blocks after the bound. The spec now gives the measured overshoot in place of the tag.
3. **The spec now says what the bound counts.** It counts rows delivered by the subquery. A criterion or an order inside it can read the whole table first. This is stated in §4.5 as a measured fact; what to do about it is proposed below, not decided.
4. **`max_rows_to_read` is not added to discovery reads.** Set to the bound it turns a read that would have succeeded into `TOO_MANY_ROWS`, and three of the five identities tried may not set it at all.

| Where | Was | Is |
| :-- | :-- | :-- |
| §4.5, bounded reads | "through a row-limited subquery, which needs no settings privilege **[HYP M0]**" | The measured statement: stops within about a quarter of a million rows of the bound at four threads, sends no setting, runs under `readonly = 1` and `2` and under a constraint on `max_rows_to_read`; counts rows delivered, not rows read |
| §15, the hypothesis row | hypothesis | True for a read with no criterion; not true of rows read when a criterion or an order is inside the bound |

`spec/contracts.ts` and `LAWS.md` are untouched. The default of 10 million rows stays **[HYP M3]**: this experiment did not measure what a good default is.

**Proposed for the owner.**

1. *A narrowed frame.* `frame.filter(c).values(col)` can be lowered two ways, and they mean different things. (a) Criterion inside the bound, `(SELECT col FROM t WHERE c LIMIT n)`: the first `n` rows that pass; reads `n` divided by the share of rows that pass, up to the whole table (20 million rows read for a bound of 100 000 when one row in 1 000 passes). (b) Bound under the criterion, `countIf`/`…If(c)` over `(SELECT col, <columns of c> FROM t LIMIT n)`: the rows among the first `n` scanned that pass; reads about `n` always, but ignores the sorting key, so `frame.last("7d")` on a table sorted by something else may find nothing. Proposal: (a) when the kernel can show the criterion is on a prefix of the sorting key, where the index does the narrowing (139 264 rows read for a key equality, either way), and (b) otherwise, with the answer marked `complete: false` whenever the scan stopped at the bound. This needs a sentence in §4.5 and is a design choice, so it is not made here.
2. *O-22 (which rows a bounded read reaches).* Evidence, not an answer: `ORDER BY` inside the bound stops early only when the sorting key serves the order and `optimize_read_in_order` is on (786 432 rows read for 100 000 delivered; 20 million with the setting off). "Newest first" by a time column that is not the first key column reads the whole table on both servers. A time-bounded default is therefore cheap only as a *criterion* on a time column that leads the sorting key, not as an order.
3. *A profile's own read limit.* Under a profile with `max_rows_to_read` below the bound plus its overshoot, the bounded read fails with error 158 instead of returning a partial list, which §4.5 says it must not ("it does not throw"). Proposal: discovery treats `TOO_MANY_ROWS` on a bounded read as "retry once with the bound at half the limit the message names, else leave the table unobserved", and the probe (§9.1) reads `max_rows_to_read` where it can.

**Evidence.** `experiments/E5/`: the README has the method, the machine, every table and what is not established; `results/results.json` has all 291 measurements and 50 privilege checks; `run.mjs` regenerates them in about 90 seconds. Rows read are `system.query_log.read_rows` per `query_id` after `SYSTEM FLUSH LOGS`. The table has 20 000 000 rows in 8 parts, `ORDER BY (sym, ts)`.

| `values`, rows read | 26.3 | 26.11 | Embedded 26.11 |
| :-- | --: | --: | --: |
| No bound (control) | 20 000 000 | 20 000 000 | 20 000 000 |
| Bound 1 000 | 2 000 | 2 000 | 2 000 |
| Bound 100 000, ten runs | 261 636 to 327 045 | 196 227 to 327 045 | 261 636 to 327 045 |
| Bound 1 000 000, ten runs | 1 113 096 to 1 178 886 | 1 112 715 to 1 243 914 | 1 112 715 to 1 244 295 |
| Bound 10 000 000, ten runs | 10 035 370 to 10 241 864 | 10 035 751 to 10 186 341 | 10 101 160 to 10 185 960 |
| Bound 1 000 000, `max_threads` 1 / 16 | 1 111 953 / 1 963 413 | 1 111 953 / 1 505 169 | 1 111 953 / 1 635 606 |
| Bound 100 000 inside `WHERE qty = 7` (1 in 1 000) | 20 000 000 | 20 000 000 | 20 000 000 |
| Bound 100 000 inside `ORDER BY ts DESC` | 20 000 000 | 20 000 000 | 20 000 000 |
| Bound 1 000 000 with `max_rows_to_read = 1000000` | error 158 | error 158 | error 158 |

`describe`, `observe` and `valueCounts` behave as `values` does. The subquery delivered exactly the bound in all 185 unfiltered bounded reads. `optimize_read_in_order` and `enable_analyzer` changed nothing beyond the run-to-run spread (the analyzer can be turned off on 26.3 only; on 26.11 the setting is obsolete). The row-limited form with no setting ran for all five identities on both servers (unrestricted, `readonly = 1`, `readonly = 2`, `max_rows_to_read` constrained `CONST` at 0 and at a quarter of the table); sending `max_rows_to_read` was error 164 under `readonly = 1` and error 452 under the constraint.

**Consequences.**

- Discovery can be built on one form that works for every identity that can `SELECT`, with no probe of settings first.
- A bounded read costs up to the bound plus the blocks in flight: budget for the bound plus about a quarter of a million rows at four threads, more with more threads. A `budget.discoveryRows` below a few hundred thousand buys little, since 100 000 already reads 0.2 to 0.33 million.
- `complete: false` is `seen = n`. A table with exactly `n` rows is reported incomplete; that errs on the honest side.
- No test is added. Discovery is not built, and the compiler emits none of these shapes yet; when it does, the stop is something the embedded engine can show (`statistics.rows_read` of `FORMAT JSON`), and belongs in `test/engine.test.ts` then.
- Only the slice of E4 (issue #15) this hypothesis needs was run: one setting, `readonly` 1 and 2, one constraint kind, self-managed servers. E4 stays open.
- What would reopen it: a server version on which the limit is no longer pushed to the read (the control would show it: bounded would equal unbounded); a table engine other than `MergeTree` (not measured: `Distributed`, views, `Merge`); a machine with many cores, where the overshoot should be larger.

## Re-measured on 26.8

2026-11-26 · the verdict does not change · decision 0020 moved the baseline to 26.8; index in decision 0021

Everything above this heading is as it was written, on 26.3.71.3 and 26.11.2.4. 26.3 is now below the baseline. `experiments/E5/run.mjs` was run again, unchanged, on 26.8.47.5, 26.11.2.4 and the embedded 26.11.1.1: 291 measurements and 50 privilege checks, in `experiments/E5/results/`; the first run is in `experiments/E5/results/26.3/`.

**What did not change.** All four points of the decision hold on 26.8.

| `values`, rows read | 26.8.47.5 | 26.11.2.4 (this run) | 26.3.71.3 (as recorded above) |
| :-- | --: | --: | --: |
| No bound (control) | 20 000 000 | 20 000 000 | 20 000 000 |
| Bound 1 000 | 2 000 | 2 000 | 2 000 |
| Bound 100 000, ten runs | 261 636 to 327 045 | 261 636 to 327 045 | 261 636 to 327 045 |
| Bound 1 000 000, ten runs | 1 047 687 to 1 244 295 | 1 047 306 to 1 244 295 | 1 113 096 to 1 178 886 |
| Bound 10 000 000, ten runs | 10 045 637 to 10 241 864 | 10 045 256 to 10 176 455 | 10 035 370 to 10 241 864 |
| Bound 1 000 000, `max_threads` 1 / 16 | 1 111 953 / 1 635 987 | 1 111 953 / 1 439 379 | 1 111 953 / 1 963 413 |
| Bound 100 000 inside `WHERE qty = 7` (1 in 1 000) | 20 000 000 | 20 000 000 | 20 000 000 |
| Bound 100 000 inside `ORDER BY ts DESC` | 20 000 000 | 20 000 000 | 20 000 000 |
| Bound 1 000 000 with `max_rows_to_read = 1000000` | error 158 | error 158 | error 158 |

- The subquery delivered exactly the bound in all 185 unfiltered bounded reads. The worst overshoot at the default four threads was 244 295 rows; at sixteen threads, 635 987.
- The privilege table has the same outcome in every cell: the form with no setting ran for all five identities; sending `max_rows_to_read` was error 164 under `readonly = 1` and error 452 under the constraint; set to the bound it was error 158 for the two identities that may set it; the profile capped at a quarter of the table refused the unbounded read with error 158 and ran the bounded one.
- `enable_analyzer` can still be turned off on 26.8, and it moved nothing beyond the run-to-run spread, as on 26.3.

**What changed.** Two rows, neither of them a verdict. With the criterion inside the bound, 26.8 read 0 rows for a criterion no row passes (26.3: 20 000 000) and 327 426 for a criterion on the second key column (26.3: 3 219 202). 26.11 had already done both. The embedded 26.11.1.1 still reads as 26.3 did, so this is not explained by the version alone, and it was not investigated. The case the proposals rest on, a criterion one row in 1 000 passes, reads the whole table on every engine.

**The proposals, restated for 26.8. They are still proposals.**

1. *A narrowed frame.* As written. The numbers it cites hold on 26.8: 20 000 000 rows read for a bound of 100 000 when one row in 1 000 passes; 139 264 for an equality on the first key column, either way.
2. *O-22.* As written, and still open. On 26.8, `ORDER BY` the sorting key inside the bound read 786 432 rows for 100 000 delivered and 20 000 000 with `optimize_read_in_order = 0`; newest-first by a column that is not the first key column read 20 000 000.
3. *A profile's own read limit.* As written. Error 158 on a bounded read under a too-small `max_rows_to_read` is the same on 26.8.

**Spec.** §4.5 and the §15 row now name 26.8 and 26.11. The §15 row's range for a bound of 10 million is 10.04 to 10.24 million, from this run. No other word of either changed.

**Not established on 26.8** beyond what the README lists: the same four-core machine, `MergeTree` only, no Cloud.
