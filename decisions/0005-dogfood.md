# 0005: The project is its own first user

2026-11-25 · accepted

**Context.** chdf promises ergonomic analytics over a data model. A specification cannot say whether that is true, and a test suite written by the people who wrote the compiler will not find what is awkward. The project produces event data of its own every day: issues, pull requests and workflow runs.

**Decision.** That data is loaded into the embedded engine as three tables, and the project's questions about itself are written in chdf (`dogfood/queries.ts`). The status workflow answers them on live data and writes the result to the issue labelled `status`. That issue is how the project is tracked.

A question is on a rung, and climbs without anyone editing it:

| Rung | Means |
| :-- | :-- |
| 1 written | It type-checks against the contracts, and waits for a capability the library names |
| 2 compiles | `sql()` returns. The SQL is pinned in `dogfood/golden/` |
| 3 answers | The SQL runs on the engine. The answer on a fixed fixture is pinned |
| 4 native | `collect()` over chdf's own transport. Arrives with issue D1 |

Three rules follow.

1. **A capability lands with a question that uses it.** A pull request that builds something moves a waiting question up, or adds one.
2. **Friction is filed.** Whatever was awkward while writing a question, a test or the report becomes a `kind:friction` issue before the pull request merges. Friction issues are how the specification learns.
3. **Progress is measured, not kept.** `dogfood/coverage.ts` reads every member the contracts specify and asks the running library whether it is built. The list is pinned in `dogfood/golden/surface.txt`, so a pull request's diff shows what it built. A member the contracts name that is missing at run time fails the gates: what type-checks must load, and must refuse by name (`E-CAPABILITY`) until it is built.

**Evidence.** On the first commit: 89 of 245 specified members built, 9 of 12 questions answering, and seven friction issues found by writing them.

**Consequences.** "Built" in the coverage number is a floor: the member exists and does not refuse. How well it works is what the tests and the questions are for. The golden files make compiler changes reviewable as SQL diffs, at the price of re-pinning them (`npm run golden`) when a change is intended.
