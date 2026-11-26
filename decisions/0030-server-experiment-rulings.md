# 0030: Where constraints are read, presence flags, and bounded discovery, by six rulings

2026-11-26 · accepted · issue #98 · the owner's decision

**Context.** Four server experiments replaced hypotheses of the spec with measurements on the 26.8 baseline and on 26.11: E5 (bounded discovery, decision 0016), E6 (declared domains, decision 0017), E8 (presence flags, decision 0018) and E9 (shared subplans, decision 0019), indexed by decision 0021. Each ended in proposals that waited for a person, among them two questions the spec tags **[OPEN]**, O-21 and O-23, and two points of design in §4.5. The owner ruled on issue #98: all of item 8 "as recommended". This record writes the six rulings into the spec and builds the one that is code. Discovery (`values`, `describe`, `observe`) and sealing are not built, so 8d, 8e and 8f change the specification only.

**Decision.**

| | Ruling | Rests on | What changed |
| :-- | :-- | :-- | :-- |
| 8a | Declared constraints are read from the table definition (`system.tables.create_table_query`), on every server and for every identity. `system.constraints` is not used. Answers O-21 | E6, on 26.8.47.5 and 26.11.2.4: the system table exists on both, and an identity with only `SELECT` on its table is refused there with error 497 (it needs `SELECT ON system.constraints`); the definition carries every constraint and needs no grant beyond the table's; a reader of the definition gives the system table's rows on all 8 tables of the corpus and across the server, 55 of 55 | Spec §4.1 (the constraints row), §15, §16. `src/pull.ts`: it already read the definition; the comment that called the source the owner's open question is gone. A test holds that no statement of the pull and no code in `src/` names the system table |
| 8b | Constraints are recognised by shape, never by comparing expression text | E6: a server stores what was written differently. `BETWEEN` is stored as two comparisons, so the four `CHECK` shapes of §4.2 are three as stored; 26.3 bracketed 2 of 55 expressions differently from 26.8 and 26.11 | Spec §4.2, a paragraph of its own. `recognise` in `src/pull.ts` already works this way (decision 0028, point 8) |
| 8c | A declared domain whose column the identity cannot read is dropped | E6, and measured again for this record: to an identity granted `SELECT` on some columns of a table, 26.8 gives the whole definition, constraints on the other columns included; 26.11 gives an empty definition; both list only the granted columns in `system.columns` | Spec §4.2, a paragraph of its own, and a clause of §4.1. `src/pull.ts`: `shownConstraints`. `test/pull.test.ts` |
| 8d | Presence flags: yes for `direct`, `views` and `handlers`. chdf emits only the two forms §10 names. `endpoints` stays open until someone measures it on ClickHouse Cloud. Answers O-23 in part | E8, on 26.8 with the analyzer on and off and on 26.11: with `(flag = 0 OR criterion)` beside an `and` and `(flag = 1 AND criterion)` beside an `or` the server selects exactly the marks of the specialised query (4 of 980), as a direct query, through a parameterized view and through a predefined handler, and each refuses an unset substitution even when its flag is 0 (error 456). `if(flag = 1, criterion, true)` does not fold on 26.8 with the analyzer off | Spec §10 (pass 3), §12.2, §15, §16: sentences of status only. What the two forms are, and the flag parameter's name and type, are as they were |
| 8e | A discovery read on a narrowed frame bounds first, then filters | E5: the bound counts rows delivered, not rows read. With a selective criterion, or an order that is not the sorting key, inside the bound, the server read all 20 million rows of the table (a bound of 100 000, one row in 1 000 passing). With the bound under the criterion it reads about the bound always | Spec §4.5, a bullet of its own; the sentence of the next bullet that advised narrowing; §15; §16 |
| 8f | §4.5's "It does not throw" is corrected: a bounded read can fail, and the failure is an error that names the server's cap | E5: under a profile whose `max_rows_to_read` is below the bound plus the overshoot the server returns error 158, also when the cap equals the bound, because the read overshoots (26.8 and 26.11). The no-setting form is what ran under every `readonly` level, so chdf sends no such setting itself (decision 0016, point 4) | Spec §4.5, a bullet of its own; §15; §16 |

**The spec, as it now reads.**

- *§4.1, constraints row.* The source is "the table's definition in `system.tables` (`create_table_query`), on every server and for every identity; `system.constraints` is not read". The measurement stays in the row.
- *§4.2.* "Recognition is by shape, never by comparing expression text": the expression is read as the server stores it, and two texts of one constraint are not expected to be equal. "A declared domain whose column the identity cannot read is dropped": a constraint is shown, and declares a domain, only when the identity can read every column it names, and the columns an identity can read are the ones `system.columns` lists for it.
- *§4.5.* Reaching the bound is not an error and returns `complete: false`. A bounded read can fail under a server cap below the bound plus the overshoot, with `E-SERVER`. On a narrowed frame the bound is applied to the table and the frame's criteria to the rows it delivers; the cost promise holds whatever the criterion; the answer is `complete: false` whenever the bound was reached; and "a selective criterion can find nothing although rows that pass it exist beyond the bound".
- *§10, §12.2.* Presence flags are the decided form on `direct`, `views` and `handlers`, in the two forms §10 names and no other. For `endpoints` the question "stays **[OPEN O-23]** until someone measures it on Cloud".
- *§16.* O-21 has left the table and is under "Decided". O-23 is in both places (see below). A third entry records 8e and 8f, which answered no numbered question.

**Which error code (8f).** No code was added. The failure is `E-SERVER`, which §13 defines as "Server exception, mapped to a plan node": the server raised it, under a limit chdf did not send, and `ChdfError.server` carries the server's code (158) and its message, which names the cap ("… exceeded, max rows: 5.00 million, current rows: 7.50 million", `experiments/E5`). `E-BUDGET` was the other candidate and does not fit: §11.1 has chdf throw it from its own estimate against `budget.maxScanRows`, its fix is "raise the budget for this query", and here no budget of chdf's was exceeded and none can be raised. §13, `spec/data/errors.json` and `fixes.json` are unchanged.

**How "closed in part" is written (8d).** The spec's form for an open question is a row of §16's table and the tag **[OPEN O-n]** where it bites; a question is either there or under "Decided". O-23 is therefore kept open with its scope narrowed: its row now asks the question of ClickHouse Cloud query endpoints (the `endpoints` seal target) only, and says it is decided for the other three. The decided part is an entry under "Decided" headed "O-23, in part". The two tags in §10 and §12.2 stay, each in a sentence about `endpoints`.

**What 8c is in the code.** `shownConstraints(definition, readable)` in `src/pull.ts` reads the column list of the definition for the names of every column the table declares, and keeps a constraint only when it names none of them outside `readable`. `snapshotOf` calls it with the names of the `system.columns` rows the pull itself read for that table, so the set is exactly "the columns this identity was shown". A name counts wherever it stands in the expression, as a word or quoted, alone or as the head of a dotted path; a string literal is not a name. A constraint that is dropped leaves no trace in the snapshot: no entry in `constraints` and no part of a `domain`. An empty definition is no constraints and no error. A definition that cannot be read to the end is still refused (decision 0028, point 8).

This completes what decision 0028 called half met ("a declared domain is given only to a column the identity's `system.columns` lists, and the constraint's text is still shown in `constraints`"), and it removes "provisional on O-21" from that record's reading: the source is the table definition, by ruling.

**Evidence.**

- *Real servers, 2026-11-26.* `clickhouse/clickhouse-server:26.8` (26.8.47.5) and `:latest` (26.11.2.4), started as the nightly workflow starts them. A table `r8.accounts` of five columns with six constraints, and an identity granted `SELECT(id, region, tier)` on it. The table and the grant are written out at the head of `test/pull.test.ts`.

  | To the column-grant identity | 26.8.47.5 | 26.11.2.4 |
  | :-- | :-- | :-- |
  | `create_table_query` | the whole statement: five columns, six constraints | empty |
  | `sorting_key`, `primary_key` | `region, id` | empty |
  | `system.columns` | `id`, `region`, `tier` | `id`, `region`, `tier` |
  | `system.constraints` | error 497 | error 497 |
  | `SHOW CREATE TABLE` | error 497 (it needs `SHOW COLUMNS`) | error 497 |
  | Constraints in the snapshot | `region_known`, `region_len`, `id_positive` | none |
  | Declared domains in the snapshot | `region` (a list of three), `id` (from 1) | none |
  | "balance" or "risk" anywhere in the snapshot | no | no |

  The three constraints left out on 26.8 are `balance_floor` and `risk_range`, each on a hidden column, and `tier_by_balance`, on a readable column and a hidden one. An identity granted the whole table got all six constraints and four declared domains on both servers, from the same statements.
- *Per commit.* `test/pull.test.ts` (7 tests) runs `snapshotOf` on the rows each server gave the column-grant identity, as recorded, and holds the table above; hides each column in turn; and holds what a name is and is not. The embedded engine cannot create an identity, so the grant itself is not run there.
- *That nothing else moved.* The committed snapshots (`fixtures/discovery.snapshot.json`, `dogfood/catalog.json`, `dogfood/catalog.d.ts`) are byte for byte what they were: the identity that pulls them reads every column. The conformance cell under the default profile passed on both servers, 69 of 69 each. `core.gzip` did not move: `src/pull.ts` is outside the core entry point.

**What the rulings did not say and the text had to.** Each is a reading by the writer of this record, and each can be overruled without touching the others.

- *The other half of O-21.* The question had two parts: where constraints come from, and "which `CHECK` shapes to recognise beyond the four in §4.2". The rulings answer the first and say how recognition works. O-21 is closed whole, with the shapes as they are: the four of §4.2. A fifth shape would be a new question.
- *What "a column it names" is.* A name of a column the table declares, as the definition's column list gives them. The other reading, "every identifier in the expression must be a readable column", would drop constraints for an identity that reads everything whenever an expression holds a name that is no column (a lambda's parameter). Where the two differ this build errs towards dropping: a hidden column's name used as a function's name also counts.
- *The advice of §4.5 to narrow first.* The bullet on bias said "For a list that is complete for a period, narrow the frame first". Under 8e narrowing does not move the bound, so that sentence would have promised what the rule above it denies. It now says a list that is complete for a period needs `scan: "full"` as well. O-22 itself, and its tag, are untouched.
- *No retry.* Decision 0016 had proposed that discovery retry once at half the cap the message names. The ruling is that the case is reported as an error; the spec says nothing of a retry.

**Still open.**

- **O-22**: which rows a bounded read reaches, and whether a time-bounded default is better. Not ruled.
- **O-23 for `endpoints`**: not measured on ClickHouse Cloud.
- **Keys that name a hidden column. Found while measuring, and not ruled.** On 26.8 the column-grant identity is also given the table's `sorting_key` and `primary_key` whole. On a table ordered by a column the identity cannot read, the snapshot's `sortingKey` and `primaryKey` name that column (measured: `ORDER BY (secret, id)` with a grant on `id` gives `"secret, id"`; 26.11 gives empty keys). Ruling 8c speaks of constraints and domains, so the keys are as they were. It wants an issue of kind `decision`.
- **`system.dictionaries` needs a grant of its own.** On both servers an identity with only `SELECT` on a table is refused the pull's third statement with error 497 (`SELECT ON system.dictionaries`), so the pull as a whole fails for it until that is granted; the measurement above granted it. One code path for every identity (8a) holds for constraints and not yet for dictionaries. Not ruled, and not changed here.

**Consequences.**

- The pull has one source of constraints and no branch on the server or on the identity. On 26.11 an identity with a grant on some columns is shown no constraint of that table, the ones on its own columns included: the server gives it none, and chdf does not ask elsewhere.
- A6 and the seal can rely on presence flags on three targets. A `seal` for `endpoints` has no decided form for an optional parameter yet.
- When discovery is built, its lowering on a filtered frame is the criteria over a row-limited subquery, and its test under a capped profile expects `E-SERVER` with code 158.
