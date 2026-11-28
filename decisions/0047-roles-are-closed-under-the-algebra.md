# 0047: What each verb does to roles, as rules a program applies

2026-11-28 · accepted with issue #29 (A7), first part · the points marked *ruling* are the coordinator's and provisional: the owner's to confirm or change (issue #187)

**Context.** L12: roles are closed under the algebra. Every verb defines the roles of its output, and a role a verb cannot preserve is dropped and reported. Spec §8.1 said what each verb does in a table of prose, and `spec/data/verbs.json` held the same prose, one row a verb. Nothing read a role: `frame.roles()`, `rolesOf` and `catalog.annotate()` refused by name, a catalog did not look at the roles in its snapshot, `withRoles` built a node that did not compile, and `last()` without `on` waited for the event-time role.

To compute roles, and to hold L12 by a property over every row, each row has to be a rule a program can apply. The prose left that open in places, and in two it said two things at once.

- **Sugar is its expansion** (§3.1 rule 7), so a plan holds no node for `distinctValues`, `valueCounts`, `nanToNull`, `last` or `agg`, and the roles of a frame are a function of its plan. But the row of `distinctValues` said "Clocks: dropped", and it expands to a `select` and a `distinct`, whose row says "kept for columns that remain". And `nanToNull` "keeps" measures, where it expands to an `assign` of each float column, which "drops the role of a column it replaces".
- **"Dropped unless aggregated explicitly"** named no aggregation, and said nothing of a group key, where the row of `resample` makes its key, the bucket, the event time.
- The roles that name no column (`assumedLag`, `lateness`, `appendOnly`, `uniqueOrder`) had no row at all.

**Decision.** The table keeps its rows. Five cells are restated, and five paragraphs under the table say, once, what holds for every row. `verbs.json` mirrors the cells, as before.

1. *A role names columns, and lives while they do.* `entityKeys` goes whole when one key goes: the keys that are left do not identify the series. A ratio goes with its numerator or its denominator, a snapshot with a column of its entity key. A drop says the role, its column, the verb's position on the chain (the scan is 0, as in the source map) and a reason.

2. *When a column remains.* Through `select`, where an output is that column and nothing else, under that output's name. Through `assign`, unless it is given a value other than its own, or its own with NaN made NULL: that is what makes the row of `nanToNull` true of what it expands to. *Ruling:* a sum or a difference of additive measures is additive only where both sides are, of one unit and one currency; and in `select` as in `assign`.

3. *Sugar is its expansion.* The cell of `distinctValues` and `valueCounts` now says so: `value` is the column, and keeps what names the column alone. So `valueCounts("symbol")` on a frame whose entity key is `symbol` has `entityKeys: ["value"]`, where the old cell said "dropped". Nothing reads roles differently because of it; the alternative was a rule for a verb the plan does not hold.

4. *An aggregation.* *Ruling:* a group key that is a column and nothing else is that column: it keeps a clock, the entity keys and a dimension. `eventTime` and `knownAt` are also kept as the output that is the `max` of their column, with no `where`: a group has happened when its last row has, and is known when its last row is. That is the "aggregated explicitly" of the old cell; `min` is not, because a group labelled by its first event reads as known before it was. A key keeps no measure: a measure is carried by a reduction, or it is dropped.

   Why keys keep clocks, where the old cell could be read as dropping them: `groupBy(["symbol", "ts"])` gives one row a symbol and an instant, which is a time series still. Dropping the role would make its author declare it again with `withRoles`, and a declared role is an assumption where this one is a consequence. And `resample` already makes a key, the bucket, the event time.

5. *Measures.* The `sum` of an additive measure is additive, with a `where` too, and not of its distinct values. The `mean`, `first` or `last` of a snapshot is a snapshot where its entity key is among the group keys. Nothing else is a measure. `E-ROLE`:
   - the `sum` of a snapshot. *Ruling, and a question for the owner:* this is the spec as written. Summed over time a level is counted twice; summed across its entity key at one time it is a total, and a right one. The alternative is to admit the `sum` of a snapshot where the event time is a group key.
   - *Ruling:* the `sum`, `mean` and `ewm` of a ratio, and its `wavg` unless weighted by its denominator, which is the sum of its numerator over the sum of its denominator. The contracts said a ratio is aggregated "never directly". Read as every reduction, that refuses `max`, `median` and `count` of a ratio column with a fix, "aggregate the numerator and the denominator separately", that cannot give them. So what picks a value or counts them is allowed for a ratio as it is for a snapshot, of which only the wrong roll-up is refused. The comment in the contracts says this now.
   - The check is on a reduction whose argument is the measure's column and nothing else, in an aggregation. A reduction under a window (`roll`, `cum`, `over`) is held when the windows are lowered (M2).

6. *Roles about the event time.* `tieBreakSeq`, `assumedLag`, `lateness` and `uniqueOrder` go when the event time goes. *Ruling:* through an aggregation they are kept only where the event time is a group key, not where it is carried by `max` or is a bucket. `uniqueOrder` also goes with the entity keys, and where a row can be there twice: a `join` that can repeat a left row, and a `union`.

7. *`appendOnly`.* *Ruling:* it says that, evaluated at one instant, rows are only ever added. `filter`, the projections, `sortBy`, `distinct`, a `union` of inputs that all have it and an `inner` or `semi` join of two sides that both have it keep it. `limit`, an aggregation, `latestBy`, a `left` or `anti` join and an as-of join drop it. "At one instant" is what lets `last()` keep it: the window moves with the clock, and a result is as of the instant it names (§11.3).

8. *A join.* The clocks of the left side, and the measures and dimensions of each: the right side's under the names the join gives its columns (S9), and for a key the left side's role. *Ruling:* with `knownAt` on both sides the role is dropped and reported, where the old cell said "the output is the row-wise maximum". That maximum is a column of neither side, and the contracts hold `knownAt` as a column; to keep the left one alone would say a row is known before its right half is. The right side's clocks are reported as dropped.

9. *`latestBy`.* Roles are kept, and `knownAt` is marked `collapsed` unless a filter beneath holds that column at or below a value no row decides: a literal, a required parameter or a relative time, under any number of `and`. `last()` on the column is one. A bound that names a column, an optional parameter (S26 may remove it) and a criterion under `or` or `not` hold nothing.

10. *`withRoles`, and a catalog's overlays.* Each role named replaces the earlier one, a measure and a dimension by its column, and is annotated. *Ruling:* another event time drops what was declared of the earlier one and is not said again, and other entity keys drop `uniqueOrder`: each was a claim about columns that are no longer the ones meant. A role named `false`, and a dimension with `enabled: false`, is retracted, not dropped. What is about the event time cannot be declared where there is none: `E-TYPE` from `withRoles` and from an overlay, and a snapshot that says it is refused.

11. *Standing.* `roles().inferred` lists a role whose every part rests on inference: for the measures and the dimensions, when every column's does. A role kept through a verb keeps its standing, and in a `union` it is inferred where any input's is.

12. *`resample`, until M2.* The contracts hold `validInterval` and `knownAt` as columns, and a bucket has one column. So the bucket is the event time, and "`validInterval = [start, start + step)`" and "the bucket end" of the row have nothing to name yet. The row keeps its words: they are what `L12/time` will hold, with the columns the lowering writes. Carried to issue #46.

**What is built.** `src/roles.ts`: a pure function from a plan node and the roles it reads to the roles it makes. A frame carries the result, so `roles()` is a read, and pass 1 comes to the same by giving a plan to the verbs again: `rolesOf(plan, snapshot)` and `catalog.frame(plan)` have the roles of the chain that wrote the plan. `catalog(snapshot, { roles })` and `annotate` declare over the snapshot's roles, and `annotate` returns a catalog of its own. `withRoles` compiles: it says what columns mean and writes no SQL. `last()` without `on` takes the event-time role and writes the column into the plan. `E-ROLE` is raised where the aggregation is built, and so in pass 1 for a plan as data.

**Evidence.**

- *L12, as a property* (`test/roles.test.ts`): over 2 500 generated cases a commit (roles for two tables, some inferred and some annotated, and a chain of one to four verbs), `frame.roles()` is what an oracle makes of each verb's row. The oracle (`test/roles.ts`) is written by verb, holds roles as claims, and shares no code with `src/roles.ts`. It covers 21 of the 22 verbs and `withRoles`, `expect`, `cached` and `bind`; `resample().agg()` is the second row of the law, and `FINAL`, `fn.*` and `sql` are not built, which the test checks. On their first run against each other the two disagreed on 2 cases of 600, both the oracle's; 30 000 cases agree.
- *The property finds a wrong rule* (`experiments/A7`): 60 mutants of `src/roles.ts`, each one rule made wrong, are each found within 1 600 cases. Ten survived the first run. Eight were rules that show only across two or three verbs (a filter, then the pick of the latest row), which a draw of one verb at a time met too rarely; the generator now draws such chains on purpose. Two were mutants that changed nothing, and were rewritten.
- *What the property found:* `last()` on the `knownAt` column holds it to now, which the oracle had not said; and a law stated through `pipe` joins the `expect` node it follows, which the oracle had counted as a verb.
- *A declaration writes no SQL:* over 120 generated plans, a `withRoles` placed at each position of the chain leaves the SQL, the parameters and the settings as they were.
- *The cases of `E-ROLE`*, and each rule above, as pinned cases in `test/roles.test.ts`.

**Consequences.**

- Three members are built: `rolesOf`, `Frame.roles`, `Catalog.annotate`. `Frame.ledger` waits for the second part of A7, with laws, uniqueness evidence and `E-ORDER`.
- The spec changed: five cells of §8.1 and five paragraphs under it, a sentence of §11.3, and a comment of the contracts. `verbs.json` follows the cells. No law changed.
- The dogfood model declares roles for its tables, and its question about the last seven days of CI leaves `on` to the event-time role.
- A catalog reads the roles of every table when it is made: a snapshot whose roles name a column its table lacks was accepted before and is `E-IR` now.
- What would reopen this: the owner's answers in #187; the lowering of `resample` (point 12); joins, when A11 says which column a row's `knownAt` is (point 8); and a use of roles that needs one of the rules to be otherwise, which the property will show as a row to restate.
