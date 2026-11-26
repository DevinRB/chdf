# E8: Unset substitutions and presence flags

Issue #19, milestone M0/M1. Decision: `decisions/0018-presence-flags.md`. Spec S26, §10 pass 3, §12.2; open question O-23.

**Hypothesis.** The server rejects an unset substitution on every seal target, and folds a constant presence flag before index analysis.

**Baseline.** The server baseline is ClickHouse 26.8 (decision 0020). This experiment was first run on 26.3.71.3 and 26.11.2.4, and re-run unchanged on 26.8.47.5 and 26.11.2.4 the same day. What follows leads with 26.8. 26.3 is below the baseline: its results are kept for the record in the last column of each table and in `results/26.3/`, and nothing is planned on them.

**Answer.** True on 26.8 and on 26.11, for the three seal targets a self-managed server has. The fourth, ClickHouse Cloud query endpoints, was not available and is not measured. Nothing moved with the baseline: 26.8 gives what 26.3 gave in every cell of every table below, including the one spelling that does not fold.

- *Folding.* The two forms of spec §10, `({_chdf_set_p:UInt8} = 0 OR <criterion>)` beside an `and` and `({_chdf_set_p:UInt8} = 1 AND <criterion>)` beside an `or`, select exactly the marks, read exactly the rows and give exactly the result of the query the compiler would have written with the criterion kept or removed. That holds on 26.8 with the analyzer on and off and on 26.11, where it cannot be turned off; as a direct query, through a parameterized view, and through a `predefined_query_handler`. With the parameter set, 4 of 980 marks and 32 768 of 8 000 000 rows, flagged and specialised alike.
- *Not every spelling folds.* Of eight ways to write the flag beside an `and`, seven fold everywhere. `if({flag} = 1, <criterion>, true)` reads the whole table on 26.8 with `enable_analyzer = 0`: 980 marks against 4. The analyzer can still be turned off on 26.8, so this is a mode of the baseline, not of a server that is gone.
- *The measurement can see a form that does not fold.* A flag wrapped in `materialize()` gives the same result and reads all 980 marks on every engine.
- *Rejection.* A substitution with no value is refused on all three targets on both servers, also when its flag says it is omitted and its criterion would fold away: error 456, `UNKNOWN_QUERY_PARAMETER`, "Substitution `sym` is not set". A parameterized view called with no arguments at all is refused with a different error, 51. So an omitted parameter needs a value, as §10 says; the empty string was accepted as that value.

## What was run

| File | Does |
| :-- | :-- |
| `run.mjs` | Loads the table, runs every form against its specialised form on each engine, each seal target, and each rejection; writes `results/results.json` |
| `report.mjs` | Prints `results/tables.md` from it |
| `handlers.xml` | The `handlers` seal target: three predefined queries, to install on each server |
| `../lib/ch.mjs` | The HTTP helper shared with E5 |

```
docker cp experiments/E8/handlers.xml exp-ch268:/etc/clickhouse-server/config.d/exp_e8.xml && docker restart exp-ch268
docker cp experiments/E8/handlers.xml exp-chnew:/etc/clickhouse-server/config.d/exp_e8.xml && docker restart exp-chnew
node experiments/E8/run.mjs                                  # about a minute
node experiments/E8/report.mjs > experiments/E8/results/tables.md
```

| Results | Run on |
| :-- | :-- |
| `results/results.json`, `results/tables.md` | 26.8.47.5 (the baseline), 26.11.2.4, embedded 26.11.1.1 |
| `results/26.3/results.json`, `results/26.3/tables.md` | 26.3.71.3, 26.11.2.4, embedded 26.11.1.1: the first run, kept as it was |

The script calls the first server `baseline` whatever its version; the version is in each file's `servers` block.

## Method

**Engines.** ClickHouse 26.8.47.5 and 26.11.2.4 as in `experiments/E5/README.md`, over HTTP; the embedded engine (chdb 26.11.1.1) for the index half under default settings. Intel Xeon @ 2.10 GHz, 4 cores, 16 GiB, Linux 6.18, Node 22.23.5. Nothing here is a time.

**Table.** 8 000 000 rows, `MergeTree ORDER BY (sym, ts)`, 4 parts, 980 marks to select from; 1 000 symbols of 8 000 rows each.

**Query.** `SELECT sum(qty) AS s, count() AS c FROM t WHERE <form>`, with `sym = {sym:String}` as the criterion, the value `S0042` when set and the empty string when omitted.

**What "folds" means here.** For each form and each value of the flag, the flagged query and the specialised query (the one pass 1 of the compiler writes when it knows the binding) are compared on four things, and all four must be equal:

1. `ProfileEvents['SelectedMarks']` of `system.query_log` for a `query_id` set on the request;
2. `read_rows` of the same row;
3. the `Granules:` line under `PrimaryKey` in `EXPLAIN indexes = 1`;
4. the result.

The embedded engine has no query log: there it is 2 from `statistics.rows_read`, 3 and 4.

**Settings.** Defaults, `enable_analyzer = 0` and `enable_analyzer = 1`. The setting exists on both servers. On 26.8, as on 26.3, it is an ordinary setting that defaults to 1 and does what it says (`is_obsolete = 0` in `system.settings`). 26.11 marks it obsolete (`is_obsolete = 1`: "the analyzer cannot be disabled anymore"); the two 26.11 columns for it are kept as run and repeat the default. `use_query_condition_cache = 0` on every query: with it on, the second run of a predicate selects fewer marks than the first whether or not anything folded, which made the control look as if it folded in a first version of this experiment.

**Seal targets** (spec §12.2). `direct`: the query over HTTP with `param_*`. `views`: `CREATE VIEW q AS <query>` and `SELECT * FROM q(_chdf_set_sym = 1, sym = 'S0042')`. `handlers`: a `predefined_query_handler` at `/q/flagged`, called with `param_*` in the URL; its rows read come from the query log, since a shape-locked route cannot be explained. `endpoints` (ClickHouse Cloud): not available.

## Results

Every row is in `results/results.json`; every table in `results/tables.md`.

### Which forms fold

"Folds" is all four equal for both values of the flag. Otherwise the cell gives the marks selected against the specialised form's. The last column is 26.3 under defaults, with the analyzer off, and with it on.

| Form | 26.8 | 26.8, analyzer off | 26.8, analyzer on | 26.11 | 26.11, `enable_analyzer = 0` (no effect) | 26.11, `enable_analyzer = 1` | Embedded | 26.3 (below the baseline): default / off / on |
| :-- | :-- | :-- | :-- | :-- | :-- | :-- | :-- | :-- |
| `({flag:UInt8} = 0 OR sym = {sym:String})` (spec §10, beside `and`) | folds | folds | folds | folds | folds | folds | folds | folds / folds / folds |
| `(0 = {flag:UInt8} OR sym = {sym:String})` | folds | folds | folds | folds | folds | folds | folds | folds / folds / folds |
| `(sym = {sym:String} OR {flag:UInt8} = 0)` | folds | folds | folds | folds | folds | folds | folds | folds / folds / folds |
| `(NOT {flag:UInt8} OR sym = {sym:String})` | folds | folds | folds | folds | folds | folds | folds | folds / folds / folds |
| `({flag:Bool} = false OR sym = {sym:String})` | folds | folds | folds | folds | folds | folds | folds | folds / folds / folds |
| `(NOT {flag:Bool} OR sym = {sym:String})` | folds | folds | folds | folds | folds | folds | folds | folds / folds / folds |
| `if({flag:UInt8}, sym = {sym:String}, 1)` | folds | folds | folds | folds | folds | folds | folds | folds / folds / folds |
| `if({flag:UInt8} = 1, sym = {sym:String}, true)` | folds | **no: 980 vs 4** | folds | folds | folds | folds | folds | folds / **no: 980 vs 4** / folds |
| `({flag:UInt8} = 0 OR sym = {sym:String}) AND qty >= 0` | folds | folds | folds | folds | folds | folds | folds | folds / folds / folds |
| **control:** `(materialize({flag:UInt8}) = 0 OR sym = {sym:String})` | **no: 980 vs 4** | **no: 980 vs 4** | **no: 980 vs 4** | **no: 980 vs 4** | **no: 980 vs 4** | **no: 980 vs 4** | **no: 980 vs 4** | **no: 980 vs 4**, all three |
| `({flag:UInt8} = 1 AND sym = {sym:String})` (spec §10, beside `or`) | folds | folds | folds | folds | folds | folds | folds | folds / folds / folds |
| `sym = 'S0007' OR ({flag:UInt8} = 1 AND sym = {sym:String})` | folds | folds | folds | folds | folds | folds | folds | folds / folds / folds |
| `(materialize({flag:UInt8}) = 1 AND sym = {sym:String})` | folds | folds | folds | folds | folds | folds | folds | folds / folds / folds |
| two flags: `({f1} = 0 OR sym = {sym}) AND ({f2} = 0 OR ts >= {from})`, all four combinations | folds | folds | folds | folds | folds | folds | — | folds / folds / folds |
| a list: `({flag} = 0 OR sym IN {syms:Array(String)})`, omitted as `[]` | folds | folds | folds | folds | folds | folds | — | folds / folds / folds |

`{flag}` is `{_chdf_set_sym:UInt8}` and so on, shortened for the table.

- The `PrimaryKey` condition `EXPLAIN` prints for the flagged form with the parameter set is `(sym in ['S0042', 'S0042'])`, the specialised form's own, with no trace of the flag. Omitted, it is `true`.
- The `and` control loses the key when the parameter is set: an `OR` with a side the server cannot evaluate cannot narrow anything. On 26.11 it also differs when omitted (980 marks against 0), for the reason under "Seal targets" below.
- The `or` form folds even with `materialize()`: an `AND` narrows by the side that is on the key whatever the other side is. So only the `and` form depends on constant folding.
- With two flags, each folds on its own: `sym` set and `from` omitted gives `(sym in ['S0042', 'S0042'])`, 4 of 980.

### The rows behind the first line

| Engine | Parameter | Flagged: rows read, marks | Specialised: rows read, marks | `PrimaryKey`, flagged |
| :-- | :-- | --: | --: | :-- |
| 26.8 | set | 32 768, 4 | 32 768, 4 | `(sym in ['S0042', 'S0042'])` 4/980 |
| 26.8 | omitted | 8 000 000, 980 | 8 000 000, 980 | `true` 980/980 |
| 26.11 | set | 32 768, 4 | 32 768, 4 | `(sym in ['S0042', 'S0042'])` 4/980 |
| 26.11 | omitted | 1, 0 | 1, 0 | none |
| Embedded | set | 32 768, 4 | 32 768, 4 | `(sym in ['S0042', 'S0042'])` 4/980 |
| Embedded | omitted | 8 000 000, 980 | 8 000 000, 980 | `true` 980/980 |
| 26.3 (below the baseline) | set | 32 768, 4 | 32 768, 4 | `(sym in ['S0042', 'S0042'])` 4/980 |
| 26.3 (below the baseline) | omitted | 8 000 000, 980 | 8 000 000, 980 | `true` 980/980 |

### Seal targets

The form of spec §10, rows read and marks selected.

| Server | Target | Flagged, set | Specialised, set | Flagged, omitted | Specialised, omitted |
| :-- | :-- | --: | --: | --: | --: |
| 26.8 | direct | 32 768, 4 | 32 768, 4 | 8 000 000, 980 | 8 000 000, 980 |
| 26.8 | views | 32 768, 4 | 32 768, 4 | 8 000 000, 980 | 8 000 000, 980 |
| 26.8 | handlers | 32 768, 4 | 32 768, 4 | 8 000 000, 980 | 8 000 000, 980 |
| 26.11 | direct | 32 768, 4 | 32 768, 4 | 1, 0 | 1, 0 |
| 26.11 | views | 32 768, 4 | 32 768, 4 | 1, 0 | 1, 0 |
| 26.11 | handlers | 32 768, 4 | 32 768, 4 | 1, 0 | 1, 0 |
| 26.3 (below the baseline) | direct, views, handlers | 32 768, 4 | 32 768, 4 | 8 000 000, 980 | 8 000 000, 980 |

26.11 answers `SELECT sum(qty), count() FROM t` with no criterion by reading one row and no marks; why was not investigated. 26.8 does not: it reads the table, as 26.3 did. The flagged form with the parameter omitted gets the same treatment as the query with no criterion on each server, which is itself evidence that the predicate is gone before the plan is made.

**Views and handlers with the analyzer off, on 26.8.** `run.mjs` runs the seal targets under default settings only. Because the analyzer can be turned off on the baseline, the same requests were made by hand after the run on 26.8.47.5, with `enable_analyzer = 0` and `= 1` (in the URL for the handler; the query log confirmed the setting was applied), and `use_query_condition_cache = 0`:

| 26.8, analyzer off and on alike | Rows read, marks | The specialised query |
| :-- | --: | --: |
| view, `and` form, set | 32 768, 4 | 32 768, 4 |
| view, `and` form, omitted | 8 000 000, 980 | 8 000 000, 980 |
| view, `or` form, set | 32 768, 4 | 32 768, 4 |
| view, `or` form, omitted | 0, 0 | 0, 0 (`WHERE 0`) |
| handler, `and` form, set | 32 768, 4 | 32 768, 4 |
| handler, `and` form, omitted | 8 000 000, 980 | 8 000 000, 980 |

So both forms of §10 fold on 26.8 with the analyzer off and on, for a direct query (the table above), through a view (both forms) and through a handler (the `and` form, the one `handlers.xml` installs). The `or` form was not installed as a handler. These hand rows are not in `results/results.json`.

### An unset substitution

Identical on 26.8 and 26.11, and identical to 26.3.

| Target | Request | Outcome |
| :-- | :-- | :-- |
| direct | `SELECT {x:UInt8}`, nothing sent | error 456 |
| direct | specialised form, value not sent | error 456 |
| direct | flagged form, flag 0, value not sent | error 456 |
| direct | flagged form, flag not sent, value sent | error 456 |
| direct | flagged form, nothing sent | error 456 |
| direct | the same under `EXPLAIN`, flag 0, value not sent | error 456 |
| direct | flagged form, flag 0, value sent as the empty string (control) | accepted |
| views | flagged view, flag 0, value not given | error 456 |
| views | flagged view, flag not given, value given | error 456 |
| views | flagged view, no arguments | error 51 |
| views | specialised view, no arguments | error 51 |
| views | flagged view, flag 0, value given as the empty string (control) | accepted |
| handlers | flagged handler, flag 0, value not sent | error 456 |
| handlers | flagged handler, flag not sent, value sent | error 456 |
| handlers | flagged handler, nothing sent | error 456 |
| handlers | specialised handler, nothing sent | error 456 |
| handlers | flagged handler, flag 0, value sent as the empty string (control) | accepted |

- 456: "Substitution `sym` is not set. (UNKNOWN_QUERY_PARAMETER)", naming the first one missing. The embedded engine answers the first line the same way.
- 51: "Empty list of columns in projection. In scope SELECT * FROM exp_e8.q_flagged. (EMPTY_LIST_OF_COLUMNS_QUERIED)". A parameterized view named without a call is refused before its substitutions are looked at.
- The server does not fold first and check second: a flag of 0 does not excuse the value.

## What is pinned

`test/engine.test.ts`, "S26 [fixture]: the server folds a presence flag before it reads the key, and refuses an unset substitution": a 64-granule table, both spec forms, `enable_analyzer` 0 and 1, the `materialize()` control reading 64 of 64, and both rejections. It passes on the embedded engine and, run by hand over HTTP, on 26.8.47.5 (and on 26.3.71.3 and 26.11.2.4 when first written). The nightly matrix runs it on 26.8 and the newest release.

## What is not established

- **ClickHouse Cloud query endpoints.** Not available. Whether an endpoint substitutes parameters as the HTTP interface does, and rejects an unset one, is not known from this experiment.
- **Other criteria.** Equality, a range on the second key column and an `IN` list were tried. A criterion the key cannot serve at all gains nothing from folding and loses nothing.
- **Skipping indices, projections, partition pruning.** Only the primary key. They are analysed from the same folded predicate, which is an inference.
- **Other spellings.** Thirteen were tried. One did not fold on one configuration, so a spelling not in the table is unmeasured, not safe.
- **Other versions.** 26.8 and 26.11, and 26.3 below them. The pin runs nightly on the first two.
