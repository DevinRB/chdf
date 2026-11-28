# E15: A computed output that takes the name of an input column

Issue #30, decision 0039. Found by the conformance matrix on the branch (run 46046752126), then measured here on the baseline, the one server where the old analyzer still runs, and on the embedded engine.

**Hypothesis.** In a stage written as decision 0039 writes one, with every input column qualified by the stage's alias and no reference by an output alias, an output may take the name of any input column: the qualified reference is never captured, in any clause, under either analyzer.

**Answer.** False on 26.8 with `enable_analyzer = 0`, for one shape. A computed output that takes the name of an input column it does not read makes the old analyzer stop reading that column, unless something has read the column before it meets that output. A computed output after it that reads the column then fails with `UNKNOWN_IDENTIFIER` (code 47). It is always that error and never a wrong row. With the analyzer on, and on the embedded engine where it cannot be turned off, every statement is right.

| A computed output named after an input column | 26.8, analyzer off | 26.8, analyzer on | Embedded 26.11 |
| :-- | :-- | :-- | :-- |
| *that it does not read* | | | |
| two reductions that swap names; nothing else reads either column | **error** | right | right |
| the same, and `HAVING` reads the hidden column | right | right | right |
| the two reductions the other way round | **error** | right | right |
| no grouping: the column is read by a computed output after it | **error** | right | right |
| no grouping: the column is read by a computed output before it | right | right | right |
| two computed outputs that swap names | **error** | right | right |
| the column is read in `WHERE` alone | right | right | right |
| the column is read in `ORDER BY` alone | right | right | right |
| the column is read as an input column under another name, after it | right | right | right |
| the column is read as an input column under another name, before it | right | right | right |
| a computed group key named after a column a reduction reads | **error** | right | right |
| a reduction named after the group key's column | right | right | right |
| two float input columns under each other's names, each then written as its S5 key under `DISTINCT` | **error** | right | right |
| nothing reads the column at all | right | right | right |
| *that it reads itself* | | | |
| another output reads the column after it | right | right | right |
| another output reads the column before it | right | right | right |
| reductions as people write them, with `HAVING` and `ORDER BY` on one | right | right | right |
| two reductions, each reading both columns | right | right | right |
| it reads the column only in the condition of a reduction | right | right | right |
| a swap in which each output reads both columns | right | right | right |
| *the failing shapes in two stages, the names given by one more stage* | | | |
| two reductions that swap names, over internal names | right | right | right |
| no grouping: a reader after it, over internal names | right | right | right |
| *as the printer staged before decision 0039* | | | |
| `select`, `groupBy` and `agg` with the swapped reductions, then a filter on the key | **error** | right | right |
| `select`, then `assign({ price: qty * 2, total: price + qty })` | **error** | right | right |

- *Every cell is four runs or two.* Each statement was asked under both values of `prefer_column_name_to_alias` beside each value of `enable_analyzer`, and the two agree in every row. On the embedded engine `enable_analyzer = 0` is accepted and ignored ("Obsolete since v26.9"), so its column is the new analyzer four times.
- *What the old analyzer does, as far as these show.* It works out which of the table's columns a statement needs. The alias of a computed output hides the table's column of that name from then on, unless the column has been read already: in `WHERE`, `GROUP BY`, `HAVING` or `ORDER BY`, as an input column anywhere in the select list, by an output before it, or by its own expression. This reading is inferred from the fourteen statements of the first group, which it accounts for. It is not from the server's documentation.
- *An output that reads the column itself is right in every position tried.* `(price * 2) AS price` is the common case, and the two fixtures of spec §10 are of this kind.
- *The earlier printer has it too.* Its stages named their outputs after the user's columns, so `sum(_chdf_1.qty) AS price, max(_chdf_1.price) AS qty FROM (…) AS _chdf_1` fails the same way. The last two rows are what `main` compiled for two chains before this change. No fixture had the shape, and the generated plans of `test/reference.test.ts` had never been run on the baseline.

**What decision 0039 took from it.** A computed column takes the name of an input column of its stage that something else in the stage reads only if its own expression reads that column. Otherwise the verb that would give it the name opens a stage, where every input has an internal name. The rule is wider than what fails here, on purpose: a read in `WHERE` or `ORDER BY`, by an input column moved under another name, or by an output before it is right in one stage on 26.8, and the rule opens a stage there too. The narrow rule would rest on the order in which the old analyzer walks a statement. The wide one rests on two things this experiment measured in every position: an output that reads the column itself is right, and a column nothing reads cannot be missed.

## What was run

```
docker run -d --name exp-ch268 -e CLICKHOUSE_SKIP_USER_SETUP=1 -p 28123:8123 clickhouse/clickhouse-server:26.8
CHDF_ENGINE_URL=http://127.0.0.1:28123 node --no-warnings experiments/E15/run.ts     # results/26.8.49.6.json
node --no-warnings experiments/E15/run.ts                                            # results/embedded.json
```

Twenty-four statements, each one `SELECT` over a table of four rows in a database `e15` that the script creates and drops, each under the four combinations of the two settings, each compared with rows worked out by hand. Run on 2026-11-27 on ClickHouse 26.8.49.6, the image the nightly workflow runs as the baseline, and on the embedded engine, chdb 26.11.1.1.

**What it does not show.** The newest release image was not asked: its analyzer cannot be turned off, and the conformance matrix runs the fixtures there. A join, a window, an array join and a lambda have no lowering yet, and each has to be asked again when it gets one.
