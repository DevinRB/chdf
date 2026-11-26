# E9: A subplan emitted once runs once

Issue #20, milestone M0. Decision: `decisions/0019-shared-subplans.md`. Spec §3.1, §10.

**Hypothesis.** A subplan emitted once is executed once by the server. Spec §3.1 may claim that a subplan used twice is executed once only if the server does that.

**Baseline.** The server baseline is ClickHouse 26.8 (decision 0020). This experiment was first run on 26.3.71.3 and 26.11.2.4, and re-run unchanged on 26.8.47.5 and 26.11.2.4 the same day. What follows leads with 26.8. 26.3 is below the baseline: its results are kept for the record in `results/26.3/`, and nothing is planned on them.

**Answer.** False, on 26.8 and on 26.11, under default settings. Nothing moved with the baseline: 26.8 gives what 26.3 gave in every cell, the analyzer-off rows included (`results/tables.md` and `results/26.3/tables.md` differ only in the version number).

- *A CTE is a name, not a result.* `WITH s AS (…)` referenced twice reads the table twice, and referenced three times reads it three times: 16 and 24 million rows from an 8-million-row table. It reads exactly what the same text written out twice reads. That holds for a self-join, a `UNION ALL`, and a source that is also the right side of an `IN`.
- *One exception that is not about CTEs.* Two scalar subqueries with the same text run once, inlined or named. Two different scalar subqueries over the same subplan run it twice.
- *One setting changes the answer, and chdf cannot count on it.* `WITH s AS MATERIALIZED (…)` under `enable_materialized_cte = 1` runs the subplan once for joins, unions and `IN`. The setting is off by default and in the Experimental tier on both servers; `readonly = 1` may not turn it on; on 26.8, where the analyzer can still be turned off, it needs the analyzer (as it did on 26.3); and without it the word `MATERIALIZED` is accepted and ignored, so the form fails silently. It does nothing for scalar subqueries.
- *Extra stages are not extra uses.* A subplan wrapped in one or three pass-through `SELECT`s, and the compiler's own two-stage SQL for a chain, read the table once.

So recognising equal subplans saves typing and SQL text, not work, which is the branch §15 names.

## What was run

| File | Does |
| :-- | :-- |
| `run.mjs` | Loads the table, runs every use in every form under every setting on each engine, writes `results/results.json` |
| `report.mjs` | Prints `results/tables.md` from it |
| `../lib/ch.mjs` | The HTTP helper shared with E5 |

```
node experiments/E9/run.mjs                                  # about two minutes
node experiments/E9/report.mjs > experiments/E9/results/tables.md
```

| Results | Run on |
| :-- | :-- |
| `results/results.json`, `results/tables.md` | 26.8.47.5 (the baseline), 26.11.2.4, embedded 26.11.1.1 |
| `results/26.3/results.json`, `results/26.3/tables.md` | 26.3.71.3, 26.11.2.4, embedded 26.11.1.1: the first run, kept as it was |

The script calls the first server `baseline` whatever its version; the version is in each file's `servers` block.

`run.mjs` imports the library (`src/index.ts`) to compile one chain; nothing in `src/` imports the experiment.

## Method

**Engines.** ClickHouse 26.8.47.5 and 26.11.2.4 as in `experiments/E5/README.md`, over HTTP; the embedded engine (chdb 26.11.1.1) under default settings. Intel Xeon @ 2.10 GHz, 4 cores, 16 GiB, Linux 6.18, Node 22.23.5. Nothing here is a time.

**Table.** 8 000 000 rows, `MergeTree ORDER BY (sym, ts)`, 4 parts.

**Subplan.** `SELECT sym, sum(qty) AS v, count() AS n FROM t WHERE qty < 500 GROUP BY sym`: every row read, 1 000 rows out. It is the kind of subplan worth sharing: expensive to run, small to keep.

**Uses.** Each takes the subplan as `(S)` or as the CTE's name `s`.

| Use | Uses | Query |
| :-- | --: | :-- |
| once (the control) | 1 | `SELECT count(), sum(v) FROM s` |
| self-join | 2 | `… FROM s AS a INNER JOIN s AS b ON a.sym = b.sym` |
| three-way join | 3 | `… FROM s AS a INNER JOIN s AS b ON … INNER JOIN s AS c ON …` |
| union all | 2 | `… FROM (SELECT sym, v FROM s UNION ALL SELECT sym, v FROM s)` |
| source and `IN` | 2 | `… FROM s WHERE sym IN (SELECT sym FROM s WHERE n > 0)` |
| scalar, same text twice | 2 | `SELECT (SELECT max(v) FROM s), (SELECT max(v) FROM s)` |
| scalar, two different | 2 | `SELECT (SELECT max(v) FROM s), (SELECT min(v) FROM s)` |

**Forms.** Inlined: the subplan's text at each use. CTE: `WITH s AS (S)`. CTE, `MATERIALIZED`: `WITH s AS MATERIALIZED (S)`.

**How many times it ran.** `ProfileEvents['SelectedRows']` of `system.query_log` for a `query_id` set on the request, divided by what the control selects (8 000 000). `SelectedRows` counts rows selected from the table, so rows read back from a materialized result do not inflate it; `read_rows`, which does count them, is in the second table. The embedded engine has no query log: there it is `statistics.rows_read`.

**Settings**, each asked of `system.settings` rather than assumed:

| Setting | 26.8 | 26.11 | 26.3 (below the baseline) |
| :-- | :-- | :-- | :-- |
| `enable_materialized_cte` | default 0, Experimental | default 0, Experimental | default 0, Experimental |
| `enable_scalar_subquery_optimization` | default 1 | default 1 | default 1 |
| `enable_analyzer` | default 1, can be 0 | obsolete: "the analyzer cannot be disabled anymore" | default 1, can be 0 |

Every form ran under defaults, `enable_analyzer = 0` and `= 1`; the `MATERIALIZED` form again with `enable_materialized_cte = 1` under each; the scalar uses again with `enable_scalar_subquery_optimization = 0`. `use_query_condition_cache = 0` throughout. The 26.11 rows for `enable_analyzer = 0` are kept as run and repeat the default; the 26.8 rows for it are a different engine path, as the 26.3 rows were.

**Controls.** The subplan used once runs once in every form: the measure does not over-count. The inlined self-join runs it twice: the measure can see a second execution. Every run of a use returned the same result as the first run of that use (0 of 88 differ on each server, in both runs), so no form changed the answer.

## Results

### How many times the subplan ran

26.8.47.5. 26.3.71.3, below the baseline, gave the same table cell for cell:

| Form, settings | once | self-join | three-way join | union all | source and `IN` | scalar, same text | scalar, two different |
| :-- | --: | --: | --: | --: | --: | --: | --: |
| Inlined | 1× | 2× | 3× | 2× | 2× | 1× | 2× |
| Inlined, analyzer off | 1× | 2× | 3× | 2× | **3×** | 1× | 2× |
| CTE | 1× | 2× | 3× | 2× | 2× | 1× | 2× |
| CTE, analyzer off | 1× | 2× | 3× | 2× | **3×** | 1× | 2× |
| CTE, `MATERIALIZED`, setting off | 1× | 2× | 3× | 2× | 2× | 1× | 2× |
| CTE, `MATERIALIZED`, `enable_materialized_cte = 1` | 1× | **1×** | **1×** | **1×** | **1×** | 1× | 2× |
| the same, analyzer off | 1× | 2× | 3× | 2× | 3× | 1× | 2× |
| Scalar uses, `enable_scalar_subquery_optimization = 0` | | | | | | 1× | 2× |

26.11.2.4 and the embedded 26.11.1.1 give the first, third, fifth and sixth rows exactly as above. 26.11 has no analyzer-off mode, so it has no 3×, and there `enable_materialized_cte = 1` works whatever is sent for `enable_analyzer`. On 26.8 the analyzer-off mode is real: `enable_materialized_cte = 1` with `enable_analyzer = 0` is accepted and does nothing (the seventh row), so the word `MATERIALIZED` fails silently there twice over.

### Rows read

The same on all three engines, and the same as on 26.3.

| Use | Inlined | CTE | CTE, `MATERIALIZED`, setting off | CTE, `MATERIALIZED`, `enable_materialized_cte = 1` |
| :-- | --: | --: | --: | --: |
| once | 8 000 000 | 8 000 000 | 8 000 000 | 8 000 000 |
| self-join | 16 000 000 | 16 000 000 | 16 000 000 | 8 002 000 |
| three-way join | 24 000 000 | 24 000 000 | 24 000 000 | 8 003 000 |
| union all | 16 000 000 | 16 000 000 | 16 000 000 | 8 002 000 |
| source and `IN` | 16 000 000 | 16 000 000 | 16 000 000 | 8 002 000 |
| scalar, same text twice | 8 000 001 | 8 000 001 | 8 000 001 | 8 000 001 |
| scalar, two different | 16 000 001 | 16 000 001 | 16 000 001 | 16 000 001 |

The materialized form reads the table once and then its own 1 000-row result once per use.

- A plain CTE and the inlined text are indistinguishable in every cell.
- The scalar exception is by text, not by name: the same scalar subquery twice runs once whether or not a CTE is involved, and stays at once with `enable_scalar_subquery_optimization = 0`. Which mechanism does it was not investigated.
- With the old analyzer on 26.8 (and on 26.3 before it), an `IN` subquery over the subplan runs it one more time than it is written.

### Extra stages that are not extra uses

| Shape | 26.8 | 26.11 | 26.3 (below the baseline) |
| :-- | --: | --: | --: |
| The subplan inside one pass-through `SELECT` | 8 000 000, 1× | 8 000 000, 1× | 8 000 000, 1× |
| Inside three | 8 000 000, 1× | 8 000 000, 1× | 8 000 000, 1× |
| Inside two, with a filter and a projection between | 8 000 000, 1× | 8 000 000, 1× | 8 000 000, 1× |
| The compiler's SQL for `filter → groupBy.agg → filter → agg` (2 `SELECT`s) | 8 000 000, 1× | 8 000 000, 1× | 8 000 000, 1× |

The compiled SQL, from `frame.sql()`:

```sql
SELECT count() AS `c`, ifNull(sum(_chdf_1.`v`), 0) AS `s` FROM (SELECT _chdf_0.`sym` AS `sym`, ifNull(sum(_chdf_0.`qty`), 0) AS `v`, count() AS `n` FROM `exp_e9`.`trades` AS _chdf_0 WHERE (_chdf_0.`qty` < {_chdf_p0:UInt32}) GROUP BY _chdf_0.`sym`) AS _chdf_1 WHERE (_chdf_1.`n` > {_chdf_p1:UInt64})
```

A stage nested in `FROM` is one reference to what is under it. It is run once however deep the nesting.

### Who may turn the setting on

The self-join over a `MATERIALIZED` CTE. The same on 26.8 and 26.11, and the same as on 26.3.

| | no restriction | `readonly = 1` | `readonly = 2` | `readonly = 1`, setting on in the profile |
| :-- | --: | --: | --: | --: |
| No setting sent | 2× | 2× | 2× | 1× |
| `enable_materialized_cte = 1` in the URL | 1× | error 164 | 1× | 1× |
| The same in a `SETTINGS` clause | 1× | error 164 | 1× | 1× |

164 is `READONLY`: "Cannot modify 'enable_materialized_cte' setting in readonly mode". A `readonly = 1` identity gets one execution only if an administrator put the setting in its profile.

## What this means for issue #52

Issue #52 says staging emits more subqueries than it needs. By this measurement an unneeded stage costs SQL text and nothing in rows read: the server reads the table once through any number of nested stages, and the compiler's own staged SQL does. So #52 is a matter of the size and readability of the SQL, not of scan cost. Two limits on that statement: only rows read and marks were measured, not CPU or memory, so a stage that blocks an optimisation the server would otherwise make (a filter that no longer reaches the index, a limit that no longer stops the read) could still cost; and the stages measured were pass-through, a filter, and an aggregate. E9 did not try to fix #52.

What does cost is the opposite case: one subplan *referenced* from two places. When joins and unions are built, every reference to a shared subplan is an execution of it.

## What is not established

- **Time, CPU, memory.** Rows only; the machine is shared.
- **Whether materializing is worth it.** It trades a second scan for holding the result. With 1 000 rows out of 8 million it obviously is; with a subplan that returns most of what it reads it may not be. Not measured.
- **Other engines of sharing.** A temporary table, a view, the query cache (`use_query_cache`), or the client running the subplan first and passing the result as a parameter were not tried.
- **Correctness of `MATERIALIZED` for non-deterministic subplans.** Running once and running twice differ when the subplan calls `now()` or `rand()`. Not tried.
- **ClickHouse Cloud**, where Experimental settings may not be changeable at all.
- **Other versions.** 26.8 and 26.11, and 26.3 below them. The setting is Experimental on all three and may change name, tier or default.
