# 0017: The baseline has no `system.constraints`; O-21 is proposed, not decided

2026-11-26 · accepted for the measurement; the answer to O-21 is a proposal that waits for the owner · issue #17

**Context.** Spec §4.1 reads constraints from "`system.constraints`, where the server has it **[HYP M0]**", and §15 lists "`system.constraints` exists on the baseline" with the branch "read constraints from the table definition, or drop declared ranges (O-21)". O-21 is **[OPEN]**: which `CHECK` shapes to recognise beyond the four of §4.2, and where constraints come from when the table is absent. A person decides it (§14). Experiment E6 asked the baseline server (26.3.71.3), the newest (26.11.2.4) and the embedded engine (26.11.1.1).

**Decision.**

What the measurement settles, now written into the spec:

| Where | Was | Is |
| :-- | :-- | :-- |
| §4.1, the constraints row | "`system.constraints`, where the server has it **[HYP M0]**" | Absent on 26.3; present on 26.11, where reading it needs `SELECT ON system.constraints`. The table definition in `system.tables` carries every constraint on both. Which of them chdf reads is **[OPEN O-21]** |
| §15, the hypothesis row | hypothesis | False: the baseline has no such table |

The hypothesis is false on the baseline and true on the newest server. Nothing else in the spec changes: the four shapes of §4.2 and O-21 are as they were. `spec/contracts.ts` and `LAWS.md` are untouched.

**Proposed for the owner (O-21).**

1. *Read constraints from `create_table_query` on every server, and do not read `system.constraints` at all.* It is the one source both servers have; it is a column of `system.tables`, which §4.1's metadata request reads already, so it costs no request; it needs no grant beyond the table's; and on 26.11 it parses to exactly the rows of `system.constraints`. Reading the system table where it exists would add a second code path that an ordinary identity cannot use: on 26.11 it is error 497 without a grant of its own.
2. *Do not drop declared ranges.* §15's other branch is not needed: the definition has them.
3. *`BETWEEN` stays in the list of shapes as something a person writes, and the spec says the server stores it as two comparisons.* The recogniser meets `(col >= a) AND (col <= b)`, never `BETWEEN`. The four shapes are three as stored.
4. *Shapes beyond the four: none yet, with two candidates.* (a) An `AND` in which only some conjuncts are shapes could yield a domain from those conjuncts, since each conjunct of a `CHECK` holds on its own; today the whole expression is kept as text. (b) `col != literal` is a comparison of a column with a literal, so it is recognised, but it is neither a list nor a range; it should be kept as text for the purpose of a domain. Neither was needed by any constraint in the corpus that a schema would plausibly declare.
5. *Compare shapes, never expression text.* The two servers print different brackets for the same DDL (2 of 55 constraints), and neither prints what was written.
6. *An identity that sees a table but not all its columns.* On 26.3 it sees the whole definition, including constraints on columns it cannot read; on 26.11 it sees none. Proposal: chdf drops a declared domain whose column is not in the identity's `system.columns`, so the two behave alike.

**Evidence.** `experiments/E6/`: the README has every table; `results/results.json` has what each engine returned; `node experiments/E6/run.mjs` regenerates it in seconds and exits 1 if a check fails.

| | 26.3.71.3 | 26.11.2.4 | Embedded 26.11.1.1 |
| :-- | :-- | :-- | :-- |
| `system.constraints` | absent, error 60 | present | present |
| … read by a user with `SELECT` on the table | — | error 497 | not tried |
| … read with `SELECT ON system.constraints` as well | — | that table's rows only | not tried |
| `create_table_query` carries the constraints | yes | yes | yes |
| … read by a user with `SELECT` on the table, also under `readonly = 1` | yes | yes | not tried |
| … read by a user with `SELECT` on one column | yes, all of it | empty | not tried |
| `information_schema` check or table constraints | absent | absent | absent |
| Parser equals `system.constraints`, corpus tables | no oracle | 8 of 8 | 8 of 8 |
| Every definition on the server read without error | 187 of 187 | 246 of 246 | 65 of 65 |
| Constraints recognised / kept as text, as expected | 38 / 17 | 38 / 17 | 38 / 17 |
| Printed shapes the server stores as the same shape | 34 of 34 | 34 of 34 | 34 of 34 |
| Control: tables a regular expression gets wrong | 5 of 8 | 5 of 8 | 5 of 8 |

The parser refused all 10 malformed statements, each for the reason expected. The corpus is 8 tables and 55 constraints: the four shapes, each comparison, quoted columns, ten constraint names that need quotes, string literals that look like syntax, `ASSUME`, constraints added by `ALTER`, and fake constraint clauses inside defaults, comments, Enum labels and an index name.

**Consequences.**

- Declared domains can be built for the baseline without a second request and without a privilege probe, if the owner takes proposal 1.
- A parser of a `CREATE` statement becomes part of the catalog. The experiment's is about 300 lines and refuses what it cannot read; a production one must keep that property, because a mis-read constraint would put a wrong union into a type. A refusal costs a declared domain, which is advisory (§4.2), and nothing else.
- On 26.3 there is no oracle on the server for the parser. The nightly matrix (§14) can run this experiment's comparison against `system.constraints` on the newest server for the same DDL, which is how it was checked here.
- Found on the way, and not acted on: neither server will create a table holding both a numeric range constraint and a text equality constraint (`price BETWEEN 0 AND 1e6` beside `venue = 'NYSE'`; errors 27 and 72). A text domain is therefore more likely to be declared with `IN`.
- No test is added: nothing in `src/` reads constraints yet. When it does, the corpus in `experiments/E6/corpus.mjs` is the fixture to start from.
- What would reopen it: a release that makes `system.constraints` readable without a grant and is old enough to be the baseline; a setting that changes how `create_table_query` is printed; a server (Cloud, or one with `select_from_system_db_requires_grant`) where `system.tables` itself is not readable.
