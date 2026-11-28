# 0043: The owner confirms decision 0041, rules that a `Float64` reduction is a stated limit with exact integers as an optional pack, and raises the core's ceiling to 60 kB

2026-11-28 · accepted · issues #174, #166 and #40 · the owner's rulings

**Context.** Three things waited for the owner after issue #31.

- Decision 0041 lowered the reductions of scope `none` on a scope and ten rulings it called provisional. Issue #174 put them to the owner, with two things the coordinator had done on its own word: the rewording of the first box of issue #31, and the row for S12 in `LAWS.md`.
- Issue #166 asked what the spec promises of a reduction whose result is a `Float64`: that it computes from its values as `Float64`, as built, with the limits stated (b), or that integers have exact forms (a). Decision 0041 took (b) provisionally, and the owner had ruled on `wavg` alone.
- After issue #31 the core was 38 263 B of a 40 000 B ceiling, with 177 of its 251 members built. Issue #40 said that A10 or A11 would pass the ceiling, and that a ceiling moves only by a decision record.

**Decision.** The owner ruled on each on 2026-11-28.

1. *Decision 0041 is confirmed.* On issue #174: "confirmed". Its scope and its rulings stand, and are no longer provisional:
   - scope `none` only, with `first`, `last` and `ewm` waiting for A7 and the window scopes for M2;
   - a reduction is NULL where it has too few values to be defined, which for `var`, `std` and `cov` is fewer than ddof + 1 and for `corr` fewer than two pairs, and is otherwise what its formula gives in IEEE arithmetic;
   - `.distinct()` is the reduction over the distinct values, or the distinct pairs, of its arguments under S5's equality, after `.where`, and `count()` with no argument refuses it;
   - `sumOrNull()` is `sum({ minCount: 1 })`;
   - a covariance of several pairs with an infinity among them has no single answer;
   - `wavg` by a decimal weight refuses by name;
   - pass 1 compiles a reduction only where its cell is `ok`, and the matrix has the profile that compiles aggregates at first sight.

   With them stand the two things issue #174 named. The first box of issue #31 reads "each cell chdf writes SQL for", and that issue is closed. The row for S12 in `LAWS.md` and the comment on `std` in the contracts say "fewer than ddof + 1 values".
2. *A reduction whose result is a `Float64` computes in `Float64`, from its values as `Float64`.* On issue #166: "(b) as recommended." S11 and S12 say it, and what §17 lists are limits and not defects: an integer past 2^53 or a decimal of more digits than a `Float64` holds is rounded on the way in, and values far from zero and close to each other lose digits in a variance. The owner had ruled the same of `wavg` earlier that day (decision 0041, point 6).
3. *Exact integers are an optional import, at a lower priority.* On issue #166: "exact integers documented as a lower priority follow-up package that can optionally be imported and used". So §3.2 has an entry point for them, `chdf/packs/exact`: `wavg`, `var`, `std` and `cov` of integers of up to 64 bits, as functions over row expressions that expand to core nodes before a plan exists. It adds no node and no lowering, so the core does not grow by it. Issue #176 is the package, in M5, which is the milestone for what demand asks for.
4. *The core's ceiling is 60 kB.* In the working session: "Raise the core ceiling to 60kb". `core.gzip.max` in `BUDGETS.md` is 60 000 B, and §3.2 says 60 KB. It is still a hypothesis, marked **[HYP M1]**: the record that closes M1A and the measurement of the complete core at M1B set it again, and either may split the entry point instead. Issue #40 still holds that measurement and the split decision.

**Evidence.**

- The words quoted are the owner's: on issue #174 at 2026-11-28T09:31Z, on issue #166 at 2026-11-28T09:19Z, and in the working session.
- Decision 0041 and experiment E19 hold what was measured of the reductions. For the exact forms: the candidate "exact over Int256" for `var` and "sums exact in 256 bits" for `wavg` were right on every engine over integers of up to 64 bits, and `x.widen().mul(w.widen()).sum().div(w.widen().sum())`, which chdf compiles today, gave the exact sums at about twice the time of `wavg`.
- `npm run budgets` on the commit before this record: `core.gzip` 38 263 B. `npm run surface`: 177 members built of 251.

**Consequences.**

- Decision 0041 is not edited. Its status line calls its rulings provisional, and this record is where that ends.
- Issues #174 and #166 are closed. Issue #176 carries the exact pack. Issue #40 is no longer needed before A10 or A11 can merge.
- §17 no longer says that issue #166 asks: it says the limit is the rule, and where the exact forms will be.
- `core.gzip` is still pinned at 36 792 B with its 10 % margin, which the gate holds beside the ceiling. A10 will pass that margin and re-pin, as `BUDGETS.md` expects.
- What would reopen point 2 is a rule that a `Float64` cannot meet. What would reopen point 4 is the `size` gate at 60 kB, or the measurement at M1B.
