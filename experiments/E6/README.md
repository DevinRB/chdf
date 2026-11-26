# E6: Where declared domains come from

Issue #17, milestone M0. Decision: `decisions/0017-declared-domains.md`. Spec §4.1, §4.2; open question O-21.

**Hypothesis.** `system.constraints` exists on the baseline server, or constraints are read from the table definition.

**Answer.**

- *The first half is false.* ClickHouse 26.3.71.3 has no `system.constraints`: error 60, `UNKNOWN_TABLE`. 26.11.2.4 has it, and so does the embedded 26.11.1.1.
- *Where it exists, an ordinary identity cannot read it.* On 26.11 a user with `SELECT` on a table gets error 497 from `system.constraints` until it is granted `SELECT ON system.constraints` as well. `system.tables` and `system.columns` need no such grant.
- *The second half is true on both.* `system.tables.create_table_query`, which the catalog's metadata request reads anyway, carries every constraint on both servers. A parser of about 300 lines (`parse.mjs`) reads it to exactly the rows `system.constraints` gives on 26.11 — name, kind and expression text, for every table on the server — and to the declared names and kinds on 26.3, where there is nothing to compare with.
- *Nothing else has them.* No `information_schema.table_constraints` or `check_constraints` on either server; `referential_constraints` exists and is empty; `key_column_usage` describes the primary key.
- *The server does not store what was written.* `BETWEEN` is stored as two comparisons joined by `AND`, so the third of §4.2's four shapes never arrives as itself. Numbers are re-printed (`1e6` becomes `1000000.`), and the two servers keep different brackets for the same DDL.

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

Servers as in `experiments/E5/README.md`: 26.3.71.3 and 26.11.2.4 in containers started with the nightly workflow's options, asked over HTTP; the embedded engine (chdb 26.11.1.1) as a third column. Intel Xeon @ 2.10 GHz, 4 cores, 16 GiB, Linux 6.18, Node 22.23.5. Nothing here is a time.

## What each source has

| Source | 26.3.71.3 | 26.11.2.4 | Embedded 26.11.1.1 |
| :-- | :-- | :-- | :-- |
| `system.constraints` | absent (error 60) | `database`, `table`, `name`, `type Enum8('CHECK' = 0, 'ASSUME' = 1)`, `expression` | the same as 26.11 |
| `system.tables.create_table_query` | every constraint, one line | every constraint, one line | every constraint, one line |
| `SHOW CREATE TABLE` | the same statement over several lines | the same | the same |
| A constraint column on `system.tables` | none | none | none |
| `information_schema.table_constraints`, `check_constraints` | absent | absent | absent |
| `information_schema.referential_constraints` | exists, 0 rows | exists, 0 rows | exists, 0 rows |
| `information_schema.key_column_usage` | 6 rows for the corpus: primary key columns | the same | the same |

## What an identity needs

One table, `exp_e6.shapes`, and six users. Cells are what the user saw.

| User | `system.tables` row | `create_table_query` | `SHOW CREATE TABLE` | `system.constraints` (26.11 only) |
| :-- | :-- | :-- | :-- | :-- |
| `SELECT` on the table | yes | yes | yes | error 497 |
| the same, `readonly = 1` | yes | yes | yes | error 497 |
| the same, plus `SELECT ON system.constraints` | yes | yes | yes | its 45 rows; none for other tables |
| `SELECT(venue)`, one column | yes | **26.3: yes. 26.11: empty** | error 497 | error 497 |
| `SHOW TABLES` only | yes | **26.3: yes. 26.11: empty** | error 497 | error 497 |
| no grant | no row | — | error 497 | error 497 |

- Error 497 from `SHOW CREATE TABLE` is "necessary to have the grant SHOW COLUMNS ON exp_e6.shapes". A table-level `SELECT` implies it; a column-level one does not.
- Error 497 from `system.constraints` is "necessary to have the grant SELECT ON system.constraints". With the grant, rows are filtered to the tables the user can see.
- The two servers differ for an identity that can see a table but not all its columns: 26.3 shows it the whole definition, constraints on hidden columns included; 26.11 shows an empty string. So on 26.11 such an identity gets no constraints from any source, and on 26.3 it gets all of them.
- No user saw a row for a table it had no grant on.

Not tried: a server configured to require grants for system tables (`select_from_system_db_requires_grant`), and ClickHouse Cloud.

## What the server stores

All 55 constraints as stored are in `results/results.json` (`corpus.stored`). The ones that are not what was written:

| Written | Stored |
| :-- | :-- |
| `price BETWEEN 0 AND 1e6` | `(price >= 0) AND (price <= 1000000.)` |
| `price < 1.5e3` | `price < 1500.` |
| `code <> 0` | `code != 0` |
| `qty >= 1 AND price > 0 AND venue IN ('NYSE', 'ARCA')` | `(qty >= 1) AND (price > 0) AND (venue IN ('NYSE', 'ARCA'))` |
| `(price BETWEEN 1 AND 2) AND qty < 5` | `((price >= 1) AND (price <= 2)) AND (qty < 5)` |
| `(((qty <= 1000)))` | 26.3: `qty <= 1000`. 26.11: `(qty <= 1000)` |
| `((qty >= 1) AND ((price > 0) AND (code != 7)))` | 26.3: `(qty >= 1) AND ((price > 0) AND (code != 7))`. 26.11: the same inside one more pair of brackets |
| `'it''s'` | `'it\'s'` |
| `` `CHECK` IN (0, 1) `` (a column called `CHECK`) | `CHECK IN (0, 1)`, unquoted |
| `qty <= 1000::UInt32` | `qty <= CAST('1000', 'UInt32')` |
| `CASE WHEN qty > 1 THEN price > 0 ELSE 1 END` | `multiIf(qty > 1, price > 0, 1)` |
| `(venue, qty) IN (('A', 1))` | `(venue, qty) IN ('A', 1)` |
| `0 < qty` | `0 < qty`: the literal stays on the left |

The two servers print different text for 2 of the 55 and the same shape for all 55. A consumer that compared expression text across versions would see a change where there is none.

## The parser

`extractConstraints` tokenises the statement (names in backticks or double quotes, strings with backslash and doubled-quote escapes, numbers, brackets), finds the column list, splits it on commas outside any bracket, and takes the elements that begin with the bare word `CONSTRAINT`. `recognise` reads an expression as one of §4.2's four shapes or returns null. Checks, each of which fails the run:

| Check | 26.3 | 26.11 | Embedded |
| :-- | --: | --: | --: |
| Corpus tables whose names and kinds, in order, are the ones declared | 8 of 8 | 8 of 8 | 8 of 8 |
| Corpus tables where `SHOW CREATE TABLE` parses to the same as `create_table_query` | 8 of 8 | 8 of 8 | 8 of 8 |
| Corpus tables where the parser equals `system.constraints` exactly | no oracle | 8 of 8 | 8 of 8 |
| Every definition on the server read without error (system tables included) | 187 of 187 | 246 of 246 | 65 of 65 |
| Constraints found in all of them, against rows in `system.constraints` | 55, no oracle | 55 = 55 | 55 = 55 |
| Constraints recognised as the shape the corpus expects | 38 of 38 | 38 of 38 | 38 of 38 |
| Constraints kept as text, as the corpus expects | 17 of 17 | 17 of 17 | 17 of 17 |
| Recognised shapes printed, given back to the server, stored and recognised as the same shape | 34 of 34 tried | 34 of 34 | 34 of 34 |
| Malformed statements refused | 10 of 10 | | |
| **Control:** corpus tables a regular expression gets wrong | 5 of 8 | 5 of 8 | 5 of 8 |

The corpus has what would break a careless reader: constraint names `` `qty (max)` ``, `` `it's` ``, `` `"dq"` ``, `` `tick\`tick` ``, `` `CHECK` ``, `` `ASSUME` ``, `` `CONSTRAINT` ``, `` `sp ace, comma) CHECK (` ``, `` `größe` ``, `` `back\\slash` ``; string literals `'a)b'`, `'CHECK x'`, `'CONSTRAINT z CHECK (1'`, `') ENGINE = Memory'`, an empty string, a tab; columns called `CONSTRAINT`, `CHECK` and `ASSUME`; a column default, a column comment, a table comment and an Enum label that each contain a whole fake constraint clause; an index named `` `CONSTRAINT i CHECK` ``; a projection; constraints interleaved with columns and indexes; constraints added by `ALTER`; a view and a materialized view. The control gets wrong the quoted names, the literals that look like syntax, the fake clauses in comments and the view, so the corpus can tell a wrong parser from a right one.

On 26.3 the parser has no oracle on the server. What stands in for one: the declared names and kinds; the fact that the same parser is exact against the oracle on 26.11 for the same DDL; and that the two servers' definitions for the corpus differ only in the two bracketed expressions above.

**Kept as text**, because they are not one of the four shapes: a function of the column (`length(venue) < 10`), `OR`, `NOT IN`, `NOT (…)`, a comparison of two columns, arithmetic (`(qty + 1) < 5`), either spelling of a cast, `IS NOT NULL`, `LIKE`, a tuple `IN`, a lambda, `multiIf`, an `IN` list with a function in it, and an `AND` one of whose sides is not a shape.

**Refused** by `extractConstraints`, with the reason: a statement that is not `CREATE` or `ATTACH`; a string or a quoted name that never ends; a bracket that never closes or is closed by the wrong one; `CONSTRAINT c UNIQUE (…)`; a constraint with no name or no expression; an unquoted column called `constraint`; a comment.

## Found on the way

**Two of §4.2's shapes cannot share a table.** `CONSTRAINT r CHECK price BETWEEN 0 AND 1e6` and `CONSTRAINT e CHECK venue = 'NYSE'` on one table are refused at `CREATE` by every engine tried: 26.3 with error 27, "Cannot parse NaN"; 26.11 with error 72, "Cannot read floating point value here: NYSE". Each is accepted alone, and `venue IN ('NYSE')` beside the range is accepted. Inferred, not verified: the server compares the constants of all a table's comparison constraints with one another. It matters here only as a reason the corpus has two tables; it means a real schema is more likely to declare a text domain with `IN` than with `=`.

## What is not established

- **Other versions.** Two servers. Which release between 26.3 and 26.11 added `system.constraints` was not looked for.
- **Other print settings.** The definition was read under default settings. A setting that changes how identifiers are quoted in `create_table_query` was not tried; the parser reads backticks and double quotes, and refuses what it cannot read to the end.
- **Whether the grant on `system.constraints` is intended.** It is what 26.11.2.4 does. A later release may make the table readable by default.
- **Cloud**, replicated databases, and tables whose definition the identity cannot see for other reasons.
- **The parser is experiment code.** Not in `src/`, not sized, not fuzzed beyond this corpus and the servers' own 187 and 246 definitions.
