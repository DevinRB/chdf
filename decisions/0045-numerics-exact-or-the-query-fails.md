# 0045: Numerics: what decimal arithmetic, a decimal quotient, the mean and the wavg of a decimal, `floordiv`, `mod` and a decimal in a comparison mean, and the SQL that gives it on every reference server

2026-11-28 · accepted · issues #32 and #160 · experiment E20 · rulings 1 to 10 below are the coordinator's. The two changed rows of `LAWS.md` (point 11) were the owner's to rule on, and the owner did, on 2026-11-28: option (a) of question 1 of issue #180, the rows as they are written here. The other rulings were put to the owner in the same issue as theirs to change, and none was changed.

**Context.** Issue #32 (A10): decimals are exact, and integer promotion is the server's. Before this record the arithmetic and the quotient of a decimal, a decimal widened, its `mean`, and `wavg` with a decimal on either side refused by name; `floordiv` and `mod` built their nodes and had no lowering (decision 0037); and a decimal compared with an integer was written as it stood, which 26.8 refuses or answers wrongly (#160). S13 said how decimals would be lowered: operands widened to `Decimal128`, and division by `divideDecimal` on a masked divisor, marked **[HYP M1]**.

Experiment E20 measured it. For every pair of six decimal and eight integer types, over every pair of the ends, the ordinary values, the ties and the zeros of each, as the columns are and as `Nullable`, on a Memory and a MergeTree table, it asked the forms below and, beside them, the operators as the server takes them, and compared every row with an exact answer in `bigint`: 538 001 statements and 30 034 593 rows over the three engines, 14 353 653 of the rows by a proposed form. Each proposed form was right in every row, on all three engines, under every profile. The server's own operators were not:

- a product of two decimals of 38 digits wraps with no error, whatever `decimal_check_overflow` says, and a sum of two of different places wraps where one is rescaled. The server's documentation says as much: the overflow check is not implemented for `Decimal128` and `Decimal256`, and an overflow returns an incorrect result with no exception;
- an integer beside a decimal is taken at the decimal's width, whatever its own;
- the quotient has the places of its dividend, truncates, refuses a dividend of fewer places than its divisor (error 69), and fails on a zero divisor;
- `divideDecimal` fails on a zero divisor and on a NULL one, is wrong for a divisor of 76 digits and for the dividend −2^255, and on 26.8 gives 0 for a dividend of one digit;
- `intDiv` and `modulo` round toward zero, and fail on a zero divisor;
- a decimal beside an integer in a comparison fails where the integer, brought to the decimal's scale, leaves the decimal's width, and on 26.8 answers wrongly at the widest integers; two decimals of different places compare wrongly in 128 bits on 26.8, and on every server with `decimal_check_overflow` off.

So S13's hypothesis did not stand as written, and its plan for `+`, `−` and `×` was not exact.

**Decision.**

1. *Scope.*
   - Lowered: `+`, `−`, `×` and `/` with a decimal on either side and no float; `widen()` of a decimal; `mean` of a decimal; `wavg` of a decimal by a decimal or an integer; `floordiv` and `mod` of an integer and of a float; a decimal compared with an integer, and with a decimal of other places.
   - Still refused by name: `floordiv` and `mod` of a decimal (point 8), and `wavg` of a decimal under `.distinct()`. Still open, and not chosen here: exact quantiles of a decimal (O-5), checked 64-bit arithmetic (O-6), other rounding modes (O-14).
   - No expected value under `fixtures/` changes. The two cases that waited for this, the decimal quotients with the one just below a tie and the whole division by zero, are computed now, and the reference interpreter, the embedded engine, 26.8 and the newest release agree with the rows the owner approved (decision 0044).

2. *The type of `+`, `−` and `×`.* With a decimal on either side and no float, the result is a decimal at the widest precision of its size: 38 digits, or 76 where an operand has more than 128 bits (a decimal of more than 38 digits, an integer of 256 bits). An integer is a decimal of no places. The result has the places of the operand with more for a sum and a difference, and of both together for a product. A result with more places than digits is `E-TYPE` at plan compile, with the fix `widen()` on an operand where that gives 76 digits. In every instance of the type table this is what the server's `DESCRIBE` says of the SQL below: 786 of the 896 cells agree, and 2 are not built (point 8).

3. *Exact, or the query fails.* `+`, `−` and `×` give the exact result, or the query fails with the server's overflow error (407), as S13 already has it for `sum`. Each operand is first a decimal of a width the operation cannot leave:

   | Operands | Form | Result |
   | :-- | :-- | :-- |
   | both of at most 64 bits | `(toDecimal128(a, Sa) + toDecimal128(b, Sb))` | cannot leave 128 bits |
   | one of more than 64 bits, none of more than 128 | `toDecimal128((toDecimal256(a, Sa) * toDecimal256(b, Sb)), S)` | exact as far as the 128 bits of a `Decimal(38, S)` hold, −2^127 to 2^127 − 1 units; past them the conversion fails, whatever `decimal_check_overflow` says |
   | one of more than 128 bits | `(toDecimal256(a, Sa) - toDecimal256(b, Sb))` | nothing is above 256 bits: it can wrap or fail (point 12) |

   A conversion at the operand's own scale multiplies nothing, so it cannot fail; one that is that type already is not written. In the text a scale is `toUInt8(S)`, here and below (point 11).

4. *A NULL operand gives NULL, whatever is stored under it.* A `Nullable` column keeps a value under each NULL: `if(c, NULL, x)` and `nullIf(x, y)` leave x there, and an INSERT stores it, on a Memory and on a MergeTree table (E20, `under.ts`). The server computes over that value before it puts the NULL back. The long differential run met it first: a NULL `Decimal(9, 2)` minus the largest `UInt128` failed with error 407, because the difference the server computed under the NULL did not fit 128 bits. With the largest value of each type stored under a NULL, 3 359 of 13 560 statements of the forms as first written failed where NULL was due (`results/under-embedded-before-the-masks.json`). So:
   - a result that can be NULL is brought back from 256 bits as 0 where it is NULL, with the NULL put back over it: `arrayMap(x -> if(isNull(x), NULL, toDecimal128(ifNull(x, toDecimal256(0, S)), S)), [wide])[1]`;
   - arithmetic with an operand of more than 128 bits takes 0 for both operands where either is NULL;
   - `divideDecimal` is given 0 over 1 wherever there is no quotient (point 5);
   - the weight of a row in a decimal `wavg` is 0 where either side is NULL (point 7).

   Every one of the 13 560 statements then gives NULL, on each engine, on both tables, under each profile.

5. *The quotient.* `/` with a decimal on either side and no float is a decimal that can be NULL, with the digits of a sum (point 2) and the places of the dividend, or of the divisor where the dividend is an integer. The fixture the owner approved chose the dividend's places for a `Decimal(18, 4)` by an integer; the divisor's for an integer by a decimal is the same choice turned round. It is rounded half away from zero. A plan that arrived as data may say `truncate` (contracts: `DecimalRounding`); the builders write no other. A zero divisor gives NULL. It is exact, or the query fails as in point 3.

   It is computed with one guard digit. The dividend is given `places`: the places of the result and one more, or the divisor's where those are more. The largest number the server holds on the way is the dividend's units times ten to the places added, and the types say how many bits that takes:

   | Where it fits | Form |
   | :-- | :-- |
   | 126 bits, and the divisor 127 | `toDecimal128(round((toDecimal128(a, places) / nullIf(toDecimal128(b, Sb), 0)), S), S)` |
   | 254 bits, and the divisor 255 | the same in 256 bits, brought back to the width of the result |
   | neither | `arrayMap((x, y) -> if(y = 0, NULL, toDecimal128(round(divideDecimal(if(y = 0, <0>, x), if(y = 0, <1>, y), S + 1), S), S)), [a], [b])[1]`, with `or(isNull(x), isNull(y), y = 0)` as the test where an operand can be NULL |

   Over `nullIf(divisor, 0)` the server's division gives NULL and divides nothing. `divideDecimal` carries any dividend and fails where the quotient with its guard digit is past 76 digits. It fails on a zero and on a NULL divisor alike, so the dividend is 0 and the divisor 1 wherever there is no quotient, before either is converted. It is asked for one place more than the scale whichever the rounding, since on 26.8 it gives 0 for a dividend of one digit over a divisor of no places, where it has no zero to append: 0.01 over the integer 1 at two places. The server's own division is used wherever the types say it fits, because it is right there and takes roughly a tenth to a twentieth of the time (E20, `timing.ts`). The types decide, not the values: the sum under a decimal `mean` of more than 18 digits, and under every decimal `wavg`, is typed 76 digits, so those quotients are `divideDecimal`'s, once a group.

   S13's **[HYP M1]** is answered: a divisor under `nullIf` is not evaluated as a zero by the server's own division, and is by `divideDecimal`.

6. *`mean` of a decimal* is its exact sum over the count of its values, as a decimal quotient with the column's places and the digits of its sum: NULL over no value (S4). Of a column of up to 38 digits it does not fail: the sum of a column of up to 18 digits is carried in 38, which no table can fill, and of a wider one in 76, and only the quotient is brought back. Under `.distinct()` and `.where` it is the same over what they leave.

7. *`wavg` of a decimal* by a decimal or an integer is the exact sum of the exact products over the exact sum of the weights, over the rows where both are present, as a decimal quotient with the value's places. It is NULL where there is no such row and where the weights sum to zero, which is a zero divisor: this is not the `Float64` `wavg`, which gives NaN or an infinity there (decision 0041). Each product is exact or the query fails, as a product is; the sums are carried in 76 digits. A float weight beside a decimal value is `E-TYPE` at plan compile, with the fix to cast one side. An integer or a float weighted by a decimal is a `Float64` (S11). Under `.distinct()` a decimal `wavg` refuses by name: the server has no weighted average of a decimal at all, and distinct pairs of exact sums are another lowering.

8. *`floordiv` and `mod`.* Of an integer, by a divisor of its type (decision 0037):

   | | Unsigned | Signed |
   | :-- | :-- | :-- |
   | `floordiv` | `intDivOrNull(a, b)` | `arrayMap((x, y) -> toInt32(intDivOrNull(x, y) - (sign(moduloOrZero(x, y)) * sign(y) < 0)), [a], [b])[1]` |
   | `mod` | `toUInt8(moduloOrNull(a, b))` | `arrayMap((x, y) -> toInt32(moduloOrNull(x, y) + y * (sign(moduloOrZero(x, y)) * sign(y) < 0)), [a], [b])[1]` |

   The server's functions round toward zero and are NULL on a zero divisor and for the least value by −1. The quotient is one less, and the remainder the divisor more, where the remainder is not zero and has not the divisor's sign. The conversion gives the dividend's type, which the server's remainder is wider than. Of a float, by any number: `floor(a / nullIf(b, 0))`, and `x - y * floor(x / y)` over the same masked divisor, in `Float64`, a `Float32` dividend given its width back.

   Of a decimal neither is built, and both refuse by name. S14 gives them the dividend's type; it does not say what the remainder of two decimals of different places is, nor what happens where the whole quotient leaves the dividend's digits. No user of the project has asked for either. It was put to the owner (issue #180), who changed nothing: they stay unbuilt until someone needs them.

9. *A decimal in a comparison* (#160). A decimal beside an integer is compared by its whole parts, as `Int256`, after the decimal is one of 76 digits: d < i is ⌊d⌋ < i, d ≥ i is ⌊d⌋ ≥ i, d ≤ i is ⌈d⌉ ≤ i, d > i is ⌈d⌉ > i, and d = i is both equalities at once. The integer is compared as it is, whatever its type. The floor is taken in 76 digits because in its own width the floor of a decimal's least value wraps. This is exact on every server, for every integer type and every decimal of up to 76 digits: issue #160's three options all gave up something, and none is needed. Two decimals of different places, each of at most 38 digits, are compared as decimals of 76 digits. One of more than 38 digits beside a decimal of other places is left to the server (point 12).

10. *A plan that arrived as data.* A decimal quotient is a node of its own, `decimalDiv`, with its scale and its rounding (contracts). Pass 1 replays it through the builders: one at a scale its operands do not give refuses by name, and a plain `DIV` whose operands turn out to be decimals is `E-TYPE`, since it was written without the types (§6.2). A `cast` to the type `widen()` gives is the widening.

11. *Each operand is written once* (L13). The lowering of an operator that reads an operand more than once hands it to a function of its own, `arrayMap((_chdf_x, _chdf_y) -> …, [a], [b])[1]`, so the text of an operator nested in itself grows by a constant. A reduction that reads its argument in more than one aggregate, as the decimal `mean` and `wavg` do, writes it in each, and a large computed argument is read by name from a stage below (decision 0039). The two names are reserved (§10). Over ten million rows the function costs nothing that can be measured: the same arithmetic with each operand written where it is read takes the same time, within two hundredths of a second either way (E20, `timing.ts`). A guard such a lowering writes is the function `or(…)`: the operators ` OR ` and ` AND ` in the SQL stay a plan's own and the presence flags.

    *A constant is written `toUInt8(n)` where its type matters*: the scale of a conversion, and a 0 or a 1 that stands in for an integer. A bare number is left where its type decides nothing (beside a comparison, `nullIf` among them, as the digits of `round`, as an index, and added to or multiplied by a float) and in what is computed after the aggregation, which that server does not reach. The long differential run met the reason on 26.8 under the old analyzer (seed 2446). There a literal in an aggregate's argument or in a grouping key is bound to the constant of the same text that the `WHERE` of the same `SELECT` left behind, and a parameter of a signed type of up to 64 bits leaves a signed one: `{p:Int16}` sent as 2 is `_CAST(2, 'Int16')`, whose 2 is an `Int8`. After such a filter `sum(toDecimal128(x, 2))` is refused, since a scale must be unsigned (error 43), and `sum(if(c, 0, u))` over an unsigned `u` is a number nobody stored: the `if` is a `Variant(Int8, UInt64)`, which `sum` reads as a `UInt64`. Behind a filter of 78 such parameters sent as 0 to 77, 2 797 of 2 987 chains were refused with every constant bare, and none of 8 961 statements is wrong as the printer writes them (E20, `collide.ts`). The sum of a decimal of 19 to 38 digits has had the same bare scale since decision 0041, and is written this way now.

    *The laws.* Two rows of `LAWS.md` change. A law is the owner's to change, and the owner ruled for both rows as written (issue #180, question 1, option (a), 2026-11-28):
    - S13 said decimal addition, subtraction and multiplication "are exact". It now says exact, or the query fails, and that with an operand of more than 128 bits they can wrap, as the row already says of a sum of a wider column. It says where a quotient has its places, that a NULL operand gives NULL whatever is stored under it, and that `mean` and `wavg` of a decimal stay decimal.
    - S27 gains that a decimal beside an integer, and beside a decimal of other places where both have at most 38 digits, compares exactly on every server.

12. *What is not promised* (§17).
    - With an operand of more than 128 bits, a sum, a difference or a product that leaves 256 bits wraps with no error or fails, by the server and the operation. A `UInt256` of 2^255 or more is itself past a decimal of 256 bits: 26.8 wraps it, the newer servers fail.
    - A quotient by `divideDecimal` can be wrong with a divisor of 76 digits or the dividend −2^255, and fails where its guard digit passes 76 digits though the quotient would fit.
    - A decimal of more than 38 digits beside a decimal of other places: 26.8 answers wrongly under its defaults where the rescaled side leaves 256 bits, and the newer servers fail, or answer wrongly with `decimal_check_overflow` off.
    - An overflow fails the query even where the row that overflows is one the plan removes. The server may compute an expression before a filter, a reduction's `where` or a limit discards the row (E20, `removed.ts`): a second filter over a MergeTree table under the defaults, a reduction's `where` under `short_circuit_function_evaluation = 'disable'`, a projection after a limit under `query_plan_merge_expressions = 0`. An error, never a wrong row. A decimal `wavg` under `where` is not among them.
    - A float's `mod` where the whole quotient is past 2^53 is what the multiplication lost.

    The alternative to the first three is to make 256 bits exact or failing too: an overflow test written out for each operation, a guard on a divisor of 76 digits, and a comparison by whole part and fraction. It is more SQL and more time for types that few tables hold. It was the owner's to ask for (issue #180, question 1, option (b)), and the owner ruled for the rows as they are, option (a): it is not built. Refusing arithmetic past 128 bits by name until it is, option (c), was not taken either.

**What holds it.**

- `test/engine.test.ts`, on every server of the matrix under each of its profiles, each beside a control of the server's own operator, and each under `decimal_check_overflow = 0`, `short_circuit_function_evaluation = 'disable'`, `min_count_to_compile_expression = 0` and the old analyzer: the sum, the difference and the product with the band at 2^127 − 1; the quotient by each of its three ways, at a tie, below a tie, on a zero and a NULL divisor, and truncated from a plan as data; the mean and the wavg of a decimal; `floordiv` and `mod` at the ends of 8, 32, 64 and 256 bits; four decimals beside integers of 32, 64, 128 and 256 bits under each operator and in each order (#160's table); a NULL over the largest values; and the reductions and a grouping key behind a filter by 41 parameters of a signed type, with the server's refusal of a bare scale as the control where the old analyzer is.
- `test/reference.ts` computes all of it exactly, fails where S13 says the query fails, and names what it does not decide: `decimal-past-256` (point 12), `float-mod-range`, and `float-statistic-step`, the whole part of a statistic that a server computes to its last digits (decision 0041).
- `test/generate.ts` draws the numerics in the plans it already drew, and `numericCase` draws one step over a table of numbers. `test/differential.ts` stores the largest value of its type under each NULL of a number in every generated table, so every lowering is held to point 4. Ten mutants stand for the bugs: the quotient not rounded, a zero divisor not masked, `floordiv` toward zero, `mod` with the dividend's sign, a float's whole part toward zero, a decimal beside an integer as the server compares them and by the wrong whole part, the 256-bit detour dropped, the weights of every row, and a result brought back as it stands under its NULL. The search finds each within 250 cases and shrinks it to one verb over at most two rows.
- The known disagreement `decimal-beside-large-int` is gone with what the generator avoided for it.
- Measured, all of it with the text as it is written now (E20). Every proposed form over every pair of values, on the embedded engine under five profiles, on 26.8.49.6 under eight, three of them with the old analyzer, and on 26.11.4.11 under five: 14 353 653 rows, none wrong. A NULL over the largest values: 13 560 statements a table on each engine, all NULL (`under.ts`); a NULL divisor over a small value beside the largest dividend is in the engine fixture. 2 987 chains behind a filter by signed parameters: none of 8 961 statements wrong on 26.8 under the old analyzer (`collide.ts`). The forms the experiment asks are the text the printer writes, 2 816 of 2 816 (`mirror.ts`). The long differential run, 5 000 plans with 4 213 reductions and 3 793 numerics among them: the embedded engine, 26.8 under its defaults, under the old analyzer and with compiled expressions, and 26.11. The conformance matrix on this machine: 26.8 under each of its eight profiles and 26.11 under each of its ten, 147 tests a cell.

**Consequences.**

- `spec/spec.md`: S13, S14 and S27 say the above; §6.1 lists the two new plan-compile checks; §10 names the function a lowering writes, its two reserved names and how it writes a constant; §17 lists point 12.
- `spec/contracts.ts`: the comments on `div`, `widen`, `wavg` and `MeanOf` say what a decimal gives. No type changes.
- `LAWS.md`: the rows S13 and S27, as point 11 says, when the owner has said so.
- `spec/data/types.json` cites the run: 786 cells agree, 108 are refused, none disagrees, 2 are not built.
- `BUDGETS.md`: the core grows by what the lowerings are, from 36 792 B to 40 941 B gzipped under a ceiling of 60 000 B, and the guide by the text of the three rules, from 9 827 B to 9 985 B. The type cost does not move.
- Issue #160 closes with this record.
