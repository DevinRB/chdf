# 0064: A failure on a row a join removes

2026-11-29 · accepted · ruled by the owner · issue #224 · found by the long differential run in A11b (#196)

**Context.**

- The long differential run stopped at join seed 2313, and the same case fails on `main`.
- An anti join leaves nothing of the left side, and an inner join after it has a condition on its right side that overflows (S13) on the right side's one row.
- The reference interpreter answers no rows: no pair meets the condition.
- The server fails with the overflow error. Its query-plan filter push-down moves the condition into the right input, where it meets a row that exists but joins nothing.
- A filter right after an inner join that reads one side is pushed the same way.
- Since J1 (#242), chdf itself computes a condition on the left side of a left, semi or anti join in that side, on every row.
- So the rows a query gives can be well defined while the query fails.

**Decision.** The owner chose option 1 ("As recommended").

1. *The spec says it.* S13 and §17: a condition of a join, or a filter right after one, that reads one side may be tested on every row of that side before the join. So a query may fail with the overflow error on a row the join removes, where the plan's own rows never meet a value that overflows.
2. *The reference calls such a case indeterminate* (`join-removed-row-fails`). It tests each condition of a join that reads one side on every row of that side, and each predicate of a filter right after a join that reads one side on every row of that side. Where one fails, the server may fail or answer, and neither is a disagreement.
3. *It is a known limit, not a lowering to change.* The alternatives were weighed and refused:
   - writing a condition that can fail so that the optimizer cannot see it is one side's: fragile, and it depends on what each version's optimizer sees through;
   - turning push-down off: that is a setting of the caller's, which `sql()` does not set (§10).

**Consequences.**

- The shrunk case of seed 2313 is the smallest case of `join-removed-row-fails` in `test/reference.test.ts`. Beside it, the same plan over a value that does not overflow is decided.
- A later rule that moves more of a query below a join (pass 2, or a server's) is covered by the same words, and by the same check where it is a filter.
