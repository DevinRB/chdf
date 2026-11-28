# Experiment A7: does the L12 property find a wrong rule?

**Question.** L12 is held by a property (`test/roles.test.ts`): over generated roles and generated chains of verbs, `frame.roles()` is what an oracle written apart from the implementation (`test/roles.ts`) says. Two implementations that agree may share a mistake, and a generator may never draw the case a rule turns on. So: if one rule of `src/roles.ts` is made wrong, does the property say so, and within how many cases?

**Method.** `mutants.ts` holds 93 mutants, grouped as the rules are. Each is one place of `src/roles.ts` found by its text and replaced: a rule of spec §8.1 made wrong, such as "a union keeps what tells rows apart", "the mean of a ratio compiles", "a join that can repeat a right row keeps its additive measures" or "a bound that may be left out holds `knownAt`". The source, the spec and the tests are copied under the system's temporary directory, the mutant is written into the copy, and the copy runs the cases the property draws, in order, until the oracle refuses one. Nothing in the working tree changes. A mutant whose text is not in the source exactly once stops the run, so the list cannot drift from the code unseen.

Each run is made twice: with the cases the property draws, and with `--plain`, the same generator with nothing steered: one verb at a time, any column, no chain written on purpose. The second says what the steering is for.

```
node experiments/A7/mutants.ts 3000            # writes results/mutants.json
node experiments/A7/mutants.ts 3000 --plain    # writes results/mutants-plain.json
node experiments/A7/size.ts                    # what the rules cost the core, in gzip bytes
```

**Result** (2026-11-28, the source at the commit that adds these files).

| Cases drawn | Killed within 3 000 | Within 30 | Within 100 | Within 500 | Last found at |
| :-- | --: | --: | --: | --: | --: |
| As the property draws them (`results/mutants.json`) | 93 of 93 | 38 | 59 | 88 | case 604 |
| Plain (`results/mutants-plain.json`) | 80 of 93 | 37 | 54 | 70 | case 2 540 |

The property runs at least 2 500 cases a commit, four times what the last mutant needs.

**What the steering is for.** The thirteen mutants that plain cases miss are rules that show only across verbs, or only on a column that holds a role:

- what a filter does to `knownAt` shows in the `latestBy` after it, and in a union or a declaration between the two (nine mutants: the bound written either way round, a lower bound, an optional parameter, a criterion under `or`, a bound a row decides, a second filter, a declaration of another column);
- a fold in one input of a union, and the pick of the latest rows of a frame that has no role yet and is given a `knownAt` after it;
- a weight with NaN made NULL, and the mean of the distinct values of a level.

So the generator steers: a filter on the `knownAt` column is followed by the pick of the latest row more often than not, a reduction is drawn of a ratio, a level, a clock or a measure held by inference where the frame has one, and 18 % of the cases are a short chain written for a rule that reaches across verbs (`scripted` in `test/roles.ts`). The property also counts what its cases reach (each kind of refusal, each role lost and kept, a fold, a filter that held, standing through a union and a sum) and fails if a count falls under its floor, so a change to the generator cannot stop reaching a rule unseen.

**What the first runs showed.** On the first run of the first version, 10 of 59 mutants survived 3 000 cases: eight were rules across verbs, which led to the scripted chains, and two were mutants that changed nothing, which were rewritten. After an independent review of the rules, the list was rewritten for the rules as they now are; its first run left three alive (the max of a level, the mean of the distinct values of a level, and a sum of a declared measure and an inferred one in an aggregation), each a reduction the generator drew too rarely of a column that held the role. The reductions are now steered to them.

**What it costs.** `size.ts` bundles the core as the `size` gate does, once as it is and once with `src/roles.ts` emptied: the rules were 4 440 B of the 46 289 B of the core when they were built. The second part of A7 (decision 0049) measures `src/evidence.ts` with it too.

**What it does not show.** A mutant is a rule made wrong in one place. A rule that is missing from both the implementation and the oracle is not found this way: that is what the pinned cases of `test/roles.test.ts`, written from decision 0047 rule by rule, and the independent review are for. And `resample` is outside it: its row is the second row of the law (`L12/time`).
