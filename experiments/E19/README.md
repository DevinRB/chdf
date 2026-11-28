# E19: Reductions of scope `none`, on every reference server

Issue #31 (A9), for decision 0041. Spec §5.3; S3, S4, S5, S11, S12, and S21 as far as one kernel's joint sample goes.

**Hypothesis.** For each kernel and combinator set of scope `none` there is SQL that gives what the rules say over every input, on the embedded engine, on 26.8 under both analyzers and on the newest release, whatever `aggregate_functions_null_for_empty` says, whether the input is `Nullable` or not, and whether the server has compiled the expression or not.

**Answer.** Yes, for every input whose values a `Float64` holds exactly. Each proposed form below was right in every statement on all three engines, under every profile. No profile changed any answer, so the forms do not rest on a setting. Two things are not right, and both come from the server taking a value as a `Float64` before it computes:

- the variance, standard deviation and covariance of integers past 2^53, and of a decimal with more significant digits than a `Float64` holds. The values 2^53 + 1 and 2^53 + 3 have a sample variance of 2, and every engine gives 8. Two `Decimal(38, 10)` values 10^27 + 0.1 and 10^27 + 0.3 have a sample variance of 0.02, and every engine gives 0;
- the median (`quantileExactInclusive`, the lowering `main` has today) of `Int64` values: 0 where -0.5 is due at the ends of the type, and 2^53 where 2^53 + 2 is due past 2^53. The function refuses `Int128` arguments.

Integers summed exactly in 256 bits, n·Σx² − (Σx)² over n(n − 1), give the right variance for every integer type up to 64 bits (the candidate "exact over Int256"). Nothing here gives it for a wide decimal.

## The proposed forms

`x` is the argument as the printer writes it: a column qualified by the stage's alias, or `if(c, x, NULL)` under `.where(c)`, with the condition's value a parameter. `key(x)` is the S5 key of a float, `if(isNaN(x), nan, x + 0)`, inside `toFloat32` for a `Float32`. For any other type `key(x)` is `x`. `wide(x)` is `toInt256(x)`, or `toUInt256(x)` for an unsigned integer, and `x` for anything else. `joint` is the number of rows where neither argument is NULL. It is written over what can be NULL only:

- `countIf((x IS NOT NULL) AND (y IS NOT NULL))` when both can be;
- `count(x)` when only `x` can be, or `count(y)` when only `y` can be;
- `count()` when neither can be.

`weights` are the weights of the joint sample: `sumIf(wide(w), x IS NOT NULL)` where `x` can be NULL, and `sum(wide(w))` otherwise. `k` and `p` are parameters.

| Kernel | Plain, and under `.where` | Under `.distinct()`, and under both |
| :-- | :-- | :-- |
| `count(x)` | `count(x)` | `uniqExact(key(x))`, which is `nunique` |
| `sum` | `ifNull(sum(x), 0)` | `ifNull(sumDistinct(key(x)), 0)` |
| `sumOrNull()` | `sumOrNull(x)` | `sumDistinctOrNull(key(x))` |
| `sum({ minCount: k })` | `if(count(x) >= {k:UInt64}, ifNull(sum(x), 0), NULL)` | `if(uniqExact(key(x)) >= {k:UInt64}, ifNull(sumDistinct(key(x)), 0), NULL)` |
| `mean` | `avgOrNull(x)`, the integers widened as `main` widens them | `avgDistinctOrNull(key(x))`, widened the same way |
| `min`, `max` | `minOrNull(x)`, `maxOrNull(x)` | the same: distinct values have the same least and greatest |
| `nunique` | as `main` writes it | the same |
| `quantile` (`median` here) | `quantileExactInclusiveOrNull({p:Float64})(x)` | `quantileExactInclusiveDistinctOrNull({p:Float64})(key(x))` |
| `var`, ddof 1 | `if(count(x) >= 2, varSampStable(x), NULL)` | `if(uniqExact(key(x)) >= 2, varSampStableDistinct(key(x)), NULL)` |
| `var`, ddof 0 | `if(count(x) >= 1, varPopStable(x), NULL)` | `if(uniqExact(key(x)) >= 1, varPopStableDistinct(key(x)), NULL)` |
| `std` | as `var`, with `stddevSampStable` and `stddevPopStable` | as `var` |
| `cov`, ddof 1 and 0 | `if(joint >= 2, covarSampStable(x, y), NULL)`, `if(joint >= 1, covarPopStable(x, y), NULL)` | over distinct pairs: `if(uniqExact(key(x), key(y)) >= 2, covarSampStableDistinct(key(x), key(y)), NULL)`, and the like |
| `corr` | `if(joint >= 2, corrStable(x, y), NULL)` | `if(uniqExact(key(x), key(y)) >= 2, corrStableDistinct(key(x), key(y)), NULL)` |
| `wavg(w)` | `if(weights = 0, NULL, avgWeighted(wide(x), wide(w)))` | none: the weights of distinct pairs cannot be summed to guard zero, and `avgWeightedDistinctOrNull` gives `-inf` there |

What the alternatives show:

- `varSampStable`, `covarSampStable` and `corrStable` alone give `inf` for one value or one pair, and `varPopStable` gives `inf` for none, under both values of `aggregate_functions_null_for_empty`: the count guard is needed.
- `avgWeighted` of `Int64` multiplies in 64 bits: two rows of 2^63 − 1 weighted by themselves give −1. Over 256 bits it is right, past 2^53 too. Alone it gives `-inf` where the weights sum to 0, and `nan` where they are all 0.
- `avgDistinctOrNull(x)` without the S5 key counts −0 and 0 as two values: 0.75 where 1 is due. `sumDistinct` without the key was right on every input, because adding a second zero or a second NaN changes no sum. The key is proposed anyway, so that one rule holds under `.distinct()`.
- `avgDistinctOrNull` and `avgOrNullDistinct` agree, and so do `sumDistinctOrNull` and `sumOrNullDistinct`, empty and not.
- The `-Distinct` forms with two arguments (`covarSampStableDistinct`, `corrStableDistinct`, `avgWeightedDistinct`, and `uniqExact(a, b)`) take distinct pairs. A row with NULL in either argument is skipped.

## The full table

Each row is one form, summed over its profiles. A statement is one input on one table, grouped or not, under one profile.

| Kernel | Combinators | Form | Embedded 26.11.1.1 | 26.8.49.6 | 26.11.4.11 | What was not right |
| :-- | :-- | :-- | --: | --: | --: | :-- |
| count | none | **proposed** `count(x)` | 340 right | 680 right | 340 right |  |
| count | where | **proposed** `count(x)` | 340 right | 680 right | 340 right |  |
| count | distinct | **proposed** `uniqExact(key(x))` | 140 right | 280 right | 140 right |  |
| count | where+distinct | **proposed** `uniqExact(key(x))` | 140 right | 280 right | 140 right |  |
| sum | none | **proposed** `ifNull(sum(x), 0)` | 320 right | 640 right | 320 right |  |
| sum | where | **proposed** `ifNull(sum(x), 0)` | 320 right | 640 right | 320 right |  |
| sum | distinct | **proposed** `ifNull(sumDistinct(key(x)), 0)` | 140 right | 280 right | 140 right |  |
| sum | distinct | `ifNull(sumDistinct(x), 0)` | 140 right | 280 right | 140 right |  |
| sum | where+distinct | **proposed** `ifNull(sumDistinct(key(x)), 0)` | 140 right | 280 right | 140 right |  |
| sum | where+distinct | `ifNull(sumDistinct(x), 0)` | 140 right | 280 right | 140 right |  |
| sumOrNull | none | **proposed** `sumOrNull(x)` | 320 right | 640 right | 320 right |  |
| sumOrNull | where | **proposed** `sumOrNull(x)` | 320 right | 640 right | 320 right |  |
| sumOrNull | distinct | **proposed** `sumDistinctOrNull(key(x))` | 140 right | 280 right | 140 right |  |
| sumOrNull | distinct | `sumOrNullDistinct(key(x))` | 140 right | 280 right | 140 right |  |
| sumOrNull | where+distinct | **proposed** `sumDistinctOrNull(key(x))` | 140 right | 280 right | 140 right |  |
| sumOrNull | where+distinct | `sumOrNullDistinct(key(x))` | 140 right | 280 right | 140 right |  |
| sumMin2 | none | **proposed** `if(count(x) >= k, ifNull(sum(x), 0), NULL)` | 320 right | 640 right | 320 right |  |
| sumMin2 | where | **proposed** `if(count(x) >= k, ifNull(sum(x), 0), NULL)` | 320 right | 640 right | 320 right |  |
| sumMin2 | distinct | **proposed** `if(uniqExact(key(x)) >= k, ifNull(sumDistinct(key(x)), 0), NULL)` | 140 right | 280 right | 140 right |  |
| sumMin2 | where+distinct | **proposed** `if(uniqExact(key(x)) >= k, ifNull(sumDistinct(key(x)), 0), NULL)` | 140 right | 280 right | 140 right |  |
| mean | none | **proposed** `avgOrNull(x)` | 300 right | 600 right | 300 right |  |
| mean | where | **proposed** `avgOrNull(x)` | 300 right | 600 right | 300 right |  |
| mean | distinct | **proposed** `avgDistinctOrNull(key(x))` | 140 right | 280 right | 140 right |  |
| mean | distinct | `avgOrNullDistinct(key(x))` | 140 right | 280 right | 140 right |  |
| mean | distinct | `avgDistinctOrNull(x)` | **120 of 140** | **240 of 280** | **120 of 140** | repeats and both zeros: "0.75" |
| mean | where+distinct | **proposed** `avgDistinctOrNull(key(x))` | 140 right | 280 right | 140 right |  |
| mean | where+distinct | `avgOrNullDistinct(key(x))` | 140 right | 280 right | 140 right |  |
| mean | where+distinct | `avgDistinctOrNull(x)` | **120 of 140** | **240 of 280** | **120 of 140** | repeats and both zeros: "0.75" |
| min | none | **proposed** `minOrNull(x)` | 320 right | 640 right | 320 right |  |
| min | where | **proposed** `minOrNull(x)` | 320 right | 640 right | 320 right |  |
| min | distinct | **proposed** `minOrNull(x)` | 140 right | 280 right | 140 right |  |
| min | where+distinct | **proposed** `minOrNull(x)` | 140 right | 280 right | 140 right |  |
| max | none | **proposed** `maxOrNull(x)` | 320 right | 640 right | 320 right |  |
| max | where | **proposed** `maxOrNull(x)` | 320 right | 640 right | 320 right |  |
| max | distinct | **proposed** `maxOrNull(x)` | 140 right | 280 right | 140 right |  |
| max | where+distinct | **proposed** `maxOrNull(x)` | 140 right | 280 right | 140 right |  |
| nunique | none | **proposed** `uniqExact(key(x))` | 340 right | 680 right | 340 right |  |
| nunique | where | **proposed** `uniqExact(key(x))` | 340 right | 680 right | 340 right |  |
| nunique | distinct | **proposed** `uniqExact(key(x))` | 140 right | 280 right | 140 right |  |
| nunique | where+distinct | **proposed** `uniqExact(key(x))` | 140 right | 280 right | 140 right |  |
| median | none | **proposed** `quantileExactInclusiveOrNull(p)(x)` | **260 of 300** | **520 of 600** | **260 of 300** | Int64 at its ends: "0"; Int64 past 2^53: "9007199254740992" |
| median | where | **proposed** `quantileExactInclusiveOrNull(p)(x)` | **260 of 300** | **520 of 600** | **260 of 300** | Int64 at its ends: "0"; Int64 past 2^53: "9007199254740992" |
| median | distinct | **proposed** `quantileExactInclusiveDistinctOrNull(p)(key(x))` | 140 right | 280 right | 140 right |  |
| median | where+distinct | **proposed** `quantileExactInclusiveDistinctOrNull(p)(key(x))` | 140 right | 280 right | 140 right |  |
| var1 | none | **proposed** `if(count(x) >= 2, varSampStable(x), NULL)` | **300 of 340** | **600 of 680** | **300 of 340** | Int64 past 2^53: "8"; Decimal(38, 10) past Float64: "0" |
| var1 | none | `varSampStable(x)` | **280 of 340** | **560 of 680** | **280 of 340** | one value: "inf"; Int64 past 2^53: "8"; Decimal(38, 10) past Float64: "0" |
| var1 | none | `exact over Int256 for an integer, else if(count(x) >= 2, varSampStable(x), NULL)` | **320 of 340** | **640 of 680** | **320 of 340** | Decimal(38, 10) past Float64: "0" |
| var1 | where | **proposed** `if(count(x) >= 2, varSampStable(x), NULL)` | **300 of 340** | **600 of 680** | **300 of 340** | Int64 past 2^53: "8"; Decimal(38, 10) past Float64: "0" |
| var1 | where | `varSampStable(x)` | **280 of 340** | **560 of 680** | **280 of 340** | one value: "inf"; Int64 past 2^53: "8"; Decimal(38, 10) past Float64: "0" |
| var1 | where | `exact over Int256 for an integer, else if(count(x) >= 2, varSampStable(x), NULL)` | **320 of 340** | **640 of 680** | **320 of 340** | Decimal(38, 10) past Float64: "0" |
| var1 | distinct | **proposed** `if(uniqExact(key(x)) >= 2, varSampStableDistinct(key(x)), NULL)` | 140 right | 280 right | 140 right |  |
| var1 | where+distinct | **proposed** `if(uniqExact(key(x)) >= 2, varSampStableDistinct(key(x)), NULL)` | 140 right | 280 right | 140 right |  |
| var0 | none | **proposed** `if(count(x) >= 1, varPopStable(x), NULL)` | **300 of 340** | **600 of 680** | **300 of 340** | Int64 past 2^53: "4"; Decimal(38, 10) past Float64: "0" |
| var0 | none | `varPopStable(x)` | **300 of 340** | **600 of 680** | **300 of 340** | Int64 past 2^53: "4"; Decimal(38, 10) past Float64: "0" |
| var0 | where | **proposed** `if(count(x) >= 1, varPopStable(x), NULL)` | **300 of 340** | **600 of 680** | **300 of 340** | Int64 past 2^53: "4"; Decimal(38, 10) past Float64: "0" |
| var0 | where | `varPopStable(x)` | **300 of 340** | **600 of 680** | **300 of 340** | Int64 past 2^53: "4"; Decimal(38, 10) past Float64: "0" |
| var0 | distinct | **proposed** `if(uniqExact(key(x)) >= 1, varPopStableDistinct(key(x)), NULL)` | 140 right | 280 right | 140 right |  |
| var0 | where+distinct | **proposed** `if(uniqExact(key(x)) >= 1, varPopStableDistinct(key(x)), NULL)` | 140 right | 280 right | 140 right |  |
| std1 | none | **proposed** `if(count(x) >= 2, stddevSampStable(x), NULL)` | **300 of 340** | **600 of 680** | **300 of 340** | Int64 past 2^53: "2.8284271247461903"; Decimal(38, 10) past Float64: "0" |
| std1 | where | **proposed** `if(count(x) >= 2, stddevSampStable(x), NULL)` | **300 of 340** | **600 of 680** | **300 of 340** | Int64 past 2^53: "2.8284271247461903"; Decimal(38, 10) past Float64: "0" |
| std1 | distinct | **proposed** `if(uniqExact(key(x)) >= 2, stddevSampStableDistinct(key(x)), NULL)` | 140 right | 280 right | 140 right |  |
| std1 | where+distinct | **proposed** `if(uniqExact(key(x)) >= 2, stddevSampStableDistinct(key(x)), NULL)` | 140 right | 280 right | 140 right |  |
| std0 | none | **proposed** `if(count(x) >= 1, stddevPopStable(x), NULL)` | **300 of 340** | **600 of 680** | **300 of 340** | Int64 past 2^53: "2"; Decimal(38, 10) past Float64: "0" |
| std0 | where | **proposed** `if(count(x) >= 1, stddevPopStable(x), NULL)` | **300 of 340** | **600 of 680** | **300 of 340** | Int64 past 2^53: "2"; Decimal(38, 10) past Float64: "0" |
| std0 | distinct | **proposed** `if(uniqExact(key(x)) >= 1, stddevPopStableDistinct(key(x)), NULL)` | 140 right | 280 right | 140 right |  |
| std0 | where+distinct | **proposed** `if(uniqExact(key(x)) >= 1, stddevPopStableDistinct(key(x)), NULL)` | 140 right | 280 right | 140 right |  |
| cov1 | none | **proposed** `if(joint >= 2, covarSampStable(x, y), NULL)` | **260 of 280** | **520 of 560** | **260 of 280** | Int64 past 2^53: "8" |
| cov1 | none | `covarSampStable(x, y)` | **240 of 280** | **480 of 560** | **240 of 280** | one pair: "inf"; Int64 past 2^53: "8" |
| cov1 | where | **proposed** `if(joint >= 2, covarSampStable(x, y), NULL)` | **260 of 280** | **520 of 560** | **260 of 280** | Int64 past 2^53: "8" |
| cov1 | where | `covarSampStable(x, y)` | **240 of 280** | **480 of 560** | **240 of 280** | one pair: "inf"; Int64 past 2^53: "8" |
| cov1 | distinct | **proposed** `if(uniqExact(kx, ky) >= 2, covarSampStableDistinct(kx, ky), NULL)` | 120 right | 240 right | 120 right |  |
| cov1 | where+distinct | **proposed** `if(uniqExact(kx, ky) >= 2, covarSampStableDistinct(kx, ky), NULL)` | 120 right | 240 right | 120 right |  |
| cov0 | none | **proposed** `if(joint >= 1, covarPopStable(x, y), NULL)` | **260 of 280** | **520 of 560** | **260 of 280** | Int64 past 2^53: "4" |
| cov0 | where | **proposed** `if(joint >= 1, covarPopStable(x, y), NULL)` | **260 of 280** | **520 of 560** | **260 of 280** | Int64 past 2^53: "4" |
| cov0 | distinct | **proposed** `if(uniqExact(kx, ky) >= 1, covarPopStableDistinct(kx, ky), NULL)` | 120 right | 240 right | 120 right |  |
| cov0 | where+distinct | **proposed** `if(uniqExact(kx, ky) >= 1, covarPopStableDistinct(kx, ky), NULL)` | 120 right | 240 right | 120 right |  |
| corr | none | **proposed** `if(joint >= 2, corrStable(x, y), NULL)` | 280 right | 560 right | 280 right |  |
| corr | none | `corrStable(x, y)` | **260 of 280** | **520 of 560** | **260 of 280** | one pair: "inf" |
| corr | where | **proposed** `if(joint >= 2, corrStable(x, y), NULL)` | 280 right | 560 right | 280 right |  |
| corr | where | `corrStable(x, y)` | **260 of 280** | **520 of 560** | **260 of 280** | one pair: "inf" |
| corr | distinct | **proposed** `if(uniqExact(kx, ky) >= 2, corrStableDistinct(kx, ky), NULL)` | 120 right | 240 right | 120 right |  |
| corr | distinct | `if(uniqExact(x, y) >= 2, corrStableDistinct(x, y), NULL)` | 120 right | 240 right | 120 right |  |
| corr | where+distinct | **proposed** `if(uniqExact(kx, ky) >= 2, corrStableDistinct(kx, ky), NULL)` | 120 right | 240 right | 120 right |  |
| corr | where+distinct | `if(uniqExact(x, y) >= 2, corrStableDistinct(x, y), NULL)` | 120 right | 240 right | 120 right |  |
| wavg | none | **proposed** `if(joint weights = 0, NULL, avgWeighted(wide x, wide w))` | 280 right | 560 right | 280 right |  |
| wavg | none | `avgWeightedOrNull(x, w)` | **180 of 280** | **360 of 560** | **180 of 280** | weights that sum to zero: "-inf"; zero weights: "nan"; Int64 at its top, as weight too: "-1" |
| wavg | none | `avgWeightedOrNull(wide x, wide w)` | **240 of 280** | **480 of 560** | **240 of 280** | weights that sum to zero: "-inf"; zero weights: "nan" |
| wavg | where | **proposed** `if(joint weights = 0, NULL, avgWeighted(wide x, wide w))` | 280 right | 560 right | 280 right |  |
| wavg | where | `avgWeightedOrNull(x, w)` | **180 of 280** | **360 of 560** | **180 of 280** | weights that sum to zero: "-inf"; zero weights: "nan"; Int64 at its top, as weight too: "-1" |
| wavg | where | `avgWeightedOrNull(wide x, wide w)` | **240 of 280** | **480 of 560** | **240 of 280** | weights that sum to zero: "-inf"; zero weights: "nan" |
| wavg | distinct | `avgWeightedDistinctOrNull(kx, kw)` | **100 of 120** | **200 of 240** | **100 of 120** | weights that sum to zero: "-inf" |
| wavg | where+distinct | `avgWeightedDistinctOrNull(kx, kw)` | **100 of 120** | **200 of 240** | **100 of 120** | weights that sum to zero: "-inf" |

## What the expected values decide

The rules are silent on these. The expected values above take the recommendation, and the alternative is named:

- *Fewer than ddof + 1 values is NULL.* `var` and `std` with ddof 0 of one value are 0, and `cov` with ddof 0 of one pair is 0. The alternative reads S12's "fewer than two values gives NULL" whatever ddof is: the only difference is one value. `corr` is NULL below two pairs.
- *`corr` where one side does not vary is NaN*, as every engine gives it and as pandas does. The alternative is NULL, which takes two more variances over the joint sample.
- *`wavg` with zero total weight is NULL*, and so is `wavg` with no weights at all. The alternative is the server's `nan` or `±inf`.
- *An infinity among the values makes every variance NaN*, as IEEE arithmetic does: a deviation from an infinite mean is inf − inf.
- *The sample of a two-argument kernel is joint* (S21): a row counts where neither argument is NULL. Every engine's kernel already skips such a row, and only the guard's count had to be written so.

## What was run

```
node --no-warnings experiments/E19/run.ts                                                 # results/embedded.json
NO_PROXY=127.0.0.1 CHDF_ENGINE_URL=http://127.0.0.1:28123 node --no-warnings experiments/E19/run.ts   # results/26.8.49.6.json
NO_PROXY=127.0.0.1 CHDF_ENGINE_URL=http://127.0.0.1:28141 node --no-warnings experiments/E19/run.ts   # results/26.11.4.11.json
```

Every candidate was asked over every input of its kind:

- **One argument:** no rows; only NULL; one value; two equal values; ordinary values with a NULL, not `Nullable`, as `Float32` and as `Decimal(18, 4)`; a NaN among values; only NaN, of two bit patterns; both zeros; an infinity; `Int64`, `UInt64` and `Int8` at their ends; `Int64` past 2^53; `Decimal(38, 10)` past what a `Float64` holds.
- **Two arguments:** no rows; only NULL pairs; a NULL in one argument and not the other; one pair; ordinary pairs, `Nullable`, not, and `Int32`; one side that does not vary; a NaN; weights that sum to zero; zero weights; `Int64` at its top as weight too; `UInt64` at its ends; `Int64` past 2^53.
- **Under `.distinct()`:** repeats and both zeros; two NaNs of other bits and a value; a repeated pair; pairs equal but for the sign of a zero; and the empty, the NULL and the one-value inputs.

Each was asked on a Memory and a MergeTree table, without a group key and grouped by `g`, plain and under `.where`. Under `.where` the table also held rows the condition removes, values that would change every answer (1000, NaN), and the expected value is the plain one. Grouped over no kept rows, the group exists and gives the empty result of S4.

The profiles:

- Every server: its defaults, with `aggregate_functions_null_for_empty` 0 and 1, each again with `min_count_to_compile_expression = 0` and `min_count_to_compile_aggregate_expression = 0`, which compile everything at first sight (E18).
- 26.8: all of that with `enable_analyzer` 1 and 0.
- Every server: `optimize_syntax_fuse_functions = 0`, under each analyzer the server has. It is on by default on both servers, as are `optimize_rewrite_sum_if_to_count_if`, `optimize_arithmetic_operations_in_aggregate_functions`, `optimize_normalize_count_variants`, `optimize_trivial_count_query`, `optimize_injective_functions_inside_uniq` and `optimize_uniq_to_count`. `count_distinct_implementation` is `uniqExact`, and no form here writes `count(DISTINCT …)`, which follows that setting.

Each answer's type was recorded as the server describes it (`TabSeparatedWithNamesAndTypes`). The types are in the results.

Run on 2026-11-28 on ClickHouse 26.8.49.6 and 26.11.4.11 in containers of their own, and on the embedded engine, chdb 26.11.1.1, where `enable_analyzer = 0` is accepted and ignored. The expected values are written in `run.ts` beside the arithmetic they come from. A float is compared to 12 significant places, and a value the result type holds exactly is compared exactly.

**What it does not show.**

- The window scopes. chdf writes no SQL for them, so nothing here establishes a window cell.
- `first`, `last` and `ewm`, which wait for A7's check of a total order (S1, L7).
- A decimal `mean`, `wavg` or quantile, which wait for S13 (A10) and O-5.
- `Int128` and `Int256` arguments of `var`, `std`, `cov` and `corr`: their squares do not fit 256 bits.
- `transform_null_in`, which no form here uses.
- A server that has not met a statement before, apart from what `min_count_to_compile_aggregate_expression = 0` says of one that compiles at first sight.
- Approximate variants (S11's `approx`), which are not built.
