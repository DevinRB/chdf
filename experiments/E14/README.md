# E14: A `not` over a presence flag, and the server's pass on redundant comparisons

Issue #125, decision 0032. Found while building the fixture that decision's ruling asked for, and measured here on the embedded engine and on the two hosted services of E12.

**Hypothesis.** A presence flag folds before the key is read wherever chdf writes one, under a `not` as elsewhere. Decision 0031 wrote a `not` over a criterion as `NOT (flag = 1 AND <criterion>)`, "the other form of its operand", and spec §10 says of both forms that the server selects exactly the granules of the specialised query, which E8 (decision 0018) measured beside an `and` and beside an `or`, and never under a `not`.

**Answer.** False under a `not`, on every server asked. With the parameter given, `NOT (flag = 1 AND key >= a)` gives the key nothing and every granule is selected; EXPLAIN still prints the condition. The same `not` written on the criterion, behind the flag, selects exactly what the specialised query selects.

| Rows where `NOT (key >= a)`, the parameter given | Embedded 26.11.1.1, 64 granules | play 26.12.1.396, `blogs.forex` | play, `default.dns` (a `String` key) | Cloud 26.11.1.1102, `forex.forex_v2` |
| :-- | --: | --: | --: | --: |
| Specialised: `NOT (key >= a)` | 10 | 230 453 | 80 782 | 230 455 |
| The flag under the `not`: `NOT (flag = 1 AND key >= a)` | **64, all** | **1 413 760, all** | **267 491, all** | **1 413 761, all** |
| The `not` on the criterion: `(flag = 0 OR NOT (key >= a))` | 10 | 230 453 | 80 782 | 230 455 |

| Rows where `NOT (key >= a AND key <= b)`, both given | Embedded | play, `blogs.forex` | Cloud, `forex.forex_v2` |
| :-- | --: | --: | --: |
| Specialised | 62 | 878 406 | 878 408 |
| The flags under the `not`: `NOT (<guard> AND (…))` | **64, all** | **1 413 760, all** | **1 413 761, all** |
| The `not` on the criteria: the guarded `or` of the negated criteria | 62 | 878 406 | 878 408 |

- *The embedded numbers are the same with the analyzer on and off, and on a `String` key and a `LowCardinality(String)` one.* Sixteen cells for each table, all in `results/embedded.json`.
- *Why nobody had seen it.* The S26 fixture's criterion under a `not` was an equality, and so was every tree under a `not` in E12. `NOT (key = a)` selects every granule in the specialised query too, so the flagged query agreed with it. A range under a `not` is where the two part.
- *What the server does, as far as these show.* `NOT (0 OR <criterion>)` is read, and `NOT (1 AND <criterion>)` is not: the key's condition is printed in both, and no search algorithm is named for the second. That is the server's, and whether to report it is the owner's: it is noted on issue #136, beside the other thing below.

**What decision 0032 took from it.** No flag is written under a `not`. A `not` over a predicate that mentions a flagged parameter is written on its criteria: `(flag = 0 OR (NOT <criterion>))` beside an `and`, `(flag = 1 AND (NOT <criterion>))` beside an `or`, and under it an `and` is the `or` of its negated operands and an `or` the `and` of them. `test/engine.test.ts` holds the granules on every commit: the S26 fixture has a range under a `not`, and 60 drawn trees are compared with their specialised queries.

## The other thing the drawn trees met: redundant comparisons

Comparing drawn trees with their specialised queries, the specialised query sometimes read *more* than the flagged one, and sometimes nothing where the flagged one read the table. Both come from one pass of the server, `optimize_redundant_comparisons`, which rewrites a filter where two comparisons on a column make one of them redundant. It does not see through a flag, so it rewrites only the specialised query.

| `key = a AND key <= b`, which the first implies, against `key = a` alone | `key = a` | with the second comparison |
| :-- | --: | --: |
| Embedded, `LowCardinality(String)` key, the pass on (the default) | 2 of 64 | **64 of 64**, the key's condition is `true` |
| Embedded, `LowCardinality(String)` key, the pass off | 2 of 64 | 2 of 64 |
| Embedded, `String` key, the pass on or off | 2 of 64 | 2 of 64 |
| play 26.12.1.396, `blogs.forex` (`base LowCardinality(String)`) | 318 013 | **1 413 760, all** |
| Cloud 26.11.1.1102, `forex.forex_v2` | 318 014 | 318 014 |

- On a `LowCardinality` key the pass leaves `CAST(key = a AS UInt8)` as the filter (`EXPLAIN actions = 1` on the embedded engine), and the key analysis does not look through the cast. The Cloud service runs under `compatibility` (E12), which is the likely reason it does not show it.
- The same pass folds a contradiction on any column (`qty < 20 AND qty > 40`) to nothing read. Behind a flag the two comparisons are not seen together, so the flagged query reads the table and returns no row.
- This is the server's reading of a plain query of two comparisons, which is what the user wrote: issue #136. `test/engine.test.ts` turns the pass off for both queries where it compares what they read. With it off, over 2 238 pairs of a drawn tree and a set of its parameters (four seeds, both keys), each asked with the analyzer on and with it off, 2 212 select the same granules as their specialised query and 26 differ in one way: a predicate on the key that contradicts itself, where the flagged query selects no granule and the specialised one a single one. The flagged query never selects more. With the pass on, 2 153 are the same, 79 times the flagged query selects fewer, and 6 times it selects every granule where the specialised query, a contradiction, has no index step at all. Those six return no row. The independent review of pull request #137 found the case that does: `(x >= lo AND x < hi) OR key = a` with `lo` above `hi`, where the server drops the empty range from the specialised query and reads one granule of 32 for the key, and reads all 32 behind flags; both return the row. So with the pass on, a flagged query can read more than its specialised query and be right.

## What was run

```
node --no-warnings experiments/E14/run.ts embedded                      # the embedded engine alone
NODE_USE_ENV_PROXY=1 node --no-warnings experiments/E14/run.ts hosted   # 8 statements to the Cloud service, 11 to play
```

Every statement is an `EXPLAIN indexes = 1`: nothing is read, and nothing is created on either service. The hosted run was made once, on 2026-11-27, against quotas of 60 and 3 000 statements an hour. `results/embedded.json` and `results/hosted.json` are what it gave. The survey of drawn trees quoted above was a scratch run of the fixture's own draw over four seeds and is not kept; the fixture keeps one seed.

**What it does not show.** The baseline, 26.8, which no experiment here could reach: the conformance matrix ran the fixture there, on the branch, and it passes (decision 0032, Evidence). A guard through a parameterized view or a predefined handler on a server, which is why decision 0032 decides the guards for `direct` alone.
