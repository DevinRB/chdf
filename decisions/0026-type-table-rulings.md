# 0026: In the forty cells where the server and the contracts disagreed, the compiler converts an operand first; and `pow` is NULL when its exponent is

2026-11-26 · accepted · issue #87, the owner's six rulings

**Context.** The type table of spec §6.1 is walked on every commit (`test/typetable.ts`): 896 cells, and in each the contracts' result type, the type the library infers, and the server's `DESCRIBE` of the SQL the compiler emitted have to be one type. In 40 cells the server contradicted the contracts. The contracts outrank the code, so the library followed neither side: those cells refused by name (`E-CAPABILITY`), were listed as `KNOWN` in `test/typetable.ts` and cell by cell in `test/types.test.ts`, and waited for the owner. Issue #87 put six questions, each with a recommendation. The owner approved all six as recommended.

**Decision.**

| # | Cells | The contracts say | The server said | Ruling | What the compiler emits |
| :-- | :-- | :-- | :-- | :-- | :-- |
| 5a | 24: `add`, `sub`, `mul` of an `Int128`, `Int256`, `UInt128` or `UInt256` with a float, in either order | float | error 43 for `(a + b)`, `(a - b)`, `(a * b)` | **Convert** the wide integer to `Float64` | `(toFloat64(a) + b)`, `(a - toFloat64(b))`, and so on |
| 5b | 1: `neg` of `UInt64` | `Int128` | `Int64` for `negate(a)`, which wraps above 2^63 | **Convert** to `Int128` before negating | `negate(toInt128(a))` |
| 5c | 1: `neg` of `UInt128` | `Int256` | `Int128` for `negate(a)`, the same wrap | **Convert** to `Int256` before negating | `negate(toInt256(a))` |
| 5d | 4: `pow` with a base of 128 bits or more | float | error 43 for `pow(a, b)` | **Convert** the base to `Float64` | `pow(toFloat64(a), b)` |
| 5e | 10, in part: `pow` with an exponent of 128 bits or more | float | error 43 for `pow(a, b)` | **Convert** the exponent to `Float64` | `pow(a, toFloat64(b))` |
| 5f | the same 10, in part: `pow` with a Nullable exponent under a base that is not Nullable | a float that is not Nullable | `Nullable(Float64)` | **The contracts change**: the result is Nullable when either operand is. The server is right: a NULL exponent gives a NULL result | `pow(a, b)`, as before |

1. **The conversion is a function, not `CAST`.** `toFloat64`, `toInt128` and `toInt256` keep `Nullable` on a Nullable input whatever `cast_keep_nullable` says, which `CAST` does not. Measured on 26.8.47.5: `CAST(x AS Float64)` of a `Nullable(Int128)` is `Float64` with the setting at 0 and `Nullable(Float64)` at 1, and `toFloat64(x)` is `Nullable(Float64)` at both. It is the family `widen()` already writes, for the same reason (L9).
2. **A wide integer beside a float is a `Float64`, as an `Int64` beside one already is on the server**, with the loss of precision that implies. Beside a `Float32` the result is `Float64` too: that is what the server gives every integer beside a `Float32`, and what the library already inferred for the cell.
3. **Only what the ruling names is converted.** An integer under 128 bits is not touched beside a float or under `pow`, and only `UInt64` and `UInt128` are converted before `neg`: `UInt8` to `UInt32` already come back one size up, and `UInt256` has no size above it and comes back `Int256` on both sides. So no SQL that compiled before this record changes.
4. **The contracts, 5f.** `NumericOps.pow` had one signature, whose result took the nullability of the base alone. It has two now, in the construct `add`, `sub`, `mul` and `div` already use: a JavaScript number is never NULL and leaves the result as the base, and an expression gives `Or<N, N2>`. The run-time rule (`powerType` in `src/expr.ts`) follows. `spec/data/types.json` holds no nullability, so its cells did not move; its `established` block did.
5. **Three related cells are not touched.** `mean` of a Decimal, `floordiv` and `mod`, and `widen` of a Decimal stay specified and not built. They wait for A10 (issue #32).
6. **The list of known disagreements is empty, and still closed.** `KNOWN` in `test/typetable.ts` and `DISAGREEING` in `test/types.test.ts` hold nothing. The walk is as it was: a cell that disagrees fails until it is listed, and a listed cell that agrees fails until it is taken off. With no entry standing, the test of the second half supplies one (the old `neg-uint64`).

**Evidence.**

- *Types, before and after.* Measured on the embedded engine (ClickHouse 26.11.1.1) and on servers of the nightly matrix run locally (26.8.47.5 and 26.11.2.4), in every instance of each cell: `Float32` and `Float64`, the four wide integers, each operand Nullable and not, and a JavaScript number as the second operand.

  | | `DESCRIBE` before, of the plain operator | `DESCRIBE` after, of the compiler's SQL |
  | :-- | :-- | :-- |
  | 5a | error 43, `ILLEGAL_TYPE_OF_ARGUMENT` | `Float64`; `Nullable(Float64)` when either operand is Nullable |
  | 5b | `Int64` | `Int128`; `Nullable(Int128)` |
  | 5c | `Int128` | `Int256`; `Nullable(Int256)` |
  | 5d, 5e | error 43 | `Float64`; `Nullable(Float64)` when either operand is Nullable |
  | 5f | `Nullable(Float64)` | `Nullable(Float64)`: the same, and now what the contracts and the library say |

  The walk: 658 cells agree, 108 are invalid and refused, 0 disagree, 130 are not built (before: 618, 108, 40, 130), over the same 9 504 instances. The same under `cast_keep_nullable`, `data_type_default_nullable`, `aggregate_functions_null_for_empty` and `sql_compatible_division_for_integers` moved off their defaults, with the analyzer and without it.
- *Values* (`test/engine.test.ts`, under the settings profiles of the other S14 fixtures; the table is `market.wide` in `test/fixture.ts`). `neg` of 18446744073709551615 is −18446744073709551615 and of 2^63 is −2^63; `neg` of 2^128 − 1 is −340282366920938463463374607431768211455 and of 2^127 is −2^127. The server's own `negate` gives 1 for both maxima: the wrap this replaces. 2^100 as an `Int128` plus 2.5 is 1.2676506002282294e30; 0.5 times 2^200 as a `UInt256` is 8.034690221294951e59; each equals the server's `toFloat64` of the integer under the server's operator. `pow` of 2^200 to 0.5 is 2^100, 2.5 to the `UInt128` 3 is 15.625, and 2^100 to the `UInt128` 3 is 2.037035976334486e90. A NULL operand gives NULL in each, a NULL exponent under a base that is never NULL included.
- *The reference interpreter* (`test/reference.ts`) needed no change. It takes result types from `types.json`, computes integers exactly and converts by rounding to nearest, ties to even. It agrees with the server on the frames above and on 5 000 generated cases; the generator, which used to drop these cells because they refused, now draws each conversion within its first 250 cases, and the test holds it to that.
- *The matrix.* `tools/conformance.ts`, every profile of the nightly workflow, on `clickhouse-server:26.8` (26.8.47.5) and `:latest` (26.11.2.4), run by hand on local containers: 67 tests pass in every cell that exists (the baseline has no `sql_compatible_division_for_integers`, so those two cells are absent there, as before).
- *Cost.* The core is 23 521 B gzip, from 23 524 B: three refusals went and two conversions came. Type instantiations for the wide-catalog program are 268 866, from 267 752 (+0.4 %, inside the 5 % margin, not re-pinned): the second signature of `pow` on every numeric expression.

**Found on the way, and not changed here.**

- **The server's `toFloat64` of an integer above 2^64 is not always the nearest double.** `toFloat64(toUInt128('18446744073709553665'))`, which is 2^64 + 2049, is 2^64 on 26.8.47.5 and on 26.11, where the nearest double is 2^64 + 4096; 2^65 + 4097 gives 2^65, where the nearest is 2^65 + 8192. The same as `UInt256`. It is off by one unit in the last place, for values just past the middle of two doubles. Inferred, not verified: the conversion goes through an 80-bit float, so it rounds twice. `/` has always converted wide integers this way (S14), so this record widens where it can be seen and does not introduce it. The differential test compares floats to twelve digits (spec §14) and so does not see it; the reference interpreter was not bent to match it.
- **One mutant now stands for every conversion.** `widen-dropped` in `test/differential.ts` removed every `toIntN(` and `toFloat64(` from the SQL. With the conversions of this record in the SQL it is found at case 14, because the server refuses what is left, where a dropped `widen()` alone was first found at case 475. The SQL does not say which conversion is which (`x.widen().neg()` on an `Int64` and `neg` of a `UInt64` are both `negate(toInt128(x))`), so the mutant is renamed `conversion-dropped` and says so. The search for a dropped `widen()` by itself is no longer pinned apart.

**Consequences.**

- Wide-integer arithmetic with a float, `pow` over any numeric pair, and `neg` of every unsigned integer compile and mean what the contracts say. A plan that holds one was already a permalink; no node, operator or IR spelling changed, so no plan hash moves.
- A result that passes through `toFloat64` of a wide integer carries the server's rounding, described above. If the owner wants the nearest double there, that is a different lowering and a new question.
- `pow(x, y)` with a Nullable `y` is now statically Nullable. Code that relied on the old static type (a non-Nullable result from a Nullable exponent) no longer type-checks, and was wrong at run time before.
- What would reopen this: a server that gives the contracts' type for the plain operator (the conversion becomes redundant, not wrong), or one whose conversion functions stop keeping `Nullable`. The walk fails in the second case, on every commit and every night.
