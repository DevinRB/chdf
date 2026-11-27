# E12: The open rulings, measured on ClickHouse's hosted example data

Issue #127. Evidence for the decision issues #70, #110, #114, #120 and #125, with notes for #15, #21, #109 and #123. No decision record: the rulings are the owner's, and each ruling's record is written when it is made. The recommended rulings are comments on those issues.

**Corrected on 2026-11-27** (issue #133), after an independent audit of every claim here against the kept results. What it found, what was asked again and what was measured since are in "Corrections" at the end, and the text below is the corrected one.

**Hypothesis.** What the embedded engine says about each result the spec leaves open is what a real server says, on the newest release and on ClickHouse Cloud; the lowerings proposed for them work there; and chdf's own pull reads a real catalog.

**Answer.** Mostly true for the first, true for the second, and false for the third as the pull stands.

- *The servers agree with each other, with four exceptions.* Of 80 statements, 77 were asked of the embedded engine (26.11.1.1), `play.clickhouse.com` (26.12.1.396) and `sql-clickhouse.clickhouse.com` (ClickHouse Cloud, 26.11.1.1102), and three, which change a setting, of the two that allow it. 73 give the same answer on all three, the three asked of two agree, and four differ. Three of the four that differ are one fact: **the bits of NaN depend on the machine and the function**, so a float key that a reader sees as one NaN is one group on the embedded engine and two on both hosted servers. The fourth is the type of a month bucket, a `Date` on the Cloud service and a `DateTime` on the other two. The setting behind it changed its default in 26.11; play lists it at the new default, the Cloud service's build does not list it at all, and under `compatibility = '26.8'` the embedded engine answers `Date` as well, so **the 26.8 baseline and the newest release disagree** on it.
- *`mean` is wrong on real data today.* Over 13 754 692 trades of the Cloud service's `stockhouse.trades`, the mean of the millisecond timestamp comes back as 436 989 782 620.66, a day in 1983, for trades made from September 2025 to November 2026. That is chdf's own answer: a chain on the pulled catalog's table, `filter(…).agg((r) => ({ mean_t: r.t.mean() }))`, compiled by chdf and run on the service. The 64-bit sum wraps. Over a 128-bit sum it is 1 778 113 529 608.9316 in every run, and the exact mean is 1 778 113 529 608.93. Through `Float64` it gave two different answers in four runs over the same rows.
- *The guard on the flags alone folds on ClickHouse Cloud.* On 11 581 517 103 rows, on both services, each of its eight combinations selects exactly the granules of the query a compiler would have written knowing which parameters were given. The conditional spelling decision 0018 set aside gives the key nothing there, and does give it its condition on another table of the same server: a spelling that folds on one table need not fold on the next. On the hosted services each guard was the whole `WHERE`; on the embedded engine each was measured where it belongs, an `or` beside an `and` and an `and` beside an `or`, as a direct query and through a parameterized view, and gives the rows and the granules of the specialised query in all eight cells. The rule in general was then run on twelve trees of `and`, `or` and `not`, 86 sets of parameters: the rows and the granules of what S26 leaves, in every one.
- *The pull does not survive either catalog.* `system.dictionaries` is refused to both public identities, so the pull stops at its third statement; and one parameterized view, which has no column, makes `catalog()` refuse all 324 tables of the Cloud snapshot. Play's snapshot loads in 26 ms, and the Cloud one in 21 with that table left out; the Cloud one fits at least 77 times under the size limit.
- *Two Enum columns in three are not numbered 1..n*, which `loadPlan` refuses: 15 of 24 on play and 50 of 73 on the Cloud service.
- *An instant sent as a number has holes; sent as text it had none where it was tried.* On three servers a `DateTime` parameter refuses 0 and 9 999, the range #109 records; a `DateTime64` refuses 1 000.000 and 9 999.000, which #109 does not record, and reads −0.500 as half a second after the epoch; and the text form reads each of those. On the embedded engine, every whole second from 0 to 10 010: a `DateTime` refuses 0 to 9 999 and a `DateTime64(3)` refuses 1 000 to 9 999, every one. As text in a `DateTime64(3)` slot, 7 000 instants and sixteen edges from the year 1 to the year 9999 are read as sent, and four session zones and three date orders do not move a text, **in a slot typed in UTC**: the same text in a slot of the column's own type is read in another zone. A `DateTime` text outside the type's range is clamped without an error, so chdf has to go on refusing one before it is sent.
- *ClickHouse Cloud runs under `compatibility`.* The service holds 282 of the 767 defaults that changed since 25.5 at another value than the embedded engine's. chdf's settings matrix has no such cell. What is pinned today holds under it: the 72 engine tests pass under `compatibility = '25.5'` and `'24.8'` when run by hand, and 600 floats sent as text arrive bit for bit with `precise_float_parsing = 0`.

Each of these is a row of `results/tables.md`, and what follows says where.

## What was run

| File | Does |
| :-- | :-- |
| `hosted.mjs` | The two services, one way to ask them, and a way to send many probes in one statement |
| `probes.mjs` | The 80 statements, as data: each a constant or a `values()` table, tagged with the issue and row it is evidence for |
| `run.mjs` | Asks the services: `servers`, `semantics` (the probes), `settings`, `data`, `floats`, `flags`, and `named`, one statement to each that asks by name for what the first write-up said from memory |
| `chdf.ts` | The parts that need chdf's own code: the probes on the embedded engine; the pull against both catalogs into `snapshotOf()` and `catalog()`, with one chain built on the Cloud catalog, compiled and run; and the comparison of the Cloud service's settings with the embedded defaults |
| `local.ts` | Asks no service: on the embedded engine alone, the wire forms of an instant over many points and session settings, a parameter typed in UTC beside columns of other zones, the floored quotient and remainder on every pair of an 8-bit type and at the ends of every integer type, the guard on the flags in its position and through a view and the rule on twelve trees, and some smaller facts. `results/local.json` |
| `report.mjs` | Writes `results/tables.md` from `results/*.json` |
| `../lib/ch.mjs` | The HTTP helper shared with E5 to E9 |

```
NODE_USE_ENV_PROXY=1 node experiments/E12/run.mjs          # servers, semantics, settings, data, floats
NODE_USE_ENV_PROXY=1 node experiments/E12/chdf.ts          # embedded, catalog, compatibility
NODE_USE_ENV_PROXY=1 node experiments/E12/run.mjs flags    # see the quotas below
NODE_USE_ENV_PROXY=1 node experiments/E12/run.mjs named    # one statement to each service
node --no-warnings experiments/E12/local.ts                # the embedded engine alone, about ten seconds
node experiments/E12/report.mjs
```

`NODE_USE_ENV_PROXY=1` is for a machine behind a proxy. `E12_ONLY=play` asks one service, to try a change without spending the other's quota.

**The quotas decide how this is run.** Both services count statements by the hour and by the address they come from (`SELECT * FROM system.quota_usage`): play allows 3 000, the Cloud service **60**. So the Cloud service is asked as little as will answer the question. Probes that are expected to answer travel twenty to a statement, as a `UNION ALL` of subqueries whose rows are written as `name=value` pairs; a probe that is expected to be refused, or that changes a setting, travels alone. Where play is asked 42 settings one by one, the Cloud service is asked four and the rest are read from `system.settings`. An `EXPLAIN` cannot stand in a subquery for these identities, so each form of `flags` is a statement of its own. Each section prints what it sent:

| Section | play | Cloud service |
| :-- | --: | --: |
| `servers` | 1 | 1 |
| `semantics` | 13 | 16 |
| `settings` | 48 | 10 |
| `data` | 21 | 11 |
| `floats` | 2 | 2 |
| `catalog`, `compatibility` (`chdf.ts`) | 5 | 7 |
| `flags` | 23 | 20 |
| `named` | 1 | 1 |

Without `named` that is 67 to the Cloud service, so the kept results are from two hours: `servers`, `semantics`, `settings` and `floats` in one, `data`, `flags`, `catalog` and `compatibility` in the next. `named` was asked two hours later, three times as it grew, and the last answer is the one kept. Each result file names its minute.

## Method

**Servers.** Three, and none of them the baseline.

| | Version | What it is |
| :-- | :-- | :-- |
| `play.clickhouse.com`, user `explorer` | 26.12.1.396 | A self-managed-style server (`Replicated*` engines) on the newest release, `readonly = 1`: it changes no setting |
| `sql-clickhouse.clickhouse.com`, user `demo` | 26.11.1.1102 | ClickHouse Cloud (`cloud_mode`, 252 `Shared*` tables), `readonly = 0` under constraints, `compatibility = '25.5'` |
| the embedded engine (chdb) | 26.11.1.1 | The one every commit is tested on |

The baseline is 26.8 (decision 0020), and nothing here ran on it: there is no container runtime on the machine this was run from. So a lowering this run proposes is measured on 26.11 and 26.12 and owes its fixture on the engine and its night on the 26.8 cell before it is relied on.

**What is read.** Nothing is created on either service. The probes read no table of data: two of them read `system.functions` and `system.collations`. `flags` is `EXPLAIN indexes = 1`, which reads no data. `catalog` reads `system.tables`, `system.columns` and `system.dictionaries`. Three statements read rows: the mean over 13.7 million rows of one column of `stockhouse.trades`, four times and once more as chdf compiles it, and the two formulas of `pctChange` over one hour of two symbols. The cost of each form of the mean is measured on 100 million generated integers, where nothing is read from disk, by the server's own clock (`elapsed_ns` of the summary header).

**The tables.** The currency-pair table is the same data on both services (`blogs.forex` on play, `forex.forex_v2` on the Cloud service): 11 581 517 103 rows ordered by `(base, quote, datetime)`, with `base` and `quote` `LowCardinality(String)` (`results/named.json`), and nobody writes to it, so two statements see the same parts. `stockhouse.trades` is live: it is read with the market closed, and each of the four runs of the mean returns the row count and the exact sum beside the means, so a run that saw other rows would show.

**Agreement.** `report.mjs` compares the three servers' answers to each probe as text, and counts the probes whose answers differ. It also checks every form of `flags` against the specialised query it names, and every probe against whether it was expected to be refused.

## Results

The tables are in `results/tables.md`. What they say, by the issue each is for.

### For #110: twelve results the spec does not define

| Row | What the three servers do | The same on all three |
| :-- | :-- | :-- |
| `nan-compare` | `a = a` is 0, `a != a` is 1, the four orders and `between` are 0. `a IN (nan)` is 1, written and bound. `has([nan], a)` is 0 | yes |
| `nan-order` | `-inf 0 1 inf nan NULL` ascending and `inf 1 0 -inf nan NULL` descending with nulls last; `NULL nan …` with nulls first. `min`, `max` and the median pass over NaN (1, 3, 2 over `nan, 1, 3` in any position) and are NaN over NaN alone. `sum` and `mean` are NaN. On the embedded engine alone: variance, standard deviation, covariance, correlation and a weighted mean are NaN as well, and the counts count it | yes |
| `float-identity` | A float key is kept by its bits. NaN as written is `7FF8…`. `0/0` is `7FF8…` on play and `FFF8…` on the other two; `log(-1)` is `7FF8…` on the embedded engine and `FFF8…` on the other two. NaN as written, NaN as `log(-1)`, 0, −0 and 1 are 5 groups on the hosted servers and 4 on the embedded engine. Under the key `if(isNaN(x), nan, x + 0)` they are 3 on all three, with the type and `Nullable` kept | **no** |
| `signed-zero` | `min` and `max` return the zero they met first. `sum` and `mean` of zeros are 0. `round(-0.4)`, `ceil(-0.4)`, `-1. * 0` and `negate(0.)` are −0 | yes |
| `zero-in` | `a = -0.` is 1 for a 0; `a IN (-0.)` is 0, written and bound; `has([-0.], a)` is 1; `IN (0, -0.)` matches both zeros. A chain of three equalities, `a = -0. OR a = 1 OR a = 2`, is 0, and is 1 with the server's rewrite of such chains turned off | yes; the rewrite turned off was asked of two |
| `enum-order` | An Enum declared `'b' = 1, 'a' = 2, 'c' = -1` sorts `c b a`, with min `c` and max `a`; the server writes the type with its labels in that order | yes |
| `opaque-order` | A UUID sorts by its second eight bytes, then its first eight, and `<` agrees. IPv4 and IPv6 sort by their number | yes |
| `decimal-vs-float` | `Decimal(9, 2)` 0.10 equals the float 0.1; the same 0.1 at scale 30 is less than it. 2^53 + 1 as a `Decimal(38, 0)` equals the float 2^53; as an `Int64` it is greater. With the decimal converted first, `toFloat64(d) = f`, that last pair is equal as well. On the embedded engine alone, at eight scales: the converted comparison of 0.1 is 0 at scale 30, where the server's own is 0 too, so converting first does not make one rule of it | yes |
| `date-vs-time` | The date 2026-01-01 equals midnight UTC, midnight in New York and midnight in Tokyo: the server reads the date in the zone of the time beside it. Beside a `DateTime` with no zone it is the session's zone | yes; the session's zone was asked of two |
| `in-null-empty` | `x IN []`, bound, is NULL for a NULL `x` and 0 for 1; `NOT` of it is NULL and 1. Behind `notEmpty(list) AND` it is 0 for every value with the list empty, and the plain answer with `[1]` | yes |
| `mean-overflow` | The mean of two `Int64` maxima is −1 as lowered, and 9223372036854776000 through `Float64` and over a 128-bit sum. Over three times 2^53 + 1 and 1, the exact mean is 6755399441055745: the 128-bit sum gives it, `Float64` gives …744. Two `Int128` maxima need a 256-bit sum; two `UInt256` maxima have nothing wider | yes |
| `decimal-overflow` | Two `Decimal(38, 10)` maxima added with `+` are error 407. Summed, they are −14028236692093846346337460743.1768211458, with no error. Summed in 76 digits they are exact, and bringing that back to 38 digits is error 407. A sum has 38 digits for an input of up to 38, and 76 above | yes |

On the data, for `mean-overflow`: the first paragraph of the answer, and the cost. On 100 million generated integers the mean as lowered takes 46 ms on play and 66 on the Cloud service; through `Float64` 69 and 108; over a 128-bit sum 164 and 204 (the fastest of seven runs and of two). That is about one nanosecond a row.

### For #125: pass 1

- **Row 1, and O-23.** `flags`: every form that names what it must equal selects exactly those granules, on both services. On play: 318 013 of 1 413 760 for `base = a` and for both forms set; 525 841 for the guard before an `or` with both flags set, as `base = a OR base = b`; 30 120 for the guard before an `and`, as `base = a AND quote = b`; everything, or nothing read, with both flags at 0. On the Cloud service the same with 318 014, 525 842 and 30 122 of 1 413 761. An unset substitution is refused with error 456 while its flag is 0, on both. `if(flag = 1, criterion, true)` selects every granule on both; on play's `default.dns`, whose key is a plain `String`, it selects 2 of 267 491, as the specialised query does. The two tables differ in more than the key's type, so that is where the spelling folds and not why. `local.ts` measures both guards in their positions on the embedded engine, as a direct query and through a parameterized view: the specialised query's rows and granules in all eight cells. It then writes twelve trees by the rule in general (three operands, a criterion behind two flags, a guarded operator inside another, two side by side, a `not` over each) and compares every set of their parameters, 86 in all, with the predicate S26 leaves: no row and no granule differs, direct or through a view. In two sets the specialised query contradicts itself and is folded to a constant, where the flagged form selects 0 granules: both read nothing.
- **Row 3.** `{p:DateTime('UTC')}` refuses `0` and `9999` (error 41) and reads `10000`. `{p:DateTime64(3, 'UTC')}` reads `0.000` and `999.000`, refuses `1000.000` and `9999.000`, reads `10000.000`, and reads `-0.500` as 500. As text: the epoch is 0, 02:46:39 is 9 999, 00:16:40.000 is 1 000 000 ms, 1969-12-31 23:59:59.500 is −500 ms, 1900 is −2 208 988 800 000 ms; one nanosecond and the last instant of each type are read; and under `session_timezone = 'Asia/Tokyo'` with `date_time_input_format = 'best_effort_us'` the answers do not move (Cloud service and embedded). The ISO form with `Z` is error 457. `local.ts` widens each of these on the embedded engine: the whole seconds a number is refused at (0 to 9 999, and 1 000 to 9 999), 7 000 instants and sixteen edges as text in a `DateTime64(3)` slot, 120 cells of session zone and date order, what a `DateTime` slot does with a text outside its range (it clamps: 1900 reads as 0, 2300 as the last second), and the slot's type: text in a slot typed in UTC selects the right rows and the granules a number selects today beside a column of any zone or none, and text in a slot of the column's own type selects other rows.
- **Row 5.** A comparison on a `LowCardinality(String)` column is a `LowCardinality(UInt8)`, and `lowerUTF8` of one is a `LowCardinality(String)`; a membership test on a `Nullable(Int32)` is a `Nullable(UInt8)`.

### For #120: the offline catalog

`catalog` in the tables. Beyond the answer above:

- The statements that answer take 37 to 81 ms each. The snapshots are 354 kB and 1.06 MB of JSON.
- The limit of 1 000 000 entries holds at least 228 copies of play's catalog (332 000 columns) and at least 77 of the Cloud one (315 000 columns): the copies were counted in steps of a tenth.
- The same identity that is refused `system.dictionaries` sees all 19 dictionaries of the Cloud service in `system.tables`, each with a `CREATE DICTIONARY … PRIMARY KEY …` it can read, and their 55 columns in `system.columns`. Which of the two gives a key's declared type was measured on the embedded engine: for a flat dictionary declared with a `UInt8` key, `system.columns` and `system.dictionaries` both say `UInt64`, and only the definition says `UInt8`.
- Opaque columns: 3 of 1 458 on play, 103 of 4 093 on the Cloud service (49 `AggregateFunction`, 24 `SimpleAggregateFunction`, 12 `Dynamic`, 14 `JSON`, 4 geometric).
- Constraints: none on play, 8 on the Cloud service, all `CHECK length(embedding) = 32`, none recognised.
- 43 sorting-key entries on the Cloud service are expressions, such as `toDate(created_at)`, and `t - (t % 60000)` on `stockhouse.trades`; the pull keeps each as text.
- No database on either service has a dot in its name, and no table on play. On the Cloud service one table has: the `.inner_id.<uuid>` storage of a materialized view, which a pull leaves out. 111 columns there have one: 102 are arrays, the form the subcolumns of a `Nested` take, and 9 are plain `String` or `LowCardinality` columns.
- 183 of play's columns and 686 of the Cloud service's are `LowCardinality`; 263 of 527 and 969 of 1 363 integer columns are unsigned; 147 and 196 columns are floats.

### For #114: members that wait for a meaning

- **`pctChange`.** One hour of trades, each against the one before it. Where the price moved, the two formulas give different floats in 2 195 of 2 198 pairs for NVDA and 20 651 of 20 672 for SPY; the largest relative difference is 3.2e-12 and 7.6e-10. Every pair is within a factor of two, where `p − prev` is exact.
- **`mod`.** The type of `a % b` is fixed by the divisor's width and the dividend's sign, whatever the dividend's width: unsigned at the divisor's width for an unsigned dividend, and for a signed one signed and one size up from a divisor of 8 to 32 bits (`Int8 % Int8` and `Int64 % Int8` are `Int16`). All 144 cells are in the tables, the same on all three servers. `-7 % 3` is −1 and `intDiv(-7, 3)` is −2; `moduloOrNull(moduloOrNull(a, b) + b, b)` gives the floored remainder on the five small pairs it was asked. `moduloOrNull` gives NULL for a zero divisor, and `intDivOrNull` for one and for the smallest `Int64` by −1. `local.ts` then asked every pair of `Int8` and of `UInt8` and the ends of every integer type from 8 to 256 bits: that form wraps from 64 bits up (18 of 169 pairs wrong for `Int64`, `Int128` and `Int256`), and the server's truncating pair moved by one where the remainder and the divisor differ in sign, converted back to the dividend's type, is right on every pair asked, with NULL for a zero divisor and for the smallest value by −1, in the remainder as in the quotient. For a float the server's pair truncates as well, and its quotient is an integer: `intDivOrNull(-7.5, 2)` is −3 as an `Int64` and `-7.5 % 2` is −1.5, where the floored pair is −4 and 0.5. For a decimal `intDivOrNull` is error 43.
- **The built-ins.** Every candidate server function exists on all three. `'Zés ÑO'` has 6 characters and 8 bytes; `lowerUTF8` and `upperUTF8` change `É` and `Ñ`; `LIKE 'Z_s%'` matches; a slice from position 0 is error 135. 20:10 UTC is minute 40 in Kolkata. `arrayElementOrNull` of `[10, 20, 30]` is 10 at 1, NULL at 9 and at 0, and 30 at −1. A lambda inside a lambda works with each named by its depth, and on the embedded engine a lambda of two variables around one of one, each named by its level. A map's value at an absent key is the type's default, not NULL.
- **`dt.floor`.** A month bucket is a `DateTime('UTC')` on play and the embedded engine and a `Date` on the Cloud service. On the embedded engine it is a `Date` under `compatibility = '25.5'` and under `'26.8'`: the setting `to_start_of_interval_preserves_argument_type` went from 0 to 1 in 26.11. Play lists the setting at 1, and the Cloud service's build does not list it (`results/named.json`).
- **`plus` on a `Date`.** A day gives a `Date`; an hour gives a `DateTime` with no zone. On the embedded engine a month gives a `Date` as well, with the day kept or the month's last: 2026-01-31 plus a month is 2026-02-28.
- **`collate`.** The server lists 145 collations, each a plain word of at most 11 characters. `COLLATE 'en'` sorts `a b B é z Z` where bytes sort `B Z a b z é`.

### For #15 and #21: what an identity may change, and tokens

`settings` in the tables.

- Under `readonly = 1` (play) a setting asked for a value other than its own is refused with error 164: 41 of the 42 that were tried, the HTTP compression switch and every overflow mode among them. The 42nd is `enable_analyzer`, which is obsolete and is accepted and ignored. `wait_end_of_query=1` is a URL parameter and is accepted.
- `system.settings` marks 1 893 of 1 974 settings as changeable for the Cloud identity. Four were tried: three are accepted, and `use_query_cache` is refused (error 731) and accepted with the overflow modes at `throw`: the service's `read_overflow_mode` is `break`, with `max_rows_to_read` at one billion, so a query that would read more returns part of an answer and no error unless the client sets `throw`.
- `enable_analyzer` is obsolete on both hosted servers (since 26.9, by its own description): asked for 0, the server accepts and ignores it. Decision 0020 already says so of 26.11.
- Both services send `access-control-allow-origin: *` and expose `X-ClickHouse-Summary`, `X-ClickHouse-Exception-Code` and `X-ClickHouse-Exception-Tag` to a page of any origin. A failed query under `wait_end_of_query=1` is HTTP 500 with the code and the tag.
- `Authorization: Bearer`: the Cloud service tries to read the token as a JWT (error 36 for one that is none); the self-managed build refuses the scheme (error 516).
- Neither identity may ask `clusterAllReplicas` (error 497). The requests of this run that asked `hostName()` were answered by one host on each service, so that is no probe for replicas either.

### What `compatibility` holds back

`compatibility` in the tables, and the whole list in `results/compatibility.json`. The ones chdf will meet: `output_format_arrow_date_as_uint16` (1 on the service: a `Date` arrives in Arrow as a `UInt16`), `enable_nullable_tuple_type` (0), `http_write_exception_in_output_format` (1), `cast_string_to_date_time_mode` (`basic`), `precise_float_parsing` (0), `array_count_legacy_uint32_result` (1).

The engine tests under `compatibility` were run by hand and are not reproduced by a script here, because a profile's value cannot be quoted yet (issue #129):

```
# with settingValue in dogfood/engine.ts changed to quote every value
CHDF_ENGINE_PROFILE=compatibility=25.5 node --test test/engine.test.ts test/dogfood.test.ts test/types.test.ts test/fixtures.test.ts    # 72 of 72
CHDF_ENGINE_PROFILE=compatibility=24.8 node --test …                                                                                  # 72 of 72
```

## Found beside the questions

| What | Where it went |
| :-- | :-- |
| A parameterized view, and a refreshing view's temporary table, in a pull | #128 |
| The matrix has no cell for `compatibility` | #129 |
| The server's rewrite of a chain of equalities tells 0 from −0 | #130 |
| `SimpleAggregateFunction(f, T)` is opaque and reads as `T` | #131 |
| A `DateTime64` parameter from 1 000 s to 9 999 s after the epoch is refused | a comment on #109 |
| `system.dictionaries` is refused to both public identities | a comment on #123 |

## Limits

- No server here is the 26.8 baseline.
- Two identities, both public and both without grants on most system tables. What an identity with more grants sees was not asked.
- The query endpoints of ClickHouse Cloud, which O-23 is about, were not asked: that needs an endpoint in an organisation. What was asked is the service behind them, over its HTTP interface.
- The times are from shared services and are for orientation. The counts, the granules and the answers are exact.
- A hosted catalog changes. The census is of the day it was taken, which each result file names.
- `local.ts` runs on the embedded engine only. What it finds is one server's answer, on the version every commit is tested on, and owes the same night on the 26.8 cell as everything else here.

## Corrections

On 2026-11-27 an independent audit read every number and every "on all three" in this file and in the nine issue comments against `results/`. About 270 claims were checked. The numbers behind the rulings held: the mean on real trades, the bits of NaN and the group counts, every granule figure, the census counts, and the arithmetic. What did not hold was said too firmly, said of the wrong cause, or not kept:

| What the first write-up said | What is so |
| :-- | :-- |
| 76 of 80 statements give the same answer on all three servers | 73 do. Three more change a setting, were asked of two servers, and agree there |
| The Cloud service's `compatibility = '25.5'` holds the month-bucket setting back | That build does not list the setting. Asked by name: `results/named.json` |
| `toFloat64(d) = f` gives one answer on every scale | It was asked at one scale. On the embedded engine it is wrong at scale 30, as the server's own comparison is |
| A `DateTime64` between 1 000 s and 10 000 s is refused | Two points were asked on three servers. On the embedded engine every whole second from 1 000 to 9 999 is refused, and 10 000 is read |
| The text form of an instant has no hole, whatever the session's zone and date order | It had none at the points tried; the first run tried one session zone, on two servers. `local.ts` tries 7 000 instants, sixteen edges, four zones and three date orders, on the embedded engine. A `DateTime` text outside its range is clamped, not refused |
| Whether a spelling of a flag folds can depend on the type of the key | Two tables that differ in more than their key cannot show that. The form folds on one and not on the other |
| No table or database has a dot in its name; the 111 dotted columns are `Nested` subcolumns | One table on the Cloud service has, a materialized view's storage. 102 of the 111 are arrays, and 9 are not |
| A sorting key of `t - (t % 60000)`; a view whose definition holds `{text:String}` | Both true, and seen in exploratory statements that were not kept. Asked by name since |
| The limit holds 228 and 77 copies | At least: the count stepped by a tenth |
| Each snapshot loads in about 20 ms; the statements take 40 to 80 ms | 26 and 21 ms; 37 to 81 ms |
| All 41 settings that were tried on play are refused | 42 were tried: 41 refused, and one, obsolete, accepted and ignored |
| `use_query_cache` is refused "alone" on the Cloud service | Of four that were tried |
| `enable_analyzer` is obsolete on all three | On both hosted servers: the embedded engine was not asked |
| `compatibility` was asked in the first hour | In the second |
| The probes read no table | Two read a system table |
| `moduloOrNull(moduloOrNull(a, b) + b, b)` gives the floored remainder for every sign | For every sign, on five small pairs. From 64 bits up it wraps |
| The `OrNull` functions give NULL for the smallest `Int64` by −1 | `intDivOrNull` was asked. `moduloOrNull` was asked since, on the embedded engine, and gives NULL too |
| The type of `%` follows the divisor's width | It is fixed by the divisor's width, and is one size up from it for a signed dividend below 64 bits |

Two things said on the issues and not in this file were also withdrawn there: that responses came back compressed "without being asked" (the client asks by default), and a detail of error 497 the results do not keep. One thing could not be asked again: a `.tmp.inner_id.<uuid>` table of a refreshing view, met once in an exploratory pull that was not kept (#128).

What the audit did not cover is whether the rulings drawn from these results are consistent with the laws and the contracts. A second review did that, and the comments on #70, #110, #114, #120 and #125 were revised after both.
