# 0044: The owner has reviewed the fixtures, and `fixtures/` holds every table and case as it was read

2026-11-28 · accepted · issue #4 · the owner's ruling

**Context.** People own the expected values (spec §14). Issue #4 built the fixture databases on a one-time exception the owner made on 2026-11-26: merge when three independent sources agree on every expected value, and the owner reviews afterwards. Until that review the sheet said "Not reviewed", a test held it to saying so, and the third box of issue #4 stayed open. `AGENTS.md` says that the expected values under `fixtures/` wait for the owner, and nothing but the code-owner path held anyone to it.

**Decision.** The owner reviewed the fixtures and approved them on 2026-11-28, in the working session, in these words: "I have reviewed the fixtures and approve."

1. *The review is data.* `fixtures/reviewed.json` says who read the fixtures, on which day and under which decision record, and holds a digest of every table and every case as it was read: 7 entries for the tables of the two databases and for what each database has besides tables, and 39 cases.
   - A table's digest is of its columns and their types, its rows and its constraints.
   - A case's is of its chain as written, who asks it, the settings it is asked under, and its pinned rows.
   - The words around them, what a case asks, why, and what was chosen, are not in a digest: they can be reworded.
2. *The sheet says so.* `fixtures/REVIEW.md` begins "Reviewed", every case has its box ticked, and each list of what was chosen reads "approved with the review". That covers the nine things `fixtures/README.md` lists as chosen, the rows among them.
3. *What the owner has read waits for the owner.* `test/fixtures.test.ts` fails when a table or a case of the record is no longer as it was read, or is gone, and names it. It passes again when the owner has read it again and the record is renewed.
4. *What is added since does not fail.* A new table or case is shown on the sheet as not read, and the sheet begins "Reviewed in part" and lists them. It is not fixture evidence until the owner has read it. The exception of 2026-11-26 was for issue #4 and is spent: this is the standing rule.
5. *The record is written on the owner's word.* `node tools/fixtures.ts reviewed --by --on --decision` writes it, and the decision it names quotes the owner.
6. *Issue #4 is closed.* Its four boxes hold.
7. *The tests of the fixtures still claim no rule by name.* Decision 0024 said what follows a review: the laws the fixtures cover move onto fixtures the owner has read, and a decision record removes the temporary reading of `fixture` from `LAWS.md`. That is issue #178, which asks the owner one thing first: what a `[fixture]` test outside `fixtures/` then is. Until its record, `LAWS.md` stands as it is.

**Evidence.**

- `test/fixtures.test.ts`, "fixtures: the review sheet is the fixtures, and a recorded agreement is of the case as it is": the record is of the fixtures as they are; a table whose digest differs and a case that is gone are each named; a case added since leaves every other box ticked and is shown as added; with no record the sheet says "Not reviewed".
- `fixtures/sources.json`: every source agrees on 23 of the 24 computed cases, and the one the embedded engine and the interpreter decline is asked as another identity.

**Consequences.**

- A package that needs a fixture adds a table or a case. It cannot change one the owner has read without the owner.
- A case's chain is held as written, so reformatting one changes its digest. That is the price of holding what was read and not what it compiles to: a stated case has no plan to hold.
- What would reopen this is a review that covers less than every table and case, which the record has no way to say today.
