# E20: Decimal arithmetic, the decimal quotient, whole division and a decimal in a comparison, on every reference server

Issues #32 (A10) and #160, for decision 0045. Spec S13, S14 and S27.

**Hypothesis.** For each numeric operator there is SQL that gives what the rules say over every pair of values of every pair of types: the exact answer, or a failed query where the answer does not fit its type. It does so on the embedded engine, on 26.8 under both analyzers and on the newest release, whatever the session says of decimal overflow, of short-circuit evaluation and of compiled expressions, whether an operand can be NULL or not, and whatever a table stores under a NULL. And it writes each operand once.

**Answer.** Yes, as far as 256 bits go. Every proposed form below was right in every row, on all three engines, under every profile: no row wrong in @ROWS@ compared. A run asks every form, and beside it the operator as the server takes it, over every pair of the values of two types:

@RUNS@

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

`a` and `b` are the operands as the printer writes them, `Sa` and `Sb` their places, and an integer has none. A type's bits are the bits of the largest magnitude its storage holds: 31, 63, 127 or 255 for a decimal, and an integer's width, less one when it is signed.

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

**`mean`** of a decimal: the quotient of `sum(x)`, taken as `sum(toDecimal256(x, S))` for a column of 19 to 38 digits, by `count(x)`. **`wavg`**: the quotient of the sum of the products, each a product as above, by the sum of the weights, each 0 where either side is NULL.

## What the server's own operators do

- **`+`, `−`, `×` as they stand.** The server takes the two at the wider of their decimal widths, and an integer at the decimal's width whatever its own. A product of two `Decimal(38, S)` wraps with no error under both values of `decimal_check_overflow`; a sum of two of different places wraps where one is rescaled; `Decimal(9, 2)` times `Decimal(9, 2)` is refused past nine digits (error 407) or wraps with the check off; and a product of two scales past the digits is refused (error 69). Half of all rows and more are wrong or fail.
- **`/` as it stands** has the places of its dividend, truncated; refuses a dividend of fewer places than its divisor (error 69); and fails on a zero divisor (error 153). Over `nullIf(b, 0)` it gives NULL and divides nothing: this is what S13's **[HYP M1]** asked.
- **`divideDecimal` as it stands** fails on a zero divisor, and on a NULL one on 26.8 and the embedded engine, where a NULL is a zero underneath. On 26.8 it gives 0 for a dividend of one digit it has no zero to append to (0.01 over 1 at two places), which is why the proposed form asks it for one place more than the scale and lets the conversion truncate. With a divisor of 76 digits, and with the dividend −2^255, it is wrong on every engine: nothing mends that, and §17 says so. It takes eight to fifteen times as long as the server's division (below), which is why the proposed form uses it only where the dividend with its places added does not fit 256 bits.
- **`intDiv` and `modulo`** round toward zero and fail on a zero divisor; `intDivOrNull` and `moduloOrNull` round toward zero and are NULL there and for the least value by −1; `positiveModulo` has the sign of nothing S14 names.
- **A comparison as it stands** brings the integer to the decimal's scale in the decimal's width. Where it does not fit, the server fails (error 407), and on 26.8 at the widest integers it answers, wrongly (#160). Two decimals of different places are compared in the wider of their widths: 26.8 is wrong under its defaults where the rescaled side leaves 128 bits, and every server is with `decimal_check_overflow = 0`.
- **`avg` of a decimal** is a `Float64`, and the server has no `avgWeighted` of a decimal at all (error 43).

## A NULL keeps a value under it (`under.ts`)

A `Nullable` column keeps a value under each NULL. `if(c, NULL, x)` and `nullIf(x, y)` leave x there; an INSERT stores it, on a Memory and on a MergeTree table; `assumeNotNull` reads it back. The server's functions compute over it and put the NULL back afterwards. So a conversion that fails past its bits fails the query for a row whose answer is NULL.

The long differential run met it first: `NULL − 340282366920938463463374607431768211455`, a `Nullable(Decimal(9, 2))` and the largest `UInt128`, failed with error 407, because under the NULL the server computed 0 minus that, which does not fit 128 bits. The first run of this experiment did not, because its tables paired a NULL with one ordinary value.

`under.ts` asks it squarely. One row holds, in every `Nullable` column, a NULL over the largest value of its type, beside columns that hold those values as they are: thirteen types, every pair with a decimal in it, under `add`, `sub`, `mul`, `div`, `eq`, `lt` and `ge`, with the NULL on the left, on the right and on both, and the mean and the wavg over that one row. NULL is due every time.

| Forms | Embedded 26.11.1.1 | 26.8.49.6 | 26.11.4.11 |
| :-- | --: | --: | --: |
| as first written: the conversion over the result as it stands | 2 578 of 13 560 not NULL (error 407), on each table | not asked | not asked |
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

## The forms are what the printer writes (`mirror.ts`)

The experiment asks its forms as text, so that it can ask them beside the server's own operators. `mirror.ts` builds every operator through the public surface for every pair of the experiment's types, as they are and as `Nullable`, compiles it, and compares the SQL of its column with the form's: 2 816 the same, up to the names of the two variables, and 36 that both refuse (a scale past the digits).

## What the forms cost (`timing.ts`)

@TIMING@

## The full table

Each row is one form, summed over its profiles and its tables. A row counted "past 256 bits" is one whose answer 256 bits cannot hold, which is held to nothing.

@TABLE@

## Files

| File | Is |
| :-- | :-- |
| `forms.ts` | The proposed forms, as text over two operands, and the exact oracle |
| `run.ts` | Every form and the server's own operators over every pair of values; `results/<engine>.json` |
| `read.ts` | The table above, from those results |
| `under.ts` | A NULL over the largest values; `results/under-<engine>.json` |
| `removed.ts` | A row the plan removes; `results/removed-<engine>.json` |
| `mirror.ts` | The forms against the printer's text |
| `timing.ts` | What the forms cost; `results/timing-<engine>.json` |

Run on 2026-11-28 against the embedded engine (chdb, ClickHouse 26.11.1.1) and two local servers, `clickhouse/clickhouse-server:26.8` (26.8.49.6) and `:latest` (26.11.4.11).
