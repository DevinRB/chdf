# 0047: What each node of a plan does to roles, as rules a program applies

2026-11-28 · **draft, with issue #29 (A7)** · the points marked *ruling* are the coordinator's and provisional: the owner's to confirm or change

**Context.** L12: roles are closed under the algebra. Every verb defines the roles of its output, and a role a verb cannot preserve is dropped and reported. Spec §8.1 says what each verb does in a table of prose, and `spec/data/verbs.json` holds the same prose, one row a verb. Nothing read roles: `frame.roles()` refused by name. To compute them, and to hold L12 by a property over every row, each row has to be a rule a program can apply, and the prose leaves some of that open.

A plan holds nodes, not verbs (§3.1). The sugar verbs are their expansions: `distinctValues` and `valueCounts` are an aggregation, the frame's `nanToNull` a projection, `last` a filter, `pipe(fn)` whatever `fn` built, and `untyped`, `typed`, `bind` and `cached` add no node. So the rules below are by node, and a row of `verbs.json` holds through the nodes its verb builds.

**Decision.**

1. *Where roles come from.* A scan of a catalog table has the table's roles: the annotated ones, and the inferred ones where nothing is annotated. `dimensions` and `measures` are merged column by column, an annotated column over an inferred one; every other role is one entry. A `tableRef` has none. `inferred` lists the roles that rest on inference alone; for the two lists, that is when every column's entry does.

2. *A role names columns, and lives while they do.* `eventTime`, `tieBreakSeq` and `knownAt` name one; `validInterval` two; `entityKeys` a list; a measure its column, and a ratio its numerator and denominator, and a snapshot its entity key; a dimension its column. `uniqueOrder`, `assumedLag` and `lateness` name none and are about the event time: they live while `eventTime` does, and `uniqueOrder` while `entityKeys` does too. `appendOnly` is about the table.

3. *`filter`, `sort`, `limit`, `distinct`, `expect`:* unchanged.

4. *`rename`:* every role follows its column to the new name.

5. *`drop`, and `select`:* a column that remains keeps its roles, under its new name where `select` gives it one. A column remains through `select` when an output is that column and nothing else. A role one of whose columns does not remain is dropped and reported, with the column. *Ruling:* `entityKeys` is dropped whole when one key goes, since the keys that are left do not identify the series; so is a ratio when its numerator or denominator goes, and a snapshot when a column of its entity key goes.

6. *`assign`:* a column that is replaced loses its roles, as if dropped, unless it is replaced by itself. A new column has no role. *Ruling:* a new column that is the sum or the difference of two columns that are both additive measures of one unit is an additive measure of that unit; with one side that is not a declared measure, it is not.

7. *An aggregation* (`groupBy().agg()`, `agg`, and what `distinctValues` and `valueCounts` build).
   - A group key that is a column and nothing else remains, under the key's name, and rule 5 applies to it: so a dimension that is a key stays a dimension, and `value` keeps it.
   - *Ruling, "dropped unless aggregated explicitly":* a clock that is such a key is kept, since every row of the group has that one value. `knownAt` is also kept as the output that is `max` of its column, with no `where` and no `distinct`: a group is known when its last row is. Nothing else carries a clock: the `max` or the `min` of an event time is a time of the group, not its event time.
   - `entityKeys` is kept when every key is a group key, and `validInterval` when both ends are.
   - `appendOnly` is dropped: a group changes as rows arrive.
   - Measures: the `sum` of an additive measure is an additive measure of the same unit, under the output's name. The `mean`, `first` or `last` of a snapshot is a snapshot. Every other reduction's output has no measure. The `sum` of a snapshot, and any reduction of a ratio, is `E-ROLE` (rule 12).
   - Every role that no output carries is reported as dropped.

8. *`resample().agg()`* is an aggregation whose bucket is one more key. Where the bucket is of the event time, the bucket column is the event time of the output. *Ruling:* `validInterval` and `knownAt` are not set from the bucket: the contracts give each as columns, and the output has no column for the bucket's end. `knownAt` is kept as rule 7 keeps it. The package that lowers `resample` (M2) revisits this with the column it writes.

9. *`join`:* the clocks and the entity keys are the left side's. *Ruling:* with `knownAt` on both sides the role is dropped and reported: the row is known at the later of the two, which is a column of neither side, and to keep the left one alone would say a row is known before its right half is. Measures and dimensions are each side's, the right side's under the suffix where the join gives one. A `semi` or `anti` join has the left side's columns only. `uniqueOrder` is kept where the join cannot repeat a left row: `semi`, `anti`, or an `expect` of `1:1` or `m:1`. The right side's clocks are reported as dropped.

10. *`asofJoin`:* as `join`. It matches a left row with at most one right row, so `uniqueOrder` is kept.

11. *`union`:* a role is kept where every input has it and they are equal. `uniqueOrder` is dropped: two inputs can each hold the row. *`latestBy`:* roles are kept; `knownAt` is marked `collapsed` unless a filter beneath it, with no aggregation, join or union between, bounds the `knownAt` column from above (`<=` or `<` a value). *`annotate`* (`withRoles`): the roles it names replace the earlier ones, column by column for the two lists, and are annotated.

12. *`E-ROLE`.* A reduction that a measure does not admit does not compile: the `sum` of a snapshot, and any reduction of a ratio's own column. *Ruling, open for the owner:* the spec says a snapshot admits `first`, `last` and `mean` "but not `sum`". Summed over time that double counts. Summed across its entity key at one time it is a total, and a correct one. This record takes the spec as written. The alternative is to admit the `sum` of a snapshot where the event time is a group key.

13. *What a drop says.* The role, its column where it has one, the position on its chain of the node that dropped it, the scan being 0 as in the source map, and a reason in words. Drops accumulate: a frame reports every role lost on the way to it.

**What holds it.** To be filled as the slices land: the property over every row of `verbs.json`, with an oracle written apart from `src/roles.ts`.

**Consequences.** To be filled.
