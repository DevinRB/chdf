# E20: Decimal arithmetic, the decimal quotient, whole division and a decimal in a comparison, on every reference server

Issues #32 (A10) and #160, for decision 0045. Spec S13, S14 and S27.

**Hypothesis.** For each numeric operator there is SQL that gives what the rules say over every pair of values of every pair of types: the exact answer, or a failed query where the answer does not fit its type. It does so on the embedded engine, on 26.8 under both analyzers and on the newest release, whatever the session says of decimal overflow, of short-circuit evaluation and of compiled expressions, whether an operand can be NULL or not, whatever a table stores under a NULL, and whatever parameters the statement holds beside it. And it writes each operand once.

**Answer.** Yes, as far as 256 bits go. Every proposed form below was right in every row, on all three engines, under every profile. A run asks every form, and beside it the operator as the server takes it, over every pair of the values of two types:

| Engine | Profiles | Statements | Rows compared | Of them by a proposed form | Wrong by a proposed form |
| :-- | :-- | --: | --: | --: | --: |
| embedded 26.11.1.1 | 5: defaults, `decimal_check_overflow=0`, `short_circuit_function_evaluation=disable`, `short_circuit_function_evaluation=force_enable`, `min_count_to_compile_expression=0` | 157 827 | 8 346 279 | 3 987 933 | 0 |
| ClickHouse 26.8.49.6 | 8: defaults, `decimal_check_overflow=0`, `short_circuit_function_evaluation=disable`, `short_circuit_function_evaluation=force_enable`, `min_count_to_compile_expression=0`, `enable_analyzer=0`, `enable_analyzer=0,decimal_check_overflow=0`, `enable_analyzer=0,short_circuit_function_evaluation=disable` | 222 347 | 13 342 035 | 6 377 787 | 0 |
| ClickHouse 26.11.4.11 | 5: defaults, `decimal_check_overflow=0`, `short_circuit_function_evaluation=disable`, `short_circuit_function_evaluation=force_enable`, `min_count_to_compile_expression=0` | 157 827 | 8 346 279 | 3 987 933 | 0 |

In all 538 001 statements and 30 034 593 rows compared with the oracle, 14 353 653 of them by a proposed form. Of those, 14 265 180 gave the value or the NULL that is due, 71 712 failed where a failure is due, 2 232 failed where the quotient with its guard digit passes 76 digits (a limit, below), and 14 529 are past what 256 bits hold and are held to nothing. None was wrong.

The grid is of the operators. The two reductions, the mean and the wavg of a decimal, are asked over groups made by hand (`REDUCED` in `run.ts`: 320 rows an engine, 512 on 26.8), and the long differential run draws them over generated tables: 725 means and 827 wavgs of a decimal among its 5 000 plans.

No profile changed what a proposed form answered, so the forms rest on no setting. What the server's own operators do is the rest of the table, and most of it is wrong. Three things are not promised, all at the end of 256 bits, and §17 lists them:

- with an operand of more than 128 bits, a sum, a difference or a product that leaves 256 bits wraps with no error or fails, by the server and the operation;
- `divideDecimal` is wrong for a divisor of 76 digits and for the dividend −2^255, and fails where the quotient with its guard digit passes 76 digits;
- a decimal of more than 38 digits beside a decimal of other places is compared as the server compares them, which is wrong on 26.8 where the rescaled side leaves 256 bits.

## What is asked

- **Types.** Six decimals, one of each size and of scales that show where a result's scale came from, two of them with no digit before the point: `Decimal(9, 2)`, `Decimal(18, 4)`, `Decimal(18, 18)`, `Decimal(38, 10)`, `Decimal(38, 38)`, `Decimal(76, 20)`. Eight integers: `Int8`, `Int32`, `Int64`, `UInt64`, `Int128`, `UInt128`, `Int256`, `UInt256`.
- **Values.** For each type its zero, 1.5 and −2.5 (or 2 and −3), 100.01 where its digits hold it, one unit, and its ends: the most its digits name, and the ends of its storage, which are past them. A decimal of 38 digits has both ends of its 128 bits, since "exact as far as 128 bits" is about them.
- **Tables.** Every pair of values of two types, as the columns are and as `Nullable`, on a Memory and on a MergeTree table. The `Nullable` table holds every pair four times: as it is, with a NULL over the first value, over the second, and over both. The value stays stored under its NULL (below).
- **Profiles.** The server's defaults; `decimal_check_overflow = 0`, which lets the server's own arithmetic wrap; `short_circuit_function_evaluation` `disable` and `force_enable`, which decide whether the branch of an `if` that is not taken is computed; `min_count_to_compile_expression = 0`, every expression compiled at first sight; and on 26.8 the old analyzer, alone and with each of the first two.
- **The oracle** (`forms.ts`) is exact: every value is an integer of units at a scale, as a `bigint`. A row is due a value, a NULL, a failed query (the result is past its type), or anything (the answer is past what 256 bits hold). Rows due a value or a NULL are asked together; a row due a failure is asked alone and has to fail; a row due anything is asked alone and what happens is written down.

## The proposed forms

`a` and `b` are the operands as the printer writes them, `Sa` and `Sb` their places, and an integer has none. A type's bits are the bits of the largest magnitude its storage holds: 31, 63, 127 or 255 for a decimal, and an integer's width, less one when it is signed. A scale is written `toUInt8(S)` in the text, and so is a 0 or a 1 that stands in for an integer: the tables below write them bare to be read, and `collide.ts` below says why the text does not.

**`+`, `−` and `×`** with a decimal on either side. The result has 38 digits, or 76 where an operand has more than 128 bits, and `S` places: the more of the two for a sum, both together for a product.

| Operands | Form |
| :-- | :-- |
| both of at most 64 bits | `(toDecimal128(a, Sa) + toDecimal128(b, Sb))` |
| one of more than 64, none of more than 128 | `toDecimal128((toDecimal256(a, Sa) + toDecimal256(b, Sb)), S)` |
| the same, an operand that can be NULL | `arrayMap(x -> if(isNull(x), NULL, toDecimal128(ifNull(x, toDecimal256(0, S)), S)), [(toDecimal256(a, Sa) + toDecimal256(b, Sb))])[1]` |
| one of more than 128 bits | `(toDecimal256(a, Sa) + toDecimal256(b, Sb))` |
| the same, an operand that can be NULL | `arrayMap((x, y) -> if(or(isNull(x), isNull(y)), NULL, (toDecimal256(if(…, 0, x), Sa) + toDecimal256(if(…, 0, y), Sb))), [a], [b])[1]` |

**`/`** with a decimal on either side: `S` places, the dividend's, or the divisor's where the dividend is an integer; rounded half away from zero, or truncated where a plan says so; NULL on a zero divisor. The dividend is given `places`: `S + 1`, the guard digit (`S` when truncating), or `Sb` where that is more. `need` is the dividend's bits and the bits of ten to the `places − Sa + Sb`.

| Where | Form |
| :-- | :-- |
| `need` at most 126, the divisor at most 127 bits | `toDecimal128(round((toDecimal128(a, places) / nullIf(toDecimal128(b, Sb), 0)), S), S)` |
| `need` at most 254, the divisor at most 255 bits | the same in 256 bits, brought to the width of the result; where that is 128 bits and the dividend can be NULL, brought back as a sum is |
| neither | `arrayMap((x, y) -> if(y = 0, NULL, toDecimal128(round(divideDecimal(if(y = 0, 0, x), if(y = 0, 1, y), S + 1), S), S)), [a], [b])[1]`, the test `or(isNull(x), isNull(y), y = 0)` where an operand can be NULL, the 0 and the 1 of the operand's own type, and an integer converted after them |

**`floordiv` and `mod`** of an integer by its own type. Unsigned: `intDivOrNull(a, b)` and `toUInt8(moduloOrNull(a, b))`. Signed: `arrayMap((x, y) -> toInt32(intDivOrNull(x, y) - (sign(moduloOrZero(x, y)) * sign(y) < 0)), [a], [b])[1]`, and `moduloOrNull(x, y) + y * (…)` for the remainder.

**A decimal beside an integer**, `d` and `i`: `(toInt256(floor(toDecimal256(d, Sd))) < i)` for `<` and `>=`, `ceil` for `<=` and `>`, and for `=` both at once, `arrayMap((x, y) -> ((floor … = y) AND (ceil … = y)), [d], [i])[1]`, with `!=` and `OR` for `!=`. **Two decimals of different places**, each of at most 38 digits: `(toDecimal256(a, Sa) < toDecimal256(b, Sb))`.

**`mean`** of a decimal: the quotient of `sum(x)`, taken as `sum(toDecimal256(x, S))` for a column of 19 to 38 digits, by `count(x)`. **`wavg`**: the quotient of the sum of the products, each a product as above, by the sum of the weights, each 0 where either side is NULL. A sum is typed 38 digits for a column of up to 18 and 76 for a wider one and for every sum of products, so the types send the mean of a narrow column to the server's own division in 256 bits, and every other mean and every wavg to `divideDecimal`: once a group, after the aggregation.

## What the server's own operators do

- **`+`, `−`, `×` as they stand.** The server takes the two at the wider of their decimal widths, and an integer at the decimal's width whatever its own. A product of two `Decimal(38, S)` wraps with no error under both values of `decimal_check_overflow`, and so does a sum of two of 38 digits and different places, where one is rescaled. The server's documentation says as much: the overflow check is not implemented for `Decimal128` and `Decimal256`, and an overflow returns an incorrect result with no exception ([Decimal](https://clickhouse.com/docs/sql-reference/data-types/decimal)). In 32 and in 64 bits the same is refused (error 407), or wraps with the check off: `Decimal(9, 2)` times `Decimal(9, 2)` past nine digits, a `Decimal(18, 4)` and a `Decimal(18, 18)` added. A product whose scales together pass the digits is refused (error 69).
- **`/` as it stands** has the places of its dividend, truncated; refuses a dividend of fewer places than its divisor (error 69); and fails on a zero divisor (error 153). Over `nullIf(b, 0)` it gives NULL and divides nothing: this is what S13's **[HYP M1]** asked.
- **`divideDecimal` as it stands** fails on a zero divisor, and on a NULL one on 26.8 and the embedded engine, where a NULL is a zero underneath. On 26.8 it gives 0 for a dividend of one digit over a divisor of no places, where it has no zero to append: 0.01 over the integer 1, at two places. That is why the proposed form asks it for one place more than the scale and lets the conversion truncate. With a divisor of 76 digits, and with the dividend −2^255, it is wrong on every engine: nothing mends that, and §17 says so. For the same quotient it takes nine to twenty-two times as long as the server's division with a guard digit (below), which is why the proposed form uses it only where the types say the dividend with its places added may not fit 256 bits.
- **`intDiv` and `modulo`** round toward zero and fail on a zero divisor; `intDivOrNull` and `moduloOrNull` round toward zero and are NULL there and for the least value by −1; `positiveModulo` has the sign of nothing S14 names.
- **A comparison as it stands** brings the integer to the decimal's scale in the decimal's width. Where it does not fit, the server fails (error 407): `Decimal(9, 2)` beside the largest `Int64` is an error on every engine. Beside a signed integer of the decimal's own width 26.8 answers, wrongly: 0 as a `Decimal(38, 10)` is not below the largest `Int128` there (#160). Two decimals of different places are compared in the wider of their widths: 26.8 is wrong under its defaults where the rescaled side leaves 128 bits (−2.5 as `Decimal(9, 2)` is not below 0 as `Decimal(38, 38)`), and every server is with `decimal_check_overflow = 0`.
- **`avg` of a decimal** is a `Float64`, and the server has no `avgWeighted` of a decimal at all (error 43).

## A NULL keeps a value under it (`under.ts`)

A `Nullable` column keeps a value under each NULL. `if(c, NULL, x)` and `nullIf(x, y)` leave x there; an INSERT stores it, on a Memory and on a MergeTree table; `assumeNotNull` reads it back. The server's functions compute over it and put the NULL back afterwards. So a conversion that fails past its bits fails the query for a row whose answer is NULL.

The long differential run met it first: `NULL − 340282366920938463463374607431768211455`, a `Nullable(Decimal(9, 2))` and the largest `UInt128`, failed with error 407, because under the NULL the server computed 0 minus that, which does not fit 128 bits. The first run of this experiment did not, because its tables paired a NULL with one ordinary value.

`under.ts` asks it squarely. One row holds, in every `Nullable` column, a NULL over the largest value of its type, beside columns that hold those values as they are: thirteen types, every pair with a decimal in it, under `add`, `sub`, `mul`, `div`, `eq`, `lt` and `ge`, with the NULL on the left, on the right and on both, and the mean and the wavg over that one row. NULL is due every time.

| Forms | Embedded 26.11.1.1 | 26.8.49.6 | 26.11.4.11 |
| :-- | --: | --: | --: |
| as first written, before any form stood in for what is under a NULL (the printer at commit fc691ba; `results/under-embedded-before-the-masks.json`) | 3 359 of 13 560 not NULL (error 407), on each table | not asked | not asked |
| **proposed**: 0 under the NULL, and the NULL put back | 13 560 NULL, on each table | 13 560 NULL, on each table | 13 560 NULL, on each table |

The proposed forms bring a result back from 256 bits as 0 where it is NULL, take 0 for both operands of arithmetic past 128 bits where either is NULL, give `divideDecimal` 0 over 1 wherever there is no quotient, and count a weight as 0 where either side of a `wavg` is NULL. `run.ts` holds the same in its own tables: every NULL there has a value stored under it.

## A row the plan removes (`removed.ts`)

"Exact, or the query fails" is by a conversion that fails. The server may compute an expression for a row before a filter, a reduction's `where` or a limit discards it. A table of two rows, the product of whose first row is past 128 bits and whose second is 3; a cell is what came back under the defaults, `short_circuit_function_evaluation = 'disable'`, `enable_analyzer = 0`, `query_plan_merge_expressions = 0` and `optimize_move_to_prewhere = 0`, in that order. The three engines agree but where a row says otherwise.

| Plan | Memory | MergeTree |
| :-- | :-- | :-- |
| a filter, then the product | 3, 3, 3, 3, 3 | 3, 3, 3, 3, 3 |
| a filter, then the product, sorted by it | 3, 3, 3, 3, 3 | 3, 3, 3, 3, 3 |
| the product, then a filter on the key | 3, 3, 3, 3, 3 | 3, 3, 3, 3, 3 |
| a filter, then a filter on the product | 3, 3, 3, 3, 3 | **407, 407, 407**, 3, 3 |
| the sum of the products where the key is 2 | 3, **407**, 3, 3, 3 | 3, **407**, 3, 3, 3 |
| a filter, then the sum of the products | 3, 3, 3, 3, 3 | 3, 3, 3, 3, 3 |
| the wavg of one by the other where the key is 2 | 1.5 every time | 1.5 every time |
| the second row by a sort and a limit, then the product | 3, 3, 3, 3, 3; on 26.8 the fourth is **407** | 3, 3, 3, **407**, 3 |

An error, never a wrong row. Over a MergeTree table the server orders the conditions of a `WHERE` itself, so a second filter can meet a row the first would have removed, under the defaults. A decimal `wavg` under `where` does not fail: its products are brought back under the NULL the `where` made.

## A constant is not taken for a parameter's (`collide.ts`)

The statements of `run.ts` hold no parameter, so it could not see what the long differential run met at its 2 446th plan on 26.8 under the old analyzer: `Illegal type of toDecimal() scale Int8` (error 43), from a statement that every other engine and profile answers.

On 26.8 with `enable_analyzer = 0`, a literal in an aggregate's argument or in a grouping key is bound to the constant of the same text that the `WHERE` of the same `SELECT` left behind. A parameter is substituted as a conversion of a literal: `{p:Int16}` sent as 2 is `_CAST(2, 'Int16')`, and for a signed type of up to 64 bits that 2 is an `Int8`. What the server then does with a bare constant, over a table of three rows:

| Statement, under the old analyzer | 26.8.49.6 says |
| :-- | :-- |
| `sum(toDecimal128(d, 4))` after `WHERE k > {p:Int16}`, p sent as 4 | error 43: Illegal type of toDecimal() scale Int8 |
| the same with `toUInt8(4)` | 0.25 |
| the same with p sent as 5 | 0.25 |
| the same with `{p:UInt16}` | 0.25 |
| the same with no aggregate: `toDecimal128(d, 4)` | 1.5, the first row |
| `max(divideDecimal(d, d, 5))` after `WHERE k > {p:Int64}`, p sent as 5 | error 43: Illegal type Int8 of third argument of function divideDecimal |
| `sum(if(k = 101, 0, u))` over a `UInt64`, p sent as 0, where 5 is due | 170380152 |
| the same with `toUInt8(0)` | 5 |
| the type of that `if` | `Variant(Int8, UInt64)`, which `sum` reads as a `UInt64` |

- What is reached is what is computed before the aggregation, an aggregate's argument and a grouping key, from the `WHERE` and from a `HAVING` that is a constant. A plain projection, an `ORDER BY`, a window, what is computed after the aggregation, and a `WHERE` in a stage below are not.
- A parameter of an unsigned type, a float, a decimal, or an integer of more than 64 bits leaves no such constant: it is unsigned, or it is written `4.`, or it is converted from a string.
- With the analyzer on, on 26.11 and on the embedded engine a literal is its own.

So a constant is written `toUInt8(n)` wherever its type matters, and the conversion is right whichever constant the literal was bound to. `collide.ts` asks it. A filter of 78 parameters of a signed type, sent as 0 to 77, that every row passes; behind it, through the public surface, every operator over every pair of thirteen types with a decimal in it, as the argument of `max` and of `sum`, as a grouping key and under `count().where`, and the mean and the wavg: 2 987 chains, and 49 more that the compiler refuses for more places than digits. Each is asked without the filter under the new analyzer, which is the answer; with it under the old analyzer, alone and with compiled expressions and with short-circuit evaluation off; and with it after every `toUInt8(n)` of the text is put back to `n`, which is the text as first written.

| | 26.8.49.6 | Embedded 26.11.1.1, 26.11.4.11 |
| :-- | :-- | :-- |
| as the printer writes them, behind the filter, under the old analyzer | 0 of 8 961 statements not the answer | 0 of 8 961: there is no old analyzer, and the setting is obsolete |
| with every constant bare | 2 797 of 2 987 chains refused (error 43) | 0 of 2 987 |

The 190 chains that pass bare write no conversion before the aggregation: the comparisons of two decimals of the same places and of a `Decimal(76, 4)` with anything, and the arithmetic, the mean and the wavg of two `Decimal(76, 4)`.

## The forms are what the printer writes (`mirror.ts`)

The experiment asks its forms as text, so that it can ask them beside the server's own operators. `mirror.ts` builds every operator through the public surface for every pair of the experiment's types, as they are and as `Nullable`, compiles it, and compares the SQL of its column with the form's: 2 816 the same, up to the names of the two variables, and 36 that both refuse (a scale past the digits).

## What the forms cost (`timing.ts`)

Seconds over 10 000 000 rows, the best of three.

| | Form | embedded 26.11.1.1 | ClickHouse 26.8.49.6 | ClickHouse 26.11.4.11 |
| :-- | :-- | --: | --: | --: |
| control | a column read and hashed | 0.23 | 0.20 | 0.24 |
| control | a Float64 quotient, as `/` of two integers is written | 0.19 | 0.21 | 0.29 |
| product | the server's own: Decimal(18, 4) * Int32 | 0.15 | 0.22 | 0.19 |
| product | chdf, in 128 bits: Decimal(18, 4) * Int32 | 0.21 | 0.28 | 0.26 |
| product | the server's own: Decimal(38, 10) * Decimal(18, 4), which wraps | 0.28 | 0.34 | 0.39 |
| product | chdf, in 256 bits and back: Decimal(38, 10) * Decimal(18, 4) | 0.32 | 0.42 | 0.43 |
| product | chdf, the same with an operand that can be NULL: 0 under the NULL | 0.40 | 0.53 | 0.50 |
| sum | the server's own: Decimal(38, 10) + Decimal(18, 4) | 0.24 | 0.30 | 0.31 |
| sum | chdf, in 256 bits and back: Decimal(38, 10) + Decimal(18, 4) | 0.31 | 0.39 | 0.41 |
| quotient | the server's own, truncated, over nullIf: Decimal(18, 4) / Int32 | 0.18 | 0.20 | 0.22 |
| quotient | chdf, in 128 bits: Decimal(18, 4) / Int32 | 0.27 | 0.33 | 0.29 |
| quotient | chdf, in 128 bits, a dividend and a divisor that can be NULL | 0.27 | 0.34 | 0.29 |
| quotient | divideDecimal for the same, in a function of its own | 5.81 | 5.05 | 2.66 |
| quotient | the server's own, truncated, over nullIf: Decimal(38, 10) / Decimal(18, 4) | 0.26 | 0.32 | 0.31 |
| quotient | chdf, in 256 bits: Decimal(38, 10) / Decimal(18, 4) | 0.66 | 0.82 | 0.51 |
| quotient | chdf, the same with a dividend that can be NULL: 0 under the NULL | 0.73 | 0.92 | 0.57 |
| quotient | chdf, by divideDecimal: Decimal(76, 20) / Decimal(18, 4) | 15.48 | 14.48 | 7.35 |
| whole division | the server's own, toward zero: intDivOrNull(Int32, Int32) | 0.06 | 0.05 | 0.05 |
| whole division | the same arithmetic with each operand written where it is read, and no function | 0.08 | 0.10 | 0.07 |
| whole division | chdf: floordiv of Int32 | 0.10 | 0.09 | 0.09 |
| whole division | chdf: mod of Int32 | 0.11 | 0.10 | 0.10 |
| comparison | the server's own: Decimal(18, 4) < Int32 | 0.14 | 0.07 | 0.09 |
| comparison | chdf: Decimal(18, 4) < Int32 | 0.35 | 0.31 | 0.21 |
| comparison | chdf: Decimal(18, 4) = Int32 | 0.50 | 0.43 | 0.31 |

- A sum or a product costs a quarter to a half more than the operator as it stands in 128 bits, and up to a third more through 256 bits and back. A value under a NULL costs a tenth to a quarter on top.
- A quotient with its guard digit and its rounding takes half as long again as the server's truncated one in 128 bits, and up to two and a half times as long in 256.
- `divideDecimal` is the one form that is slow: nine to twenty-two times the quotient above for the same operands, and 0.7 to 1.5 microseconds a row for a `Decimal(76, 20)` over a `Decimal(18, 4)`. A row pays it only for operands that wide; a decimal wavg and the mean of a decimal of more than 18 digits pay it once a group.
- `floordiv` and `mod` of an integer take up to twice the server's `intDivOrNull`. The function that writes each operand once is not what costs: the same arithmetic with each operand written where it is read takes the same time, within two hundredths of a second either way.
- A decimal beside an integer is compared in two to six times the time of the server's comparison, which fails where the integer does not fit the decimal.

A cell is the best of three runs on a machine of two cores, so a tenth of a second either way is noise.

## The full table

Each row is one form, summed over its profiles and its tables. A row counted "past 256 bits" is one whose answer 256 bits cannot hold, which is held to nothing. The server's own operators are asked row by row on the first table and many rows to a statement on the others, where one row's error fails the statement and is counted for every row in it: their counts say that an operator is wrong, and in what way, more than how often.

| Operator | Form | embedded 26.11.1.1 | ClickHouse 26.8.49.6 | ClickHouse 26.11.4.11 | What was not right |
| :-- | :-- | --: | --: | --: | :-- |
| arithmetic + | **proposed** in 128 bits, or in 256 and back | 344 560 right, 5 815 fail as due, 529 past 256 bits | 551 296 right, 9 304 fail as due, 529 past 256 bits | 344 560 right, 5 815 fail as due, 529 past 256 bits |  |
| arithmetic + | as the server takes the two | **239 404 wrong of 346 252** | **361 530 wrong of 552 988** | **239 404 wrong of 346 252** | error 407: Decimal(9, 2), Decimal(9, 2), -2.5 and -21474836.48 gave error 407 where -21474838.98 is due (embedded 26.11.1.1, defaults / Memory); another value: Decimal(9, 2), Decimal(9, 2), -2.5 and -21474836.48 gave 21474833.98 where -21474838.98 is due (embedded 26.11.1.1, decimal_check_overflow=0 / Memory); a value where the query is due to fail |
| arithmetic - | **proposed** in 128 bits, or in 256 and back | 343 060 right, 5 770 fail as due, 613 past 256 bits | 548 896 right, 9 232 fail as due, 613 past 256 bits | 343 060 right, 5 770 fail as due, 613 past 256 bits |  |
| arithmetic - | as the server takes the two | **249 888 wrong of 344 827** | **377 664 wrong of 550 663** | **249 888 wrong of 344 827** | error 407: Decimal(9, 2), Decimal(9, 2), 0 and -21474836.48 gave error 407 where 21474836.48 is due (embedded 26.11.1.1, defaults / Memory); another value: Decimal(9, 2), Decimal(9, 2), 0 and -21474836.48 gave -21474836.48 where 21474836.48 is due (embedded 26.11.1.1, decimal_check_overflow=0 / Memory); a value where the query is due to fail |
| arithmetic * | **proposed** in 128 bits, or in 256 and back | 324 290 right, 4 095 fail as due, 749 past 256 bits | 518 864 right, 6 552 fail as due, 749 past 256 bits | 324 290 right, 4 095 fail as due, 749 past 256 bits |  |
| arithmetic * | as the server takes the two | **150 789 wrong of 325 858** | **191 049 wrong of 520 432** | **150 789 wrong of 325 858** | error 407: Decimal(9, 2), Decimal(9, 2), 1.5 and 9999999.99 gave error 407 where 14999999.985 is due (embedded 26.11.1.1, defaults / Memory); another value: Decimal(9, 2), Decimal(9, 2), 1.5 and 9999999.99 gave -32385.551 where 14999999.985 is due (embedded 26.11.1.1, decimal_check_overflow=0 / Memory); error 69: Decimal(9, 2), Decimal(18, 18), 0 and 0 gave error 69 where 0 is due (26.8.49.6, defaults / Memory); a value where the query is due to fail: Decimal(9, 2), Decimal(38, 10), 1.5 and 9999999999999999999999999999.9999999999 gave 27575855478707607611517273.002198695786 where a failed query is due (26.8.49.6, defaults / Memory) |
| quotient / half away from zero | **proposed** a guard digit, over nullIf | 328 780 right, 2 120 fail as due, 310 fail at the guard digit, 747 past 256 bits | 526 048 right, 3 392 fail as due, 496 fail at the guard digit, 747 past 256 bits | 328 780 right, 2 120 fail as due, 310 fail at the guard digit, 747 past 256 bits |  |
| quotient / half away from zero | divideDecimal as it stands | **317 071 wrong of 323 357** | **509 347 wrong of 515 633** | **317 071 wrong of 323 357** | error 153: Decimal(9, 2), Decimal(9, 2), 0 and 0 gave error 153 where NULL is due (embedded 26.11.1.1, defaults / Memory); a value where the query is due to fail |
| quotient / truncated | **proposed** the same with no guard digit | 328 780 right, 2 120 fail as due, 310 fail at the guard digit, 747 past 256 bits | 526 048 right, 3 392 fail as due, 496 fail at the guard digit, 747 past 256 bits | 328 780 right, 2 120 fail as due, 310 fail at the guard digit, 747 past 256 bits |  |
| quotient / truncated | as the server divides the two | **318 144 wrong of 323 357** | **510 387 wrong of 515 633** | **318 144 wrong of 323 357** | error 153: Decimal(9, 2), Decimal(9, 2), 0 and 0 gave error 153 where NULL is due (embedded 26.11.1.1, defaults / Memory); error 407: Decimal(9, 2), Decimal(9, 2), 9999999.99 and 0 gave error 407 where NULL is due (embedded 26.11.1.1, defaults / Memory); error 69: Decimal(9, 2), Decimal(18, 4), 0 and 0 gave error 69 where NULL is due (26.8.49.6, defaults / Memory); another value; a value where the query is due to fail |
| quotient / truncated | divideDecimal as it stands | **317 075 wrong of 323 357** | **509 429 wrong of 515 633** | **317 075 wrong of 323 357** | error 153: Decimal(9, 2), Decimal(9, 2), 0 and 0 gave error 153 where NULL is due (embedded 26.11.1.1, defaults / Memory); a value where the query is due to fail; another value |
| whole division floordiv | **proposed** the server's quotient, one less where the remainder has not the divisor's sign | 25 600 right | 40 960 right | 25 600 right |  |
| whole division floordiv | intDivOrNull | **1 700 wrong of 25 600** | **2 720 wrong of 40 960** | **1 700 wrong of 25 600** | another value: Int8, Int8, 1 and -8 gave 0 where -1 is due (embedded 26.11.1.1, defaults / Memory) |
| whole division floordiv | intDiv | **25 242 wrong of 25 600** | **40 602 wrong of 40 960** | **25 242 wrong of 25 600** | error 153: Int8, Int8, 0 and 0 gave error 153 where NULL is due (embedded 26.11.1.1, defaults / Memory); another value: Int8, Int8, 1 and -8 gave 0 where -1 is due (embedded 26.11.1.1, defaults / Memory) |
| whole division mod | **proposed** the server's quotient, one less where the remainder has not the divisor's sign | 25 600 right | 40 960 right | 25 600 right |  |
| whole division mod | moduloOrNull | **1 700 wrong of 25 600** | **2 720 wrong of 40 960** | **1 700 wrong of 25 600** | another value: Int8, Int8, 1 and -8 gave 1 where -7 is due (embedded 26.11.1.1, defaults / Memory) |
| whole division mod | modulo | **25 242 wrong of 25 600** | **40 602 wrong of 40 960** | **25 242 wrong of 25 600** | error 153: Int8, Int8, 0 and 0 gave error 153 where NULL is due (embedded 26.11.1.1, defaults / Memory); another value: Int8, Int8, 1 and -8 gave 1 where -7 is due (embedded 26.11.1.1, defaults / Memory) |
| whole division mod | positiveModulo | **25 212 wrong of 25 600** | **40 572 wrong of 40 960** | **25 212 wrong of 25 600** | error 153: Int8, Int8, 0 and 0 gave error 153 where NULL is due (embedded 26.11.1.1, defaults / Memory); another value: Int8, Int8, 1 and -8 gave 1 where -7 is due (embedded 26.11.1.1, defaults / Memory) |
| comparison = | **proposed** a decimal beside an integer by its whole parts | 279 040 right, 128 past 256 bits | 446 464 right, 128 past 256 bits | 279 040 right, 128 past 256 bits |  |
| comparison = | **proposed** two decimals in 76 digits where their scales differ | 94 500 right, 115 past 256 bits | 151 200 right, 115 past 256 bits | 94 500 right, 115 past 256 bits |  |
| comparison = | as the server compares the two | **83 736 wrong of 373 783** | **175 002 wrong of 597 907** | **83 736 wrong of 373 783** | another value: Decimal(18, 4), Decimal(18, 18), -922337203685477.5808 and 0 gave 1 where 0 is due (embedded 26.11.1.1, decimal_check_overflow=0 / Memory); error 407: Decimal(9, 2), Int64, 0 and 9223372036854775807 gave error 407 where 0 is due (embedded 26.11.1.1, defaults / Memory) |
| comparison != | **proposed** a decimal beside an integer by its whole parts | 279 040 right, 128 past 256 bits | 446 464 right, 128 past 256 bits | 279 040 right, 128 past 256 bits |  |
| comparison != | **proposed** two decimals in 76 digits where their scales differ | 94 500 right, 115 past 256 bits | 151 200 right, 115 past 256 bits | 94 500 right, 115 past 256 bits |  |
| comparison != | as the server compares the two | **83 736 wrong of 373 783** | **175 002 wrong of 597 907** | **83 736 wrong of 373 783** | another value: Decimal(18, 4), Decimal(18, 18), -922337203685477.5808 and 0 gave 0 where 1 is due (embedded 26.11.1.1, decimal_check_overflow=0 / Memory); error 407: Decimal(9, 2), Int64, 0 and 9223372036854775807 gave error 407 where 1 is due (embedded 26.11.1.1, defaults / Memory) |
| comparison < | **proposed** a decimal beside an integer by its whole parts | 279 040 right, 128 past 256 bits | 446 464 right, 128 past 256 bits | 279 040 right, 128 past 256 bits |  |
| comparison < | **proposed** two decimals in 76 digits where their scales differ | 94 500 right, 115 past 256 bits | 151 200 right, 115 past 256 bits | 94 500 right, 115 past 256 bits |  |
| comparison < | as the server compares the two | **87 696 wrong of 373 783** | **192 181 wrong of 597 907** | **87 696 wrong of 373 783** | another value: Decimal(9, 2), Decimal(38, 38), -2.5 and 0 gave 0 where 1 is due (26.8.49.6, defaults / Memory); error 407 |
| comparison <= | **proposed** a decimal beside an integer by its whole parts | 279 040 right, 128 past 256 bits | 446 464 right, 128 past 256 bits | 279 040 right, 128 past 256 bits |  |
| comparison <= | **proposed** two decimals in 76 digits where their scales differ | 94 500 right, 115 past 256 bits | 151 200 right, 115 past 256 bits | 94 500 right, 115 past 256 bits |  |
| comparison <= | as the server compares the two | **87 696 wrong of 373 783** | **191 989 wrong of 597 907** | **87 696 wrong of 373 783** | another value: Decimal(9, 2), Decimal(38, 38), -2.5 and 0 gave 0 where 1 is due (26.8.49.6, defaults / Memory); error 407 |
| comparison > | **proposed** a decimal beside an integer by its whole parts | 279 040 right, 128 past 256 bits | 446 464 right, 128 past 256 bits | 279 040 right, 128 past 256 bits |  |
| comparison > | **proposed** two decimals in 76 digits where their scales differ | 94 500 right, 115 past 256 bits | 151 200 right, 115 past 256 bits | 94 500 right, 115 past 256 bits |  |
| comparison > | as the server compares the two | **87 696 wrong of 373 783** | **191 989 wrong of 597 907** | **87 696 wrong of 373 783** | another value: Decimal(9, 2), Decimal(38, 38), -2.5 and 0 gave 1 where 0 is due (26.8.49.6, defaults / Memory); error 407 |
| comparison >= | **proposed** a decimal beside an integer by its whole parts | 279 040 right, 128 past 256 bits | 446 464 right, 128 past 256 bits | 279 040 right, 128 past 256 bits |  |
| comparison >= | **proposed** two decimals in 76 digits where their scales differ | 94 500 right, 115 past 256 bits | 151 200 right, 115 past 256 bits | 94 500 right, 115 past 256 bits |  |
| comparison >= | as the server compares the two | **87 696 wrong of 373 783** | **192 181 wrong of 597 907** | **87 696 wrong of 373 783** | another value: Decimal(9, 2), Decimal(38, 38), -2.5 and 0 gave 1 where 0 is due (26.8.49.6, defaults / Memory); error 407 |
| reductions mean | **proposed** the exact sum over the count, as a quotient | 320 right | 512 right | 320 right |  |
| reductions mean | avg, as the server takes it | **200 wrong of 320** | **320 wrong of 512** | **200 wrong of 320** | not what is due: Decimal(18, 4), Int32, ordinary prices gave 1.3334333333333335 where 1.3334 is due (embedded 26.11.1.1, defaults / Memory / no key) |
| reductions wavg | **proposed** the exact sum of the products over the exact sum of the weights, as a quotient | 320 right | 512 right | 320 right |  |
| reductions wavg | avgWeighted, as the server takes it | **320 wrong of 320** | **512 wrong of 512** | **320 wrong of 320** | not what is due: Decimal(18, 4), Int32, no rows gave error 43 where NULL is due (embedded 26.11.1.1, defaults / Memory / no key) |

## Files

| File | Is |
| :-- | :-- |
| `forms.ts` | The proposed forms, as text over two operands, and the exact oracle |
| `run.ts` | Every form and the server's own operators over every pair of values; `results/<engine>.json` |
| `read.ts` | The tables of this page, from the results |
| `under.ts` | A NULL over the largest values; `results/under-<engine>.json` |
| `removed.ts` | A row the plan removes; `results/removed-<engine>.json` |
| `collide.ts` | A constant behind a filter by signed parameters; `results/collide-<engine>.json` |
| `mirror.ts` | The forms against the printer's text; `results/mirror.json` |
| `timing.ts` | What the forms cost; `results/timing-<engine>.json` |

Run on 2026-11-28 against the embedded engine (chdb, ClickHouse 26.11.1.1) and two local servers, `clickhouse/clickhouse-server:26.8` (26.8.49.6) and `:latest` (26.11.4.11).
