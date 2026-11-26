# E11: Budgets from measurement

Issue #22, milestone M0. Decision 0010 states what follows from this. `BUDGETS.md` holds the numbers the gates read.

**Hypothesis.** "Core fits 22 to 30 kB gzip, and the type tests check within a stated time on a wide catalog."

## Answer

| Claim | Answer | Kind |
| :-- | :-- | :-- |
| Core fits 22 to 30 kB gzip | **Not settled, and unlikely as the core is now composed.** The entry point is 22 313 B gzip with 96 of its 238 specified members built. It was 11 054 B at 89 members and 14 697 B at 91, earlier the same day | Measured |
| | A straight line by member reaches 29.6, 38.4 and 55.3 kB at those three commits | Projection, not a measurement. That it triples says members do not predict bytes |
| The type tests check within a stated time on a wide catalog | **Yes.** A 1 600-column table with five chains checks in 0.36 to 0.46 s on TypeScript 7.0 and 1.2 to 2.5 s on 5.0. The whole wide-catalog program the gate uses: 0.4 to 0.6 s and 1.4 to 2.1 s | Measured, on a busy shared machine |
| | The contracts cost 37 k instantiations to import and 269 k (7.0) or 303 k (5.0) with a 1 600-column table. The count was identical in every run, on Node 22 and on Node 24 | Measured |

## Method

Everything is produced by three files in this directory, run from the repository root.

| File | Does |
| :-- | :-- |
| `measure.ts` | Measures the core bundle and every type-check case, seven runs each, and writes `results.<commit>.node<major>.json` |
| `report.ts` | Turns those files into the tables under "Results". Nothing there was typed by hand |
| `gate-time.sh` | Times `npm run gates` with and without the new gate, in alternation |

```
node experiments/E11/measure.ts --flechette <a directory where @uwdata/flechette is installed>
/path/to/node24 experiments/E11/measure.ts --flechette <the same>
node experiments/E11/measure.ts --size-only --flechette <the same>
node experiments/E11/report.ts experiments/E11/results.b7f336e.size.json experiments/E11/results.804c71b.*.json experiments/E11/results.8f3efe2.*.json
bash experiments/E11/gate-time.sh 7
```

**Three commits.** `main` moved twice while the experiment ran. It was first run on `8f3efe2`, and run again in full on `804c71b`, four commits later. Five more commits then landed, and on `b7f336e` only the size was measured again (`--size-only`): the contracts had not changed, the instantiation counts were checked to be the same, and a third session of timings on a machine this busy would have added nothing. All three are kept, because the difference between them is the most useful thing the experiment found about size. The `base` field of the first two files was added by hand afterwards: the script did not record the commit until the second run.

**Size.** `src/index.ts` bundled by esbuild as the `size` gate does it (`bundle`, `minify`, ES module, `es2022`, platform neutral), then `zlib.gzipSync` at its default level. The per-module figures are esbuild's own account of the minified bytes each source file contributes. gzip is a property of the whole bundle, so a module's "gzip share" is its minified share of the total: apportioned, not measured.

**The projection.** `dogfood/coverage.ts` counts the members the contracts specify and asks the running library which are built. The local frames belong to `chdf/local`, so the core's surface is 238 members. The projection is gzip bytes × 238 ÷ members built: one point and a line through the origin. It would be right only if an unbuilt member cost what a built one does. The three commits show how far that is from true. From the first to the second the core gained two members and 3 643 B, of which about 2.3 kB is the text of the 33 error codes (`spec/data/errors.json`, now bundled) and about 0.8 kB is the canonical text of values. From the second to the third it gained five members and 7 616 B, of which decision 0012 measured 6.3 kB as `guide()` and the data files it renders. At the third commit the four data files are 49 % of the minified bundle. Bytes that belong to no member are a large part of the core, and more of them are specified and not started: the `expr` parser, canonical source and its grammar, the catalog, the capability probe, the transport, the fallback codec. In the other direction, the SQL printer and the frame machinery are built once and reused by the verbs still to come. No number here says which wins.

**Type-check cost.** `tools/widecatalog.ts` generates each case as TypeScript against `spec/contracts.ts`: the same bytes every time. Each is checked with `tsc -p … --extendedDiagnostics` under the options of `spec/tsconfig.json`, one process at a time, seven times, on three configurations: TypeScript 7.0.2 as installed, 7.0.2 with `--singleThreaded`, and 5.0.4 (the floor the `contracts (floor)` gate uses). Every case ends in type assertions, so a case whose types had collapsed to `any` would fail to compile and not be counted as cheap. The cases follow the ones the v0.4 review timed (`docs/history/v0.4-review.md` §8), so the two can be compared.

- "Check" is the compiler's own check time. "Total" adds reading, parsing and binding. Process start is in neither.
- A wide *table* is declared with `tableRef` and `t`, which makes the compiler infer the schema from an object literal: the expensive way to say it. A wide *catalog* is a type, as `chdf pull` writes one.

**The machine.** One shared cloud container: four virtual cores of an Intel Xeon at 2.10 GHz, 16 GB, Linux 6.18. It was not idle. Other work was running on the same machine throughout, and the load average stood between 8 and 11 while the gates were timed. So every time below is a time on a busy shared machine. The spread within a session is given beside each median, and the medians themselves moved by up to a factor of two between sessions. The byte and instantiation counts do not depend on any of that.

## Findings

1. **Bytes and instantiation counts are exact.** Across four sessions of seven runs of ten cases, on two Node versions, no instantiation count differed, and the bundle had the same gzip size on both (zlib 1.3.1 and 1.3.2). These can be held with no allowance for noise.
2. **Seconds are not.** The same check of the same file ranged from 1.34 to 2.33 s over seven runs on TypeScript 5.0 (table-1600, Node 22, first session). The median for importing the contracts on 5.0 was 0.66 s in one session and 1.55 s in another. A gate on seconds at any tolerance tight enough to mean something would fail by chance.
3. **The size gate fired twice before it was committed, on real changes.** It was written against `8f3efe2` and pinned at 11 054 B. Rebased onto `804c71b` it failed: "14 697 is 33.0 % over the 11 054 pinned". Re-pinned and rebased onto `b7f336e` it failed again: "22 313 is 51.8 % over the 14 697 pinned". Both were intended work from merged pull requests, so the pin moved both times. It also shows what the gate will be like to live with while the core is being built: most pull requests that add a feature will re-pin.
4. **Three quarters of the ceiling is spent with two fifths of the members built.** That is a measurement. The entry point as a whole is what spec §3.2 budgets, and it includes `guide()`: an importer that does not call it gets about 6.3 kB less (decision 0012, not re-measured here). `spec/data/types.json` alone is a quarter of the minified bundle.
5. **TypeScript 7 counts differently by thread.** With its default of several checkers it reports 377 820 instantiations for the gate's three-file program, and 267 752 with `--singleThreaded`. Pinning the process to one or two cores did not change the default count, so it appears to depend on the number of checkers and not on the machine, but that is an observation of one version on one machine. The gate uses `--singleThreaded`, which removes the question.
6. **Width is cheap, and linear.** From 50 to 1 600 columns the count grows by about 110 instantiations a column on 7.0 and 148 on 5.0, and by the same amount a column from 50 to 400 as from 400 to 1 600. Nothing is quadratic in the width of a table.
7. **A catalog's size costs parsing, not checking.** 300 and 3 000 tables give the same instantiation count. The 3 000-table file is 5.9 MB, and costs about 1.1 s and 256 MB on 7.0, and 3 to 3.8 s and up to 501 MB on 5.0.
8. **A long suggestion list is cheap.** Five columns of 3 200 suggested values cost 16 % more instantiations than five of 200. The 200-value limit of spec §4.6 is not set by compile time.
9. **The v0.4 review's numbers hold.** It reported 37 k instantiations to import the contracts on 7.0, and this measures 37 010. Its 1 600-column case was 365 k / 376 k against 269 k / 303 k here: the same order, with different chains.
10. **Flechette's reader is 9 450 B gzip**, and the whole of version 2.8.1 is 17 050 B. Experiment E2 measured the reader independently at 9.5 kB (decision 0011), and its figure is the one in the spec. This one is recorded because the two agree.
11. **A ceiling in seconds at thirteen times the measurement was flaky.** The gate first held check time under 8 s, against 0.6 s measured. In about sixty runs of the gates it failed once, with no change to the code: the load average was 20 on four cores and the check took 12.1 s. One round of `gate-time.sh` had stopped earlier on a failed gate that was not captured, and was probably the same thing. The ceiling is now 60 s, which holds nothing but a check that does not end.
12. **What the new gate costs.** See "Gate time" below.

## Not measured

- The size of the complete core. It does not exist.
- Any entry point but `chdf`. None is built.
- Editor responsiveness (completion and hover latency in a language server) on a wide catalog. `tsc` check time is a proxy for it and no more.
- A GitHub-hosted runner. Nothing here ran on one. The gate is designed not to need it: it compares counts.
- TypeScript versions between 5.0 and 7.0.

## Gate time

`bash experiments/E11/gate-time.sh 7`: seconds for every gate without `type cost` and with it, in alternation, so that both see the same weather. Run twice in each configuration, once at each commit. The machine's load is in the first column, and it is most of the story: the run without the new gate took anywhere from 2.9 to 12 s.

With the current compiler alone in `type cost` (what is committed):

```
at 8f3efe2, 8 gates and then 9          at 804c71b, 9 gates and then 10
load 8.88   without 5.6s  with 5.8s     load 2.80   without 5.2s   with 6.7s
load 9.91   without 4.3s  with 4.3s     load 3.16   without 5.7s   with 9.0s
load 10.40  without 3.7s  with 4.1s     load 6.07   without 8.9s   with 7.1s
load 11.23  without 3.6s  with 4.6s     load 7.64   without 6.8s   with 7.2s
load 10.43  without 4.7s  with 4.9s     load 8.48   without 11.8s  with 10.5s
load 9.91   without 3.9s  with 5.9s     load 12.60  without 11.2s  with 8.8s
load 10.04  without 3.7s  with 4.0s     load 12.85  without 5.4s   with 6.9s
```

With the floor compiler's two rows added to `BUDGETS.md`:

```
at 8f3efe2                              at 804c71b
load 9.35   without 3.9s  with 4.4s     load 12.47  without 9.4s   with 6.9s
load 8.65   without 2.9s  with 4.7s     load 13.83  without 5.3s   with 12.9s
load 8.92   without 3.0s  with 4.7s     load 15.41  without 12.0s  with 11.2s
load 8.86   without 4.3s  with 7.3s     load 18.29  without 6.3s   with 11.2s
load 8.88   without 5.2s  with 6.4s     load 18.28  without 6.6s   with 8.6s
load 10.84  without 3.8s  with 6.1s     load 16.00  without 6.8s   with 10.8s
load 11.66  without 3.3s  with 4.6s     load 15.56  without 9.6s   with 9.2s
```

| | Median of the paired differences, first set | Second set | All 14 pairs |
| :-- | --: | --: | --: |
| Current compiler alone | +0.3 s | +0.4 s | +0.35 s |
| Current and floor | +1.7 s | +2.0 s | +1.75 s |

The second set is too noisy to stand alone: six of its fourteen pairs came out faster *with* the extra gate. It is given because it was run, and because its medians agree with the first set's. What the gate starts is one compiler process per compiler held. Measured one at a time in the sessions above, the current compiler with one checker took about 0.9 s from start to exit, and the floor 2.1 to 3.1 s. In one quieter moment on the same machine all ten gates took 5.4 s.

## Results

Generated by `report.ts`.

### Machine

|  | b7f336e, Node 22, size only | 804c71b, Node 22 | 804c71b, Node 24 | 8f3efe2, Node 22 | 8f3efe2, Node 24 |
| :-- | :-- | :-- | :-- | :-- | :-- |
| base | b7f336e | 804c71b | 804c71b | 8f3efe2 | 8f3efe2 |
| cpu | Intel(R) Xeon(R) Processor @ 2.10GHz | Intel(R) Xeon(R) Processor @ 2.10GHz | Intel(R) Xeon(R) Processor @ 2.10GHz | Intel(R) Xeon(R) Processor @ 2.10GHz | Intel(R) Xeon(R) Processor @ 2.10GHz |
| cores | 4 | 4 | 4 | 4 | 4 |
| memoryGB | 16 | 16 | 16 | 16 | 16 |
| kernel | 6.18.44-fc-v880 | 6.18.44-fc-v880 | 6.18.44-fc-v880 | 6.18.44-fc-v880 | 6.18.44-fc-v880 |
| zlib | 1.3.1-e00f703 | 1.3.1-e00f703 | 1.3.2.1-motley-285e94b | 1.3.1-e00f703 | 1.3.2.1-motley-285e94b |
| typescript | 7.0.2 | 7.0.2 | 7.0.2 | 7.0.2 | 7.0.2 |
| floor | 5.0.4 | 5.0.4 | 5.0.4 | 5.0.4 | 5.0.4 |
| esbuild | 0.28.2 | 0.28.2 | 0.28.2 | 0.28.2 | 0.28.2 |
| runs | 7 | 7 | 7 | 7 | 7 |
| at | 2026-11-26T02:51:08.428Z | 2026-11-26T02:32:31.089Z | 2026-11-26T02:38:24.028Z | 2026-11-26T02:11:42.721Z | 2026-11-26T02:16:55.843Z |

### Core entry point

|  | b7f336e, Node 22, size only | 804c71b, Node 22 | 804c71b, Node 24 | 8f3efe2, Node 22 | 8f3efe2, Node 24 |
| :-- | --: | --: | --: | --: | --: |
| Minified, bytes | 77 807 | 41 682 | 41 682 | 32 131 | 32 131 |
| gzip (zlib default level), bytes | 22 313 | 14 697 | 14 697 | 11 054 | 11 054 |
| gzip level 9, bytes | 22 269 | 14 677 | 14 677 | 11 036 | 11 036 |
| Brotli (default), bytes | 19 210 | 13 043 | 13 043 | 9 970 | 9 970 |

### Size against surface built, per commit measured

| Commit | Core members built | Of | gzip, bytes | Bytes per built member | Straight line to the whole core |
| :-- | --: | --: | --: | --: | --: |
| 8f3efe2 | 89 | 238 | 11 054 | 124 | 29 560 |
| 804c71b | 91 | 238 | 14 697 | 162 | 38 438 |
| b7f336e | 96 | 238 | 22 313 | 232 | 55 318 |

The last column is a projection, not a measurement.

### Core by module at b7f336e (minified bytes measured; the gzip share is apportioned)

| Module | Minified | Share | gzip share |
| :-- | --: | --: | --: |
| `spec/data/types.json` | 19 507 | 25 % | 5 594 |
| `src/sql.ts` | 9 761 | 13 % | 2 799 |
| `src/expr.ts` | 8 160 | 10 % | 2 340 |
| `spec/data/rules.json` | 6 605 | 8 % | 1 894 |
| `src/frame.ts` | 6 494 | 8 % | 1 862 |
| `spec/data/errors.json` | 6 451 | 8 % | 1 850 |
| `src/value.ts` | 5 780 | 7 % | 1 658 |
| `spec/data/verbs.json` | 5 453 | 7 % | 1 564 |
| `src/types.ts` | 2 953 | 4 % | 847 |
| `src/plan.ts` | 1 800 | 2 % | 516 |
| `src/guide.ts` | 1 467 | 2 % | 421 |
| `src/classify.ts` | 941 | 1 % | 270 |
| `src/errors.ts` | 832 | 1 % | 239 |
| `src/wire.ts` | 726 | 1 % | 208 |
| `src/index.ts` | 558 | 1 % | 160 |

### Surface built at b7f336e (dogfood/coverage.ts)

| Group | Built | Specified |
| :-- | --: | --: |
| Frame verbs | 21 | 48 |
| Expressions | 22 | 59 |
| Reductions | 11 | 27 |
| Types and constructors | 42 | 60 |
| Catalog and connection | 0 | 21 |
| Results | 0 | 23 |
| Local frames | 0 | 7 |
| **All** | 96 | 245 |
| **Core entry point** (all but local frames) | 96 | 238 |

### Flechette 2.8.1, bundled and minified the same way

| Import | Minified | gzip |
| :-- | --: | --: |
| Everything (`export *`) | 50 541 | 17 050 |
| `tableFromIPC` only | 25 723 | 9 450 |

### Type-check cost in brief: the range of the medians of 4 sessions

| Case | Instantiations, 7.0 / 5.0 | Check s, 7.0 | Check s, 5.0 | Total s, 5.0 | Memory MB, 7.0 / 5.0 |
| :-- | --: | --: | --: | --: | --: |
| baseline | 37 010 / 11 406 | 0.27–0.38 | 0.66–1.55 | 1.00–2.47 | 66 / 89 |
| table-50 | 99 152 / 74 570 | 0.29–0.56 | 0.93–2.43 | 1.38–3.30 | 76 / 115 |
| table-400 | 137 477 / 126 195 | 0.35–0.47 | 1.22–1.67 | 1.67–2.17 | 80 / 120 |
| table-1600 | 268 877 / 303 195 | 0.36–0.46 | 1.21–2.53 | 1.53–3.37 | 93 / 171 |
| catalog-300x40 | 90 961 / 64 505 | 0.28–0.72 | 1.00–1.47 | 1.42–1.96 | 92 / 160 |
| catalog-3000x40 | 90 961 / 64 505 | 1.05–1.24 | 2.99–3.77 | 4.02–5.92 | 256 / 501 |
| hints-5x200 | 92 011 / 65 757 | 0.29–0.47 | 0.93–1.38 | 1.26–1.92 | 76 / 115 |
| hints-5x50 | 91 261 / 65 007 | 0.28–0.35 | 0.89–1.15 | 1.21–1.68 | 75 / 107 |
| hints-5x800 | 95 011 / 68 757 | 0.30–0.37 | 0.90–1.61 | 1.20–2.37 | 77 / 141 |
| hints-5x3200 | 107 011 / 80 757 | 0.27–0.40 | 1.49–1.83 | 1.88–2.39 | 82 / 150 |
| **gate program** | 377 820 / 306 622 | 0.39–0.63 | 1.41–2.14 | 1.89–2.92 | 129 / 176 |

One checker (`--singleThreaded`), the gate program: 267 752 instantiations, check 0.54–0.68 s.

### Type-check cost at 804c71b, Node 22: median (min–max) of 7 runs

| Case | Instantiations: current / one checker / floor | Check s, current | Check s, one checker | Check s, floor | Total s, floor | Memory MB: current / floor |
| :-- | --: | --: | --: | --: | --: | --: |
| baseline | 37 010 / 35 935 / 11 406 | 0.38 (0.29–0.54) | 0.43 (0.36–0.53) | 1.55 (1.17–2.09) | 2.47 (1.89–3.13) | 66 / 88 |
| table-50 | 99 152 / 94 901 / 74 570 | 0.56 (0.39–0.69) | 0.64 (0.45–1.02) | 2.43 (1.53–2.87) | 3.30 (2.32–4.21) | 76 / 103 |
| table-400 | 137 477 / 133 226 / 126 195 | 0.47 (0.41–0.60) | 0.54 (0.47–0.74) | 1.49 (1.10–2.76) | 2.03 (1.52–3.56) | 80 / 107 |
| table-1600 | 268 877 / 264 626 / 303 195 | 0.38 (0.33–0.51) | 0.61 (0.52–0.82) | 1.72 (1.61–3.40) | 2.46 (2.11–4.21) | 93 / 143 |
| catalog-300x40 | 90 961 / 87 205 / 64 505 | 0.36 (0.34–0.42) | 0.49 (0.43–0.52) | 1.27 (1.16–1.38) | 1.86 (1.77–2.01) | 92 / 137 |
| catalog-3000x40 | 90 961 / 87 205 / 64 505 | 1.11 (1.05–1.24) | 1.27 (1.20–1.42) | 3.77 (3.30–5.39) | 5.92 (4.76–8.17) | 256 / 424 |
| hints-5x200 | 92 011 / 88 355 / 65 757 | 0.35 (0.30–0.41) | 0.39 (0.37–0.40) | 1.20 (0.98–1.36) | 1.74 (1.39–1.81) | 76 / 100 |
| hints-5x50 | 91 261 / 87 605 / 65 007 | 0.33 (0.30–0.35) | 0.41 (0.38–0.46) | 1.08 (0.96–1.12) | 1.51 (1.35–1.57) | 75 / 103 |
| hints-5x800 | 95 011 / 91 355 / 68 757 | 0.31 (0.29–0.35) | 0.42 (0.39–0.49) | 1.61 (1.19–1.89) | 2.37 (1.68–2.72) | 77 / 100 |
| hints-5x3200 | 107 011 / 103 355 / 80 757 | 0.36 (0.30–0.38) | 0.58 (0.52–0.60) | 1.79 (1.60–2.77) | 2.32 (2.04–3.68) | 82 / 111 |
| **gate program** | 377 820 / 267 752 / 306 622 | 0.51 (0.47–0.54) | 0.58 (0.55–0.62) | 1.63 (1.56–1.79) | 2.15 (2.09–2.34) | 129 / 176 |

Instantiation counts that differed between runs: none.

### Type-check cost at 804c71b, Node 24: median (min–max) of 7 runs

| Case | Instantiations: current / one checker / floor | Check s, current | Check s, one checker | Check s, floor | Total s, floor | Memory MB: current / floor |
| :-- | --: | --: | --: | --: | --: | --: |
| baseline | 37 010 / 35 935 / 11 406 | 0.29 (0.26–0.35) | 0.30 (0.27–0.32) | 0.87 (0.72–3.21) | 1.39 (1.11–4.05) | 66 / 87 |
| table-50 | 99 152 / 94 901 / 74 570 | 0.54 (0.41–0.96) | 0.50 (0.46–0.58) | 0.97 (0.86–1.20) | 1.40 (1.28–1.71) | 76 / 111 |
| table-400 | 137 477 / 133 226 / 126 195 | 0.35 (0.28–0.40) | 0.47 (0.45–0.56) | 1.22 (1.05–1.46) | 1.67 (1.49–1.95) | 80 / 120 |
| table-1600 | 268 877 / 264 626 / 303 195 | 0.36 (0.34–0.44) | 0.51 (0.49–0.53) | 1.21 (1.09–1.40) | 1.53 (1.46–1.78) | 93 / 145 |
| catalog-300x40 | 90 961 / 87 205 / 64 505 | 0.28 (0.26–0.34) | 0.42 (0.40–0.47) | 1.00 (0.97–1.10) | 1.42 (1.37–1.53) | 92 / 160 |
| catalog-3000x40 | 90 961 / 87 205 / 64 505 | 1.05 (0.92–1.18) | 1.21 (1.13–1.30) | 2.99 (2.83–3.24) | 4.02 (3.86–4.38) | 256 / 501 |
| hints-5x200 | 92 011 / 88 355 / 65 757 | 0.29 (0.26–0.36) | 0.35 (0.33–0.36) | 0.93 (0.84–0.97) | 1.26 (1.22–1.32) | 76 / 109 |
| hints-5x50 | 91 261 / 87 605 / 65 007 | 0.28 (0.25–0.29) | 0.35 (0.34–0.47) | 0.89 (0.83–1.04) | 1.21 (1.15–1.38) | 75 / 105 |
| hints-5x800 | 95 011 / 91 355 / 68 757 | 0.30 (0.28–0.33) | 0.35 (0.29–0.37) | 0.90 (0.87–1.04) | 1.20 (1.17–1.38) | 77 / 138 |
| hints-5x3200 | 107 011 / 103 355 / 80 757 | 0.27 (0.27–0.32) | 0.52 (0.47–0.60) | 1.49 (1.42–1.59) | 1.88 (1.76–1.92) | 82 / 150 |
| **gate program** | 377 820 / 267 752 / 306 622 | 0.39 (0.38–0.45) | 0.54 (0.52–0.64) | 1.41 (1.38–1.55) | 1.89 (1.81–2.03) | 129 / 172 |

Instantiation counts that differed between runs: none.

### Type-check cost at 8f3efe2, Node 22: median (min–max) of 7 runs

| Case | Instantiations: current / one checker / floor | Check s, current | Check s, one checker | Check s, floor | Total s, floor | Memory MB: current / floor |
| :-- | --: | --: | --: | --: | --: | --: |
| baseline | 37 010 / 35 935 / 11 406 | 0.27 (0.25–0.36) | 0.32 (0.30–0.37) | 0.66 (0.59–0.71) | 1.00 (0.93–1.13) | 66 / 89 |
| table-50 | 99 152 / 94 901 / 74 570 | 0.29 (0.28–0.33) | 0.38 (0.36–0.40) | 0.93 (0.83–1.12) | 1.38 (1.17–1.58) | 76 / 102 |
| table-400 | 137 477 / 133 226 / 126 195 | 0.41 (0.33–0.79) | 0.51 (0.46–0.62) | 1.22 (1.17–2.11) | 1.72 (1.60–2.76) | 80 / 107 |
| table-1600 | 268 877 / 264 626 / 303 195 | 0.45 (0.41–0.74) | 0.60 (0.56–0.67) | 1.96 (1.34–2.33) | 2.58 (1.76–2.93) | 93 / 134 |
| catalog-300x40 | 90 961 / 87 205 / 64 505 | 0.32 (0.31–0.38) | 0.44 (0.43–0.50) | 1.47 (1.08–1.89) | 1.96 (1.66–2.71) | 92 / 135 |
| catalog-3000x40 | 90 961 / 87 205 / 64 505 | 1.24 (1.05–1.37) | 1.34 (1.20–1.35) | 3.43 (3.25–4.85) | 5.09 (4.71–7.16) | 256 / 424 |
| hints-5x200 | 92 011 / 88 355 / 65 757 | 0.47 (0.39–0.59) | 0.39 (0.35–0.44) | 1.38 (0.89–1.57) | 1.92 (1.29–2.15) | 76 / 100 |
| hints-5x50 | 91 261 / 87 605 / 65 007 | 0.31 (0.28–0.35) | 0.41 (0.35–0.48) | 1.07 (0.89–1.35) | 1.47 (1.28–1.97) | 75 / 104 |
| hints-5x800 | 95 011 / 91 355 / 68 757 | 0.35 (0.30–0.47) | 0.39 (0.38–0.42) | 1.06 (0.93–1.09) | 1.45 (1.36–1.50) | 77 / 98 |
| hints-5x3200 | 107 011 / 103 355 / 80 757 | 0.33 (0.30–0.35) | 0.52 (0.49–0.57) | 1.63 (1.45–1.65) | 2.03 (1.89–2.16) | 82 / 109 |
| **gate program** | 377 820 / 267 752 / 306 622 | 0.46 (0.43–0.52) | 0.64 (0.62–0.74) | 1.69 (1.62–1.78) | 2.25 (2.14–2.30) | 129 / 176 |

Instantiation counts that differed between runs: none.

### Type-check cost at 8f3efe2, Node 24: median (min–max) of 7 runs

| Case | Instantiations: current / one checker / floor | Check s, current | Check s, one checker | Check s, floor | Total s, floor | Memory MB: current / floor |
| :-- | --: | --: | --: | --: | --: | --: |
| baseline | 37 010 / 35 935 / 11 406 | 0.29 (0.26–0.36) | 0.39 (0.35–0.42) | 0.82 (0.78–0.89) | 1.38 (1.29–1.44) | 66 / 89 |
| table-50 | 99 152 / 94 901 / 74 570 | 0.48 (0.41–0.54) | 0.44 (0.39–0.53) | 1.31 (1.15–2.44) | 1.83 (1.68–3.63) | 76 / 115 |
| table-400 | 137 477 / 133 226 / 126 195 | 0.40 (0.39–0.56) | 0.41 (0.37–0.44) | 1.67 (1.04–2.01) | 2.17 (1.36–2.89) | 80 / 119 |
| table-1600 | 268 877 / 264 626 / 303 195 | 0.46 (0.43–0.49) | 0.62 (0.55–0.71) | 2.53 (1.55–3.03) | 3.37 (2.16–3.88) | 93 / 171 |
| catalog-300x40 | 90 961 / 87 205 / 64 505 | 0.72 (0.63–0.92) | 0.64 (0.54–0.69) | 1.28 (1.06–1.46) | 1.96 (1.59–2.18) | 92 / 160 |
| catalog-3000x40 | 90 961 / 87 205 / 64 505 | 1.17 (1.09–1.32) | 1.31 (1.22–1.37) | 3.50 (3.34–4.54) | 5.00 (4.73–6.31) | 256 / 470 |
| hints-5x200 | 92 011 / 88 355 / 65 757 | 0.37 (0.33–0.42) | 0.42 (0.39–0.49) | 1.23 (1.06–1.39) | 1.75 (1.59–1.88) | 76 / 115 |
| hints-5x50 | 91 261 / 87 605 / 65 007 | 0.35 (0.33–0.47) | 0.45 (0.40–0.62) | 1.15 (1.08–1.41) | 1.68 (1.55–2.12) | 75 / 107 |
| hints-5x800 | 95 011 / 91 355 / 68 757 | 0.37 (0.34–0.39) | 0.45 (0.39–0.53) | 1.21 (1.09–1.26) | 1.75 (1.65–1.79) | 77 / 141 |
| hints-5x3200 | 107 011 / 103 355 / 80 757 | 0.40 (0.36–0.44) | 0.57 (0.53–0.63) | 1.83 (1.66–1.97) | 2.39 (2.17–2.59) | 82 / 148 |
| **gate program** | 377 820 / 267 752 / 306 622 | 0.63 (0.62–0.70) | 0.68 (0.62–0.80) | 2.14 (1.92–2.30) | 2.92 (2.63–3.07) | 129 / 175 |

Instantiation counts that differed between runs: none.

### Cases

| Case | What | Source bytes |
| :-- | :-- | --: |
| baseline | Importing the contracts only | 600 |
| table-50 | A 50-column table, five chains with a left join and an as-of join | 4 595 |
| table-400 | A 400-column table, the same chains | 14 117 |
| table-1600 | A 1 600-column table, the same chains | 46 817 |
| catalog-300x40 | A generated catalog of 300 tables of 40 columns, three chains | 588 752 |
| catalog-3000x40 | A generated catalog of 3 000 tables of 40 columns, three chains | 5 872 602 |
| hints-5x200 | Five columns with 200 suggested values each | 12 694 |
| hints-5x50 | Five columns with 50 suggested values each | 4 444 |
| hints-5x800 | Five columns with 800 suggested values each | 45 694 |
| hints-5x3200 | Five columns with 3 200 suggested values each | 177 694 |
