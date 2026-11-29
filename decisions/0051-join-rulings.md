# 0051: The owner's rulings on joins: S7 narrowed to the joins that can repeat a row

2026-11-29 · accepted · the owner's answers to issues #197 and #194

**Context.** Decision 0050 lowered `join()` and made eight provisional rulings (#197). It also refused by name a left join that carries an array, a map or a tuple from its right side, which the server cannot make NULL where no row matched (#194). On question 1 what was in force was not what the coordinator recommended. LAWS S7 said "A join whose right side has no uniqueness evidence raises `A-FANOUT`", so a semi or an anti join was advised that it might repeat rows, which it cannot. Changing a law is the owner's act.

**Decision.** The owner answered: "Yes, narrow to inner and left joins as recommended. Others as you recommend."

1. *S7 is narrowed* (#197, question 1). LAWS S7 now reads: "An inner or left join whose right side has no uniqueness evidence for its keys raises `A-FANOUT`." The spec says the same in S7, in §8.4 and in the §13 row, and so does `spec/data/errors.json`. A semi or an anti join is not advised. An inner or left join that expects `1:m` still is: that says nothing of the right side's keys.
2. *Questions 2 to 8 of #197 stand as decision 0050 put them:*
   - uniqueness evidence on the right side's keys keeps the left side's rows once;
   - a reference used outside its join, and a column in a join's condition that names neither side, are `E-NAME`;
   - a condition on the left side of an outer join is refused by name until #196 lowers it;
   - key pairs other than two integers are refused by name until #196;
   - `knownAt` on both sides is dropped;
   - the join algorithms and the default strictness are held by the engine test, not by matrix profiles;
   - under `nullsEqual`, only uniqueness the algebra proves counts as evidence.
3. *#194 stands as option (a).* A left join that carries an array, a map or a tuple from its right side stays refused by name. Selecting the columns the join needs, or joining inner, is the way through. Options (b) and (c) wait for a use that needs one.

**Evidence.** `S7 [fixture]` in `test/join.test.ts`: the semi and anti joins raise no `A-FANOUT`, and the inner and left joins keep every case they had.

**Consequences.** The advice means one thing: a row of the left side can be there more than once. The rulings of decision 0050 are no longer provisional. What would reopen point 3: a question in `dogfood/queries.ts`, or a user, that needs a left join to a table with an array or a map column, without a projection first.
