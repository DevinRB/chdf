# E17: `nunique` of a column that can be NULL, over a stage grouped by it

Issue #30, decision 0040. Found by running the generated plans of `test/reference.test.ts` on the baseline, which had not been done before: one case in 5 000, under the server's defaults.

**Hypothesis.** `uniqExact(x)` counts the distinct values of `x` that are not NULL, wherever `x` comes from (S3, S11).

**Answer.** False on 26.8, under its defaults and with either analyzer, when `x` is the only key a subquery groups by, or its only `DISTINCT` column, and can be NULL. The server rewrites the `uniqExact` to a count of the subquery's rows (`optimize_uniq_to_count`, on by default), and the NULL group is one of them. On the embedded engine, 26.11, every statement is right.

Five rows: `k` is NULL, NULL, 3, 3, −1, `s` is NULL, NULL, 'a', 'a', 'b' and the float `f` is NULL, NULL, 0.5, 0.5, 2. Two values are distinct in each.

| Statement | 26.8, the rewrite on (the default), either analyzer | 26.8, the rewrite off | Embedded 26.11 |
| :-- | --: | --: | --: |
| `uniqExact(k)` over a stage grouped by `k` | **3** | 2 | 2 |
| the same, the grouped stage sorted | **3** | 2 | 2 |
| `uniqExact(k)` over `SELECT DISTINCT k` | **3** | 2 | 2 |
| `uniqExact(s)`, a `String`, over a stage grouped by `s` | **3** | 2 | 2 |
| `uniqExact(k)` with a key of its own, over a stage grouped by `k` | **3** | 2 | 2 |
| `uniqExact(k)` over a stage grouped by `k` and `s` | 2 | 2 | 2 |
| `uniqExact(k)` in the stage that reads the table | 2 | 2 | 2 |
| `count(k)` over a stage grouped by `k` | 2 | 2 | 2 |
| `uniqExact(x)`, which cannot be NULL, over a stage grouped by `x` (five values) | 5 | 5 | 5 |
| `uniqExactIf(k, k IS NOT NULL)` over a stage grouped by `k`, and over `SELECT DISTINCT k` | 2 | 2 | 2 |
| `uniqExact(toNullable(k))` over a stage grouped by `k` | 2 | 2 | 2 |
| `uniqExact` of the S5 key of `f`, a float, over a stage grouped by that key | 2 | 2 | 2 |
| `uniqExact(if(cond, k, NULL))`, a reduction with a `where`, over a stage grouped by `k` | 2 | 2 | 2 |

- *The rewrite is right for a key that cannot be NULL.* The count of groups is the count of values. It is wrong only by the NULL group.
- *It matches a column and nothing else.* An argument that is an expression is left alone: `toNullable(k)`, the S5 key of a float, the `if` a `where` makes. So is a subquery with a second key.
- *Over no rows both spellings are 0, and `UInt64`*, under `aggregate_functions_null_for_empty` 0 and 1.
- *The earlier printer has it too*, wherever a `nunique` reads the key of the stage below: `valueCounts(k)` or `groupBy(k)` or `distinct()` followed by an `agg`.

**What decision 0040 took from it.** `nunique` of an argument that can be NULL and is written as an input column of its stage is `uniqExactIf(x, x IS NOT NULL)`, which says what `uniqExact` means and is not a function the rewrite knows. Every other argument is already an expression, or cannot be NULL, and stays as it was.

## What was run

```
docker run -d --name exp-ch268 -e CLICKHOUSE_SKIP_USER_SETUP=1 -p 28123:8123 clickhouse/clickhouse-server:26.8
CHDF_ENGINE_URL=http://127.0.0.1:28123 node --no-warnings experiments/E17/run.ts     # results/26.8.49.6.json
node --no-warnings experiments/E17/run.ts                                            # results/embedded.json
```

Fourteen statements over five rows in a database `e17` that the script creates and drops, each under both values of `enable_analyzer` and of `optimize_uniq_to_count`, and one over no rows under both values of `aggregate_functions_null_for_empty`. Run on 2026-11-27 on ClickHouse 26.8.49.6 and on the embedded engine, chdb 26.11.1.1.

**What it does not show.** Which release fixed it: 26.11 is right and 26.8.49.6 is not, and nothing between was asked. The other `uniq` functions, which chdf does not write. Whether to report it: 26.8 is a supported release, and that is the owner's to decide.
