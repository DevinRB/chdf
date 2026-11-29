# 0057: The owner rules on the provisional points of decisions 0036, 0037, 0047 and 0049

2026-11-29 · accepted · issues #146, #148, #187 and #191 · the owner's rulings

**Context.** Four decisions left points provisional for the owner: decision 0036 five (#146), decision 0037 seven (#148), decision 0047 twelve (#187) and decision 0049 seven (#191). Each was in force, and each could be changed without the others. On 2026-11-29 the owner was walked through all 31 in the working session. Each was put with what was in force, why, and what overruling it would mean.

**Decision.** The owner confirmed 29 and changed two. Each answer below is the owner's choice among the options put to them.

*Decision 0036 (#146), all five confirmed:*
1. An order comparison with an Enum on either side is refused ("Refuse").
2. A float inside an array, a map or a tuple that is a key is kept by its bits, a stated limit in §17 ("Stated limit").
3. The second zero of a list beside a float stands right after the first ("Right after 0").
4. A grouped float comes back as the key it means ("Normalized key").
5. The sentence on a UUID's order is the note of `sortBy` ("Keep in sortBy").

*Decision 0037 (#148), all seven confirmed:*
1. `roll`'s defaults ("Confirm").
2. `roll` over time refuses a `Date` by name ("Refuse for now").
3. `dt.floor` gives the receiver's own type ("Same type").
4. `plus` and `minus` give the smallest precision that holds the length ("Smallest that holds").
5. The five rules of a cached frame's grid ("Confirm all").
6. An option not given is left out of a built-in's node ("Leave out").
7. A refusal is named for what the user wrote ("Confirm").

*Decision 0047 (#187), ten confirmed and two changed:*
1. A group key that is a column keeps its roles ("Keys keep roles").
2. `valueCounts` and `distinctValues` are what they expand to ("As expanded").
3. **Changed.** *A snapshot may be summed at one instant.* ("Allow at an instant", which was the recommendation; the rule in force was "E-ROLE always".)
   - Where the event time is itself a group key, the `sum` of a snapshot is a total across its entities. It compiles and carries no role: the measure is dropped and reported, since no output carries it.
   - Elsewhere it is `E-ROLE`. That includes a bucket of `resample`, which spans instants.
4. The reductions of a ratio that are `E-ROLE` stay as they are ("Confirm").
5. **Changed.** *A join may say when its row is known.* The owner first chose "Join writes a max column", with the later of the two in the left side's column. That would have made the SQL depend on roles, and a role writes no SQL: `withRoles` "says what the columns mean and writes no SQL", and a test holds every plan to it. Put that, the owner chose "Explicit join option".
   - `join(right, { on, knownAt: "later" })`, on an inner or a left join where both sides have `knownAt`, names the two columns in the plan. The left side's column holds the later of the two, and a left row that met nothing keeps its own. The role stays on that column, `collapsed` where either side's is.
   - Without the option the role is dropped and reported, as in force.
   - The contracts name the option (`JoinOptions.knownAt`), and the builder refuses it by name until issue #208, a package in M2, builds it.
6. `appendOnly` on a derived frame ("Confirm").
7. `withRoles` naming another event time drops what was said of the earlier one ("Drop and report").
8. `distinct` drops an additive measure ("Drop and report").
9. A join that can repeat a side's rows drops that side's additive measures ("Drop and report").
10. `lateness` is dropped through `limit`, `latestBy` and a join ("Drop and report").
11. A join key has the left side's roles alone ("Left's alone").
12. A fold of revisions is the frame's ("Confirm").

*Decision 0049 (#191), all seven confirmed:*
1. A key with NaN made NULL is no evidence of uniqueness ("Not evidence").
2. The partition of an order-dependent reduction ("Confirm").
3. `E-ORDER` and `E-LAW` are raised where the plan compiles ("At compile").
4. A law the algebra proves is reported `proved` ("Report proved").
5. `{ check: true }` refuses by name until W4 writes the check ("Refuse until built").
6. Only the annotated roles something rested on go in the ledger ("Only relied-on").
7. An order not given is taken from the frame's event time and tie-break and written into the plan when the verb is called, as §8.5 says ("Write into plan"). A17 (#192) builds it with the lowering of `first`, `last` and `ewm`.

**What changed in the repository.**

- *Point 3 of #187:*
  - `admit` in `src/roles.ts` takes whether the event time is a group key. The oracle of `test/roles.ts` says the same.
  - Pass 1 types the measures of a grouping in their groups where its keys are columns, as a builder writes them, so that what a measure may be rests on the keys.
  - §8.1 and `verbs.json` say it for `groupBy().agg()` and `agg`. The hash of the role effects in `test/roles.test.ts` is pinned again.
- *Point 5 of #187:*
  - §8.1, its join row and "When a row is known", and `verbs.json` name the option.
  - `JoinOptions.knownAt` is in the contracts.
  - `join` takes the option and refuses it by name: `E-TYPE` for any value but `"later"`.

**Evidence.**

- The answers are the owner's, given in the working session on 2026-11-29 to the questions put to them, one per point.
- `test/roles.test.ts`:
  - a level summed with the event time as the key compiles, and the measure is reported dropped;
  - summed by its entity it is `E-ROLE`;
  - L12's property holds over the new oracle.
- `npm run gates` passes.

**Consequences.** The four issues are closed, and no point of these four decisions is provisional any more. #208 builds the join option.
