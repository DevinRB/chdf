# 0071: A running reduction is a frame of rows up to the row

2026-11-30 · accepted · issue #254 (T3b, the second part of #231)

**Context.**

- Decision 0070 made every aggregate call the printer writes a window function where a window closes it, and lowered `over`. `cum` was built and refused by name when compiled, and its 60 cells were unknown.
- S1 asks of `cum` an order that is total within the partition, and pass 1 already holds it to that: an `orderBy` that, with the partition, covers a key set with evidence, or the frame's event time and tie-break.
- SQL has two frames that run from the start of a partition to a row. `RANGE BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW`, the default under an `ORDER BY`, takes the row's peers too. `ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW` stops at the row.

**Decision.**

1. `cum({ by, orderBy })` compiles to its reductions closed by ` OVER (PARTITION BY ... ORDER BY ... ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW)`. The partition is written as `over`'s. Each key of the order is written as a key of `sortBy`, with its direction and its NULLs placed, so NULL and NaN stand where S2 puts them.
2. The frame is of rows. Under a total order no row has a peer, so the two frames give the same rows, and `ROWS` says what is meant without leaning on that. Where an assumed key set is broken by the data, rows that tie are taken in an order the server chooses. The reference interpreter calls such a result indeterminate (`order-ties`), as it does for first, last and ewm.
3. A `cum` given no order takes the frame's event time and tie-break, ascending with NULLs last, written by the projection that takes it, as a first, last or ewm under a window does (§8.5, decision 0070 point 7). With neither, the order is not total and pass 1 says `E-ORDER`, as before.
4. The kernel cells of `cum` are established by `tools/reductions.ts`, over the order of a key that tells the rows apart, by a partition and over every row, one direction and the other. 54 are ok, and first, last and ewm under distinct are `E-COMBO`, as without a window.
5. Inside the clause of a window, `ORDER BY` and the direction of a key are the window's, not a sort's. The source map's property test says so.

**Evidence.**

- `test/engine.test.ts`, under every setting of `REDUCTION_SETTINGS`, covers a running sum by a partition in each direction with NULLs first and last, over a float key that holds a NULL and a NaN; a running count; and a joint and a per-leaf ratio of sums.
- `test/reference.test.ts`: the reference interpreter evaluates `cum` over the rows of the row's partition, sorted by the order as `sortBy` sorts, up to the row. The generator draws a running reduction in place of `over`, from the windows' own stream, wherever the frame proves a key set unique (9 of 250 cases, all agree; all agree in a run of 2000). The mutant that widens the frame to the whole partition is found at case 204.
- The cells and the tests were run on the embedded engine, on 26.8 by default, with the old analyzer and with `min_count_to_compile_expression=0`, and on 26.11 by default and with the same setting.
- `dogfood/queries.ts` asks how much CI time each workflow has used in all, run by run: a running total in the order the model's event time and tie-break give, which the projection writes into the plan.

**Consequences.**

- `roll` and the ranks are what is left of #231's windows: #255 and #256.
- `AggOps.cum` leaves the list of what has no lowering.
