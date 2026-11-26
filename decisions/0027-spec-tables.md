# 0027: The spec's tables agree with each other and with the contracts, by eight rulings

2026-11-26 · accepted · issue #70 · the owner's decision

**Context.** Issue #56 turned the normative tables of the spec into data under `spec/data/`, and the `xref` gate holds each file to the table it mirrors. Making them agree found eight places where two tables, or a table and the contracts, said different things. Each was recorded in the files and in the checker (a `null`, a comparison that dropped part of a name) and not resolved, because resolving any of them changes the spec. Issue #70 put the eight to the owner, who ruled: "approve all eight as recommended."

**Decision.**

| | The disagreement | Ruling | What changed |
| :-- | :-- | :-- | :-- |
| 6a | §14 says `errors.json` holds each code's "meaning and fix (§13)", and the tables of §13 had no fix | §13 gains a Fix column, transcribed from `errors.json` | Spec §13; the checker; tests. See below |
| 6b | `pipe(fn)` is a verb in §5.2 and had no row in §8.1, though L12 quantifies over verbs | §8.1 gains the row: `pipe` has the effect of the verbs inside `fn` | Spec §8.1; `verbs.json`; the guide's Roles section gains one line |
| 6c | §8.1 said `resample`, §5.2 says `resample().agg()` | `resample().agg()` in both | Spec §8.1; the checker compares names whole |
| 6d | Each verb is said to be specified by its staging effect, and no table gives one | Left empty until staging is built (A8, issue #30) | One sentence in spec §5.2. `staging` stays `null` on every row |
| 6e | `ReductionCell.result` in the contracts admits `ok`, an error or a need, and 300 cells are not known | `reductions.json` keeps its separate `unknown` list. No contracts change | Nothing |
| 6f | §5.3 listed the scopes none, roll, cum and over; the contracts split roll into `roll.time` and `roll.rows` | The spec follows the contracts | Spec §5.3; the checker compares the scopes whole |
| 6g | §6.1 said an opaque column "has no client-side operators"; the contracts give `TOpaque` thirteen | The spec follows the contracts | One sentence in spec §6.1; a new check |
| 6h | The result width of integer `mod` is open (O-17) | Decided with `floordiv` when A10 (issue #32) is built | Nothing. O-17 stays open |

**6a, in full.**

- *The form.* The two tables of §13 keep their rows and their "Raised when" cells, which are unchanged word for word. Each row gains a third cell, Fix. A row of one code holds that code's fix. A row of several codes, which share one "Raised when", gives each code its own fix on its own line of the cell, after its name: `` `E-NAME`: … <br> `E-DUPCOL`: … ``. One row per code was the other form considered. It was not chosen because the shared "Raised when" texts are written for the group (`E-BUDGET` and `E-CATALOG-SIZE` are both "Guard limits"; the four typing codes share one sentence of four clauses), and giving each code a row would repeat a text that describes several codes beside each one of them, or split it, which is rewording it.
- *The transcription.* A fix in the spec is the fix in `errors.json`, character for character, once Markdown's backslash escapes are removed. One fix needs one: `_chdf_` is written `\_chdf\_`, because it would otherwise be set in italics and lose its underscores.
- *The check.* `errorsProblems` in `tools/data.ts` reads the Fix cell beside the "Raised when" cell and compares both with `errors.json`, in both directions: a fix that differs, a code of a row with no fix, a fix under the name of a code that is not in its row or that already has one, and a line of a shared cell that names no code are each a problem, and the `xref` gate fails on it. `fixes.json`, the slice the core imports, is still generated from `errors.json` and held to it (decision 0022), so the spec, `errors.json` and what `ChdfError` suggests are now one text.
- **The 33 fix texts are not reviewed.** They were drafted by an agent when the file was made (issue #56), and `errors.json` says so: `"reviewed": null`. This record moves them into the spec as they are and changes none. The owner reviews them in the pull request that carries this record, and only the owner sets `reviewed`. Until then the Fix column is a draft with a checked transcription, not a reviewed table. The same field on `verbs.json` is likewise `null` and likewise the owner's.

**6b.** The row is `` | `pipe(fn)` | The effect of the verbs inside `fn`: `pipe(fn)` is `fn(frame)`. | Same. | ``. `VerbRow.clocks` and `measures` in `tools/data.ts` are no longer nullable, and the checker now fails when a verb of §5.2 has no row in §8.1.

**6c and 6f remove two workarounds from the checker.** `stem`, which compared verb names up to their first parenthesis so that `resample` matched `resample().agg()`, is gone: a verb has one name in §5.2, §8.1 and `verbs.json`. The scope comparison no longer drops the part of a scope after its dot, nor leaves `none` out: §5.3 lists the contracts' five names, `none`, `roll.time`, `roll.rows`, `cum` and `over`, each beside the method that makes it.

**6d.** The sentence added to §5.2 is: "No table states the staging effect yet: `verbs.json` leaves it empty for every verb until the staging pass is built." The checker fails if a row of `verbs.json` gains a staging effect while no table of the spec states one. Issue #30 (A8) fills the column, with the table that states it.

**6g.** The operators are read from the contracts, through `types.json` (`operators.row.opaque`): `as`, `cast`, `count`, `eq`, `fillNull`, `first`, `isIn`, `isNull`, `last`, `ne`, `notNull`, `nunique`, `shift`. They are exactly the operators every type has. The issue's list had twelve; the contracts also give `notNull`. The sentence is now: "Its client-side operators are those every type has: `eq`, `ne`, `isIn`, `isNull`, `notNull`, `fillNull`, `cast`, `as` and `shift`, and the reductions `count`, `nunique`, `first` and `last`." A new check, `opaqueProblems`, holds that sentence to the contracts, so the two cannot part again unnoticed.

**Noticed and not changed.** The paragraph before it in §6.1 says a `Tuple` "is parsed and transported and has no client-side operators", and the contracts make a tuple `TOpaque`, so by the contracts it has the same thirteen. The ruling names the sentence about opaque columns, and this record changes only that one. The sentence about tuples is a defect of the same kind and wants the same correction, by a ruling of its own.

**Evidence.**

- `npm run gates`: ten gates pass. `node tools/xref.ts` passes on the changed spec and fails on each mutation below.
- No "Raised when" text and no fix text changed. `git diff` of `spec/data/errors.json` is empty. For the spec, each changed line of §13 was compared with the line it replaced: the old line is a prefix of the new one in all 21 rows, the header and the rule aside, and the 33 fixes read from the new cells equal the 33 of `errors.json` (the `xref` gate, and the first assertion of the new test).
- The guide's text gains one line, for `pipe(fn)` under Roles, and nothing else differs: 17 472 to 17 570 characters, 6 717 to 6 753 B gzip. The `chdf/guide` entry point is 8 660 to 8 664 B. Both are inside the 10 % margins of `test/guide.test.ts` and of `guide.gzip` in `BUDGETS.md`, so neither pin moved. The core is unchanged at 23 524 B: `fixes.json` did not change.
- `node tools/data.ts --write` regenerates `types.json`, `reductions.json`, `rules.json` and `fixes.json` to what they were.

**Tests** (`test/data.test.ts`). A new test holds the Fix column to `errors.json` in both directions, for a code alone in its row and for one that shares a row, and covers the escape and each malformed shared cell. The test of the `xref` gate on a copy now also edits a fix in the copy of the spec and expects exactly that one problem, and expects the edit to the copy of `errors.json` to be reported against §13 as well as against `fixes.json`. The test that pinned `pipe(fn)` as the one verb without a role effect is restated: every verb has one, `pipe(fn)`'s is the row above, and removing the row from the spec or the text from the file is a disagreement. The scopes are pinned as the contracts' five, and the sentence of §6.1 as the contracts' thirteen.

**Consequences.**

- A change to a fix is now a change to the spec, and needs a decision record like any other. That is the price of the fix texts being normative, which §14 always said they were.
- Issue #70's "Done when": every row has a ruling, which is this record; `spec/data/` follows the rulings. **The review of the fix texts is not done.** It is the owner's, in the pull request.
- 6d and 6h are deferred by name: issue #30 states the staging effect per verb and fills the column, and issue #32 decides the width of `mod` with `floordiv` and closes that part of O-17. 6e would be reopened by a wish to say "unknown" in the contracts' `ReductionCell`, which is a contracts change.
- The L12 property test, when it is written, iterates over 22 verbs and finds a role effect for each. For `pipe(fn)` the effect is a statement about `fn`, not a value it can compare, so that test will have to apply it by running `fn`.
