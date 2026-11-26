# 0018: A presence flag folds before the key is read; O-23 is proposed, not decided

2026-11-26 · accepted for the measurement; the answer to O-23 is a proposal that waits for the owner · issue #19

**Context.** Spec §10 pass 3 emits a criterion on an unbound optional parameter behind a flag, `({_chdf_set_p:UInt8} = 0 OR <criterion>)` beside an `and` and `({_chdf_set_p:UInt8} = 1 AND <criterion>)` beside an `or`, and says the caller must still send a value for an omitted parameter "because the server rejects a query with an unset substitution". The paragraph is tagged **[HYP M1, OPEN O-23]**; §12.2 seals an optional parameter once on the strength of it; §15 lists the hypothesis with the branch "one sealed variant per combination of optional parameters". The rejection had been seen on the embedded engine only, and index use had not been measured. O-23 is **[OPEN]**: a person decides it (§14). Experiment E8 measured both halves on 26.3.71.3 and 26.11.2.4.

**Decision.**

What the measurement settles, now written into the spec:

| Where | Was | Is |
| :-- | :-- | :-- |
| §10, pass 3 | **[HYP M1, OPEN O-23]** | Measured on 26.3 and 26.11: both forms select the marks of the specialised query, with the analyzer on or off where it can be turned off (26.3), as a direct query, through a parameterized view and through a predefined handler, and all three refuse an unset substitution. Cloud query endpoints not measured. **[OPEN O-23]** stays |
| §12.2, "sealed once" | "Whether that form keeps index pruning is **[OPEN O-23]**" | The same, with what was measured and for which targets |
| §15, the hypothesis row | hypothesis | True for `direct`, `views` and `handlers` on both servers; `endpoints` not measured |

The hypothesis is true on both servers for the targets measured. §15's branch (a variant per combination) is not needed for them. `spec/contracts.ts` and `LAWS.md` are untouched.

A test pins it: `test/engine.test.ts`, "S26 [fixture]: the server folds a presence flag before it reads the key, and refuses an unset substitution", with a control that does not fold. It runs on the embedded engine on every commit and on both servers nightly.

**Proposed for the owner (O-23).**

1. *Close O-23 as "yes" for `handlers`, `views` and `direct`.* No warning and no endpoint variants for an optional parameter on a sorting key on those targets.
2. *Keep it open for `endpoints`* until someone with a ClickHouse Cloud service runs `experiments/E8/run.mjs`'s flagged query through a query endpoint and reads the rows read. Until then `seal` for `endpoints` could emit the flagged form and say in its output that pruning there is unverified; emitting variants instead is the conservative choice. This is the owner's call.
3. *The lowering emits exactly the two forms of §10 and no other spelling.* Seven of eight spellings beside an `and` fold everywhere, and `if({flag} = 1, <criterion>, true)` does not on 26.3 with the analyzer off (980 marks against 4). The flag's type can stay `UInt8`; `Bool` folds too and buys nothing.
4. *The `and` form is the one that depends on folding.* The `or` form narrows by its key side even when the flag is not a constant. If a future server stopped folding parameters, only criteria beside an `and` would lose pruning, and the nightly pin would say so.

**Evidence.** `experiments/E8/`: the README has the method and every table; `results/results.json` has the 218 comparisons, 24 target runs and 35 rejection checks; `run.mjs` regenerates them in about a minute. A table of 8 000 000 rows, `ORDER BY (sym, ts)`, 980 marks. "Folds" means the flagged and the specialised query agree on marks selected and rows read (`system.query_log`), on the `Granules` line of `EXPLAIN indexes = 1`, and on the result, for the parameter set and omitted. The query condition cache was off: with it on, a repeated predicate selects fewer marks whether or not anything folded.

| | 26.3.71.3 | 26.11.2.4 | Embedded 26.11.1.1 |
| :-- | :-- | :-- | :-- |
| `({flag:UInt8} = 0 OR sym = {sym:String})`, set: rows read, marks | 32 768, 4 | 32 768, 4 | 32 768, 4 |
| The specialised `sym = {sym:String}` | 32 768, 4 | 32 768, 4 | 32 768, 4 |
| The same form, omitted, against no criterion | 8 000 000 = 8 000 000 | 1 = 1 | 8 000 000 = 8 000 000 |
| Both spec forms, analyzer default / off / on | fold / fold / fold | fold; the analyzer cannot be turned off (`enable_analyzer` is obsolete) | fold (default only) |
| Through a parameterized view; through a predefined handler | folds; folds | folds; folds | not tried |
| Two flags on two key columns, four combinations; a list parameter | fold | fold | not tried |
| `if({flag} = 1, <criterion>, true)`, analyzer off | **980 marks, not 4** | folds; no such mode | not tried |
| Control: `materialize({flag}) = 0 OR <criterion>`, set | 980 marks, not 4 | 980 marks, not 4 | 980 marks, not 4 |
| Unset substitution: direct, handler, view with some arguments | error 456 | error 456 | error 456 (direct) |
| … a view with no arguments | error 51 | error 51 | not tried |
| … flag 0 and the value sent as an empty string | accepted | accepted | accepted |

**Consequences.**

- An optional parameter can be sealed once on a self-managed server, as §12.2 says, without giving up the index: one route serves every combination.
- The caller's duty in §10 is confirmed: every flag, and a value for every omitted parameter. The server checks substitutions before it folds, so a flag of 0 does not excuse the value. `chdf/sealed` must send the zero value; an endpoint that forgot would fail loudly with 456, not quietly.
- A view called with no arguments fails with error 51, not 456. A client that maps server errors to chdf codes should not expect 456 alone.
- The presence-flag lowering is still `notYet` in `src/sql.ts`. When it is built, the pin already describes what it may rely on.
- What would reopen it: the nightly pin failing on a new release; a Cloud endpoint that behaves differently; a wish to emit any other spelling of the flag.

## Re-measured on 26.8

2026-11-26 · the verdict does not change · decision 0020 moved the baseline to 26.8; index in decision 0021

Everything above this heading is as it was written, on 26.3.71.3 and 26.11.2.4. 26.3 is now below the baseline. `experiments/E8/run.mjs` was run again, unchanged, on 26.8.47.5, 26.11.2.4 and the embedded 26.11.1.1, with `handlers.xml` installed on both servers: 218 comparisons, 24 target runs and 35 rejection checks, in `experiments/E8/results/`; the first run is in `experiments/E8/results/26.3/`.

**What did not change: everything.** 26.8 gives what 26.3 gave in every cell of the summary, the seal targets and the rejections.

| | 26.8.47.5 | 26.11.2.4 (this run) | 26.3.71.3 (as recorded above) |
| :-- | :-- | :-- | :-- |
| `({flag:UInt8} = 0 OR sym = {sym:String})`, set: rows read, marks | 32 768, 4 | 32 768, 4 | 32 768, 4 |
| The specialised `sym = {sym:String}` | 32 768, 4 | 32 768, 4 | 32 768, 4 |
| The same form, omitted, against no criterion | 8 000 000 = 8 000 000 | 1 = 1 | 8 000 000 = 8 000 000 |
| Both spec forms, analyzer default / off / on | fold / fold / fold | fold; the analyzer cannot be turned off | fold / fold / fold |
| Through a parameterized view; through a predefined handler (defaults) | folds; folds | folds; folds | folds; folds |
| Two flags on two key columns, four combinations; a list parameter | fold | fold | fold |
| `if({flag} = 1, <criterion>, true)`, analyzer off | **980 marks, not 4** | folds; no such mode | **980 marks, not 4** |
| Control: `materialize({flag}) = 0 OR <criterion>`, set | 980 marks, not 4 | 980 marks, not 4 | 980 marks, not 4 |
| Unset substitution: direct, handler, view with some arguments | error 456 | error 456 | error 456 |
| … a view with no arguments | error 51 | error 51 | error 51 |
| … flag 0 and the value sent as an empty string | accepted | accepted | accepted |

- **The analyzer on the baseline.** On 26.8 `enable_analyzer` is an ordinary setting, default 1, not obsolete, so "analyzer off" is a mode of the baseline as it was of 26.3. The one spelling that did not fold on 26.3 with the analyzer off does not fold on 26.8 with the analyzer off either. Moving the baseline did not retire that caveat; it would take a baseline on which the setting is obsolete, as it is on 26.11.
- **Views and handlers with the analyzer off.** `run.mjs` runs the seal targets under defaults only. By hand on 26.8.47.5, with `enable_analyzer = 0` and `= 1`: through a view the `and` form read 32 768 rows and 4 marks set and 8 000 000 and 980 omitted, and the `or` form 32 768 and 4 set and 0 and 0 omitted, each equal to its specialised query; through the handler the `and` form read 32 768 and 4 set and 8 000 000 and 980 omitted, and the query log showed the setting had been applied. The `or` form was not installed as a handler. These rows are in the README, not in `results.json`.
- **The pin.** `test/engine.test.ts`, "S26 [fixture]: …", passes over HTTP on 26.8.47.5 under the default profile, as all 19 engine tests do. Its text was changed in the pull request that moved the baseline, not here.

**The decision's table, for 26.8.** §10 pass 3, §12.2 and the §15 row now name 26.8 and 26.11: "on 26.8 with the analyzer on and off and on 26.11 where it cannot be turned off", and "`if(flag = 1, criterion, true)` does not fold on 26.8 with the analyzer off". No other word changed. **[OPEN O-23]** stays where it was.

**Proposed for the owner (O-23), restated for 26.8. Still proposals.**

1. *Close O-23 as "yes" for `handlers`, `views` and `direct`.* The evidence is now on the baseline that applies and on the newest release, with the analyzer on and off on the baseline for all three targets.
2. *Keep it open for `endpoints`.* Unchanged: no ClickHouse Cloud service was available for either run.
3. *The lowering emits exactly the two forms of §10 and no other spelling.* Unchanged, and for the same measured reason on the new baseline: seven of eight spellings beside an `and` fold everywhere, and `if({flag} = 1, <criterion>, true)` reads 980 marks against 4 on 26.8 with the analyzer off.
4. *The `and` form is the one that depends on folding.* Unchanged: on 26.8 the `or` form narrows even with `materialize()` around the flag, and the `and` form does not.

**What would reopen it** is as written: the nightly pin, which now runs on 26.8 and the newest release, failing; a Cloud endpoint that behaves differently; a wish to emit another spelling.
