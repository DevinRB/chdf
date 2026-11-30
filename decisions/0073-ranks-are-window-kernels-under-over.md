# 0073: The ranks are kernels that stand alone under over

2026-11-30 · accepted · issue #256 (T3d, the fourth part of #231)

**Context.**

- Decision 0065 (O-26) ruled that `rowNumber`, `rank` and `denseRank` are window kernels under `over`, which need a total order that chdf can check and `aggFn` cannot. It left their place in the contracts and the tables to the package that builds them.
- With a total order, `rank` and `denseRank` are `rowNumber`: no two rows share a place. They differ from it only where rows tie, and there their answer does not depend on how the tied rows are taken.
- `over` has a partition and no order. A rank needs one.
- A composite under one window shares a sample (S21). A rank over that sample would rank fewer rows than its partition holds.

**Decision.**

1. The contracts' `Kernel` takes `rowNumber`, `rank` and `denseRank`. Each is a free function, as `count()` is, taking `{ orderBy? }` and giving a non-null `UInt64`. The source grammar reads them as calls, as it reads `count()`. The kernel list of §5.3 and its cells grow to 18 kernels.
2. The order is the rank's own option. Given none, the projection writes the frame's event time and tie-break, as it does for `first` (§8.5). The SQL is the server's `row_number()`, `rank()` and `dense_rank()`, closed by ` OVER (PARTITION BY ... ORDER BY ...)`: the window's partition, then the rank's keys written as `sortBy` writes them. A key may go against the first key's direction whatever its type, since nothing is turned over.
3. `rowNumber` needs an order that is total within the partition (S1), which pass 1 holds to the evidence as it holds `first`. `rank` and `denseRank` need an order and not a total one: rows that tie share a place, so the answer is a function of the plan. Without any order each is `E-ORDER`. This is how this record reads decision 0065's "which need a total order": a total order is what makes `rowNumber` mean one thing, and the other two would mean nothing more than `rowNumber` if they needed one.
4. A rank stands alone under `over`. Without a scope, under `cum` or `roll`, inside a composite, or with `where` or `distinct`, it is `E-COMBO`, where it is built and in pass 1 for a plan as data. Arithmetic on it after `over` is a row expression like any other.
5. Keys tie where the server's sort compares them equal: two NaNs, two NULLs and the two zeros. That is S5's equality, and the reference interpreter's.
6. The cells: under `over` alone each rank is ok, and every other cell of a rank is `E-COMBO` (45 cells), established by `tools/reductions.ts` like the others. The cells of `roll.time` stay unknown with the rest of that scope (#259).
7. Two defects the generated cases met on the way are fixed here. The reader of canonical source took a space after `@` in `c@ left`, which the grammar does not. The ledger listed the types `.as()` states in the order a node's keys were made, so a plan built and the same plan loaded could list them in two orders (L15): they are read in the order of the keys' names.

**Evidence.**

- `test/engine.test.ts`, under every setting of `REDUCTION_SETTINGS`: `rowNumber` by a partition, `rank` and `denseRank` by a partition and over every row in both directions, over a float with two NaNs, both zeros and NULLs.
- `test/reference.test.ts`: the reference ranks each row among its partition with the order `sortBy` uses. The generator draws a rank under `over` in 26 of 250 cases: `rowNumber` over a key set the frame proves unique, and the others over any one or two columns. A mutant that writes `rank` as `row_number` is found at case 32.
- The cells and the tests were run on the embedded engine, on 26.8 by default, with the old analyzer and with `min_count_to_compile_expression=0`, and on 26.11 by default and with the same setting.
- `dogfood/queries.ts` asks which were each workflow's three slowest runs, runs as slow sharing a place.

**Consequences.**

- The surface grows by three free functions. `roll` over time (#259) is what is left of #231's windows.
