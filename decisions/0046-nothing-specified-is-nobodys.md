# 0046: Every member that is not built names the package that builds it, and A4 is done

2026-11-28 · accepted with issue #26 · point 5 is the owner's (issue #185)

**Context.** Issue #26 (A4) has one box left: "Every Frame verb and expression operator of the contracts that needs no later milestone is built: `dogfood/golden/surface.txt` shows it." `surface.txt` says which members are built and which are specified: 177 and 74 of 251. It did not say what each of the 74 waits for, so it could not show that none of them is A4's to build. Decision 0025 has a table of groups that were "not built, and why", written when 113 were not built; it is not held by anything, and three of its groups name no package.

**Decision.**

1. *A member that is not built names an issue.* `dogfood/coverage.ts` holds a table, `WAITS`: for every member the contracts specify and nothing builds, the issue of the package that builds it. `surface.txt` prints it beside the member: `specified Frame.roles   A7 #29`.

2. *The probe holds the table both ways.* A member that is not built and has no row fails it: whoever adds a member to the contracts says who builds it. A row whose member is built, or is not in the contracts, fails it too: the pull request that builds a member takes its row out.

3. *Where the 74 are.* Read from the plan (`docs/history/implementation-plan.md` §9), the spec's milestones, decisions 0025 and 0028, and each issue's own "Done when".

   | Package | Issue | Members | Which |
   | :-- | :-- | --: | :-- |
   | A7, roles and the ledger | #29 | 4 | `rolesOf`, `Frame.roles`, `Frame.ledger`, `Catalog.annotate` |
   | A14, `info()` | #36 | 2 | `Frame.info`, `Catalog.info` |
   | S1, the formula parser | #38 | 1 | `expr` |
   | S2, canonical source | #39 | 2 | `toSource`, `parseSource` |
   | W1, the connection | #41 | 11 | `connect`, seven members of `Connection`, and the four accessors of a dynamic column |
   | W2, results | #42 | 22 | `Table`, `Column` and the three value classes |
   | W3, `chdf/arrow` | #43 | 2 | `Table.toArrow`, `Frame.toArrow` |
   | W4, terminals | #44 | 8 | `collect`, `head`, `show`, `scalar`, `stream`, `schema`, `estimate`, `explain` |
   | M2, time and the first pack | #46 | 7 | `dt.floor` of a date, `checkCausal`, and five of `build.*` |
   | M3, guards and discovery | #47 | 3 | `Frame.values`, `Frame.describe`, `Connection.observe` |
   | M5, by demand | #49 | 7 | `toLocal` and `LocalFrame` |
   | none: the owner's | #185 | 5 | `fn`, `aggFn`, `sql`, `Connection.query`, `Catalog.guide` |

   M2 to M5 are the issues that will write those milestones' packages. When one does, its rows move to the packages it writes.

4. *Two placements that needed a reason.*
   - *A dynamic frame goes with the connection (W1).* `tableRef` with no columns gives a frame whose every column is of no known type, and "an operation whose lowering needs a type is `E-TYPE`" (the contracts). Its builders are pure and could be written today. But nearly every lowering needs a type, so such a frame compiles next to nothing until a server says what its columns are, and that is `attach`. Building it first would mean choosing how much a builder checks when it knows no type, with nothing to run the answer against.
   - *`build.*` goes with the first pack (M2).* They are "the public constructors packs build on" (§5.6). `chdf/packs/exact` (#176) does not need them: its functions expand to core nodes before a plan exists.

5. *Five members have no package, and that is the owner's to settle* (issue #185). The escape hatches of spec §5.5 (`fn`, `aggFn`, `sql`, `connection.query`) are in the contracts and in no milestone of the spec. `Catalog.guide()` was left to the owner by decisions 0022 and 0028. They are listed as waiting for #185.

6. *The status issue says what each package still owes.* The members are a fifth dogfood table, `members`: one row a member, with its area, whether it is built, the package that builds it, that package's issue, and whether the issue is open. A question groups the ones not built by package. An issue that is closed with members still waiting for it shows as `closed`: they were left behind. On the fixture one is.

7. *A4 is done.* Of the 74, 15 are frame verbs and 5 are expression operators. Each waits for a rule or a thing that a later package brings: roles (A7), `info()` (A14), a connection and results (W1 to W4), bounded discovery (M3), the instant a date begins at (M2), and a dynamic column's type (W1). None can be built by A4 without choosing what it means. Decision 0025 said what "built" means, and decision 0037 built the 30 members that waited for rulings; this record says what is left and whose it is.

**Evidence.**

- `dogfood/golden/surface.txt`: 177 built, 74 specified, each of the 74 with its package and issue.
- `test/dogfood.test.ts`: a member has a package exactly when it is not built; the rows of the `members` table on the fixture; the report's table, with a closed issue and an issue the export did not read.
- `dogfood/golden/owed.sql`: the question, the SQL and its answer on the fixture.
- `test/dogfood.test.ts`, "the table of what waits for what is held both ways": a member that is not built and has no row, a built member that is listed, a name the contracts do not have and a member listed twice each fail, and the message says which.

**Consequences.**

- A pull request that builds a member changes `surface.txt` twice over: the member becomes built, and its row leaves `WAITS`.
- A pull request that closes a package while members still wait for it is visible the next time the status issue is written.
- `spec/contracts.ts` does not change. If the owner removes `Catalog.guide()` (#185), that is a contracts change with its own record.
- The table is by hand. It is checked for being complete and current, not for being right: a member listed under the wrong package is found by the person who picks that package up, and moved.
