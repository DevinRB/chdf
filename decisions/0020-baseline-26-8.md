# 0020: The server baseline is ClickHouse 26.8

2026-11-26 · accepted · the owner's instruction

**Context.** The spec header named the baseline as "the oldest upstream-supported ClickHouse LTS (26.3 at the time of writing, with 26.8 the newer LTS)". Everything measured on a real server since the nightly matrix exists (#3) was therefore measured on 26.3 and on the newest release. The owner has set the floor: develop for no lower than 26.8. The newest release is 26.11.

**Decision.**

1. **The baseline is ClickHouse 26.8.** chdf is developed for 26.8 and newer. It is not tested below 26.8, and nothing is lowered, probed or worked around for an older server.
2. **The nightly matrix runs `clickhouse-server:26.8` and `:latest`.** `tools/conformance.ts` names the baseline; the workflow and the README table follow it.
3. **What was established on 26.3 is re-read on 26.8**, because the reason for several choices was the old baseline. What 26.8.47.5 says, measured the day of this record:

| Question | 26.3.71.3 | 26.8.47.5 | 26.11.2.4 |
| :-- | :-- | :-- | :-- |
| A float parameter in shortest round-trip text arrives exact (50 000 Float64 and 37 000 Float32 bit patterns) | no: 29 % of Float64 wrong, by one ulp | yes, every one | yes, every one |
| `precise_float_parsing` default | 0 | 1 | 1 |
| `system.constraints` exists | no | yes | yes |
| `sql_compatible_division_for_integers` exists | no | no | yes |
| `enable_nullable_tuple_type` exists | no | yes | yes |
| `enable_analyzer` can be turned off | yes | yes | no: obsolete, accepted and ignored |
| `enable_materialized_cte` | experimental, off | experimental, off | experimental, off |
| A `DateTime64` parameter written `-0.500` is read as +0.500 s (#75) | yes | yes | yes |
| The engine tests, the dogfood tests and the type table, five profiles | pass, with the float lowering of decision 0014 | pass, 57 of 57 | pass, 57 of 57 |

**Consequences.**

- **Decision 0014 (floats travel as bytes) lost its reason.** It was taken because the baseline misread float text. On 26.8 and newer the text form is exact. Whether to go back to the text slot is the owner's choice and is not made here: the byte form is correct on every server and costs a slot whose SQL type is `String` where the parameter's type is `Float64`.
- **Decision 0017 (declared domains) changes its premise.** `system.constraints` exists on the baseline now. Reading it still needs a grant of its own on 26.11; whether 26.8 is the same is to be re-measured with experiments E5, E6, E8 and E9, which are re-run on 26.8.
- The measured statements in the spec that say "on 26.3 and 26.11" stay as they are until those re-runs land, and are then restated for 26.8. They are true of the servers they name.
- A test added with decision 0018 read `sum` over no rows and failed under `aggregate_functions_null_for_empty = 1` on every server. It now asks through `ifNull`, so the profile cannot change what it compares.
