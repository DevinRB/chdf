# 0010: Budgets are measured numbers in BUDGETS.md, held by counts and not by clocks

2026-11-26 · accepted for the measurements and the gates; holding the floor compiler, and what the core's ceiling covers, wait for the owner · issue #22

**Context.** Spec §3.2 gave each entry point a size budget marked **[HYP]**, and §4.6 said type-check time on a large catalog is gated without giving a number. The `size` gate compared the core with a constant of 30 kB written in `tools/gates.ts`, and nothing measured the cost of the types. Experiment E11 was to replace the hypotheses with measurements and make the gates fail on a regression of either.

**Decision.**

1. **`BUDGETS.md`, at the root, is the only place a budget number lives.** The gates read its first table on every run (`tools/budgets.ts`). A row that no gate measures fails, and so does a measurement with no row, so the document and the gates cannot drift apart.
2. **A measured row is a pin with a margin, and it holds in both directions.** Above the margin is a regression. Below it the pin is stale, and a stale pin would let the next regression through. Both are fixed on purpose, with `npm run budgets -- --pin` and a line in the pull request. A row marked `ceiling` is a limit that only a decision record moves.
3. **Size.** `core.gzip` is pinned at the measured 22 313 B with a margin of 10 %. `core.gzip.max` is a ceiling of 30 000 B. The `size` gate holds both, and still refuses a run-time dependency.
4. **Type-check cost is held as an instantiation count, not as a time.** A new gate, `type cost`, checks a generated wide-catalog program (`tools/widecatalog.ts`: a 1 600-column table with five chains, a 300-table catalog with three, five 200-value suggestion lists) against the contracts on TypeScript 7.0 with one checker, and pins the compiler's instantiation count, 267 752, with a margin of 5 %. Seconds are held only by a ceiling of 60 s against a measured 0.6 s, to catch a check that no longer ends.
5. **The floor compiler is measured and not held on every commit.** On TypeScript 5.0 the same program costs 306 622 instantiations and 1.4 to 2.1 s. Holding it adds a median of 1.7 s to `npm run gates` against 0.3 s for the current compiler alone, and AGENTS.md promises about five seconds for the lot. The gate runs whichever compilers `BUDGETS.md` has rows for, so holding the floor is two rows, written out in that file, and the owner's call.
6. **The spec.** §3.2 now points at `BUDGETS.md` and gives the core's measured size beside a ceiling that is still **[HYP M1]**. §4.6 states the measured type-check cost and names the gate.

**What stays open.** E11's hypothesis had two halves, and only one is settled.

| | Standing |
| :-- | :-- |
| "The type tests check within a stated time on a wide catalog" | **Settled.** The time is stated and the cost is held |
| "Core fits 22 to 30 kB gzip" | **Open, and unlikely to hold as the core is now composed.** The complete core cannot be measured before it exists. What is measured: the entry point is 22.3 kB with 96 of its 238 specified members built, so three quarters of the ceiling is spent, with the `expr` parser, canonical source, the catalog, the probe, the transport and the fallback codec not started. What is not measured is the final size. A straight line by member gave 29.6, 38.4 and 55.3 kB at the three commits measured in one day, which shows only that members do not predict bytes. So no number replaces this hypothesis. The 30 kB ceiling keeps its **[HYP M1]**, as the spec's own marker always said M1 would settle it, and the gate holds it. The lower bound of 22 is dropped: it has been passed |
| `chdf/packs/ts`, `chdf/advise`, `chdf/console`, `chdf/sealed` | **Open.** None is built. Each keeps its **[HYP]** and its milestone. `chdf/arrow` is decision 0011's |
| The suggestion union limit of 200 values (§4.6) | **Open, [HYP M1].** Its type-check cost was measured and is small, so compile time is not what sets it. What should set it, such as how a completion list of that length reads, was not measured |

**Evidence.** `experiments/E11/README.md`, with the scripts and the raw results beside it. In short:

- The core is 77 807 B minified, 22 313 B gzip, 19 210 B Brotli at `b7f336e`. Bytes were identical on Node 22 and 24 at both commits where both were run. The four data files the bundle imports from `spec/data/` are 49 % of the minified bytes, `types.json` alone 25 %; the SQL printer is 13 %, expressions 10 %, frames 8 %.
- `main` moved twice during the experiment, and the core went from 11 054 B (`8f3efe2`, 89 members) to 14 697 B (`804c71b`, 91) to 22 313 B (`b7f336e`, 96). The gate, written at the first commit, failed at each rebase, 33 % and then 52 % over its pin, on growth that merged pull requests intended. The pin in `BUDGETS.md` is the third number.
- Instantiation counts did not vary over four sessions of seven runs of ten cases on two Node versions. Check time for one file varied between 1.34 and 2.33 s within a session, and medians moved by up to a factor of two between sessions, on a shared four-core machine that was busy with other work. That is why the gate compares counts.
- TypeScript 7 reports 377 820 instantiations for the gate's program with its default of several checkers and 267 752 with one, so the gate asks for one.
- Width is linear and cheap: about 110 instantiations a column on 7.0 and 148 on 5.0, from 50 columns to 1 600. A 3 000-table catalog costs parsing (about 1.1 s and 256 MB on 7.0) and no more checking than a 300-table one. 3 200 suggested values a column cost 16 % more instantiations than 200.
- A ceiling in seconds was tried at 8 s, thirteen times the measurement, and it failed once in about sixty runs of the gates: with the load average at 20 on four cores, the 0.6 s check took 12.1 s. No change to the code was involved. The ceiling is now a hundred times the measurement, and that failure is the best evidence here for holding counts.
- `test/budgets.test.ts` hands the verdict a larger bundle, a larger count and a slower check, and shows each fail. It touches no file.

**Consequences.**

- A pull request that grows the core by more than 10 % since the last pin, or the type cost by more than 5 %, re-pins and says why. With two fifths of the core built, growth is the plan, and on the evidence of this one day most pull requests that add a feature will re-pin. That makes growth visible in the diff, as `dogfood/golden/surface.txt` already makes visible what was built. Re-pinning is not weakening a check: the ceilings are the check that does not move.
- **Two green pull requests can make a red `main`.** Each grows the core by less than the margin, neither re-pins, and together they pass it. Any fixed threshold has this property, the 30 kB ceiling included. It was accepted because the alternatives are worse here: a pin with no margin makes every pull request that touches `src/` conflict with every other on one line of `BUDGETS.md`, and no pin at all holds nothing until 30 kB. The repair is a one-line pull request (`npm run budgets -- --pin`). If it happens often, widen the margin or compare with the merge base instead, by a new record.
- **The core has 7.7 kB left under its ceiling and most of itself still to build.** This needs the owner before M1B, not at it: open a `kind:decision` issue for what the 30 kB is a budget *of*. The choices the records already name are an entry point of its own for the guide and its data (decision 0012: 6.3 kB), the same for `parseSource` and `toSource` (spec §3.2), whether the bundle needs all of `types.json` (a quarter of its minified bytes; decision 0012 says the guide does not read its promotion tables), or a larger ceiling. This record chooses none of them.
- When an entry point is built, it gets a row in `BUDGETS.md` and a measurement in `tools/budgets.ts`, and its **[HYP]** in §3.2 is replaced. `chdf/arrow` is next, at M1C (decision 0011).
- A new TypeScript in the lockfile may move the instantiation count. That pull request re-pins.
- The times in `BUDGETS.md` are from one busy shared machine and are for orientation. Nothing was run on a GitHub-hosted runner. A ceiling in seconds that fails there while the counts are unchanged says something about the runner before it says anything about the code, and a decision record is where to move it.

**What would reopen this.** The gates' run time passing what AGENTS.md promises; a regression that reached users on TypeScript 5.x and that the current compiler's count did not show, which would argue for holding the floor; or M1B's measurement of the complete core.
