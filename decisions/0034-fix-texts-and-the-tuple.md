# 0034: Four fix texts say what their codes are now raised for, and a tuple has the operators every type has, by the owner's ruling on issue #70

2026-11-27 · accepted · issue #70 · the owner's decision; `reviewed` is still the owner's to set, and the issue stays open for it

**Context.** Decision 0027 ruled the eight rows of issue #70 and made each code's fix part of the specification: a third column of the tables in §13, mirrored by `spec/data/errors.json` and generated into `spec/data/fixes.json`. What it left for a person was the review §14 asks for, of the 33 fix texts and the 22 rows of `verbs.json`, and one sentence of §6.1 it had noticed and not ruled on. A comment on the issue read the texts one by one against the row of §13 that raises each and against the places in the contracts they name, and recommended that 29 stand and 4 be reworded. The owner approved it in the working session of 2026-11-27 with the words "Approve all as recommended". The comment was revised after an independent review, before anything was changed: the rewordings are the same in intent, two "Raised when" cells are widened to match them, and the decision record a fix needs since decision 0027 is this one.

**Decision.**

| Code | Was | Is | Why |
| :-- | :-- | :-- | :-- |
| `E-IR`, fix | Load a plan that this version can read: known nodes only, within the size limits. | Load a plan or a catalog snapshot that this version can read: for a plan, known nodes only and within the size limits. | `catalog(snapshot)` raises it too (decision 0033, row 1). A snapshot past its size limit is `E-CATALOG-SIZE`, so the limits are said of the plan |
| `E-IR`, raised when | Invalid, oversized or unsupported plan | Invalid, oversized or unsupported plan; a catalog snapshot this version cannot read | The same |
| `E-CATALOG-SIZE`, fix | Narrow the eager scope to the tables in use, or load a chdf pull snapshot. | Load less: fewer tables in the eager scope, or fewer databases in the snapshot. | It advised loading a snapshot when a snapshot is what was refused |
| `E-NAME`, fix | Use a column the frame has, and leave the \_chdf\_ prefix to the compiler. | Use a column the frame has or a table the catalog has, and leave the \_chdf\_ prefix to the compiler. | `catalog.table()` raises it for a table and a database |
| `E-NAME`, raised when | Unknown column, or a user-written name with the reserved prefix (§10); duplicate column | Unknown column, table or database, or a user-written name with the reserved prefix (§10); duplicate column | The same. The cell is shared with `E-DUPCOL`, whose clause is untouched; `errors.json` carries the cell under both codes, and both entries take the new text |
| `E-UNSUPPORTED-LOCAL`, fix | Run it on the server: local execution covers filter, select, sortBy, head and a simple groupBy().agg() only. | Run it on the server: local execution covers filter, select, sortBy, head, and groupBy().agg() with count, sum, min, max and mean. | §5.7 gives the list; "simple" did not say what is in it |

- **The other 29 texts stand as written:** 18 errors and 11 advisories, each read against its row and the contracts. `verbs.json`, 22 rows, has nothing to change.
- **§6.1, the sentence on a tuple.** It said a `Tuple` "has no client-side operators". The contracts make a tuple `TOpaque`, with the operators every type has. The ruling is the one decision 0027 made for an opaque column (6g): the spec follows the contracts. The sentence is now "A `Tuple` is parsed and transported, and to the client it is opaque: it has the operators every type has, which the next paragraph lists, and no others."
- **`reviewed` is not set.** Decision 0027 reserves it to the owner, in `errors.json` and in `verbs.json`: it records that a person reviewed the texts. An agent read them and the owner approved the result in one line. The comment asks the owner what the two fields should say. Until that is answered they stay `null`, and issue #70 stays open: its "Done when" asks that `reviewed` say by whom.

**How it was carried out.** §13 is the source. The six cells were edited there, `spec/data/errors.json` was made to agree (the `xref` gate holds the two to each other), and `spec/data/fixes.json` was generated from it with `node tools/data.ts --write`. The suggestions written at the raising sites in `src/catalog.ts` are more exact than the generic texts and did not change.

**The pinned checks that moved, and only these.** `test/data.test.ts` quotes the row of `E-IR` and the fixes of `E-IR` and `E-NAME` where it shows that a disagreement between §13 and the files is reported with both texts. The quotations are the new texts; what each assertion checks is what it checked. No golden file and no line of `spec/rejections.txt` moved.

**Evidence.** `npm run gates`: the `xref` gate holds §13, `errors.json` and `fixes.json` to each other, and `test/data.test.ts` shows each direction of a disagreement being caught. `chdf/guide` renders the new texts and is 8 700 B, from 8 663; the core carries `fixes.json` and is 27 593 B, from 27 571. Both are inside their margins.

**Consequences.**

- A snapshot that is refused is told about snapshots, and an unknown table is told about tables.
- The texts are still not marked as reviewed by a person. What would close issue #70 is the owner saying what `reviewed` should hold.
- If issue #110 is ruled as recommended, its refusals are `E-TYPE` with a fix of their own at the raising site, and the generic text covers them as it stands.
