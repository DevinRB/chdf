# 0019: A shared subplan is emitted once and run once per use

2026-11-26 · accepted · issue #20

**Context.** Spec §3.1 says "Equal subplans are recognised by hash, so a subplan used twice is typed once and emitted once", and §15 lists the hypothesis behind reading more into that: "A subplan emitted once is executed once by the server", with the branch "recognising equal subplans saves typing and SQL text, not work, and §3.1 says so". Experiment E9 measured it on 26.3.71.3, 26.11.2.4 and the embedded 26.11.1.1.

**Decision.**

1. **The hypothesis is false, and §15's branch is taken.** §3.1 now says that recognising equal subplans saves typing and SQL text, and that the server runs a subplan once for each place it is used.
2. **chdf does not rely on `MATERIALIZED` CTEs.** They do run a subplan once, under a setting that is Experimental, off by default, not changeable under `readonly = 1`, and silently ignored when off.
3. **The cost model counts uses.** Anything that estimates a plan's cost (the advisor and the cost guard, §11.1) counts a shared subplan once per reference, not once.

| Where | Was | Is |
| :-- | :-- | :-- |
| §3.1, `planHash` | "so a subplan used twice is typed once and emitted once" | The same, and: that saves typing and SQL text, not work; measured, the server runs it once per use, as a `WITH` name or repeated |
| §15, the hypothesis row | hypothesis | False on 26.3 and 26.11; the branch taken |

`spec/contracts.ts` and `LAWS.md` are untouched. No **[OPEN]** question is involved.

**Evidence.** `experiments/E9/`: the README has the method and every table; `results/results.json` has the 204 runs; `run.mjs` regenerates them in about two minutes. An 8 000 000-row table; a subplan that reads all of it and returns 1 000 rows; times run is `ProfileEvents['SelectedRows']` from `system.query_log` over what one run selects.

| Times the subplan ran | 26.3.71.3 | 26.11.2.4 | Embedded 26.11.1.1 |
| :-- | :-- | :-- | :-- |
| Used once, any form (control) | 1 | 1 | 1 |
| Self-join / three-way join / `UNION ALL` / source and `IN`: inlined | 2 / 3 / 2 / 2 | 2 / 3 / 2 / 2 | 2 / 3 / 2 / 2 |
| The same as a CTE | 2 / 3 / 2 / 2 | 2 / 3 / 2 / 2 | 2 / 3 / 2 / 2 |
| The same as a `MATERIALIZED` CTE, setting off | 2 / 3 / 2 / 2 | 2 / 3 / 2 / 2 | 2 / 3 / 2 / 2 |
| The same with `enable_materialized_cte = 1` | 1 / 1 / 1 / 1 | 1 / 1 / 1 / 1 | 1 / 1 / 1 / 1 |
| … and the analyzer off | 2 / 3 / 2 / 3 | no such mode | not tried |
| Source and `IN`, plain, analyzer off | 3 | no such mode | not tried |
| Two scalar subqueries, same text: inlined, CTE, materialized | 1, 1, 1 | 1, 1, 1 | 1, 1, 1 |
| Two scalar subqueries, different text: inlined, CTE, materialized | 2, 2, 2 | 2, 2, 2 | 2, 2, 2 |
| The subplan inside one, three pass-through stages | 1, 1 | 1, 1 | not tried |
| The compiler's own two-stage SQL for one chain | 1 | 1 | not tried |
| `enable_materialized_cte`: default, tier | 0, Experimental | 0, Experimental | — |
| … set by `readonly = 1` / `readonly = 2` / from a profile | error 164 / yes / yes | error 164 / yes / yes | not tried |

Rows read: 16 000 000 for a self-join inlined or as a CTE, 8 002 000 materialized. Every run of a use returned the same result.

**Consequences.**

- Nothing changes in what the compiler emits today: it has no node with two inputs yet. When `join`, `asofJoin` and `union` are built, emitting a shared subplan as one `WITH` name is still right for the size of the SQL and for a reader, and buys no execution.
- A plan that uses an expensive subplan twice costs twice. A user who needs it once has to say so in the plan: aggregate first and join the small result, or run the subplan as a query of its own and bind the result. The advisor can point at it, since equal subplans are already recognised.
- The exception is narrow and not a design basis: two scalar subqueries with identical text run once. It is by text, with or without a CTE.
- **Issue #52** (staging emits more subqueries than it needs) is about SQL text, not scan cost, by this measurement: a subplan nested in one or three pass-through stages, and the compiler's own staged SQL, read the table once. That holds for rows read and marks; CPU, memory, and stages that could block an optimisation were not measured. #52 is not fixed here.
- No test is added. The compiler emits no shared subplan, so there is no lowering to pin; and what was established is something not to rely on.
- What would reopen it: `enable_materialized_cte` leaving the Experimental tier and becoming the default on a release old enough to be the baseline, at which point emitting `MATERIALIZED` behind a probe becomes worth a decision; or a server that de-duplicates equal subqueries on its own, which the control rows of this experiment would show as 1 where they now show 2.

## Re-measured on 26.8

2026-11-26 · the verdict does not change · decision 0020 moved the baseline to 26.8; index in decision 0021

Everything above this heading is as it was written, on 26.3.71.3 and 26.11.2.4. 26.3 is now below the baseline. `experiments/E9/run.mjs` was run again, unchanged, on 26.8.47.5, 26.11.2.4 and the embedded 26.11.1.1: 204 runs, 6 nested, 2 compiled and 24 identity checks, in `experiments/E9/results/`; the first run is in `experiments/E9/results/26.3/`. The two `tables.md` files differ in the baseline's version number and in nothing else.

**What did not change: everything.** The hypothesis is false on 26.8, and all three points of the decision hold.

| Times the subplan ran | 26.8.47.5 | 26.11.2.4 (this run) | 26.3.71.3 (as recorded above) |
| :-- | :-- | :-- | :-- |
| Used once, any form (control) | 1 | 1 | 1 |
| Self-join / three-way join / `UNION ALL` / source and `IN`: inlined | 2 / 3 / 2 / 2 | 2 / 3 / 2 / 2 | 2 / 3 / 2 / 2 |
| The same as a CTE | 2 / 3 / 2 / 2 | 2 / 3 / 2 / 2 | 2 / 3 / 2 / 2 |
| The same as a `MATERIALIZED` CTE, setting off | 2 / 3 / 2 / 2 | 2 / 3 / 2 / 2 | 2 / 3 / 2 / 2 |
| The same with `enable_materialized_cte = 1` | 1 / 1 / 1 / 1 | 1 / 1 / 1 / 1 | 1 / 1 / 1 / 1 |
| … and the analyzer off | 2 / 3 / 2 / 3 | no such mode: 1 / 1 / 1 / 1 | 2 / 3 / 2 / 3 |
| Source and `IN`, plain, analyzer off | 3 | no such mode | 3 |
| Two scalar subqueries, same text: inlined, CTE, materialized | 1, 1, 1 | 1, 1, 1 | 1, 1, 1 |
| Two scalar subqueries, different text: inlined, CTE, materialized | 2, 2, 2 | 2, 2, 2 | 2, 2, 2 |
| The subplan inside one, three pass-through stages | 1, 1 | 1, 1 | 1, 1 |
| The compiler's own two-stage SQL for one chain | 1 | 1 | 1 |
| `enable_materialized_cte`: default, tier | 0, Experimental | 0, Experimental | 0, Experimental |
| … set by `readonly = 1` / `readonly = 2` / from a profile | error 164 / yes / yes | error 164 / yes / yes | error 164 / yes / yes |

Rows read on 26.8: 16 000 000 for a self-join inlined or as a CTE, 8 002 000 materialized. Every run of a use returned the same result (0 of 88 differ).

- **`enable_materialized_cte` with the analyzer off, on 26.8.** The analyzer can still be turned off on the baseline. With it off, `enable_materialized_cte = 1` is accepted and does nothing: the subplan runs 2, 3, 2 and 3 times, as on 26.3. So point 2 of the decision has one more reason on 26.8 than on 26.11, where there is no such mode.
- The old analyzer's extra execution of an `IN` subquery (3 for a use written twice) is a behaviour of the baseline too.

**The decision's table, for 26.8.** §3.1 and the §15 row now name 26.8 and 26.11. No other word changed. No **[OPEN]** question is involved.

**What would reopen it** is as written, and has not happened on 26.8: the setting is still Experimental and off, and the control rows still show 2.
