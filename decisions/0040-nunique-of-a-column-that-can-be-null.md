# 0040: `nunique` of a column that can be NULL, written as an input column of its stage, is `uniqExactIf(x, x IS NOT NULL)`

2026-11-27 · accepted · issue #30

**Context.** S11 said that `nunique` is `uniqExact`, which passes over NULL (S3). The differential test, run for the first time on the 26.8 baseline, found 1 case in 5 000 that disagrees under the server's defaults, with both analyzers. The case: a table whose one column, `2024` of `Nullable(Int16)`, holds a NULL, then `valueCounts("2024").agg({ n: value.nunique() })`. It printed `SELECT uniqExact(_chdf_1._chdf_a0) … FROM (SELECT _chdf_0.2024 AS _chdf_a0, count() … GROUP BY _chdf_0.2024 …) AS _chdf_1`, which gave 1 where the answer is 0. On 26.8.49.6, `uniqExact(k)` over a subquery whose only `GROUP BY` key, or only `DISTINCT` column, is `k` is rewritten to a count of the subquery's rows (`optimize_uniq_to_count`, on by default). That count includes the NULL group. `main` has it too: any chain that groups by a column that can be NULL, or makes it distinct, and then counts its distinct values over that stage.

**Decision.** `nunique` of an argument that can be NULL and is written as an input column of its stage is `uniqExactIf(x, (x IS NOT NULL))`. Every other argument stays `uniqExact`. A float is already its S5 key, a `where` already makes the argument an `if(…, x, NULL)`, a computed column is already an expression, and a column that cannot be NULL is counted right either way. S11 says so in one sentence.

**Evidence.**

- Experiment E17. On 26.8.49.6, the rewrite counts the NULL group: 3 where 2 values are distinct. It is right in each of these: with the setting off; with two keys; with the argument an expression (`toNullable(k)`, the S5 key, `if(cond, k, NULL)`); as `uniqExactIf(k, k IS NOT NULL)`; and in one stage. For a key that cannot be NULL, the rewrite is right. Under `aggregate_functions_null_for_empty` 0 and 1, the `If` form gives 0 over no rows and is `UInt64`, as the plain form is. The embedded 26.11 is right in every form.
- `test/engine.test.ts`, "S3, S11 [fixture]: nunique of a column that can be NULL counts its values and not its NULL, over a stage grouped by it or made distinct on it, whatever optimize_uniq_to_count says". trades' `venue` holds NYSE, ARCA and two NULLs. Over a grouping by `venue`, over `distinct` venues, over `valueCounts("venue")`, and in one stage, each is 2, under both analyzers and both values of `optimize_uniq_to_count`. On the 26.8 baseline, without the lowering the first is 3 under both analyzers; with it, 2.

**Consequences.**

- Nothing is provisional.
- The SQL of such a `nunique` writes its argument twice, a constant factor. The bound of decision 0039 counts a `nunique` argument three times already.
- If a later server stops the rewrite, or counts only values in it, the plain form would do again; this form is right either way.
