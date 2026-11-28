# 0041: Reductions of scope `none`: what each kernel and `.distinct()` mean, the SQL that gives it on every reference server, and `reductions.json` established by a run

2026-11-27 · accepted · issue #31 · the scope and rulings 1 to 10 below are the coordinator's and **provisional**: the owner's to confirm or change (issues #31 and #166) · `wavg` in `Float64` is the owner's ruling of 2026-11-28 (point 6)

**Context.** Issue #31 (A9): every reduction means the same thing whatever the server's settings say. Before this record `count`, `sum`, `mean`, `min`, `max`, `nunique`, `quantile` and `.where` had lowerings (decision 0006), and everything else refused by name: `std`, `var`, `cov`, `corr`, `wavg`, `first`, `last`, `ewm`, `.distinct()`, and every option but quantile's `p`. `spec/data/reductions.json` had no established cell: 300 were unknown. Experiment E19 measured, for each kernel and combinator set of scope `none`, which SQL gives what spec §5.3 and S3, S4, S5, S11 and S12 say. It ran on the embedded engine, on 26.8.49.6 under both analyzers, and on 26.11.4.11, under both values of `aggregate_functions_null_for_empty`, as the server stands and with every expression and aggregate compiled at first sight.

**Decision.**

1. *Scope (the coordinator's ruling).*
   - Scope `none` only, the reduction inside `agg`. The window scopes (`roll.time`, `roll.rows`, `cum`, `over`) have no lowering until M2, and stay refused by name. Their 240 cells stay unknown: a cell is established by running the SQL chdf writes for it, and chdf writes none.
   - `first`, `last` and `ewm` stay refused by name. S1 gives them `E-ORDER` unless the order is total, and the check that says whether it is belongs to A7.
   - A decimal `mean`, a `wavg` of a decimal or by a decimal weight, and an exact quantile of one stay refused (S13 is A10; O-5 is open).
   - No expected value under `fixtures/` changes. The pins are in `test/engine.test.ts`, with rows worked out by hand.

2. *What a kernel is where a rule does not say (rulings 2, 3 and 4).* A reduction is NULL where it has too few values to be defined (S4: none; S12: fewer than ddof + 1). Otherwise it is what its formula gives in IEEE arithmetic.
   - `var`, `std` and `cov` with ddof 0 of one value or one pair are 0. With ddof 1 they are NULL, and `corr` below two pairs is NULL. S12 says so. The row for S12 in `LAWS.md` and the comment on `std` in the contracts said "fewer than two values", which is the default alone; both now say ddof + 1, and the comment on `std` in `src/expr.ts` follows.
   - `corr` where a side does not vary is NaN, which is what 0/0 is.
   - `wavg(w)` is Σ(x·w) / Σw as a true division (S14), over the rows where both are present. An empty joint sample is NULL. Weights that sum to zero give NaN where the numerator is zero, and ±inf by its sign otherwise: what the formula gives when written by hand (§10's fixture writes `sum(price * qty) / sum(qty)`). There is no zero-weight guard. This overrules the recommendation of E19's first answer, so that `corr` with no variance and `wavg` with no weight are one case.
   - An infinity among the values makes `var`, `std` and `corr` NaN: a deviation from an infinite mean is inf − inf. A `cov` with an infinity among its values is NaN or an infinity, by the order in which the server meets the rows: over the same four rows, arranged four ways, every engine gave both (E19, `infinity.ts`). No rule promises one of them, and §17 says so. One value alone is not in doubt: under ddof 0 it is (x − x)², NaN, and the term of point 4 makes it so on every server.

3. *`.distinct()` (ruling 5).* It is the reduction over the distinct values of its argument, or the distinct tuples of its arguments, under S5's equality (every NaN one value, −0 the value 0), after `.where`.
   - It is `ok` for every kernel that takes an argument, `wavg` included (over distinct pairs). `min`, `max` and `nunique` keep their form.
   - `count()`, which has no argument, refuses `.distinct()` with `E-COMBO`, at the node: the builder refuses it, and so does pass 1 for a plan that arrived as data.
   - `sum({ minCount })` under it counts distinct values.
   - The S5 key stands under `.distinct()` for every kernel, though `sumDistinct` is right without it: one rule.

4. *The forms (E19).*
   - **Notation.** `x` is the argument as the printer writes it, `if(c, x, NULL)` under `.where(c)`. `k(x)` is the S5 key of a float, and `x` for any other type. `F(x)` is `toFloat64` of an integer, and `x` otherwise. `W(x)` is `toInt256` or `toUInt256` of an integer, and `x` otherwise.
   - **The joint count** is written over what can be NULL only:
     - `countIf((x IS NOT NULL) AND (y IS NOT NULL))` when both can be;
     - `count(x)` or `count(y)` when one can be;
     - `count()` when neither can be.

     A null test of what cannot be NULL folds (E18). Under `.distinct()` the joint count is `uniqExact(k(x), k(y))`, which skips a row with NULL in either argument.

   | Kernel | Plain, and under `.where` | Under `.distinct()`, and both |
   | :-- | :-- | :-- |
   | `count(x)` | `count(x)` | `uniqExact(k(x))` (with `nunique`'s `uniqExactIf` where it applies, decision 0040) |
   | `sum` | `ifNull(sum(x), 0)` | `ifNull(sumDistinct(k(x)), 0)` |
   | `sum({ minCount: k })`, and `sumOrNull()`, which is k = 1 | `if(count(x) >= {k:UInt64}, ifNull(sum(x), 0), NULL)` | `if(uniqExact(k(x)) >= {k:UInt64}, ifNull(sumDistinct(k(x)), 0), NULL)` |
   | `mean` | `avgOrNull(x)`, integers widened as before | `avgDistinctOrNull(k(x))`, widened the same way |
   | `min`, `max`, `nunique` | as before | the same |
   | `quantile` | as before | `quantileExactInclusiveDistinctOrNull({p:Float64})(k(x))` |
   | `var`, `std`, ddof 1 | `if(count(x) >= 2, varSampStable(x), NULL)`, and `stddevSampStable` | `if(uniqExact(k(x)) >= 2, varSampStableDistinct(k(x)), NULL)`, and the like |
   | `var`, `std`, ddof 0 | `if(count(x) >= 1, varPopStable(x) + any(toFloat64(x) * 0), NULL)`, and `stddevPopStable` | the same over `k(x)`, with `uniqExact(k(x))` and the `Distinct` kernel |
   | `cov`, ddof 1 | `if(joint >= 2, covarSampStable(x, y), NULL)` | over distinct pairs, `covarSampStableDistinct` |
   | `cov`, ddof 0 | `if(joint >= 1, covarPopStable(x, y) + any(toFloat64(x) * 0 + toFloat64(y) * 0), NULL)` | over distinct pairs |
   | `corr` | `if(joint >= 2, corrStable(x, y), NULL)` | over distinct pairs, `corrStableDistinct` |
   | `wavg(w)` | `avgWeightedOrNull(F(x), F(w))` | `avgWeightedDistinctOrNull(W(k(x)), W(k(w)))` |

   - *The term under ddof 0.* 26.8 gives the population variance, standard deviation and covariance of one NaN, or one infinity, as 0, where S3 and IEEE arithmetic give NaN. 26.11 and the embedded engine give NaN. Adding the value times 0, which is 0 for a finite value and NaN otherwise, makes one value (x − x)² on every server. From two values on, the server's variance is already NaN wherever a value is not finite, so the term changes nothing there. It is one term inside the same guard, so the guard's count is written once.
   - *`avgWeighted` of integers.* The function is three things by the types it is given (E19, `run.ts` and `weights.ts`):
     - two integers of up to 64 bits it multiplies and sums in their own width, which wraps: two rows of 2^63 − 1 weighted by themselves give −1;
     - a float value beside an integer weight it takes as an integer: 0.5 and 1.5 weighted by 1 and 3 give 0.75, where 1.25 is due;
     - an integer of more than 64 bits it takes as a `Float64`, and it multiplies and sums in `Float64`. Written in 256 bits, the weights −(2^63 − 1) and 2^63 − 2 are 2^63 each and sum to 0, not to −1.

     So an integer is written as the `Float64` the function would make of it, `toFloat64(x)`. That cannot wrap, keeps a float's fraction beside an integer weight, and is the meaning ruling 6 gives every reduction whose result is a `Float64`. The first form built here wrote the integer in 256 bits, on a reading of E19's first inputs as exact sums; `weights.ts` shows the two forms give the same answer on every input, and over fifty million rows the 256-bit form took five times as long or more. Under `.distinct()` the integer is still written in 256 bits: the answer is the same, and two integers that one `Float64` stands for stay two pairs, where `toFloat64` would make them one.
   - *`OrNull` gives NULL for an empty joint sample* under both values of `aggregate_functions_null_for_empty`, on every engine, so `wavg` needs no `joint >= 1` (ruling 4).
   - *`-Distinct` and `-OrNull` in either order* (`avgDistinctOrNull` and `avgOrNullDistinct`, `sumDistinctOrNull` and `sumOrNullDistinct`) gave the same answer on every input, empty and not, on every engine.

5. *`sumOrNull()` and `minCount` (ruling 6).* The builders write one node for both, `sum` with `minCount`, and the printer lowers it one way, the guarded form, for every k, 0 included. With k = 0 the guard is always true, so the value is plain `sum`, and the result keeps the `Nullable` type the contracts give `sum({ minCount })`. `k` is a parameter `{_chdf_pN:UInt64}` (L8). The thresholds 1 and 2 of the ddof guards, and the 0 of the single-value term, are the printer's own constants from a closed set, decided by the kernel and not by a user. They are written as they are, as `count() >= 2` would be in any SQL, and no user's value reaches them, so L8 holds: every value a user gives is a parameter.

6. *Values taken as `Float64` (ruling 1: option (b) of issue #166).* The functions the spec names stay: `quantileExactInclusive` and the `Stable` variants. S11 now says what "exact" means: no sketch and no sampling. A reduction whose result is a `Float64` computes in `Float64`, from its values as `Float64`, except where a rule says it sums exactly (the mean of integers, S14). S12 says the same of the variance, and §5.3 of `wavg`. §17 gets the limit, with E19's measured rows:
   - the median of `Int64` at its ends is 0 where −0.5 is exact;
   - the median of 2^53 + 1 and 2^53 + 3 is 2^53;
   - their sample variance is 8;
   - the sample variance of the `Decimal(38, 10)` values 10^27 + 0.1 and 10^27 + 0.3 is 0;
   - `wavg` of 7 and 3 weighted by −(2^63 − 1) and 2^63 − 2 is −inf, where the exact sums give 2^65 − 1;
   - `wavg` of 1 and 0 weighted by 2^53 + 1 and 1 is 1, where the quotient is 0.9999999999999999.

   The exact sum S14 gives the `mean` of integers has a last step of its own, measured here because the candidate above shares it: the servers make an integer past 2^64 a `Float64` by rounding twice, so the mean of the `UInt64` values 2^64 − 1 and 2050 is 2^63 on every engine, where the exact sum over the count, rounded once, is 2^63 + 2048 (E19, `weights.ts`). It is one unit in the last place, inside the twelve digits a float is compared to (§14). §17 says it; S14 and its lowering stand.

   Whether integers should have an exact form waits in issue #166. For `wavg` one was measured: two integers of at most 64 bits multiplied and summed in 256 bits, each sum then a `Float64`, give the quotient of the exact sums on every engine (E19's candidate), at three to four times the time of the form above. It is not built, and it has no like under `.distinct()`.

   **The owner's ruling, 2026-11-28:** keep `wavg` in `Float64`, and say in the documentation what exact integer sums cost. So §5.3, §17 and the comment on `wavg` in the contracts say it. Built in, exact sums are three to four times the time. Written out in chdf as it stands, `x.widen().mul(w.widen()).sum().div(w.widen().sum())`, they are about twice the time and gave the exact sums' answer on every input of 64-bit integers, on every engine (E19, `weights.ts`). For `wavg` the question of issue #166 is closed. For `var`, `std`, `cov` and `quantile` it stays open. A decimal under `var`, `std`, `cov` and `corr` is taken as `Float64` by the same rule. That is not S13's question, which governs a decimal result: these kernels return `Float64` by the contracts (`FloatOf`).

7. *The cells (ruling 7).*
   - `tools/reductions.ts` builds, for each cell of scope `none`, chains of the kernel over every option it lowers (a float, an integer, a column that can be NULL, grouped and not). It runs the SQL chdf writes on the engine the environment names, and holds the rows to the reference interpreter. Every chain agrees: the cell is `ok`. The builders or pass 1 refuse it with a code that is not `E-CAPABILITY`: the cell is `{ error }`. It does not compile: it stays unknown.
   - Established on embedded 26.11.1.1, ClickHouse 26.8.49.6 and ClickHouse 26.11.4.11: the twelve kernels with a lowering under each of the four combinator sets, 48 cells, all `ok`. The other 252 stay unknown, each saying what it waits for:
     - `first`, `last` and `ewm`: A7's check that an order is total within each group;
     - a window scope: its lowering, in M2.

     `needs` names a server capability, so these are not `needs`.
   - Pass 1 compiles a reduction only where its cell is `ok`. It reads `spec/data/cells.json`, which `tools/data.ts` and the tool generate from `reductions.json` and the `xref` gate holds to it, as `fixes.json` is held to `errors.json`. So the core carries the 48 cells, about a kilobyte, and not the 21 kB of the matrix.
   - `test/reductions.test.ts` derives the cells again on every engine it runs on, and the conformance matrix runs it on every server and profile. It also holds pass 1 and the file to each other both ways.

8. *The comparison of statistics (ruling 1).* A server computes `var`, `std`, `cov` and `corr` by its own algorithm in `Float64`. The reference computes them exactly, from the same values as doubles, and rounds once.
   - The algorithms are not exact where the result is a double. 1914.25 came back as 1914.2500000000002, and 2500.5 as 2500.4999999999995, so "exact wherever the result is representable" does not hold.
   - What they give exactly is 0 where a side does not vary, where every deviation is 0. Those are compared exactly, and so are NULL, NaN and the infinities.
   - Every other statistic is compared within `STATISTIC_TOLERANCE` of the size it is held to. That is the size of its deviations (its own value for `var` and `std`, the product of the two spreads for `cov`, 1 for `corr`) and, beside it, n times the size of the values times the other side's spread. A covariance that cancels to nearly 0 is held to that size and not to its own.
   - The second part is there because the server takes each deviation from a mean that is itself a `Float64`, so a deviation carries an error of about the last place of the mean. Values far from zero and close to each other lose that many digits. The population variance of the `Int32` values 2147483647, 2147483647 and 2147483646 is 2/9, and every engine gives 0.22222224871317545: seven places (E19). The first tolerance held every statistic to the size of its deviations alone, and reduction case 15758 of the long run failed it. §17 states the limit.
   - The bound is set a margin above the largest difference measured over the long run (Evidence). `compare` in `test/differential.ts` documents it.
   - Where a deviation, a sum of n values or a product of two deviations can pass the largest double, the server's algorithm overflows on the way, to NaN or an infinity by the order it meets the values. The reference names such a statistic `float-statistic-range`, an indeterminate result as `float-sum-order` is, and §17 says so. Case 1109 of the long run found it: a covariance of 1.8 × 10³⁰⁸ against integers near 2³², which is −inf exactly rounded and NaN on the server, by the SQL as written and by every simpler form of it.
   - At the bottom of the range it is the same. Where the square of a side's spread is too small for a `Float64` to hold with its digits (the reference takes 10⁻²⁹⁰), the products the server sums are lost, and the result is 0, NaN or an infinity. The correlation of 0 and 5e-324 with −2.25 and −7.75 is −1, and every engine gives −inf (E19). The reference names that `float-statistic-range` too.
   - The reference takes the square of a correlation as a rational before it is a double. Its first form divided by the root of the product of the two co-moments as doubles. Reduction case 12708 showed that product pass the largest double where the answer is plain: the correlation of `Int256` values near −2^255 with themselves is 1, and the reference said 0. Case 4310 showed the same product fall to 0 at the other end, where the reference had agreed with the server's −inf by making the server's own mistake.

9. *Matrix profile (ruling 10).* E19's compiled-at-first-sight runs set `min_count_to_compile_expression = 0` and `min_count_to_compile_aggregate_expression = 0`. A profile of two settings goes through `PROFILES`, the workflow, the cell file names and `CHDF_ENGINE_PROFILE` cleanly. But `test/support.json` holds cells that run 46090468651 recorded under `min_count_to_compile_expression=0`, and a test holds every recorded profile to be one the matrix has. So `min_count_to_compile_expression=0,min_count_to_compile_aggregate_expression=0` is added as a second profile, and the recorded one keeps its name.

10. *Result types (ruling 8)*, as measured and as pass 1 says them:
    - `count` and `nunique`: `UInt64`.
    - `var`, `std`, `cov`, `corr`, `wavg` and `mean`: `Nullable(Float64)`, whatever the input.
    - `sum({ minCount })`: `Nullable` of `sum`'s type.
    - `min` and `max`: `Nullable` of the input's.

    A `Float32` sum is `Float64`, and so is pass 1's (`sumType`). `spec/data/types.json` has no table for the new kernels: its operator lists name them, and the contracts' `FloatOf` and `SumOf` give their types. The engine fixture reads the types from the answer itself and holds them to pass 1's.

11. *What a new kernel touches in the staging (decision 0039).*
    - `uses` counts each argument's writes as the lowering makes them (`writes` in `src/sql.ts`):
      - `sum` once, and twice with `minCount`;
      - `var`, `std` and `cov` twice with ddof 1 and three times with ddof 0;
      - `corr` twice;
      - `wavg` once;
      - each doubled under `.distinct()` for the S5 key.

      So a column past the bound is read from the stage before where that is more than once. The condition of a `.where` is counted the same.
    - A new measure is a measure as written. With no key, a projection that keeps it joins its stage, and one that keeps only an expression over it opens one (point 6 of 0039). In `HAVING` and as a sort key it is written again as its expression.
    - The naming rule reads the arguments, so nothing changes there. The L13 nesting test lists reductions among what cannot take its own result.

12. *The reference interpreter and the generator.*
    - The interpreter reads the new kernels, options and `.distinct()` as above. The statistics are taken exactly from values as `Float64`, and `wavg` from products and sums of them as `Float64`, which is an indeterminate result (`float-sum-order`) where the order of addition can change a sum. It already took a quantile's values as `Float64` before interpolating. That is what the server does, and now what the rule says.
    - The generator draws the new kernels in place of a kernel it drew, from a stream of their own, and a side stream adds copies of rows with the other zero. The coverage test holds each at a floor.
    - The mutant search asks each seed three ways:
      - as the generator drew it before this record, where every earlier mutant is found;
      - as it draws now;
      - as one reduction of its table by what this record lowered (`reductionCase`).

      A disagreement the compiler as it is shares is not a mutant found: the search fails on it, and names the case.
    - A property of its own compares every seed's reduction case as the compiler writes it ("S3, S4, S5, S11, S12, S14, S21 [property]: … one reduction of every row or of each group …"). The mutant search sent those cases only where a mutation touched their SQL, so the compiler's own answer on most of them was never asked. The first survey that asked them all, 5 000 seeds on 26.8.49.6 and 26.11.4.11, found four the interpreter decided wrongly: three were `wavg` of integers, which it took from exact sums and the server does not, and one a covariance with an infinity among its values, which it took as NaN.

**Evidence.**

- Experiment E19, every proposed form, every input, on all three engines and under every profile:
  - **Embedded 26.11.1.1:** 5 profiles, 33 320 statements.
  - **26.8.49.6:** 10 profiles, 66 640 statements.
  - **26.11.4.11:** 5 profiles, 33 320 statements.

  No profile changes an answer. The only failures of a proposed form are the limits §17 lists: inputs whose values or sums a `Float64` does not hold, which ruling 1 accepts (the rows of point 6, and two `UInt128` values one apart), and the two of point 8, values far from zero and close to each other and a spread too small to square.
- Experiment E19, `weights.ts`: what `avgWeighted` does with an integer in 256 bits, on five inputs and over fifty million rows, the same on all three engines.
- Experiment E19, `infinity.ts`: a covariance with an infinity among its values, over the same four rows in sixteen arrangements on each engine.
- `test/engine.test.ts`, each under both analyzers, both values of `aggregate_functions_null_for_empty`, and with everything compiled at first sight:
  - "S12, S3, S4, S21 [fixture]: …", over five groups worked out by hand and an empty table, with the result types read from the answer;
  - "S21 [fixture]: the sample of cov, corr and wavg …";
  - "S5 [fixture]: a reduction under distinct …", with −0 and 0, and two NaNs of other bits;
  - "S14 [fixture]: wavg of integers does not wrap …", at the ends of `Int64` and `UInt64`;
  - "S11, S14 [fixture]: wavg computes in Float64 from its values as Float64, an integer too …": weights past 2^53 that cancel, a weight past 2^53, a float weighted by integers, and under `.distinct()` integers that one `Float64` stands for;
  - "S12, S11 [fixture]: var, std, cov and corr of a Decimal take its values as Float64 …", at 18 digits and at 38;
  - "§10 staging [fixture]: a measure decision 0041 lowered stands in HAVING …".

  Each passes on the embedded engine, 26.8.49.6 and 26.11.4.11.
- Each fixture fails without the part of the lowering it is for, shown in a scratch copy of the tree on the embedded engine and on 26.8.49.6:
  - without the ddof guard, the S12 fixture and the staging fixture;
  - without the single-value term, the S12 fixture, on 26.8 only, as point 4 says;
  - without the joint count, the S12 fixture;
  - without the S5 key, the S5 fixture;
  - with the integers of `wavg` as their columns have them, the S14 fixture, the S12 fixture and the S11, S14 fixture;
  - with them as `Float64` under `.distinct()`, or as their columns have them there, the S11, S14 fixture;
  - with `minCount` strict, the S12 and S5 fixtures.
- `test/sql.test.ts`, "golden: a reduction decision 0041 lowered writes its argument as often as its form does …": the stage counts for writes of one to four, and the joint count over what can be NULL only.
- `test/reductions.test.ts` on every engine; `test/load.test.ts`'s L13 nesting test unchanged.
- Mutants, each found within its bound:
  - `statistic-guard-dropped`, `ddof-exchanged` and `min-count-strict`;
  - `distinct-key-dropped` (three rows at least: both zeros and a value besides) and `pair-key-dropped`;
  - `wavg-narrow`;
  - `joint-per-leaf`, stated in `FOUND_LATER` at case 869;
  - `single-value-term-dropped`, which is harmless from 26.11 and is held there to not being found.

  `mean-null-guard` now covers `avgDistinctOrNull` too.
- The long runs. The SQL is the same in all of them; the reference took its last corrections (point 8) between the first group and the rest.
  - **Every seed three ways**, as the generator draws it, over hostile names and values, and as its reduction case, for 5 000 seeds, before those corrections: on 26.8.49.6 under its defaults, with the old analyzer, with everything compiled at first sight, and with both, 14 211 cases agree each time and four do not, which are the two seeds of issue #160 and their twins. On 26.11.4.11 under its defaults all 14 215 agree.
  - **The same, after them**, under the defaults: on 26.8.49.6, 14 209 agree and the same four do not; on 26.11.4.11 all 14 213 agree. Two reduction cases fewer are compared, which the reference now names for a spread too small to square.
  - **The reduction case of each of 20 000 seeds**, of which the comparison accepts 16 777: every one agrees on the embedded engine; on 26.8.49.6 under its defaults, with the old analyzer, and with the old analyzer and everything compiled; and on 26.11.4.11 under its defaults and with everything compiled.
  - **The differential test on the embedded engine** at 5 000 and at 20 000 cases (`CHDF_REFERENCE_CASES`): every property holds, and every mutant is found within its bound.
  - **Statistics.** Over the reductions of 20 000 seeds, 12 070 were compared, 5 704 of them exactly, and the largest difference of the rest was 7.4 × 10⁻¹⁷ of the size it is held to, the same on all three engines. `STATISTIC_TOLERANCE` is 2 × 10⁻¹⁵, about thirty times that.
- The conformance matrix on the branch, [run 46125513312](https://github.com/DevinRB/chdf/actions/runs/46125513312): 138 tests in every cell, on 26.8.49.6 under the eight profiles whose settings it has and on 26.11.4.11 under all ten.

**Consequences.**

- 48 cells of `reductions.json` are established and 252 wait. A cell moves only by a run of `tools/reductions.ts --write` on the reference servers.
- The single-value term can go the day 26.8 is no longer a reference server.
- Provisional, for the owner: everything marked as a ruling above. In particular:
  - the IEEE principle, and so NaN for `corr` with no variance and the infinities of `wavg` with no weight;
  - the meaning of `.distinct()` for `cov`, `corr` and `wavg`;
  - option (b) of issue #166 for `var`, `std`, `cov` and `quantile`. For `wavg` the owner has ruled (point 6).
