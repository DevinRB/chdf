# 0070: A window is a reduction whose calls the window closes

2026-11-30 · accepted · issue #253 (T3a, the first part of #231)

**Context.**

- `roll`, `cum` and `over` built, and refused by name when compiled. The 240 cells of the window scopes were unknown (decision 0041).
- Each kernel's lowering in an aggregation is an expression over several aggregate calls. A sum is `ifNull(sum(x), 0)`. A variance is `if(count(x) >= 2, varSampStable(x), NULL)`. A first is `argMinOrNull(x, tuple(...))`. Rewriting each kernel for windows would make two lowerings to keep in step.
- A window function in SQL is an aggregate call followed by `OVER (...)`. It is evaluated after WHERE, GROUP BY and HAVING, and before DISTINCT, ORDER BY and LIMIT. It cannot stand in WHERE, GROUP BY or another window.

**Decision.**

1. Every aggregate call the printer writes ends with a marker. Outside a window it writes nothing; inside one it writes the window's clause, ` OVER (PARTITION BY ...)`. So a reduction is written once, and is a window function where its scope makes it one. A server aggregate (`aggFn`) is closed the same way.
2. `over({ by })` compiles. The partition keys are written as group keys are: a float key by its S5 key, and a NULL key is one partition. The kernel cells of `over` are established by `tools/reductions.ts` (54 ok; first, last and ewm under distinct `E-COMBO`, as without a window), on 26.8 under every profile and on 26.11.
3. A composite under one window shares its sample unless `support: "perLeaf"` (S21). Each leaf's condition is joined by "every argument of every leaf that can be NULL is not". A server aggregate has no condition to join, so beside another reduction under a joint window it refuses by name.
4. Stages:
   - A projection that holds a window opens a stage after a grouping or a limit, so the window is over that stage's rows.
   - A filter after a window opens a stage (S18).
   - A verb that uses a column holding a window inside an expression or a clause reads it by name from the next stage.
5. What the conformance matrix found on 26.8 with the old analyzer, which evaluates the windows of a SELECT in a step of their own:
   - A sort after a window opens a stage. ORDER BY over an expression there is error 47.
   - A window gives its rows in the order it computed them in. A projection holding a window on a sorted stage therefore opens a stage. The sort's keys leave the sorted stage as hidden columns and are the window stage's ORDER BY, evaluated after the window, so a sort before a window still orders its output.
   - An order given stages before, whose keys the stage no longer has, refuses by name: `Compiling a window over rows a sort ordered stages before`.
   - A constant over a window's result is folded only where it is a literal: `toDecimal128(sum(x) OVER (), toUInt8(4))` is error 44. So the printer's scale constants are written as literals under a window outside every aggregate call, and as `toUInt8(n)` everywhere else. That is the only place experiment E20's binding of a literal to a WHERE constant cannot reach.
6. A window in a filter, a sort key, an aggregation, a join's condition or another window refuses by name in pass 1 (`Compiling a window in a filter`, and so on). Each of them is the window assigned first, which the user can write.
7. The projection that takes a window writes the event time and tie-break into a first, last or ewm under it that has no order, as an aggregation does (§8.5).
8. Pass 2's one rule, `pushIntoJoin`, moves a filter into a join's side, above that side's windows. So no filter crosses a window, and a widened scan predicate is not written yet.

**Evidence.**

- `test/engine.test.ts` covers:
  - partitions by a nullable text and by a float holding both zeros and two NaNs;
  - partitions by two keys, and a count over every row;
  - a joint and a per-leaf ratio of sums;
  - a filter before and a filter after the window.
- It runs under every setting of `REDUCTION_SETTINGS`, the compile-at-first-sight profiles among them.
- `test/reference.test.ts`: the reference interpreter evaluates `over` over the partition of each row in the projection's input, with the joint sample. The generator draws windows from a stream of its own, by a drawing over that stream alone and under new names, so every other draw of a seed is what it was.
  - 66 of 250 cases hold a window, 18 of them over a composite, and all agree.
  - A mutant that drops the partition is found at case 29.
- The cells: `tools/reductions.ts` agrees with the reference on all 60 cells of `over`. It was run on the embedded engine, on 26.8 by default, with the old analyzer and with `min_count_to_compile_expression=0`, and on 26.11 by default and with the same setting.

**Consequences.**

- `cum` (T3b) and `roll` (T3c) are the same printer with a frame added to the clause.
- The dogfood question `slow-days` climbs to rung 3.
- The cross-cutting bullets of #231 stay open: E-ROLE under a window, and a widened scan predicate under S18.
