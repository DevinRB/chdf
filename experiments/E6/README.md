# E6: Where declared domains come from

Issue #17, milestone M0. Decision: `decisions/0017-declared-domains.md`. Spec §4.1, §4.2; open question O-21.

**Hypothesis.** `system.constraints` exists on the baseline server, or constraints are read from the table definition.

**Baseline.** The server baseline is ClickHouse 26.8 (decision 0020). This experiment was first run on 26.3.71.3 and 26.11.2.4, and re-run unchanged on 26.8.47.5 and 26.11.2.4 the same day. What follows leads with 26.8. 26.3 is below the baseline: its results are kept for the record in the last column of each table and in `results/26.3/`, and nothing is planned on them.

**Answer on 26.8.** The first half of the hypothesis was false on 26.3 and is true on 26.8. What it was wanted for is not.

- *The table exists.* 26.8.47.5 has `system.constraints`, with the columns 26.11.2.4 and the embedded 26.11.1.1 have. (26.3.71.3 did not: error 60, `UNKNOWN_TABLE`.)
- *An ordinary identity still cannot read it.* On 26.8, exactly as on 26.11, a user with `SELECT` on a table gets error 497 from `system.constraints` until it is granted `SELECT ON system.constraints` as well. `system.tables` and `system.columns` need no such grant. So moving the baseline made the table present and left it out of reach of the identity chdf usually runs as.
- *The second half is true on both.* `system.tables.create_table_query`, which the catalog's metadata request reads anyway, carries every constraint on both servers. A parser of about 300 lines (`parse.mjs`) reads it to exactly the rows `system.constraints` gives, on 26.8 and on 26.11: name, kind and expression text, for every table on the server. The parser now has an oracle on the baseline, which it did not have on 26.3.
- *Nothing else has them.* No `information_schema.table_constraints` or `check_constraints` on either server; `referential_constraints` exists and is empty; `key_column_usage` describes the primary key.
- *The server does not store what was written.* `BETWEEN` is stored as two comparisons joined by `AND`, so the third of §4.2's four shapes never arrives as itself. Numbers are re-printed (`1e6` becomes `1000000.`). 26.8 and 26.11 print the same text for all 55 constraints of the corpus; 26.3 kept different brackets for two of them.

**So is the parser still needed on a 26.8 baseline?** Yes, for any identity that has not been granted `SELECT ON system.constraints`, which is every identity unless an administrator acts. What changed is that it is no longer the only source: where the grant exists the table can be read instead, and it can check the parser on the baseline itself. Which of the two chdf reads is O-21 and is the owner's.

## What was run

| File | Does |
| :-- | :-- |
| `parse.mjs` | `extractConstraints(createQuery)`, `recognise(expression)`, `print(shape)`, and `naiveExtract`, a regular expression kept as the control |
| `corpus.mjs` | The tables created: 8 tables, 55 constraints, 10 malformed statements |
| `run.mjs` | Creates them on each engine, reads every source, checks the parser, writes `results/results.json` |
| `../lib/ch.mjs` | The HTTP helper shared with E5 |

```
node experiments/E6/run.mjs        # a few seconds; exits 1 if any check fails
```

Servers as in `experiments/E5/README.md`: 26.8.47.5 and 26.11.2.4 in containers started with the nightly workflow's options, asked over HTTP; the embedded engine (chdb 26.11.1.1) as a third column. Intel Xeon @ 2.10 GHz, 4 cores, 16 GiB, Linux 6.18, Node 22.23.5. Nothing here is a time.

| Results | Run on |
| :-- | :-- |
| `results/results.json` | 26.8.47.5 (the baseline), 26.11.2.4, embedded 26.11.1.1 |
| `results/26.3/results.json` | 26.3.71.3, 26.11.2.4, embedded 26.11.1.1: the first run, kept as it was |

The script calls the first server `baseline` whatever its version; the version is in each file's `engines` block.

## What each source has

| Source | 26.8.47.5 | 26.11.2.4 | Embedded 26.11.1.1 | 26.3.71.3 (below the baseline) |
| :-- | :-- | :-- | :-- | :-- |
| `system.constraints` | `database`, `table`, `name`, `type Enum8('CHECK' = 0, 'ASSUME' = 1)`, `expression` | the same | the same | absent (error 60) |
| `system.tables.create_table_query` | every constraint, one line | every constraint, one line | every constraint, one line | every constraint, one line |
| `SHOW CREATE TABLE` | the same statement over several lines | the same | the same | the same |
| A constraint column on `system.tables` | none | none | none | none |
| `information_schema.table_constraints`, `check_constraints` | absent | absent | absent | absent |
| `information_schema.referential_constraints` | exists, 0 rows | exists, 0 rows | exists, 0 rows | exists, 0 rows |
| `information_schema.key_column_usage` | 6 rows for the corpus: primary key columns | the same | the same | the same |

## What an identity needs

One table, `exp_e6.shapes`, and six users. Cells are what the user saw.

| User | `system.tables` row | `create_table_query` | `SHOW CREATE TABLE` | `system.constraints`, 26.8 and 26.11 alike | `system.constraints`, 26.3 (below the baseline) |
| :-- | :-- | :-- | :-- | :-- | :-- |
| `SELECT` on the table | yes | yes | yes | error 497 | error 60: no such table |
| the same, `readonly = 1` | yes | yes | yes | error 497 | error 60 |
| the same, plus `SELECT ON system.constraints` | yes | yes | yes | its 45 rows; none for other tables | error 60 (the `GRANT` itself was accepted) |
| `SELECT(venue)`, one column | yes | **26.8: yes, all of it. 26.11: empty.** (26.3: yes) | error 497 | error 497 | error 60 |
| `SHOW TABLES` only | yes | **26.8: yes, all of it. 26.11: empty.** (26.3: yes) | error 497 | error 497 | error 60 |
| no grant | no row | — | error 497 | error 497 | error 60 |

- Error 497 from `system.constraints` is "necessary to have the grant SELECT ON system.constraints", word for word the same on 26.8.47.5 and 26.11.2.4. With the grant, rows are filtered to the tables the user can see.
- Error 497 from `SHOW CREATE TABLE` is "necessary to have the grant SHOW COLUMNS ON exp_e6.shapes". A table-level `SELECT` implies it; a column-level one does not.
- **A column-only grant on 26.8 behaves as on 26.3, not as on 26.11.** An identity that can see a table but not all its columns is shown the whole definition by 26.8 (2 594 bytes, the same as a full grant), constraints on hidden columns included; 26.11 shows it an empty string. So on 26.8 such an identity gets every constraint from the definition and none from the system table; on 26.11 it gets none from either.
- By hand, after the run, on both servers: a column-only identity that is *also* granted `SELECT ON system.constraints` sees every constraint of the table there, including one on a column it cannot read (`qty <= 1000` with a grant on `venue` alone), while `system.columns` shows it only its one column. So the system table does not hide by column on either server.
- No user saw a row for a table it had no grant on.

Not tried: a server configured to require grants for system tables (`select_from_system_db_requires_grant`), and ClickHouse Cloud.

## What the server stores

All 55 constraints as 26.8 stores them are in `results/results.json` (`corpus.stored`); as 26.3 stored them, in `results/26.3/results.json`. The ones that are not what was written:

| Written | Stored |
| :-- | :-- |
| `price BETWEEN 0 AND 1e6` | `(price >= 0) AND (price <= 1000000.)` |
| `price < 1.5e3` | `price < 1500.` |
| `code <> 0` | `code != 0` |
| `qty >= 1 AND price > 0 AND venue IN ('NYSE', 'ARCA')` | `(qty >= 1) AND (price > 0) AND (venue IN ('NYSE', 'ARCA'))` |
| `(price BETWEEN 1 AND 2) AND qty < 5` | `((price >= 1) AND (price <= 2)) AND (qty < 5)` |
| `(((qty <= 1000)))` | 26.8 and 26.11: `(qty <= 1000)`. 26.3: `qty <= 1000` |
| `((qty >= 1) AND ((price > 0) AND (code != 7)))` | 26.8 and 26.11: `((qty >= 1) AND ((price > 0) AND (code != 7)))`. 26.3: the same without the outer pair of brackets |
| `'it''s'` | `'it\'s'` |
| `` `CHECK` IN (0, 1) `` (a column called `CHECK`) | `CHECK IN (0, 1)`, unquoted |
| `qty <= 1000::UInt32` | `qty <= CAST('1000', 'UInt32')` |
| `CASE WHEN qty > 1 THEN price > 0 ELSE 1 END` | `multiIf(qty > 1, price > 0, 1)` |
| `(venue, qty) IN (('A', 1))` | `(venue, qty) IN ('A', 1)` |
| `0 < qty` | `0 < qty`: the literal stays on the left |

26.8 and 26.11 print the same text for all 55. 26.3 printed different text for 2 of the 55 and the same shape for all 55. A consumer that compared expression text across versions would have seen a change where there was none; between the two servers that are now supported there is none to see in this corpus, which is one corpus and two versions.

## The parser

`extractConstraints` tokenises the statement (names in backticks or double quotes, strings with backslash and doubled-quote escapes, numbers, brackets), finds the column list, splits it on commas outside any bracket, and takes the elements that begin with the bare word `CONSTRAINT`. `recognise` reads an expression as one of §4.2's four shapes or returns null. Checks, each of which fails the run:

| Check | 26.8 | 26.11 | Embedded | 26.3 (below the baseline) |
| :-- | --: | --: | --: | --: |
| Corpus tables whose names and kinds, in order, are the ones declared | 8 of 8 | 8 of 8 | 8 of 8 | 8 of 8 |
| Corpus tables where `SHOW CREATE TABLE` parses to the same as `create_table_query` | 8 of 8 | 8 of 8 | 8 of 8 | 8 of 8 |
| Corpus tables where the parser equals `system.constraints` exactly | 8 of 8 | 8 of 8 | 8 of 8 | no oracle |
| Every definition on the server read without error (system tables included) | 202 of 202 | 245 of 245 | 65 of 65 | 187 of 187 |
| Constraints found in all of them, against rows in `system.constraints` | 55 = 55 | 55 = 55 | 55 = 55 | no oracle |
| Constraints recognised as the shape the corpus expects | 38 of 38 | 38 of 38 | 38 of 38 | 38 of 38 |
| Constraints kept as text, as the corpus expects | 17 of 17 | 17 of 17 | 17 of 17 | 17 of 17 |
| Recognised shapes printed, given back to the server, stored and recognised as the same shape | 34 of 34 tried | 34 of 34 | 34 of 34 | 34 of 34 |
| Malformed statements refused | 10 of 10 | | | 10 of 10 |
| **Control:** corpus tables a regular expression gets wrong | 5 of 8 | 5 of 8 | 5 of 8 | 5 of 8 |

The corpus has what would break a careless reader: constraint names `` `qty (max)` ``, `` `it's` ``, `` `"dq"` ``, `` `tick\`tick` ``, `` `CHECK` ``, `` `ASSUME` ``, `` `CONSTRAINT` ``, `` `sp ace, comma) CHECK (` ``, `` `größe` ``, `` `back\\slash` ``; string literals `'a)b'`, `'CHECK x'`, `'CONSTRAINT z CHECK (1'`, `') ENGINE = Memory'`, an empty string, a tab; columns called `CONSTRAINT`, `CHECK` and `ASSUME`; a column default, a column comment, a table comment and an Enum label that each contain a whole fake constraint clause; an index named `` `CONSTRAINT i CHECK` ``; a projection; constraints interleaved with columns and indexes; constraints added by `ALTER`; a view and a materialized view. The control gets wrong the quoted names, the literals that look like syntax, the fake clauses in comments and the view, so the corpus can tell a wrong parser from a right one.

On 26.8 the parser is checked against the server's own table, as on 26.11. On 26.3 it had no oracle, and what stood in for one was the declared names and kinds and the same parser's exactness on 26.11 for the same DDL. That argument is no longer needed.

**Kept as text**, because they are not one of the four shapes: a function of the column (`length(venue) < 10`), `OR`, `NOT IN`, `NOT (…)`, a comparison of two columns, arithmetic (`(qty + 1) < 5`), either spelling of a cast, `IS NOT NULL`, `LIKE`, a tuple `IN`, a lambda, `multiIf`, an `IN` list with a function in it, and an `AND` one of whose sides is not a shape.

**Refused** by `extractConstraints`, with the reason: a statement that is not `CREATE` or `ATTACH`; a string or a quoted name that never ends; a bracket that never closes or is closed by the wrong one; `CONSTRAINT c UNIQUE (…)`; a constraint with no name or no expression; an unquoted column called `constraint`; a comment.

## Found on the way

**Two of §4.2's shapes cannot share a table.** `CONSTRAINT r CHECK price BETWEEN 0 AND 1e6` and `CONSTRAINT e CHECK venue = 'NYSE'` on one table are refused at `CREATE` by every engine tried: 26.8 and 26.11 with error 72, "Cannot read floating point value here: NYSE"; 26.3 with error 27, "Cannot parse NaN". Each is accepted alone, and `venue IN ('NYSE')` beside the range is accepted. Inferred, not verified: the server compares the constants of all a table's comparison constraints with one another. It matters here only as a reason the corpus has two tables; it means a real schema is more likely to declare a text domain with `IN` than with `=`.

## What is not established

- **Other versions.** 26.8 and 26.11, and 26.3 below them. `system.constraints` arrived somewhere between 26.3 and 26.8; which release was not looked for. Releases between 26.8 and 26.11 were not run.
- **Other print settings.** The definition was read under default settings. A setting that changes how identifiers are quoted in `create_table_query` was not tried; the parser reads backticks and double quotes, and refuses what it cannot read to the end.
- **Whether the grant on `system.constraints` is intended.** It is what 26.8.47.5 and 26.11.2.4 both do. A later release may make the table readable by default.
- **Whether 26.11's empty definition for a column-only identity is intended**, and in which release it began. 26.8 does not do it.
- **Cloud**, replicated databases, and tables whose definition the identity cannot see for other reasons.
- **The parser is experiment code.** Not in `src/`, not sized, not fuzzed beyond this corpus and the servers' own 202 and 245 definitions.
- **A count in the kept 26.3 file.** `results/26.3/results.json` records 62 constraints found on each server where this README's first version said 55; the 26.8 run found 55 = 55. The difference was not traced. The script counts every table on the server, so tables of another experiment present at the time would account for it; that is a guess.
