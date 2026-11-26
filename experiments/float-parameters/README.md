# Which floats survive as query parameters, and what to send instead

2026-11-26 · issue #89 · ends in `decisions/0014-float-parameters.md`, which `decisions/0023-floats-as-text.md` supersedes

**Baseline.** The server baseline is now ClickHouse 26.8 (decision 0020). This survey was made when it was 26.3, and its question was about 26.3. `text.mjs` and `where.mjs` were re-run unchanged on 26.8.47.5 the same day: **on 26.8 every value in every spelling arrives exactly**, as on 26.11 (finding 7 below). 26.3 is below the baseline; what it did is kept here for the record, because decision 0014 was taken on it. Decision 0023 has since gone back to the text slot on the strength of the 26.8 result.

**Question.** On the baseline server of the time, 26.3, a `Float64` parameter of `5e-324` arrives as `0`. Which floats do not arrive as themselves, on which server, and is there a form in which all of them do?

**Machines.** `clickhouse/clickhouse-server:26.3` (26.3.71.3) on port 18123 and `clickhouse/clickhouse-server:latest` (26.11.2.4) on port 18124, each started as the nightly workflow starts them (`CLICKHOUSE_SKIP_USER_SETUP=1`), in a cloud container. For the re-run, `clickhouse/clickhouse-server:26.8` (26.8.47.5) on port 58123, started the same way. Node 22. Every generator is seeded: a rerun sends the same values.

**Method.** A value is sent as `param_p` over HTTP and the server is asked for `reinterpretAsUInt64({p:Float64})`. That is compared with the bits that were sent, so no text stands between the two.

| Script | Asks | Result |
| :-- | :-- | :-- |
| `text.mjs <port> <Float64\|Float32> [n]` | Four spellings of each value: the shortest that reads back, 17 significant digits, no exponent, the exact decimal expansion. Boundaries, powers, short decimals and random bit patterns | `results/text-*.txt`. `SET=precise_float_parsing=1` adds a URL setting |
| `where.mjs <port>` | The shortest spelling, by where the value is: plain decimals, integers, values with an exponent | `results/where-*.txt` |
| `exact.mjs` | The same question for `Decimal(P, S)` and for a `DateTime64` as epoch seconds with a fraction | `results/exact.txt` |
| `bits.mjs` | `reinterpretAsFloat64({p:UInt64})`, and a list through `arrayMap` | `results/bits.txt` |
| `lists.mjs` | Three lowerings of `x IN <list>`: text, a subquery over `arrayJoin`, hex | `results/lists.txt` |
| `reinterpret.mjs` | `reinterpret` of an array and of hex, to an array | `results/reinterpret.txt` |
| `hex.mjs` | `reinterpret(unhex({p:String}), 'Float64')`: constant, type, special values, quantile level, index use | `results/hex.txt` |

**What was found.**

1. On 26.3.71.3, float text is not read exactly. Of 75 127 `Float64` values in their shortest spelling 22 235 arrive as another value; of 49 983 `Float32` values, 12 457. Nearly all are one unit in the last place off, a few two to four, and the smallest denormals go to zero or to a neighbour.
2. It is the exponent. A value JavaScript writes without one (`1e-6 ≤ |x| < 1e21`) arrived exactly in every one of 100 000 tries: uniform values in [0, 1) and [0, 1e6), integers up to 2^63, sums of two-decimal prices, three-decimal quantile levels. A value written with one arrives wrong about one time in three, however few digits it has: `9.283e-67`, `1e126`.
3. No spelling helps. Seventeen digits: 21 219 wrong. No exponent: 2 933 wrong, among them every denormal by a wide margin and some values between `1e-16` and `1e-12`. Exact expansion: 4 120 wrong. A hex float is refused. `precise_float_parsing = 1` in the URL: the same 22 235.
4. On 26.11.2.4 every value in every spelling arrived exactly.
5. `Decimal` and the fraction of a `DateTime64` are exact on both servers.
6. `reinterpret(unhex({p:String}), 'Float64')` is exact by construction, is a constant to both analyzers, keeps the primary key in use, and has one form for a value and for a list. The alternatives each failed somewhere (`results/bits.txt`, `results/reinterpret.txt`); the subquery form works and adds a `SELECT`.

7. On 26.8.47.5, the baseline now, float text is read exactly. The same generators and seeds as on 26.3, so the same values:

   | Sent as `{p:Float64}` / `{p:Float32}` | 26.8.47.5 | 26.11.2.4 | 26.3.71.3 (below the baseline) |
   | :-- | --: | --: | --: |
   | 75 127 `Float64` values, shortest spelling | 0 wrong | 0 wrong | 22 235 wrong |
   | the same, 17 significant digits | 0 | 0 | 21 219 |
   | the same, no exponent | 0 | 0 | 2 933 |
   | the same, exact decimal expansion | 0 | 0 | 4 120 |
   | 49 983 `Float32` values, each of the four spellings | 0 | 0 | 12 457 in the shortest |
   | `where.mjs`: nine classes of 20 000 `Float64` values, shortest spelling | 0 of 180 000 | 0 of 180 000 | 16 631 of 180 000, all in the three classes that include values written with an exponent |
   | 75 127 `Float64` values, four spellings, with `precise_float_parsing = 0` in the URL | 0 | not run | not run (with `= 1`: the same 22 235) |

   None was refused. `node text.mjs 58123 Float64 40000` (49 995 values) was also run and was 0 wrong in all four spellings; the file kept is the 60 000 run, which sends the values the 26.3 file sent. `precise_float_parsing` defaults to 1 on 26.8 and 26.11 (`system.settings`) and to 0 on 26.3 (decision 0020). A parameter was exact on 26.8 with the setting at 0 as well, so the setting is not what a parameter depends on there. Three values checked by hand (`5e-324`, `9.283e-67`, `1e126`): exact as a list parameter with the setting at 1 and at 0; `toFloat64('9.283e-67')` is exact at 1 and one unit in the last place low at 0.

   Results: `results/text-float64-26.8.txt`, `results/text-float32-26.8.txt`, `results/text-float64-26.8-precise_float_parsing-0.txt`, `results/where-26.8.txt`.

**Not measured.** The native protocol: a parameter there is also text, and is assumed to be read by the same parser. Servers between 26.3 and 26.8, so which release began to read float text exactly is not known, and servers between 26.8 and 26.11. On 26.8 only `text.mjs` and `where.mjs` were re-run: `exact.mjs`, `bits.mjs`, `lists.mjs`, `reinterpret.mjs` and `hex.mjs` were not, and their result files are from 26.3 and 26.11. `test/engine.test.ts` stands in for them: its float test ("every float arrives as itself, bit for bit, alone and in a list") passed over HTTP on 26.8.47.5 with the byte lowering of finding 6, and, after decision 0023, with the text slot, under the default profile and with `precise_float_parsing = 0`.
