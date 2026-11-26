# 0024: What the laws gate enforces

2026-11-26 · accepted · issue #72, the owner's rulings

**Context.** The `laws` gate (`tools/laws.ts`) reads `LAWS.md`, resolves each row's check to tests that passed in the same run, and compares evidence levels. Four things it needed were written nowhere, and the gate carried a guess for each: which milestone the repository is at (a constant in the tool, which anyone could move), how a test says which law it checks, what `fixture` evidence is while the reviewed fixtures of issue #4 do not exist, and what the evidence of a rule is and when a law with two due dates is due. The owner ruled on each in issue #72, "as recommended". `LAWS.md` also still said that the runner did not exist.

**Decision.**

1. **When a law is due (4a).** `Due M1A` means: checked before M1A is called done. Which milestones are done is recorded in one place, a line of `LAWS.md` that reads `**Last milestone closed: none.**`. Closing a milestone is changing that line to name it. `LAWS.md` is under the spec lock, so that takes a decision record. The gate fails while any row due at or before the milestone named there is not checked at its recorded evidence, so the line cannot move before the checks exist. `none` means that M0 is in progress and no row is due. The line is in `LAWS.md` and not in a file of its own because the lock already covers `LAWS.md`, and because the rule and the value it governs then sit in one place. Absent, repeated or unreadable, the line fails the gate: no milestone is ever assumed.
2. **How a test declares its law and its evidence (4b).** In its name: `L1 [fixture]: …`, `S3, S11 [fixture]: …`, `L15 [property]: …`. Spec §14 and the preamble of `LAWS.md` now say so. A name that starts like a claim and does not read as one fails the gate.
3. **What counts as fixture evidence for now (4c).** A temporary reading. The standing definition is unchanged: pinned cases whose expected values a person reviewed. Until the fixture databases of issue #4 (B4) exist and the owner has read them, `[fixture]` on a test means a pinned case, reviewed in a merged pull request. **It ends** when B4's fixtures exist: the laws they cover move onto fixtures the owner has read, and a decision record removes the paragraph from `LAWS.md`.
4. **Rules record their evidence, and a split due date is two rows (4d).** The rules table has an Evidence column, `fixture` on every row, which is what the section's prose said of all of them. The gate reads the column. Each row whose Due cell named two milestones is now two rows.

**The id scheme for split rows.** The law keeps its id and its row. The later part takes a row of its own, whose id is the law's id and the part's name: `L8/wire`. That row repeats the law's statement word for word (the gate fails if it differs, or if it is not due later than the law's own row), and its check id is the law's with the part appended. A test names the later part in full, `L8/wire [property]: …`. A test that names `L8` checks the first row and says nothing of `L8/wire`.

| Row | Check | Due | Was |
| :-- | :-- | :-- | :-- |
| L6 | `laws/L06-completeness` | M1C for the truncation probe | M1C for the truncation probe, M3 for the overflow matrix |
| L6/overflow | `laws/L06-completeness/overflow` | M3 for the overflow matrix | |
| L8 | `laws/L08-no-splices` | M1A | M1A, and M1C on the wire |
| L8/wire | `laws/L08-no-splices/wire` | M1C on the wire | |
| L12 | `laws/L12-roles-closed` | M1A | M1A, and M2 for the time verbs |
| L12/time | `laws/L12-roles-closed/time` | M2 for the time verbs | |
| L14 | `laws/L14-known-values` | M1A | M1A, and M3 for observed lists |
| L14/observed | `laws/L14-known-values/observed` | M3 for observed lists | |
| S15 | `semantics/S15` | M1A for ranges | M1A for ranges, M2 for buckets |
| S15/buckets | `semantics/S15/buckets` | M2 for buckets | |
| S22 | `laws/L06-completeness` | M1C | M1C, M3 |
| S22/overflow | `laws/L06-completeness/overflow` | M3 | |

Why this scheme and not `L6a` and `L6b`: nothing else moves. The `xref` gate still finds a row for each of the 15 laws and 26 rules and reads `L8/wire` as a mention of L8. `spec/data/rules.json`, which is generated from the rows whose id is a bare law or rule, is byte for byte what it was, and so is the guide. Every existing test keeps its name. No statement of a law or rule changed, and none was weakened: before, a split law was due at its earlier milestone and its later half was tracked by nothing.

5. **A check, once passing, stays.** Spec §14 says CI fails when a law's evidence level drops. The gate saw a drop only on a row that was due. The rows that are checked are now pinned in `tools/laws-checked.txt`; the gate fails when a pinned row is no longer checked at its recorded evidence, due or not, and when a checked row is not pinned. `npm run laws -- --pin` rewrites the file. Removing a line from it is weakening a check, and is treated as one.
6. **The runner exists.** The sentence of `LAWS.md` that said a check id names a test that is due "until the law-suite runner exists" now says what the runner does.

**Evidence.** `test/laws.test.ts`: moving the line forward in a copy of `LAWS.md` fails the gate on exactly the rows due there; a later part is not met by the earlier part's check, nor the reverse; a rule's evidence is read from its column; a pinned row that loses its check fails the gate when nothing is due.

What the gate says today, with 16 of 47 rows checked and none due: `16 of 47 rows checked at their recorded evidence; last milestone closed: none, 0 due, 0 of them unchecked`.

What `npm run laws -- --at M1A` lists today, which is what closing M1A needs: 31 rows are due by M1A and 15 are not checked.

| Row | Recorded | Found |
| :-- | :-- | :-- |
| L3 | property | no test names it |
| L7 | fixture | no test names it |
| L8 | property | 13 fixture tests, no property test |
| L9 | fixture | no test names it |
| L12 | property | no test names it |
| L13 | property, fixture | 6 fixture tests, no property test |
| L14 | property, fixture | no test names it |
| S1, S6, S7, S8, S9, S12, S13, S19 | fixture | no test names them |

**Consequences.**

- A milestone is closed by a pull request that carries a decision record and moves one line. The gate, not a person's memory, says whether it may.
- The later halves of six rows are tracked: `L8/wire` and two others cannot be forgotten when M1C, M2 and M3 close.
- A pull request that makes a law checked adds a line to `tools/laws-checked.txt`, or its gate is red and says which command to run. Two such pull requests in flight can conflict in that file by a line.
- The dogfood `laws` table has one row per row of `LAWS.md`, with the law and the part as columns. Its question counts rows, and its column is named `rows`: a law in two parts counts under each milestone that needs it.
- What would reopen this: fixtures the owner has read (the reading of point 3 ends); a law that falls due in three parts (the scheme allows it, and no row needs it yet).
