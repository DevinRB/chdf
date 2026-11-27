# E16: A filter that folds to a constant, with the analyzer off

Issue #30, decision 0039. Found by running the generated plans of `test/reference.test.ts` on the baseline with `enable_analyzer = 0`, which had not been done before, and measured here.

**Hypothesis.** A filter that is false for every row returns no row, whatever the table's columns are called and wherever the filter stands.

**Answer.** False on 26.8 with the analyzer off, in two ways. With the analyzer on, and on the embedded engine, it holds in every statement.

**1. A column named like a constant is taken for the filter.** The old analyzer rewrites a `WHERE` or `HAVING` that folds to false into the literal `0` (`EXPLAIN SYNTAX` prints `WHERE 0`, and the plan says `Filter column: 0`), and the filter step then finds its column by that name. If the stage's input has a column named `0`, that column is the filter: every row where it is not zero passes, or the query fails with code 59 where its type cannot be a filter.

Rows returned by `SELECT <column>, x FROM <table> AS _chdf_0 WHERE <predicate>` on 26.8 with the analyzer off, where no row is right. Each table has three rows and one column with the name at the top, 1 in every row:

| Predicate, false for every row | `0` | `false` | `NULL` | `_CAST(0, 'UInt8')` | `CAST(false, 'Bool')` | `1`, `true`, `nan`, `''`, `equals(1, 2)`, `zero` |
| :-- | --: | --: | --: | --: | --: | --: |
| `false` | **3** | **3** | 0 | 0 | 0 | 0 |
| `CAST(false AS Bool)` | **3** | 0 | 0 | 0 | **3** | 0 |
| a parameter that is false | **3** | 0 | 0 | 0 | 0 | 0 |
| a comparison of two parameters, 1 = 2 | **3** | 0 | 0 | 0 | 0 | 0 |
| `(x > 0) AND false` | **3** | 0 | 0 | 0 | 0 | 0 |
| `x IS NULL`, of a column that cannot be NULL | **3** | 0 | 0 | 0 | 0 | 0 |
| the flag form beside an `or`, `({f} = 1 AND x > 0)`, the flag at 0 | **3** | 0 | 0 | **3** | 0 | 0 |
| a list bound empty beside a nullable, `notEmpty(l) AND x IN l` | **3** | 0 | 0 | 0 | 0 | 0 |
| a list bound empty, `x IN l` | **3** | 0 | 0 | 0 | 0 | 0 |
| `NULL` | **3** | 0 | **3** | 0 | 0 | 0 |

- *It is by the text.* A bare `false` is also taken by a column named `false`, a bare `NULL` by one named `NULL`, `CAST(false AS Bool)` by one named `CAST(false, 'Bool')`, and a parameter, which the server substitutes as `_CAST(0, 'UInt8')`, by a column whose name is that very text. 26.8 with the analyzer off names every expression by its text and takes an existing column of that name for it.
- *What folds is ordinary.* `isNull()` of a column that cannot be NULL, a list that happens to be empty, an optional parameter's flag at 0: none is an unusual thing to write.
- *After a grouping too.* `GROUP BY` the column named `0` with `HAVING false` returns the group. A `count()` of every row with `HAVING false` is wrong on such a table though the statement names no column.
- *Over internal names it is right wherever the column named `0` can be a filter.* The table read by a stage that only moves its columns to `_chdf_a0`, `_chdf_a1`, and the same ten predicates in the stage above, as `WHERE`, and as `HAVING` after a grouping by the moved column: no row, under both analyzers and both values of `prefer_column_name_to_alias`, with the column a `UInt8`.
- *Where it cannot be a filter, the query fails.* With the column named `0` a `String`, all ten fail with code 59, `Invalid type for filter in WHERE: String`, with the analyzer off. The old analyzer carries a constant filter down into the inner `SELECT` and leaves it in the outer one too: `EXPLAIN SYNTAX` prints `WHERE 0` in both. In the inner one the column named `0` is the filter again. A `UInt8` lets through there whatever it lets through, and the outer filter still removes every row, which is why that case is right. A `String` cannot be a filter at all. It is an error and never a wrong row (issue #162).
- *A filter that folds to true is dropped, and is right.* So is a constant inside an expression that does not fold.

**2. A filter after a grouping with no key is moved in front of it.** On a table whose columns have ordinary names, 26.8 with the analyzer off answers `SELECT count() AS n FROM t HAVING false` with one row, `n = 0`. The old analyzer moves a `HAVING` that names no aggregate before the aggregation (`EXPLAIN SYNTAX` prints `WHERE 0`), and a grouping with no key over no rows still gives its one row.

| A filter after `count()` with no key | 26.8, analyzer off | 26.8, analyzer on | Embedded 26.11 |
| :-- | :-- | :-- | :-- |
| `HAVING false` | **one row, where none is right** | right | right |
| a `HAVING` that names a reduction: `count() IS NULL`, `count() > 5`, `count() > 2`, and the flag form over one, at 0 and at 1 | right | right | right |
| a keyed grouping with `HAVING false` | right | right | right |
| the filter in a stage of its own, over internal names: `false`, a parameter false and true, `n IS NULL`, `n > 5`, `n > 2`, and with `ORDER BY` and `LIMIT` | right | right | right |

**What decision 0039 took from it.** Two rules. A table is read in the stage that uses it only if no column the frame declares for it has a name an expression could have: a name is safe when it is an identifier and not a word the server reads as a literal. Otherwise the scan is a stage of its own that moves each column to an internal name. And a filter after a grouping with no key opens a stage: there is no `HAVING` after one. Both are wider than what fails here, on purpose: which names are caught and which predicates fold is the server's to decide, and the rules do not depend on it. The first rule turns every wrong row into the right ones or into the error above, and what it leaves is a known limit (spec §17, issue #162): nothing that stops the old analyzer from carrying a filter into the inner `SELECT` leaves the new one free to carry it to the table's key.

## What was run

```
docker run -d --name exp-ch268 -e CLICKHOUSE_SKIP_USER_SETUP=1 -p 28123:8123 clickhouse/clickhouse-server:26.8
CHDF_ENGINE_URL=http://127.0.0.1:28123 node --no-warnings experiments/E16/run.ts     # results/26.8.49.6.json
node --no-warnings experiments/E16/run.ts                                            # results/embedded.json
```

Eleven tables of three rows, one for each column name, one more whose column named `0` is a `String`, and one with ordinary names, in a database `e16` that the script creates and drops. Ten predicates on each of the eleven under both analyzers; the same ten over internal names, with the column named `0` a `UInt8` and a `String`, under the four combinations of the two settings; four statements with `HAVING`; fourteen after a grouping with no key. Run on 2026-11-27 on ClickHouse 26.8.49.6 and on the embedded engine, chdb 26.11.1.1, where `enable_analyzer = 0` is accepted and ignored and every statement is right.

**What it does not show.** A table that has a column named `0` which the frame does not declare: experiment E18 measured it, and a statement that names no column of the table is wrong there with the analyzer off, as the `count()` above was. A spelling of the filter that the old analyzer would not carry down and the new one would. The newest release image, where the analyzer cannot be turned off.
