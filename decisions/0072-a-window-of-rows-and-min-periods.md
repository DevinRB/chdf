# 0072: A window of rows, and minPeriods

2026-11-30 · accepted · issue #255 (T3c, the third part of #231)

**Context.**

- Decisions 0070 and 0071 lowered `over` and `cum`. `roll` was built and refused by name when compiled, and its 120 cells were unknown.
- #255 held both frames of `roll` and an open question, O-11, that only the owner can decide. The window of rows needs neither the open question nor the measurement of tick-scaled offsets ([HYP M1]) that the window of time needs.
- S21 says `minPeriods` counts the joint sample, and the contracts type `roll` as nullable whatever `minPeriods` is.

**Decision.**

1. #255 is split. It keeps the window of rows and `minPeriods`. The window of time, the default `on`, the tick-scaled offsets and O-11 go to a package of their own, T3e (#259).
2. `roll({ rows, orderBy })` compiles to its reductions closed by ` OVER (PARTITION BY ... ORDER BY ... ROWS BETWEEN n − 1 PRECEDING AND CURRENT ROW)`. The order is written as `cum`'s. `n` is a whole number the builder has checked, written as `LIMIT` writes its count.
3. Given no order, the projection writes the frame's event time and tie-break, as it does for `cum` (decision 0071 point 3).
4. `minPeriods` above 0 is `if(c >= minPeriods, body, NULL)`, where `c` is the count of rows in the same frame at which every argument of every reduction under the window has a value: the joint sample, under `"perLeaf"` too. With `minPeriods` 0 nothing is counted, and the body is made nullable, as the contracts type it.
5. A window's value is what a reduction gives, so which zero comes back is not specified (S3, decision 0036). The reference interpreter says so of every window. Over a frame of `0` and `-0` alone, `quantile` under distinct is `0` on the server and was `-0` in the reference.
6. The 60 cells of `roll.rows` are established by `tools/reductions.ts` over two rows by a partition and three rows with `minPeriods: 2` over every row: 54 ok, and first, last and ewm under distinct `E-COMBO`, as without a window.

**Evidence.**

- `test/engine.test.ts`, under every setting of `REDUCTION_SETTINGS`: sums over two rows by a partition and over three rows in the other direction, over a float key with a NULL and a NaN; `minPeriods` over a sum, a count, and a joint and a per-leaf ratio.
- `test/reference.test.ts`: the reference evaluates the frame, and a tie at either edge of it is `order-ties`. The generator draws a window of rows in place of `cum` half the time, with `minPeriods` now and then. Two mutants are found: a frame widened to the whole partition at case 140, and a frame one row short at case 140, which shrinks to five rows because the generator orders only by what a grouping proved unique.
- The cells and the tests were run on the embedded engine, on 26.8 by default, with the old analyzer and with `min_count_to_compile_expression=0`, and on 26.11 by default and with the same setting.
- `dogfood/queries.ts` asks how long each workflow's last three runs took on average, once it has had three.

**Consequences.**

- `roll` over time waits for #259, and the ranks for #256.
