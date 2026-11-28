# Experiment A7: does the L12 property find a wrong rule?

**Question.** L12 is held by a property (`test/roles.test.ts`): over generated roles and generated chains of verbs, `frame.roles()` is what an oracle written apart from the implementation (`test/roles.ts`) says. Two implementations that agree may share a mistake, and a generator may never draw the case a rule turns on. So: if one rule of `src/roles.ts` is made wrong, does the property say so, and within how many cases?

**Method.** `mutants.ts` holds 60 mutants. Each is one place of `src/roles.ts` found by its text and replaced: a rule of spec §8.1 made wrong, such as "a union keeps `uniqueOrder`", "the mean of a ratio compiles" or "a bound that may be left out holds `knownAt`". The source, the spec and the tests are copied under the system's temporary directory, the mutant is written into the copy, and the copy runs the cases the property draws, in order, until the oracle refuses one. Nothing in the working tree changes. A mutant whose text is not in the source exactly once stops the run, so the list cannot drift from the code unseen.

```
node experiments/A7/mutants.ts 3000        # writes results/mutants.json
```

**Result** (`results/mutants.json`, 2026-11-28, the source at the commit that adds this file). All 60 are found within 3 000 cases, the last at case 1 593. Half are found within 30 cases, 52 within 500 and 58 within 1 000. The property runs 2 500 cases a commit.

**What the first run showed.** Ten of 59 survived 3 000 cases.

- Eight were rules that show only across two or three verbs: what a filter does to `knownAt` shows in the `latestBy` after it, and whether a role is inferred in one input of a union and annotated in another shows only after a `withRoles` that says an inferred role again. A draw of one verb at a time met those chains a few times in 3 000 cases or not at all. The generator now draws them on purpose: a filter on the `knownAt` column is followed by the pick of the latest row more often than not, and one case in nine is a short chain written for such a rule (`scripted` in `test/roles.ts`).
- Two were mutants that changed nothing, and were rewritten.

**What it does not show.** A mutant is a rule made wrong in one place. A rule that is missing from both the implementation and the oracle is not found this way: that is what the pinned cases of `test/roles.test.ts`, written from decision 0047 rule by rule, are for. And `resample` is outside it: its row is the second row of the law (`L12/time`).
