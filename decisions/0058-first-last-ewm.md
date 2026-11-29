# 0058: first, last and ewm in an aggregation

2026-11-29 · accepted · issue #192 (A17) · settles #191 question 7

**Context.**

- A7 (#29, decision 0049) built the check that says whether an order is total (`E-ORDER`). The kernels that need one, `first`, `last` and `ewm`, still had no lowering, and their twelve cells of scope `none` in `reductions.json` were unknown.
- The spec named the three and said little more:
  - not what `first` and `last` do with NULL, beyond S3's "reductions skip NULL";
  - not what `ewm` computes;
  - not which time a halflife in time is measured on;
  - not what `.distinct()` means beside an order.
- Spec §8.5 says a default taken from a role "is written into the plan when the verb is called". Decision 0049 found the default order in pass 1 instead, from the frame's roles. The owner ruled #191 question 7 for the spec (decision 0057), and left this package to build it.

**Decision.**

1. *`first` and `last`* are the value of the first and the last row in the reduction's order whose value is not NULL. NaN is a value (S3). With no such row the result is NULL (S4).
   - This is S3's "reductions skip NULL", and the pick pandas makes by default.
   - It is not S10's row selection. `latestBy` takes every attribute from one row, NULLs included. One `first` has one attribute, and two of them in one aggregation can come from two rows.
2. *`ewm({ halflife })`* is Σ wᵢxᵢ / Σ wᵢ over the rows whose value is present, in `Float64` from the values as `Float64`, with wᵢ = 2^(−dᵢ/h).
   - For a halflife in rows, dᵢ is the number of those rows after row i in the order.
   - For a halflife in time, dᵢ is the time from row i to the last of those rows. It is measured on the first key of the order, which must be a time (`E-TYPE` otherwise, by name on a `Date`). A row whose time is NULL is skipped.
   - With no row the result is NULL (S4). NaN carries, as in every statistic (S3).
   - This is pandas' `ewm(halflife).mean()` with `adjust=True`, at the last row. A row with no value moves nothing: pandas counts it unless `ignore_na`, and S3 skips NULL.
   - The order of the rows matters for a halflife in rows. For a halflife in time it matters only through which row is last: rows that tie in the order share a time, and so a weight.
3. *An order written in.* Where a `first`, `last` or `ewm` is given no order, the aggregation that takes it writes the frame's event time and tie-break into the plan when it is called, ascending with NULLs last.
   - With no event time there is no order, and pass 1 says `E-ORDER` as before.
   - A plan that arrived as data and names no order is `E-ORDER` as well. A role writes no SQL, so the frame's roles do not supply one at compile. No builder writes such a plan.
   - An empty `orderBy` is no order given.
   - The evidence check is unchanged. It reads the order the plan holds, and names an order that is the frame's event time and tie-break as such.
4. *Under `.distinct()`* each of the three is `E-COMBO`, where it is built.
   - A distinct value stands in many rows, so it has no one place in an order.
   - Any choice of a place, its first row or its last, would make `first` and `last` disagree on which value is where.
5. *One direction.* Every key of the order goes in one direction. An order whose keys go both ways refuses by name; issue #210 (M2) builds it. Reversing every key is the workaround: the first in one order is the last in the other.

**The lowering.**

- The order is one tuple, compared as the order compares its rows (S2). For each key:
  - `isNull(k)` where it can be NULL;
  - `isNaN(k)` where it is a float;
  - the key itself.

  The two tests are turned to `isNotNull` and `NOT isNaN` where the NULLs stand before the values in the tuple's direction. So two NULLs, two NaNs and the two zeros tie, as S5 has them, and the next key decides.
- `first` and `last` are `argMinOrNull(x, tuple)` and `argMaxOrNull(x, tuple)`, swapped where the order is descending. The server skips a row whose argument is NULL, and `OrNull` gives NULL over no row, whatever `aggregate_functions_null_for_empty` says.
- `ewm` gathers `(tuple, x, ticks)` for the rows where x, and for a halflife in time the time, are present. It sorts them, or sorts them in reverse for a descending order, and computes the weighted mean in arrays.
  - The time is the key's ticks: `reinterpretAsInt64`, seconds for a `DateTime`, 10⁻ᵖ s for a `DateTime64(p)`.
  - The difference from the last is taken in `Int128` and brought to nanoseconds there. It is one `Float64` before it is divided by the halflife in nanoseconds, which travels as a parameter.
  - What `ewm` holds is as large as its group (§17). `exponentialTimeDecayedSum` would hold one row for a halflife in time; one lowering for both kinds was preferred, and a bounded one can follow.
- Measured before it was written, on the embedded engine:
  - The server's tuple order of an Enum, a UUID and an IPv6 is the order S2 gives them. A UUID goes by its second eight bytes.
  - `argMin` skips NULL.
  - `reinterpretAsInt64` gives a time's ticks.

**What changed.**

- `src/expr.ts`:
  - `withOrder` writes the order in.
  - `distinct()` refuses the three.
  - `ewm()` checks the first key of a halflife in time.
  - `ORDERED` names the kernels.
- `src/frame.ts`: an aggregation writes the order.
- `src/bind.ts`:
  - The three are lowered kernels, and `orderBy` and `halflife` are lowered options.
  - A plan that names no order is `E-ORDER`, and one that goes both ways refuses by name.
  - Pass 1 looks into a reduction's expressions and not its options.
- `src/sql.ts`:
  - `#ordering` and `#ewm`.
  - What a reduction holds now includes the keys of its order, for parameters, flags, size and how often a column is written.
- `src/evidence.ts`: names an order written in from the event time.
- `spec/spec.md`:
  - §5.3 says all of the above.
  - §17 says what `ewm` holds and where its weight leaves the `Float64`.
- `spec/data/reductions.json` and `cells.json`: the twelve cells, by `tools/reductions.ts --write`.
- `tools/reductions.ts`:
  - The table has a column `n` that tells its rows apart, stated with `law.unique` and assumed, and a time that ties and is NULL.
  - An `E-ORDER` there is no longer taken for an unknown cell.
- `tools/data.ts`: an unknown cell of scope `none` waits for a run, never for A7.
- `test/reference.ts`:
  - The interpreter takes the three, by the order's keys as `sortBy` sorts them.
  - It names `order-ties`, rows that tie where it matters because an assumed order did not hold, and `ewm-underflow`.
- `test/generate.ts`: draws them, from a stream of their own, over a key set the frame proves unique, in either direction with NULLs placed each way, and a halflife in time where the first key is a time.
- `dogfood/queries.ts`: `ci-last`, the last run of each workflow and its smoothed run time.

**Evidence.**

- `tools/reductions.ts` establishes 60 cells and has no problems, on each of these:
  - the embedded engine 26.11.1.1;
  - 26.8.49.6 under its defaults, with `aggregate_functions_null_for_empty=1`, with the old analyzer, and with everything compiled at first sight;
  - 26.11.4.11 under its defaults, with `aggregate_functions_null_for_empty=1`, and with everything compiled at first sight.
- `test/engine.test.ts` adds three fixtures, each under both analyzers, both values of `aggregate_functions_null_for_empty`, and with everything compiled at first sight:
  - every placement of NULL and NaN in each direction, both zeros, an Enum, UUIDs and IPv6 addresses, a `where`, no rows, and the types;
  - `ewm` in rows and in time, with a NULL time, a `where`, NaN and no rows, against the formula computed by hand;
  - an order by a float key that grouping proved unique, of a column with three NaNs and both zeros and of one with NULL. Its ledger is empty: the order rested on nothing assumed.

  The file passes on the embedded engine, on 26.8.49.6 under its defaults and with the old analyzer, and on 26.11.4.11.
- `test/reference.test.ts`: the generator reaches `first`, `last` and `ewm`, and a smallest case for each of the two new open results is held to its plain neighbours.
- `tools/conformance.ts run`, 162 tests in each cell, all of them passing:
  - 26.8.49.6, under each of its profiles. It has no `sql_compatible_division_for_integers`, so those two run nothing.
  - 26.11.4.11, under its defaults.

  The nightly matrix cannot run while CI is blocked (#200). These local cells are the evidence, as the owner allowed.
- The long differential run (`CHDF_REFERENCE_CASES=5000`, embedded) stops at seed 3300. That seed is a `FixedString` searched for a zero byte, whose padding `toString` drops: a defect of A14's lowering, not of this one, recorded as #212. The run at its default size passes.

**Consequences.**

- #191 question 7 is built.
- The reductions of scope `none` are all established: 48 `ok` before, 54 `ok` and 6 `E-COMBO` now.
- `shift`, `cum` and windows of rows still find their default order in pass 1, from the frame's roles, and wait for M2 (#46). When they are lowered, they write it in as these do.
