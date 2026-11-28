# E19: Reductions of scope `none`, on every reference server

Issue #31 (A9), for decision 0041. Spec §5.3; S3, S4, S5, S11, S12, and S21 as far as one kernel's joint sample goes.

**Hypothesis.** For each kernel and combinator set of scope `none` there is SQL that gives what the rules say over every input, on the embedded engine, on 26.8 under both analyzers and on the newest release, whatever `aggregate_functions_null_for_empty` says, whether the input is `Nullable` or not, and whether the server has compiled the expression or not.

**Answer.** Yes, for every input whose values a `Float64` holds exactly. Over those inputs each proposed form below was right in every statement on all three engines, under every profile. A run asks every candidate over every input: 33 320 statements on the embedded engine and on 26.11.4.11, and 66 640 on 26.8.49.6, which has two analyzers. No profile changed the answer of a proposed form, so the forms do not rest on a setting. What is not right is of two kinds, and §17 lists both. First, the server takes a value as a `Float64` before it computes, which decision 0041 makes the rule (S11, S12):

- the variance, standard deviation and covariance of integers past 2^53, and of a decimal with more significant digits than a `Float64` holds. The values 2^53 + 1 and 2^53 + 3 have a sample variance of 2, and every engine gives 8. Two `Decimal(38, 10)` values 10^27 + 0.1 and 10^27 + 0.3 have a sample variance of 0.02, and every engine gives 0. Two `UInt128` values one apart are one `Float64`, so their covariance comes back 0 and their correlation NaN;
- the median (`quantileExactInclusive`) of `Int64` values: 0 where −0.5 is due at the ends of the type, and 2^53 where 2^53 + 2 is due past 2^53. The function refuses `Int128` arguments;
- the weighted average of integers past 2^53. The values 7 and 3 weighted by −(2^63 − 1) and 2^63 − 2 are 2^65 − 1 by the exact sums, and every engine gives −inf: each weight is 2^63 as a `Float64`, and the two cancel. The section on integers inside `avgWeighted` below is about this.

Second, the statistics are computed in `Float64` from deviations, and each deviation is taken from a mean that is itself a `Float64`:

- values far from zero and close to each other lose digits. The `Int32` values 2147483647, 2147483647 and 2147483646 have a population variance of 2/9, and every engine gives 0.22222224871317545: seven places. A `Float64` holds each value exactly; it is the mean, 2^31 − 4/3, that it holds only to seven places past the point. The candidate "exact over Int256" is right here;
- a spread too small to square is lost. The correlation of 0 and 5e-324 with −2.25 and −7.75 is −1, and every engine gives −inf: the squared deviation of the first is no `Float64`, so the variance is 0 and the covariance is not.

Integers summed exactly in 256 bits, n·Σx² − (Σx)² over n(n − 1), give the right variance for every integer type up to 64 bits (the candidate "exact over Int256"). Two integers of up to 64 bits multiplied and summed in 256 bits give the weighted average of the exact sums (the candidate "sums exact in 256 bits"). Decision 0041 builds neither: issue #166 holds the question. Nothing here gives the variance of a wide decimal.

One difference between servers: 26.8 gives `varPopStable`, `stddevPopStable` and `covarPopStable` of one NaN or one infinity as 0, where 26.11 and the embedded engine give NaN. The proposed form under ddof 0 adds `any(toFloat64(x) * 0)`, which is 0 for a finite value and NaN otherwise, and is then right on all three.

## The proposed forms

These are the forms after the coordinator's rulings for decision 0041. `x` is the argument as the printer writes it: a column qualified by the stage's alias, or `if(c, x, NULL)` under `.where(c)`, with the condition's value a parameter. `key(x)` is the S5 key of a float, `if(isNaN(x), nan, x + 0)`, inside `toFloat32` for a `Float32`. For any other type `key(x)` is `x`. `float(x)` is `toFloat64(x)` for an integer, and `x` for anything else. `wide(x)` is `toInt256(x)`, or `toUInt256(x)` for an unsigned integer, and `x` for anything else. `joint` is the number of rows where neither argument is NULL. It is written over what can be NULL only:

- `countIf((x IS NOT NULL) AND (y IS NOT NULL))` when both can be;
- `count(x)` when only `x` can be, or `count(y)` when only `y` can be;
- `count()` when neither can be.

`k` and `p` are parameters.

| Kernel | Plain, and under `.where` | Under `.distinct()`, and under both |
| :-- | :-- | :-- |
| `count(x)` | `count(x)` | `uniqExact(key(x))`, which is `nunique` |
| `sum` | `ifNull(sum(x), 0)` | `ifNull(sumDistinct(key(x)), 0)` |
| `sum({ minCount: k })`, and `sumOrNull()`, which is k = 1 | `if(count(x) >= {k:UInt64}, ifNull(sum(x), 0), NULL)` | `if(uniqExact(key(x)) >= {k:UInt64}, ifNull(sumDistinct(key(x)), 0), NULL)` |
| `mean` | `avgOrNull(x)`, the integers widened as `main` widens them | `avgDistinctOrNull(key(x))`, widened the same way |
| `min`, `max` | `minOrNull(x)`, `maxOrNull(x)` | the same: distinct values have the same least and greatest |
| `nunique` | as `main` writes it | the same |
| `quantile` (`median` here) | `quantileExactInclusiveOrNull({p:Float64})(x)` | `quantileExactInclusiveDistinctOrNull({p:Float64})(key(x))` |
| `var`, ddof 1 | `if(count(x) >= 2, varSampStable(x), NULL)` | `if(uniqExact(key(x)) >= 2, varSampStableDistinct(key(x)), NULL)` |
| `var`, ddof 0 | `if(count(x) >= 1, varPopStable(x) + any(toFloat64(x) * 0), NULL)` | the same over `key(x)`, with `uniqExact(key(x))` and `varPopStableDistinct` |
| `std` | as `var`, with `stddevSampStable` and `stddevPopStable` | as `var` |
| `cov`, ddof 1 | `if(joint >= 2, covarSampStable(x, y), NULL)` | `if(uniqExact(key(x), key(y)) >= 2, covarSampStableDistinct(key(x), key(y)), NULL)` |
| `cov`, ddof 0 | `if(joint >= 1, covarPopStable(x, y) + any(toFloat64(x) * 0 + toFloat64(y) * 0), NULL)` | the same over distinct pairs |
| `corr` | `if(joint >= 2, corrStable(x, y), NULL)` | `if(uniqExact(key(x), key(y)) >= 2, corrStableDistinct(key(x), key(y)), NULL)` |
| `wavg(w)` | `avgWeightedOrNull(float(x), float(w))` | `avgWeightedDistinctOrNull(wide(key(x)), wide(key(w)))` |

What the alternatives show:

- `varSampStable`, `covarSampStable` and `corrStable` alone give `inf` for one value or one pair, and `varPopStable` gives `inf` for none, under both values of `aggregate_functions_null_for_empty`: the count guard is needed.
- The ddof 0 forms without the term give 0 for one NaN or one infinity on 26.8 only.
- `avgWeighted` as the columns stand is three things by their types. Two integers of up to 64 bits are multiplied and summed in their own width: two rows of 2^63 − 1 weighted by themselves give −1, and `UInt64` at its ends overflows to `inf`. A float value beside an integer weight is taken as an integer: 0.5 and 1.5 weighted by 1 and 3 give 0.75, where 1.25 is due. An integer of more than 64 bits is taken as a `Float64`. So the proposed form writes every integer as a `Float64` itself: it does not wrap, it keeps the fraction, and it gave the same answer as the integer written in 256 bits on every input, in a fifth of the time or less (below). Where the weights sum to 0 it gives `nan` or `±inf`, which is what Σ(x·w)/Σw gives, and decision 0041 takes that as the meaning. `OrNull` gives NULL for an empty joint sample under both values of `aggregate_functions_null_for_empty`, so no guard is written.
- Under `.distinct()` the integer is written in 256 bits and not as a `Float64`: 2^53 and 2^53 + 1 are one `Float64`, and `avgWeightedDistinctOrNull` over `toFloat64` takes the pairs (2^53, 1) and (2^53 + 1, 1) as one.
- `avgDistinctOrNull(x)` without the S5 key counts −0 and 0 as two values: 0.75 where 1 is due. `avgWeightedDistinctOrNull` without it gives 0.5 for pairs equal but for the sign of a zero. `sumDistinct` without the key was right on every input, because adding a second zero or a second NaN changes no sum. The key is written anyway, so that one rule holds under `.distinct()`.
- `avgDistinctOrNull` and `avgOrNullDistinct` agree, and so do `sumDistinctOrNull` and `sumOrNullDistinct`, empty and not.
- The `-Distinct` forms with two arguments (`covarSampStableDistinct`, `corrStableDistinct`, `avgWeightedDistinct`, and `uniqExact(a, b)`) take distinct pairs. A row with NULL in either argument is skipped.

## The full table

Each row is one form, summed over its profiles. A statement is one input on one table, grouped or not, under one profile. Where an answer was wrong on some engines only, they are named.

| Kernel | Combinators | Form | Embedded 26.11.1.1 | 26.8.49.6 | 26.11.4.11 | What was not right |
| :-- | :-- | :-- | --: | --: | --: | :-- |
| count | none | **proposed** `count(x)` | 400 right | 800 right | 400 right |  |
| count | where | **proposed** `count(x)` | 400 right | 800 right | 400 right |  |
| count | distinct | **proposed** `uniqExact(key(x))` | 160 right | 320 right | 160 right |  |
| count | where+distinct | **proposed** `uniqExact(key(x))` | 160 right | 320 right | 160 right |  |
| sum | none | **proposed** `ifNull(sum(x), 0)` | 380 right | 760 right | 380 right |  |
| sum | where | **proposed** `ifNull(sum(x), 0)` | 380 right | 760 right | 380 right |  |
| sum | distinct | **proposed** `ifNull(sumDistinct(key(x)), 0)` | 160 right | 320 right | 160 right |  |
| sum | distinct | `ifNull(sumDistinct(x), 0)` | 160 right | 320 right | 160 right |  |
| sum | where+distinct | **proposed** `ifNull(sumDistinct(key(x)), 0)` | 160 right | 320 right | 160 right |  |
| sum | where+distinct | `ifNull(sumDistinct(x), 0)` | 160 right | 320 right | 160 right |  |
| sumOrNull | none | **proposed** `if(count(x) >= k, ifNull(sum(x), 0), NULL), k = 1` | 380 right | 760 right | 380 right |  |
| sumOrNull | none | `sumOrNull(x)` | 380 right | 760 right | 380 right |  |
| sumOrNull | where | **proposed** `if(count(x) >= k, ifNull(sum(x), 0), NULL), k = 1` | 380 right | 760 right | 380 right |  |
| sumOrNull | where | `sumOrNull(x)` | 380 right | 760 right | 380 right |  |
| sumOrNull | distinct | **proposed** `if(uniqExact(key(x)) >= k, ifNull(sumDistinct(key(x)), 0), NULL), k = 1` | 160 right | 320 right | 160 right |  |
| sumOrNull | distinct | `sumDistinctOrNull(key(x))` | 160 right | 320 right | 160 right |  |
| sumOrNull | distinct | `sumOrNullDistinct(key(x))` | 160 right | 320 right | 160 right |  |
| sumOrNull | where+distinct | **proposed** `if(uniqExact(key(x)) >= k, ifNull(sumDistinct(key(x)), 0), NULL), k = 1` | 160 right | 320 right | 160 right |  |
| sumOrNull | where+distinct | `sumDistinctOrNull(key(x))` | 160 right | 320 right | 160 right |  |
| sumOrNull | where+distinct | `sumOrNullDistinct(key(x))` | 160 right | 320 right | 160 right |  |
| sumMin2 | none | **proposed** `if(count(x) >= k, ifNull(sum(x), 0), NULL)` | 380 right | 760 right | 380 right |  |
| sumMin2 | where | **proposed** `if(count(x) >= k, ifNull(sum(x), 0), NULL)` | 380 right | 760 right | 380 right |  |
| sumMin2 | distinct | **proposed** `if(uniqExact(key(x)) >= k, ifNull(sumDistinct(key(x)), 0), NULL)` | 160 right | 320 right | 160 right |  |
| sumMin2 | where+distinct | **proposed** `if(uniqExact(key(x)) >= k, ifNull(sumDistinct(key(x)), 0), NULL)` | 160 right | 320 right | 160 right |  |
| mean | none | **proposed** `avgOrNull(x)` | 360 right | 720 right | 360 right |  |
| mean | where | **proposed** `avgOrNull(x)` | 360 right | 720 right | 360 right |  |
| mean | distinct | **proposed** `avgDistinctOrNull(key(x))` | 160 right | 320 right | 160 right |  |
| mean | distinct | `avgOrNullDistinct(key(x))` | 160 right | 320 right | 160 right |  |
| mean | distinct | `avgDistinctOrNull(x)` | **140 of 160** | **280 of 320** | **140 of 160** | repeats and both zeros: "0.75" |
| mean | where+distinct | **proposed** `avgDistinctOrNull(key(x))` | 160 right | 320 right | 160 right |  |
| mean | where+distinct | `avgOrNullDistinct(key(x))` | 160 right | 320 right | 160 right |  |
| mean | where+distinct | `avgDistinctOrNull(x)` | **140 of 160** | **280 of 320** | **140 of 160** | repeats and both zeros: "0.75" |
| min | none | **proposed** `minOrNull(x)` | 380 right | 760 right | 380 right |  |
| min | where | **proposed** `minOrNull(x)` | 380 right | 760 right | 380 right |  |
| min | distinct | **proposed** `minOrNull(x)` | 160 right | 320 right | 160 right |  |
| min | where+distinct | **proposed** `minOrNull(x)` | 160 right | 320 right | 160 right |  |
| max | none | **proposed** `maxOrNull(x)` | 380 right | 760 right | 380 right |  |
| max | where | **proposed** `maxOrNull(x)` | 380 right | 760 right | 380 right |  |
| max | distinct | **proposed** `maxOrNull(x)` | 160 right | 320 right | 160 right |  |
| max | where+distinct | **proposed** `maxOrNull(x)` | 160 right | 320 right | 160 right |  |
| nunique | none | **proposed** `uniqExact(key(x))` | 400 right | 800 right | 400 right |  |
| nunique | where | **proposed** `uniqExact(key(x))` | 400 right | 800 right | 400 right |  |
| nunique | distinct | **proposed** `uniqExact(key(x))` | 160 right | 320 right | 160 right |  |
| nunique | where+distinct | **proposed** `uniqExact(key(x))` | 160 right | 320 right | 160 right |  |
| median | none | **proposed** `quantileExactInclusiveOrNull(p)(x)` | **320 of 360** | **640 of 720** | **320 of 360** | Int64 at its ends: "0"; Int64 past 2^53: "9007199254740992" |
| median | where | **proposed** `quantileExactInclusiveOrNull(p)(x)` | **320 of 360** | **640 of 720** | **320 of 360** | Int64 at its ends: "0"; Int64 past 2^53: "9007199254740992" |
| median | distinct | **proposed** `quantileExactInclusiveDistinctOrNull(p)(key(x))` | 160 right | 320 right | 160 right |  |
| median | where+distinct | **proposed** `quantileExactInclusiveDistinctOrNull(p)(key(x))` | 160 right | 320 right | 160 right |  |
| var1 | none | **proposed** `if(count(x) >= 2, varSampStable(x), NULL)` | **340 of 400** | **680 of 800** | **340 of 400** | Int64 past 2^53: "8"; Decimal(38, 10) past Float64: "0"; Int32 near its top, one apart: "0.3333333730697632" |
| var1 | none | `varSampStable(x)` | **280 of 400** | **560 of 800** | **280 of 400** | one value: "inf"; one NaN: "inf"; one infinity: "inf"; Int64 past 2^53: "8"; Decimal(38, 10) past Float64: "0"; Int32 near its top, one apart: "0.3333333730697632" |
| var1 | none | `exact over Int256 for an integer, else if(count(x) >= 2, varSampStable(x), NULL)` | **380 of 400** | **760 of 800** | **380 of 400** | Decimal(38, 10) past Float64: "0" |
| var1 | where | **proposed** `if(count(x) >= 2, varSampStable(x), NULL)` | **340 of 400** | **680 of 800** | **340 of 400** | Int64 past 2^53: "8"; Decimal(38, 10) past Float64: "0"; Int32 near its top, one apart: "0.3333333730697632" |
| var1 | where | `varSampStable(x)` | **280 of 400** | **560 of 800** | **280 of 400** | one value: "inf"; one NaN: "inf"; one infinity: "inf"; Int64 past 2^53: "8"; Decimal(38, 10) past Float64: "0"; Int32 near its top, one apart: "0.3333333730697632" |
| var1 | where | `exact over Int256 for an integer, else if(count(x) >= 2, varSampStable(x), NULL)` | **380 of 400** | **760 of 800** | **380 of 400** | Decimal(38, 10) past Float64: "0" |
| var1 | distinct | **proposed** `if(uniqExact(key(x)) >= 2, varSampStableDistinct(key(x)), NULL)` | 160 right | 320 right | 160 right |  |
| var1 | where+distinct | **proposed** `if(uniqExact(key(x)) >= 2, varSampStableDistinct(key(x)), NULL)` | 160 right | 320 right | 160 right |  |
| var0 | none | **proposed** `if(count(x) >= 1, varPopStable(x) + any(toFloat64(x) * 0), NULL)` | **340 of 400** | **680 of 800** | **340 of 400** | Int64 past 2^53: "4"; Decimal(38, 10) past Float64: "0"; Int32 near its top, one apart: "0.22222224871317545" |
| var0 | none | `varPopStable(x)` | **340 of 400** | **600 of 800** | **340 of 400** | Int64 past 2^53: "4"; Decimal(38, 10) past Float64: "0"; Int32 near its top, one apart: "0.22222224871317545"; one NaN: "0" (26.8.49.6); one infinity: "0" (26.8.49.6) |
| var0 | none | `if(count(x) >= 1, varPopStable(x), NULL)` | **340 of 400** | **600 of 800** | **340 of 400** | Int64 past 2^53: "4"; Decimal(38, 10) past Float64: "0"; Int32 near its top, one apart: "0.22222224871317545"; one NaN: "0" (26.8.49.6); one infinity: "0" (26.8.49.6) |
| var0 | where | **proposed** `if(count(x) >= 1, varPopStable(x) + any(toFloat64(x) * 0), NULL)` | **340 of 400** | **680 of 800** | **340 of 400** | Int64 past 2^53: "4"; Decimal(38, 10) past Float64: "0"; Int32 near its top, one apart: "0.22222224871317545" |
| var0 | where | `varPopStable(x)` | **340 of 400** | **600 of 800** | **340 of 400** | Int64 past 2^53: "4"; Decimal(38, 10) past Float64: "0"; Int32 near its top, one apart: "0.22222224871317545"; one NaN: "0" (26.8.49.6); one infinity: "0" (26.8.49.6) |
| var0 | where | `if(count(x) >= 1, varPopStable(x), NULL)` | **340 of 400** | **600 of 800** | **340 of 400** | Int64 past 2^53: "4"; Decimal(38, 10) past Float64: "0"; Int32 near its top, one apart: "0.22222224871317545"; one NaN: "0" (26.8.49.6); one infinity: "0" (26.8.49.6) |
| var0 | distinct | **proposed** `if(uniqExact(key(x)) >= 1, varPopStableDistinct(key(x)) + any(toFloat64(key(x)) * 0), NULL)` | 160 right | 320 right | 160 right |  |
| var0 | distinct | `if(uniqExact(key(x)) >= 1, varPopStableDistinct(key(x)), NULL)` | 160 right | **280 of 320** | 160 right | one NaN: "0" (26.8.49.6) |
| var0 | where+distinct | **proposed** `if(uniqExact(key(x)) >= 1, varPopStableDistinct(key(x)) + any(toFloat64(key(x)) * 0), NULL)` | 160 right | 320 right | 160 right |  |
| var0 | where+distinct | `if(uniqExact(key(x)) >= 1, varPopStableDistinct(key(x)), NULL)` | 160 right | **280 of 320** | 160 right | one NaN: "0" (26.8.49.6) |
| std1 | none | **proposed** `if(count(x) >= 2, stddevSampStable(x), NULL)` | **340 of 400** | **680 of 800** | **340 of 400** | Int64 past 2^53: "2.8284271247461903"; Decimal(38, 10) past Float64: "0"; Int32 near its top, one apart: "0.5773503036023825" |
| std1 | where | **proposed** `if(count(x) >= 2, stddevSampStable(x), NULL)` | **340 of 400** | **680 of 800** | **340 of 400** | Int64 past 2^53: "2.8284271247461903"; Decimal(38, 10) past Float64: "0"; Int32 near its top, one apart: "0.5773503036023825" |
| std1 | distinct | **proposed** `if(uniqExact(key(x)) >= 2, stddevSampStableDistinct(key(x)), NULL)` | 160 right | 320 right | 160 right |  |
| std1 | where+distinct | **proposed** `if(uniqExact(key(x)) >= 2, stddevSampStableDistinct(key(x)), NULL)` | 160 right | 320 right | 160 right |  |
| std0 | none | **proposed** `if(count(x) >= 1, stddevPopStable(x) + any(toFloat64(x) * 0), NULL)` | **340 of 400** | **680 of 800** | **340 of 400** | Int64 past 2^53: "2"; Decimal(38, 10) past Float64: "0"; Int32 near its top, one apart: "0.47140454888892985" |
| std0 | none | `if(count(x) >= 1, stddevPopStable(x), NULL)` | **340 of 400** | **600 of 800** | **340 of 400** | Int64 past 2^53: "2"; Decimal(38, 10) past Float64: "0"; Int32 near its top, one apart: "0.47140454888892985"; one NaN: "0" (26.8.49.6); one infinity: "0" (26.8.49.6) |
| std0 | where | **proposed** `if(count(x) >= 1, stddevPopStable(x) + any(toFloat64(x) * 0), NULL)` | **340 of 400** | **680 of 800** | **340 of 400** | Int64 past 2^53: "2"; Decimal(38, 10) past Float64: "0"; Int32 near its top, one apart: "0.47140454888892985" |
| std0 | where | `if(count(x) >= 1, stddevPopStable(x), NULL)` | **340 of 400** | **600 of 800** | **340 of 400** | Int64 past 2^53: "2"; Decimal(38, 10) past Float64: "0"; Int32 near its top, one apart: "0.47140454888892985"; one NaN: "0" (26.8.49.6); one infinity: "0" (26.8.49.6) |
| std0 | distinct | **proposed** `if(uniqExact(key(x)) >= 1, stddevPopStableDistinct(key(x)) + any(toFloat64(key(x)) * 0), NULL)` | 160 right | 320 right | 160 right |  |
| std0 | distinct | `if(uniqExact(key(x)) >= 1, stddevPopStableDistinct(key(x)), NULL)` | 160 right | **280 of 320** | 160 right | one NaN: "0" (26.8.49.6) |
| std0 | where+distinct | **proposed** `if(uniqExact(key(x)) >= 1, stddevPopStableDistinct(key(x)) + any(toFloat64(key(x)) * 0), NULL)` | 160 right | 320 right | 160 right |  |
| std0 | where+distinct | `if(uniqExact(key(x)) >= 1, stddevPopStableDistinct(key(x)), NULL)` | 160 right | **280 of 320** | 160 right | one NaN: "0" (26.8.49.6) |
| cov1 | none | **proposed** `if(joint >= 2, covarSampStable(x, y), NULL)` | **380 of 440** | **760 of 880** | **380 of 440** | Int64 past 2^53: "8"; UInt128 values that differ by one: "0"; Int32 near its top, one apart: "0.3333333730697632" |
| cov1 | none | `covarSampStable(x, y)` | **300 of 440** | **600 of 880** | **300 of 440** | one pair with a NaN: "inf"; one pair with an infinity: "inf"; one pair, an infinite weight: "inf"; one pair: "inf"; Int64 past 2^53: "8"; UInt128 values that differ by one: "0"; Int32 near its top, one apart: "0.3333333730697632" |
| cov1 | where | **proposed** `if(joint >= 2, covarSampStable(x, y), NULL)` | **380 of 440** | **760 of 880** | **380 of 440** | Int64 past 2^53: "8"; UInt128 values that differ by one: "0"; Int32 near its top, one apart: "0.3333333730697632" |
| cov1 | where | `covarSampStable(x, y)` | **300 of 440** | **600 of 880** | **300 of 440** | one pair with a NaN: "inf"; one pair with an infinity: "inf"; one pair, an infinite weight: "inf"; one pair: "inf"; Int64 past 2^53: "8"; UInt128 values that differ by one: "0"; Int32 near its top, one apart: "0.3333333730697632" |
| cov1 | distinct | **proposed** `if(uniqExact(kx, ky) >= 2, covarSampStableDistinct(kx, ky), NULL)` | 160 right | 320 right | 160 right |  |
| cov1 | where+distinct | **proposed** `if(uniqExact(kx, ky) >= 2, covarSampStableDistinct(kx, ky), NULL)` | 160 right | 320 right | 160 right |  |
| cov0 | none | **proposed** `if(joint >= 1, covarPopStable(x, y) + any(toFloat64(x) * 0 + toFloat64(y) * 0), NULL)` | **380 of 440** | **760 of 880** | **380 of 440** | Int64 past 2^53: "4"; UInt128 values that differ by one: "0"; Int32 near its top, one apart: "0.22222224871317545" |
| cov0 | none | `if(joint >= 1, covarPopStable(x, y), NULL)` | **380 of 440** | **640 of 880** | **380 of 440** | Int64 past 2^53: "4"; UInt128 values that differ by one: "0"; Int32 near its top, one apart: "0.22222224871317545"; one pair with a NaN: "0" (26.8.49.6); one pair with an infinity: "0" (26.8.49.6); one pair, an infinite weight: "0" (26.8.49.6) |
| cov0 | where | **proposed** `if(joint >= 1, covarPopStable(x, y) + any(toFloat64(x) * 0 + toFloat64(y) * 0), NULL)` | **380 of 440** | **760 of 880** | **380 of 440** | Int64 past 2^53: "4"; UInt128 values that differ by one: "0"; Int32 near its top, one apart: "0.22222224871317545" |
| cov0 | where | `if(joint >= 1, covarPopStable(x, y), NULL)` | **380 of 440** | **640 of 880** | **380 of 440** | Int64 past 2^53: "4"; UInt128 values that differ by one: "0"; Int32 near its top, one apart: "0.22222224871317545"; one pair with a NaN: "0" (26.8.49.6); one pair with an infinity: "0" (26.8.49.6); one pair, an infinite weight: "0" (26.8.49.6) |
| cov0 | distinct | **proposed** `if(uniqExact(kx, ky) >= 1, covarPopStableDistinct(kx, ky) + any(toFloat64(kx) * 0 + toFloat64(ky) * 0), NULL)` | 160 right | 320 right | 160 right |  |
| cov0 | distinct | `if(uniqExact(kx, ky) >= 1, covarPopStableDistinct(kx, ky), NULL)` | 160 right | **280 of 320** | 160 right | one pair with a NaN: "0" (26.8.49.6) |
| cov0 | where+distinct | **proposed** `if(uniqExact(kx, ky) >= 1, covarPopStableDistinct(kx, ky) + any(toFloat64(kx) * 0 + toFloat64(ky) * 0), NULL)` | 160 right | 320 right | 160 right |  |
| cov0 | where+distinct | `if(uniqExact(kx, ky) >= 1, covarPopStableDistinct(kx, ky), NULL)` | 160 right | **280 of 320** | 160 right | one pair with a NaN: "0" (26.8.49.6) |
| corr | none | **proposed** `if(joint >= 2, corrStable(x, y), NULL)` | **420 of 460** | **840 of 920** | **420 of 460** | UInt128 values that differ by one: "nan"; a spread too small to square: "-inf" |
| corr | none | `corrStable(x, y)` | **340 of 460** | **680 of 920** | **340 of 460** | one pair with a NaN: "inf"; one pair with an infinity: "inf"; one pair, an infinite weight: "inf"; one pair: "inf"; UInt128 values that differ by one: "nan"; a spread too small to square: "-inf" |
| corr | where | **proposed** `if(joint >= 2, corrStable(x, y), NULL)` | **420 of 460** | **840 of 920** | **420 of 460** | UInt128 values that differ by one: "nan"; a spread too small to square: "-inf" |
| corr | where | `corrStable(x, y)` | **340 of 460** | **680 of 920** | **340 of 460** | one pair with a NaN: "inf"; one pair with an infinity: "inf"; one pair, an infinite weight: "inf"; one pair: "inf"; UInt128 values that differ by one: "nan"; a spread too small to square: "-inf" |
| corr | distinct | **proposed** `if(uniqExact(kx, ky) >= 2, corrStableDistinct(kx, ky), NULL)` | 160 right | 320 right | 160 right |  |
| corr | distinct | `if(uniqExact(x, y) >= 2, corrStableDistinct(x, y), NULL)` | 160 right | 320 right | 160 right |  |
| corr | where+distinct | **proposed** `if(uniqExact(kx, ky) >= 2, corrStableDistinct(kx, ky), NULL)` | 160 right | 320 right | 160 right |  |
| corr | where+distinct | `if(uniqExact(x, y) >= 2, corrStableDistinct(x, y), NULL)` | 160 right | 320 right | 160 right |  |
| wavg | none | **proposed** `avgWeightedOrNull(float x, float w)` | **380 of 420** | **760 of 840** | **380 of 420** | weights past 2^53 that cancel: "-inf"; UInt128 values that differ by one: "nan" |
| wavg | none | `avgWeightedOrNull(x, w)` | **320 of 420** | **640 of 840** | **320 of 420** | Int64 at its top, as weight too: "-1"; Int64 past 2^53: "4"; UInt64 at its ends: "inf"; weights past 2^53 that cancel: "-1"; a float weighted by an integer: "0.75" |
| wavg | none | `avgWeightedOrNull(wide x, wide w)` | **380 of 420** | **760 of 840** | **380 of 420** | weights past 2^53 that cancel: "-inf"; UInt128 values that differ by one: "nan" |
| wavg | none | `if(joint >= 1, avgWeighted(float x, float w), NULL)` | **380 of 420** | **760 of 840** | **380 of 420** | weights past 2^53 that cancel: "-inf"; UInt128 values that differ by one: "nan" |
| wavg | none | `sums exact in 256 bits for integers of at most 64 bits, else avgWeightedOrNull(float x, float w)` | **400 of 420** | **800 of 840** | **400 of 420** | UInt128 values that differ by one: "nan" |
| wavg | where | **proposed** `avgWeightedOrNull(float x, float w)` | **380 of 420** | **760 of 840** | **380 of 420** | weights past 2^53 that cancel: "-inf"; UInt128 values that differ by one: "nan" |
| wavg | where | `avgWeightedOrNull(x, w)` | **320 of 420** | **640 of 840** | **320 of 420** | Int64 at its top, as weight too: "-1"; Int64 past 2^53: "4"; UInt64 at its ends: "inf"; weights past 2^53 that cancel: "-1"; a float weighted by an integer: "0.75" |
| wavg | where | `avgWeightedOrNull(wide x, wide w)` | **380 of 420** | **760 of 840** | **380 of 420** | weights past 2^53 that cancel: "-inf"; UInt128 values that differ by one: "nan" |
| wavg | where | `if(joint >= 1, avgWeighted(float x, float w), NULL)` | **380 of 420** | **760 of 840** | **380 of 420** | weights past 2^53 that cancel: "-inf"; UInt128 values that differ by one: "nan" |
| wavg | where | `sums exact in 256 bits for integers of at most 64 bits, else avgWeightedOrNull(float x, float w)` | **400 of 420** | **800 of 840** | **400 of 420** | UInt128 values that differ by one: "nan" |
| wavg | distinct | **proposed** `avgWeightedDistinctOrNull(wide kx, wide kw)` | 160 right | 320 right | 160 right |  |
| wavg | distinct | `avgWeightedDistinctOrNull(x, w)` | **140 of 160** | **280 of 320** | **140 of 160** | pairs equal but for the sign of a zero: "0.5" |
| wavg | distinct | `avgWeightedDistinctOrNull(float kx, float kw)` | **140 of 160** | **280 of 320** | **140 of 160** | integer pairs one Float64 stands for: "3002399751580330.5" |
| wavg | where+distinct | **proposed** `avgWeightedDistinctOrNull(wide kx, wide kw)` | 160 right | 320 right | 160 right |  |
| wavg | where+distinct | `avgWeightedDistinctOrNull(x, w)` | **140 of 160** | **280 of 320** | **140 of 160** | pairs equal but for the sign of a zero: "0.5" |
| wavg | where+distinct | `avgWeightedDistinctOrNull(float kx, float kw)` | **140 of 160** | **280 of 320** | **140 of 160** | integer pairs one Float64 stands for: "3002399751580330.5" |

## What the expected values decide

The rules were silent on these. The coordinator ruled on each for decision 0041, provisionally, for the owner, and the expected values in `run.ts` follow the rulings:

- *Fewer than ddof + 1 values is NULL.* `var` and `std` with ddof 0 of one value are 0, and `cov` with ddof 0 of one pair is 0. `corr` is NULL below two pairs. S12 now says so.
- *`corr` where one side does not vary is NaN*, as every engine gives it: 0/0.
- *`wavg` is Σ(x·w)/Σw as a true division* over the joint sample. Weights that sum to zero give NaN or ±inf, as the formula does. An empty joint sample is NULL.
- *A reduction whose result is a `Float64` computes in `Float64`, from its values as `Float64`* (ruling 1). The expected values in `run.ts` are still the exact ones, so the table shows a proposed form as not right where a `Float64` does not hold the values: those rows are the limit the ruling accepts, which §17 lists.
- *An infinity among the values makes `var`, `std` and `corr` NaN*: a deviation from an infinite mean is inf − inf. One infinity alone, under ddof 0, is NaN too: (x − x)². A `cov` with an infinity among several values is not one answer: it depends on the order in which the server meets the rows (the next section), and no rule promises one.
- *The sample of a two-argument kernel is joint* (S21): a row counts where neither argument is NULL. Every engine's kernel already skips such a row, and only the guard's count had to be written so.
- *`.distinct()` is the reduction over distinct values, or distinct pairs, under S5's equality*, for every kernel that takes an argument.

## An infinity among the values

`run.ts` asks each statistic over one input with an infinity, in one order, and every engine gave NaN. The long run of the differential test then met a covariance that was −inf on the server. So `infinity.ts` asks the same four rows, (3, 3), (1.5, inf), (3, 3) and (2, 7), in four physical arrangements (one insert with the infinity second, last and first, and a part for each row), on a Memory and a MergeTree table, with one thread and with four: sixteen runs on each engine.

| Kernel, over the column with the infinity | Embedded 26.11.1.1 | 26.8.49.6 | 26.11.4.11 |
| :-- | :-- | :-- | :-- |
| `varSampStable`, `varPopStable`, `stddevSampStable`, `stddevPopStable`, `varSampStableDistinct` | nan | nan | nan |
| `corrStable`, `corrStableDistinct` | nan | nan | nan |
| `covarSampStable`, `covarPopStable`, `covarSampStableDistinct` | **−inf or nan, by the order** | **−inf or nan** | **−inf or nan** |
| `avgWeightedOrNull`, the infinity a weight | nan | nan | nan |
| `avgWeightedOrNull`, the infinity a value | inf | inf | inf |

With the infinity last in its insert the covariance is −inf, and NaN with it first or second; with a part for each row and four threads it is one or the other by the run, and on 26.11.4.11 the sample and the population covariance of one run differed. The exact value is neither: a deviation from an infinite mean is inf − inf. So decision 0041 says NaN of `var`, `std` and `corr`, and of `cov` only that it is NaN or an infinity, which §17 lists beside the overflow of a deviation on the way. The reference interpreter calls both `float-statistic-range` and the differential test does not compare them.

## Integers inside `avgWeighted`

The first lowering of `wavg` wrote each integer in 256 bits, `avgWeightedOrNull(toInt256(x), toInt256(w))`. `run.ts` found it right on every input it then had, the ends of `Int64` and `UInt64` and a pair past 2^53 among them, and decision 0041 read that as exact sums. A survey of 5 000 generated reductions on 26.8.49.6 and on 26.11.4.11 then disagreed with the reference interpreter three times, each time a `wavg` of integers with whole weights past 2^53. So `weights.ts` asks what the function does with an integer of more than 64 bits, over inputs where exact sums and `Float64` arithmetic part. Each form is asked with and without a key, as the server stands and with every aggregate and expression compiled at first sight. Each gave one answer, and the three engines gave the same answers.

The forms:

- **in 256 bits:** `avgWeightedOrNull(toInt256(x), toInt256(w))`, with `toUInt256` for an unsigned integer;
- **as the printer writes it:** `avgWeightedOrNull(toFloat64(x), toFloat64(w))`;
- **`Float64` by hand:** `sum(toFloat64(x) * toFloat64(w)) / sum(toFloat64(w))`;
- **sums exact in 256 bits:** `toFloat64(sum(toInt256(x) * toInt256(w))) / toFloat64(sum(toInt256(w)))`;
- **as the columns stand:** `avgWeightedOrNull(x, w)`;
- **exact sums written in chdf:** `x.widen().mul(w.widen()).sum().div(w.widen().sum())` as chdf compiles it, and the same with each `widen()` doubled. Their answers are in the paragraph after the timings.

| Input | The exact quotient, rounded once | In 256 bits | As the printer writes it | `Float64` by hand | Sums exact in 256 bits | As the columns stand |
| :-- | :-- | :-- | :-- | :-- | :-- | :-- |
| 3 and 5 weighted by 2 and 6 (`Int64`) | 4.5 | 4.5 | 4.5 | 4.5 | 4.5 | 4.5 |
| 7 and 3 weighted by −(2^63 − 1) and 2^63 − 2 (`Int64`) | 36893488147419103000, which is 2^65 − 1 | **−inf** | **−inf** | **−inf** | 36893488147419103000 | −1 |
| 1 and 0 weighted by 2^53 + 1 and 1 (`UInt64`) | 0.9999999999999999 | **1** | **1** | **1** | 0.9999999999999998 | 0.9999999999999998 |
| 2^128 − 1 and 2^128 − 2 (`UInt128`) weighted by −2147483647 and 2147483647 (`Int32`) | −inf | **nan** | **nan** | **nan** | −inf | −inf |
| 2^53, 2^53 + 1, 0 and 0 weighted by 1, 1, 2 and 2 (`Int64`) | 3002399751580331 | 3002399751580330.5 | 3002399751580330.5 | 3002399751580330.5 | 3002399751580330.5 | 3002399751580330.5 |

In 256 bits the function takes each value and each weight as a `Float64`, multiplies them as `Float64` and sums in `Float64`. The first three forms agree on every input, and they part from the exact sums wherever a `Float64` does not hold a value or a sum, in bold. The exact sums are not the exact quotient either, in the last place: each sum is rounded to a `Float64` before the division.

That last step is not one rounding on these servers. From 2^64 a `Float64` has multiples of 4096, and 2^64 + 2049 is nearest to 2^64 + 4096; `toFloat64(toInt256(2^64 + 2049))` is 2^64 on every engine, which is what rounding twice gives, first to 64 bits and then to 53. The mean of integers has the same last step (S14: the exact sum over the count): the mean of the `UInt64` values 2^64 − 1 and 2050, `avgOrNull(toUInt128(x))`, is 2^63 on every engine, where the exact sum over the count, rounded once, is 2^63 + 2048. That is one unit in the last place, inside the twelve digits a float is compared to (§14), and §17 now says it.

Under `.distinct()`, over the last input, the three distinct pairs give 4503599627370496 written in 256 bits, which is 2^52. `avgWeightedDistinctOrNull(toFloat64(x), toFloat64(w))` gives 3002399751580330.5, 2^53 / 3: it took (2^53, 1) and (2^53 + 1, 1) as one pair.

How long each form takes, over fifty million rows of two `Int64` columns made from `numbers` (`number % 1000003` weighted by `number % 997`), the least of three runs, on the two cores these ran on:

| Form | Embedded 26.11.1.1 | 26.8.49.6 | 26.11.4.11 | Answer |
| :-- | --: | --: | --: | :-- |
| In 256 bits | 1.13 s | 1.07 s | 1.17 s | 499985.9586013691 |
| As the printer writes it | 0.20 s | 0.16 s | 0.18 s | 499985.9586013691 |
| `Float64` by hand | 0.23 s | 0.18 s | 0.19 s | 499985.95860136993 |
| Sums exact in 256 bits | 0.61 s | 0.73 s | 0.72 s | 499985.9586013697 |
| As the columns stand | 0.12 s | 0.13 s | 0.14 s | 499985.9586013697 |
| Exact sums written in chdf, widened once | 0.28 s | 0.35 s | 0.35 s | 499985.9586013697 |
| Exact sums written in chdf, widened twice | 0.71 s | 0.96 s | 0.91 s | 499985.9586013697 |

The sum of the products is past 2^53 here, so the forms that add in `Float64` round as they go: they part from the exact sums in the sixteenth digit, and from each other by the order of addition. Written as a `Float64`, the integer costs a fifth of what it costs in 256 bits, or less, for the same answer. The exact sums cost three to four times what the proposed form does. The seconds move from run to run by a third; the order of the forms did not.

The exact sums can be written in chdf as it stands: `x.widen().mul(w.widen()).sum().div(w.widen().sum())`. Over two `Int64` columns chdf writes `toFloat64(ifNull(sum(toInt128(x) * toInt128(w)), 0)) / toFloat64(ifNull(sum(toInt128(w)), 0))` for it, and with each `widen()` doubled the same in 256 bits. Both gave the answer of the exact sums on every input of 64-bit integers, on every engine. chdf refuses the fourth input (`E-TYPE`): a signed weight beside an unsigned value of more than 64 bits (S14). The last two rows of the table above are these two, timed.

Decision 0041 takes from this that `wavg` computes in `Float64`, as ruling 1 has every reduction whose result is a `Float64` do, and writes the integer as one. Under `.distinct()` it keeps the 256 bits, which tell the pairs apart as integers. The owner ruled on it on 2026-11-28: `wavg` stays in `Float64`, and the documentation says what exact sums cost. §5.3 and §17 say it, and the comment on `wavg` in the contracts: built in, three to four times the time; written out with one `widen()`, about twice.

## What was run

```
node --no-warnings experiments/E19/run.ts                                                 # results/embedded.json
NO_PROXY=127.0.0.1 CHDF_ENGINE_URL=http://127.0.0.1:28123 node --no-warnings experiments/E19/run.ts   # results/26.8.49.6.json
NO_PROXY=127.0.0.1 CHDF_ENGINE_URL=http://127.0.0.1:28141 node --no-warnings experiments/E19/run.ts   # results/26.11.4.11.json
node --no-warnings experiments/E19/infinity.ts                                                             # results/infinity-embedded.json
NO_PROXY=127.0.0.1 CHDF_ENGINE_URL=http://127.0.0.1:28123 node --no-warnings experiments/E19/infinity.ts   # results/infinity-26.8.49.6.json
NO_PROXY=127.0.0.1 CHDF_ENGINE_URL=http://127.0.0.1:28141 node --no-warnings experiments/E19/infinity.ts   # results/infinity-26.11.4.11.json
node --no-warnings experiments/E19/weights.ts                                                              # results/weights-embedded.json
NO_PROXY=127.0.0.1 CHDF_ENGINE_URL=http://127.0.0.1:28123 node --no-warnings experiments/E19/weights.ts    # results/weights-26.8.49.6.json
NO_PROXY=127.0.0.1 CHDF_ENGINE_URL=http://127.0.0.1:28141 node --no-warnings experiments/E19/weights.ts    # results/weights-26.11.4.11.json
```

Every candidate was asked over every input of its kind:

- **One argument:** no rows; only NULL; one value; two equal values; ordinary values with a NULL, not `Nullable`, as `Float32` and as `Decimal(18, 4)`; a NaN among values; only NaN, of two bit patterns; both zeros; an infinity; `Int64`, `UInt64` and `Int8` at their ends; `Int64` past 2^53; `Decimal(38, 10)` past what a `Float64` holds; `Int32` near its top, one apart.
- **Two arguments:** no rows; only NULL pairs; a NULL in one argument and not the other; one pair; ordinary pairs, `Nullable`, not, and `Int32`; one side that does not vary; a NaN; weights that sum to zero; zero weights; `Int64` at its top as weight too; `UInt64` at its ends; `Int64` past 2^53; weights past 2^53 that cancel; `UInt128` values one apart; an integer weighted by a float, and a float by an integer; `Int32` near its top, one apart, on both sides; a spread too small to square.
- **Under `.distinct()`:** repeats and both zeros; two NaNs of other bits and a value; a repeated pair; pairs equal but for the sign of a zero; integer pairs that one `Float64` stands for; and the empty, the NULL and the one-value inputs.

Each was asked on a Memory and a MergeTree table, without a group key and grouped by `g`, plain and under `.where`. Under `.where` the table also held rows the condition removes, values that would change every answer (1000, NaN), and the expected value is the plain one. Grouped over no kept rows, the group exists and gives the empty result of S4.

The profiles:

- Every server: its defaults, with `aggregate_functions_null_for_empty` 0 and 1, each again with `min_count_to_compile_expression = 0` and `min_count_to_compile_aggregate_expression = 0`, which compile everything at first sight (E18).
- 26.8: all of that with `enable_analyzer` 1 and 0.
- Every server: `optimize_syntax_fuse_functions = 0`, under each analyzer the server has. It is on by default on both servers, as are `optimize_rewrite_sum_if_to_count_if`, `optimize_arithmetic_operations_in_aggregate_functions`, `optimize_normalize_count_variants`, `optimize_trivial_count_query`, `optimize_injective_functions_inside_uniq` and `optimize_uniq_to_count`. `count_distinct_implementation` is `uniqExact`, and no form here writes `count(DISTINCT …)`, which follows that setting.

Each answer's type was recorded as the server describes it (`TabSeparatedWithNamesAndTypes`). The types are in the results.

Run on 2026-11-28 on ClickHouse 26.8.49.6 and 26.11.4.11 in containers of their own, and on the embedded engine, chdb 26.11.1.1, where `enable_analyzer = 0` is accepted and ignored. The expected values are written in `run.ts` beside the arithmetic they come from. A float is compared to 12 significant places, and a value the result type holds exactly is compared exactly. The results keep, for each form, every input and its verdict: `right`, or what it gave where what was due, and where an input's verdict differed between profiles or tables, each verdict with the places that gave it. So no failing statement is lost, though a right one is only counted. They keep the result types too. Every input had one verdict on each engine.

**What it does not show.**

- The window scopes. chdf writes no SQL for them, so nothing here establishes a window cell.
- `first`, `last` and `ewm`, which wait for A7's check of a total order (S1, L7).
- A decimal `mean`, `wavg` or quantile, which wait for S13 (A10) and O-5.
- `Int128` and `Int256` arguments of `var`, `std`, `cov` and `corr`: their squares do not fit 256 bits.
- `transform_null_in`, which no form here uses.
- A server that has not met a statement before, apart from what `min_count_to_compile_aggregate_expression = 0` says of one that compiles at first sight.
- Approximate variants (S11's `approx`), which are not built.
