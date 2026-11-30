# Dogfood

chdf is built by using it on the one dataset the project always has: its own issues, pull requests and workflow runs. Decision 0005 says why. This is how it works.

```
GitHub REST ──export.ts──▶ rows ──engine.ts──▶ embedded ClickHouse ◀── tables.ts (the DDL)
                                                 ▲           │
                                                 │           └─ tools/pull.ts ──▶ catalog.json, catalog.d.ts
queries.ts ──chdf, over db.chdf.*──▶ sql() + params                                      │
     ▲                             │                                                      │
     │                        report.ts ──▶ the issue labelled `status`                   │
     └──────────────────── model.ts: catalog(snapshot), offline ◀─────────────────────────┘
```

| File | Is |
| :-- | :-- |
| `tables.ts` | The one declaration that creates the five tables: the DDL, with each column's comment, and the two lists a person declares (the kinds of work, the conclusions of a run) |
| `catalog.json`, `catalog.d.ts` | The catalog snapshot pulled from the engine those statements create, and its static types (spec §4.6). Written only by `node tools/pull.ts`; `test/dogfood.test.ts` fails when they are not what a fresh pull gives |
| `model.ts` | `catalog(snapshot)`: the data model, with no connection (spec §4.1). The questions are typed from it, not from `tables.ts` |
| `queries.ts` | The questions, in chdf, written against `db.chdf.issues` and its neighbours. Add yours here |
| `export.ts` | Issues, pull requests and runs from the REST API, with who holds each claim, the pull request that closes each issue, what blocks it and what CI says; the laws of `LAWS.md` with what the `laws` gate found; and the members of the contracts with what `coverage.ts` found, as rows. Read-only |
| `fixture.ts` | A fixed picture of a repository in mid-flight, for the tests |
| `engine.ts` | ClickHouse in the test process, or a server over HTTP when `CHDF_ENGINE_URL` names one (the nightly matrix). Also what the engine tests in `test/` use |
| `coverage.ts` | Asks the library about every member the contracts specify: built, specified, or missing. A member that is not built names the issue of the package that builds it (`WAITS`), and the probe fails on one that names none |
| `uses.ts` | One real call of every built verb, operator and reduction, typed by the contracts. What `coverage.ts` means by built: the call returns a frame whose plan loads back from its bytes as itself |
| `report.ts` | Runs the questions and renders the status issue |
| `golden/` | What each question sent and what came back on the fixture, and the built surface. Rewritten only by `npm run golden` |

## The ladder

A question is on one of four rungs. Nobody promotes a question: it climbs when the library can carry it.

| Rung | Means | Shown by |
| :-- | :-- | :-- |
| 1 written | It type-checks against the contracts. Building or compiling it refuses with `E-CAPABILITY`, and the report says what it waits for: a verb by name when nothing builds it, `Compiling` that verb when its plan builds and its lowering is missing | `golden/<id>.sql` holds two comment lines |
| 2 compiles | `sql()` returns | The plan's hash, the SQL and its parameters are pinned |
| 3 answers | The SQL runs on the engine | The answer on the fixture is pinned |
| 4 native | `collect()` over chdf's own transport | Typed result rows on the fixture are pinned |

A question that compiles and that the engine refuses is a bug in the compiler, and the tests fail on it.

**Nothing specified is nobody's.** Beside each member that is not built, `golden/surface.txt` has the package that builds it and that package's issue: `specified Frame.ledger   A7 #29`. The table is `WAITS` in `coverage.ts` (decision 0046). The pull request that builds a member takes its row out, and one that adds a member to the contracts says who builds it: the probe fails otherwise. The status issue shows the same as a question over the `members` table, with whether each issue is still open, so a member that waits for a closed issue shows as left behind.

**Built is not compiled.** `golden/surface.txt` says which members are built, and built means the builder: the member makes its node of the plan, and that plan is a permalink. It does not mean `sql()` can lower the node. The ladder is where that shows: a question whose verbs are all built and not all lowered is still on rung 1, and its "waits for" begins with `Compiling`.

## Changing a table

Edit `tables.ts`, then `node tools/pull.ts`, and read the diff of `catalog.json` and `catalog.d.ts`: that diff is what the questions now see. The pull reads metadata only, from the embedded engine. A snapshot keeps the instant it was first pulled at while the model is the same, so pulling again with nothing changed changes nothing.

## Adding a question

Write it in `queries.ts` against the contracts, whether or not the verbs exist yet. `npm run golden` pins it. If it lands on rung 1, it has just become the acceptance test for whatever it waits for. If writing it was awkward, file a `kind:friction` issue: that is the point of the exercise.

To show its answer in the status issue, add a `section(...)` line to `render` in `report.ts`.

## Reading a pull request

- `golden/surface.txt` changed: the pull request built (or broke) those members, or moved one to another package.
- `golden/<id>.sql` changed in its `-- plan` line: the question is a different plan, or the canonical form or the hash function changed. The first is an edit to `queries.ts`. The second is an IR version change and needs a decision record (decision 0009).
- `golden/<id>.sql` changed in its SQL only: the compiler emits something different for the same question. The plan line and the answer below it must not have moved.
- `golden/<id>.sql` changed in its answer: a lowering changed meaning. That needs a reason in the pull request, and usually a decision record.
