# Dogfood

chdf dogfoods itself on the project's own GitHub issues, pull requests, and workflow runs (see decision 0005 for rationale).

```
GitHub REST ──export.ts──▶ rows ──engine.ts──▶ embedded ClickHouse ◀── tables.ts (the DDL)
                                                 ▲           │
                                                 │           └─ tools/pull.ts ──▶ catalog.json, catalog.d.ts
queries.ts ──chdf, over db.chdf.*──▶ sql() + params                                      │
     ▲                             │                                                      │
     │                        report.ts ──▶ the issue labelled `status`                   │
     └──────────────────── model.ts: catalog(snapshot), offline ◀─────────────────────────┘
```

| File | Purpose |
| :-- | :-- |
| `tables.ts` | DDL declarations for the five tables, column comments, and declared value lists (work kinds and workflow conclusions). |
| `catalog.json`, `catalog.d.ts` | Catalog snapshot and generated static types pulled from embedded ClickHouse (spec §4.6). Regenerated only via `node tools/pull.ts`; `test/dogfood.test.ts` fails if they drift. |
| `model.ts` | Offline `catalog(snapshot)` model (spec §4.1). Queries are typed against this model rather than `tables.ts`. |
| `queries.ts` | Dogfood queries written in chdf against `db.chdf.*`. Add new queries here. |
| `export.ts` | Read-only exporter that turns GitHub REST data (issues, PRs, claims, closing links, blockers, CI status), `LAWS.md` gate results, and contract coverage into table rows. |
| `fixture.ts` | Static repository snapshot used by deterministic tests. |
| `engine.ts` | ClickHouse runner using in-process `chdb`, or an HTTP server when `CHDF_ENGINE_URL` is set (used by the nightly matrix and `test/` engine tests). |
| `coverage.ts` | Probes the library for every member in `spec/contracts.ts` (built, specified, or missing). Any unbuilt member must be mapped to its tracking issue in `WAITS`, or the probe fails. |
| `uses.ts` | Exercises every built verb, operator, and reduction with a real, contract-typed call and verifies that its plan round-trips through canonical bytes. |
| `report.ts` | Executes all queries and renders the status issue Markdown. |
| `golden/` | Pinned SQL, plans, and fixture results for each query, plus the built-surface list. Updated only via `npm run golden`. |

## The ladder

Every query sits on one of four rungs. Queries are never promoted manually — they advance automatically once the required features are built.

| Rung | Meaning | Recorded in `golden/` |
| :-- | :-- | :-- |
| 1 written | Type-checks against the contracts, but building or compiling throws `E-CAPABILITY`. The report lists the missing feature (verb name if unbuilt, or `Compiling ...` if its lowering is missing). | `golden/<id>.sql` contains two comment lines |
| 2 compiles | `sql()` succeeds. | Plan hash, SQL, and bound parameters are pinned |
| 3 answers | Compiled SQL executes on ClickHouse. | Fixture result rows are pinned |
| 4 native | `collect()` runs end-to-end over chdf's own transport. | Typed result rows on the fixture are pinned |

If a query compiles but ClickHouse rejects the SQL, that is a compiler bug and tests fail.

**Every specified member is assigned to a package.** Unbuilt members in `golden/surface.txt` list the owning package and tracking issue (for example, `specified Frame.ledger   A7 #29`), maintained in `WAITS` in `coverage.ts` (decision 0046). PRs that implement a member remove its `WAITS` entry; PRs that add a new contract member must assign an owner or the probe fails. The status issue queries the `members` table alongside issue states so any unbuilt member tied to a closed issue stands out.

**Built does not imply compiled.** `golden/surface.txt` tracks whether a member's plan builder exists and round-trips through canonical IR, not whether `sql()` can lower it. A query whose builders exist but whose SQL lowering is missing stays on rung 1 with a "waits for" entry starting with `Compiling`.

## Changing a table

Edit `tables.ts`, run `node tools/pull.ts`, and review the diff in `catalog.json` and `catalog.d.ts`. Pulling reads metadata only from embedded ClickHouse and preserves the original `pulledAt` timestamp when the schema is unchanged, so no-op pulls produce no diff.

## Adding a question

Add the query in `queries.ts` against the contracts (even if some verbs are not built yet) and run `npm run golden`. If it starts on rung 1, it acts as an acceptance test for the missing capability. File a `kind:friction` issue if anything is awkward to express.

To display the query in the status issue, add a `section(...)` call to `render` in `report.ts`.

## Reading a pull request

- `golden/surface.txt` changed: contract members were implemented, broken, or reassigned to another package.
- `golden/<id>.sql` changed in its `-- plan` line: either `queries.ts` changed, or canonical IR / plan hashing changed (an IR version change requires a decision record per decision 0009).
- `golden/<id>.sql` changed in its SQL only: compiler output changed for the same query; the plan hash and fixture results should remain unchanged.
- `golden/<id>.sql` changed in its fixture results: query semantics changed. Explain why in the PR (and add a decision record if normative).
