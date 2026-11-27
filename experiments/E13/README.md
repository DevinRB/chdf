# E13: The pull of decision 0033 on the two hosted catalogs

Pull request #135, issue #120. Evidence for decision 0033, which makes a pull two statements and reads a dictionary from its definition.

**Hypothesis.** The pull as decision 0033 builds it reads both catalogs E12 measured, whole: every table that has a column, and every dictionary, from the two statements an identity with no grant of its own can send.

**Answer.** True on both, on 2026-11-27.

| | `play.clickhouse.com` | `sql-clickhouse.clickhouse.com` (ClickHouse Cloud) |
| :-- | :-- | :-- |
| Server | 26.12.1.396 | 26.11.1.1102 |
| Rows of `system.tables`, of `system.columns` | 84, 1 458 | 343, 4 151 |
| The two statements took | 55 and 46 ms | 89 and 65 ms |
| `snapshotOf()` | every table | every table and every dictionary |
| In the snapshot | 84 tables, 1 458 columns, no dictionary | 323 tables, 4 093 columns, 19 dictionaries |
| Left out | nothing | `stackoverflow.search_stackoverflow`, a view that takes a parameter and lists no column (ruling 8b) |
| `catalog(snapshot)` | loaded whole in 23 ms | loaded whole in 37 ms |

- *The Cloud catalog loads whole for the first time.* In E12 the pull stopped at its third statement on both services, and with that set aside `catalog()` refused all 324 tables of the Cloud snapshot because of the one with no column.
- *All 19 dictionaries are read from their definitions.* Ten `COMPLEX_KEY_HASHED`, three `COMPLEX_KEY_HASHED_ARRAY`, three `REGEXP_TREE`, one `HASHED`, one `FLAT` and one `POLYGON`, with keys of one to three columns and of types `String`, `UInt64` and `MultiPolygon`. None has a `RANGE` clause, a column option or a name that needs quoting, so those are held on the embedded engine only (`test/catalog.test.ts`).
- *Each reading agrees with `system.columns`.* Both identities are refused `system.dictionaries`, so a reading cannot be held to that table here. `system.columns`, which the second statement already reads, lists a dictionary's columns too: for each of the 19, the names the definition declares are the names it lists, with the same types. The one flat dictionary is keyed `UInt64` as declared, so the difference E12 measured for a flat key declared narrower does not show here.

**Method.** `run.ts` asks each service for its databases and version, then sends the two statements of `src/pull.ts`, and puts the rows through `snapshotOf()` and `catalog()`. Each dictionary is also read on its own first, so that one that could not be read would be named and would not hide the others. Three statements to each service a run; it was run twice (the first run's results file lacked one count), so six to each, against quotas of 3 000 and 60 an hour. Nothing is created on either service. The snapshots are not kept: `results/pull.json` is the census, and it holds names and types of the public example data and no rows.

```
NODE_USE_ENV_PROXY=1 node experiments/E13/run.ts
```

**What it does not show.** A server that prints a dictionary's definition in a form the embedded engine does not; a catalog with a range dictionary or with quoted names; a pull by an identity that sees only some columns. The baseline, 26.8, has not been asked: no such server was at hand.
