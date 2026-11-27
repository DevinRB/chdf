# E12: the raw tables
Written by `report.mjs` from `results/*.json`. The reading of them is in `../README.md`.

## The servers
Asked 2026-11-27T02:00:35Z.

|  | play.clickhouse.com | sql-clickhouse.clickhouse.com | embedded (chdb) |
| :-- | :-- | :-- | :-- |
| version | 26.12.1.396 | 26.11.1.1102 | 26.11.1.1 |
| user | `explorer` | `demo` | — |
| statements an hour, by the address they come from | 3 000 | 60 | — |
| `readonly` | 1 | 0 | 0 |
| `compatibility` | not set | `25.5` | not set |
| `cloud_mode`, and table engines | false; 63 `Replicated*` tables | true; 252 `Shared*` tables | — |
| databases, tables, columns | 4, 84, 1 458 | 42, 344, 4 151 | — |
| distinct column types | 62 | 133 | — |
| rows in all tables | 45 428 288 524 | 5 363 307 232 719 | — |
| largest table, rows | 11 581 517 103 | 3 788 887 685 303 | — |
| `max_rows_to_read`, and what happens past it | 20 000 000 000, `throw` | 1 000 000 000, `break` | — |
| `max_result_rows` | 1 000 000 | 10 000 | — |
| `enable_analyzer` | Obsolete since v26.9: the analyzer cannot be disabled anymore. Asked for 0, it is `true` | Obsolete since v26.9: the analyzer cannot be disabled anymore. Asked for 0, it is `true` | obsolete as well |

## The probes
80 statements, each a constant or a `values()` table, asked 2026-11-27T02:00:36Z of both services and 2026-11-27T02:00:52Z of the embedded engine. A statement that changes a setting is not asked of play.

### For #110

**nan-compare: NaN under every comparison, a literal list, a bound list and a bound value** (`nan-compare`)

```sql
SELECT a = a AS eq, a != a AS ne, a < a AS lt, a <= a AS le, a > a AS gt, a >= a AS ge, a < 1 AS lt_one, a > 1 AS gt_one, (a IN (nan)) AS in_literal, (a IN {l:Array(Float64)}) AS in_bound, (a NOT IN (nan)) AS not_in, (a BETWEEN 0 AND 1) AS between, a = {v:Float64} AS eq_bound, has([nan], a) AS has FROM values('a Float64', (nan))
```

Parameters: l = `[nan]`, v = `nan`

All three servers: eq `0`, ne `1`, lt `0`, le `0`, gt `0`, ge `0`, lt_one `0`, gt_one `0`, in_literal `1`, in_bound `1`, not_in `0`, between `0`, eq_bound `0`, has `0`

**nan-order: ORDER BY a ASC NULLS LAST over 1, NaN, NULL, -inf, inf, 0** (`nan-order-asc-last`)

```sql
SELECT arrayStringConcat(groupArray(ifNull(toString(a), 'NULL')), ' ') AS sorted FROM (SELECT a FROM values('a Nullable(Float64)', (1), (nan), (NULL), (-inf), (inf), (0)) ORDER BY a ASC NULLS LAST)
```

All three servers: sorted `-inf 0 1 inf nan NULL`

**nan-order: ORDER BY a DESC NULLS LAST over 1, NaN, NULL, -inf, inf, 0** (`nan-order-desc-last`)

```sql
SELECT arrayStringConcat(groupArray(ifNull(toString(a), 'NULL')), ' ') AS sorted FROM (SELECT a FROM values('a Nullable(Float64)', (1), (nan), (NULL), (-inf), (inf), (0)) ORDER BY a DESC NULLS LAST)
```

All three servers: sorted `inf 1 0 -inf nan NULL`

**nan-order: ORDER BY a ASC NULLS FIRST over 1, NaN, NULL, -inf, inf, 0** (`nan-order-asc-first`)

```sql
SELECT arrayStringConcat(groupArray(ifNull(toString(a), 'NULL')), ' ') AS sorted FROM (SELECT a FROM values('a Nullable(Float64)', (1), (nan), (NULL), (-inf), (inf), (0)) ORDER BY a ASC NULLS FIRST)
```

All three servers: sorted `NULL nan -inf 0 1 inf`

**nan-order: ORDER BY a DESC NULLS FIRST over 1, NaN, NULL, -inf, inf, 0** (`nan-order-desc-first`)

```sql
SELECT arrayStringConcat(groupArray(ifNull(toString(a), 'NULL')), ' ') AS sorted FROM (SELECT a FROM values('a Nullable(Float64)', (1), (nan), (NULL), (-inf), (inf), (0)) ORDER BY a DESC NULLS FIRST)
```

All three servers: sorted `NULL nan inf 1 0 -inf`

**nan-order: The reductions over (nan), (1), (3)** (`nan-reduce-first`)

```sql
SELECT toString(minOrNull(a)) AS min, toString(maxOrNull(a)) AS max, toString(quantileExactInclusiveOrNull(0.5)(a)) AS median, toString(avgOrNull(a)) AS mean, toString(ifNull(sum(a), 0)) AS sum, count(a) AS count, uniqExact(a) AS nunique FROM values('a Float64', (nan), (1), (3))
```

All three servers: min `1`, max `3`, median `2`, mean `nan`, sum `nan`, count `3`, nunique `3`

**nan-order: The reductions over (1), (nan), (3)** (`nan-reduce-middle`)

```sql
SELECT toString(minOrNull(a)) AS min, toString(maxOrNull(a)) AS max, toString(quantileExactInclusiveOrNull(0.5)(a)) AS median, toString(avgOrNull(a)) AS mean, toString(ifNull(sum(a), 0)) AS sum, count(a) AS count, uniqExact(a) AS nunique FROM values('a Float64', (1), (nan), (3))
```

All three servers: min `1`, max `3`, median `2`, mean `nan`, sum `nan`, count `3`, nunique `3`

**nan-order: The reductions over (1), (3), (nan)** (`nan-reduce-last`)

```sql
SELECT toString(minOrNull(a)) AS min, toString(maxOrNull(a)) AS max, toString(quantileExactInclusiveOrNull(0.5)(a)) AS median, toString(avgOrNull(a)) AS mean, toString(ifNull(sum(a), 0)) AS sum, count(a) AS count, uniqExact(a) AS nunique FROM values('a Float64', (1), (3), (nan))
```

All three servers: min `1`, max `3`, median `2`, mean `nan`, sum `nan`, count `3`, nunique `3`

**nan-order: The reductions over (nan), (nan)** (`nan-reduce-only`)

```sql
SELECT toString(minOrNull(a)) AS min, toString(maxOrNull(a)) AS max, toString(quantileExactInclusiveOrNull(0.5)(a)) AS median, toString(avgOrNull(a)) AS mean, toString(ifNull(sum(a), 0)) AS sum, count(a) AS count, uniqExact(a) AS nunique FROM values('a Float64', (nan), (nan))
```

All three servers: min `nan`, max `nan`, median `nan`, mean `nan`, sum `nan`, count `2`, nunique `1`

**zero-in: 0 against -0: eq, a literal list, a bound list, has, and a list that holds both zeros** (`zero-in`)

```sql
SELECT a = -0. AS eq, (a IN (-0.)) AS in_literal, (a IN {l:Array(Float64)}) AS in_bound, has([-0.], a) AS has, (a IN (0, -0.)) AS in_both_zeros FROM values('a Float64', (0))
```

Parameters: l = `[-0]`

All three servers: eq `1`, in_literal `0`, in_bound `0`, has `1`, in_both_zeros `1`

**zero-in: The same equality alone, in a chain of two, and in a chain of three (which the server rewrites to IN)** (`zero-or-chain`)

```sql
SELECT a = -0. AS alone, (a = -0. OR a = 1) AS chain_of_two, (a = -0. OR a = 1 OR a = 2) AS chain_of_three FROM values('a Float64', (0))
```

All three servers: alone `1`, chain_of_two `1`, chain_of_three `0`

**zero-in: The chain of three with the rewrite turned off** (`zero-or-chain-no-rewrite`)

```sql
SELECT (a = -0. OR a = 1 OR a = 2) AS chain_of_three FROM values('a Float64', (0)) SETTINGS optimize_min_equality_disjunction_chain_length = 100
```

Cloud and embedded: chain_of_three `1`

**zero-in: A list written with both zeros and no NaN, against 0, -0, NaN and 5** (`zero-in-list-closed`)

```sql
SELECT arrayStringConcat(groupArray(concat(toString(a), '=', toString(a IN (0, -0., 5)))), ' ') AS member FROM values('a Float64', (0), (-0.), (nan), (5))
```

All three servers: member `0=1 -0=1 nan=0 5=1`

**float-identity: The bits of NaN as written, as 0/0, as inf - inf and as log(-1)** (`float-identity-bits`)

```sql
SELECT hex(reinterpretAsUInt64(nan)) AS written, hex(reinterpretAsUInt64(materialize(0.) / materialize(0.))) AS zero_over_zero, hex(reinterpretAsUInt64(materialize(inf) - materialize(inf))) AS inf_minus_inf, hex(reinterpretAsUInt64(log(materialize(-1.)))) AS log_minus_one
```

- play.clickhouse.com: written `7FF8000000000000`, zero_over_zero `7FF8000000000000`, inf_minus_inf `7FF8000000000000`, log_minus_one `FFF8000000000000`
- sql-clickhouse.clickhouse.com: written `7FF8000000000000`, zero_over_zero `FFF8000000000000`, inf_minus_inf `FFF8000000000000`, log_minus_one `FFF8000000000000`
- embedded (chdb): written `7FF8000000000000`, zero_over_zero `FFF8000000000000`, inf_minus_inf `FFF8000000000000`, log_minus_one `7FF8000000000000`

**float-identity: GROUP BY over NaN as written, NaN as log(-1), 0, -0 and 1** (`float-identity-group`)

```sql
SELECT arrayStringConcat(arraySort(groupArray(concat(toString(a), ':', toString(n)))), ' ') AS groups FROM (SELECT a, count() AS n FROM (SELECT arrayJoin([nan, log(x), 0., -0., 1.]) AS a FROM (SELECT materialize(-1.) AS x)) GROUP BY a)
```

- play.clickhouse.com: groups `-0:1 0:1 1:1 nan:1 nan:1`
- sql-clickhouse.clickhouse.com: groups `-0:1 0:1 1:1 nan:1 nan:1`
- embedded (chdb): groups `-0:1 0:1 1:1 nan:2`

**float-identity: uniqExact and DISTINCT over the same five values** (`float-identity-distinct`)

```sql
SELECT uniqExact(a) AS nunique, (SELECT count() FROM (SELECT DISTINCT a FROM (SELECT arrayJoin([nan, log(x), 0., -0., 1.]) AS a FROM (SELECT materialize(-1.) AS x)))) AS distinct_rows FROM (SELECT arrayJoin([nan, log(x), 0., -0., 1.]) AS a FROM (SELECT materialize(-1.) AS x))
```

- play.clickhouse.com: nunique `5`, distinct_rows `5`
- sql-clickhouse.clickhouse.com: nunique `5`, distinct_rows `5`
- embedded (chdb): nunique `4`, distinct_rows `4`

**float-identity: Three NaNs that differ in one bit, as group keys** (`float-identity-payload`)

```sql
SELECT count() AS groups FROM (SELECT a FROM (SELECT reinterpretAsFloat64(reinterpretAsUInt64(nan) + number) AS a FROM numbers(3)) GROUP BY a)
```

All three servers: groups `3`

**float-identity: The same five values under a canonical key: if(isNaN(a), nan, a + 0)** (`float-key-canonical`)

```sql
SELECT arrayStringConcat(arraySort(groupArray(concat(toString(k), ':', toString(n)))), ' ') AS groups, any(toTypeName(k)) AS type, (SELECT uniqExact(if(isNaN(a), nan, a + 0)) FROM (SELECT arrayJoin([nan, log(x), 0., -0., 1.]) AS a FROM (SELECT materialize(-1.) AS x))) AS nunique FROM (SELECT if(isNaN(a), nan, a + 0) AS k, count() AS n FROM (SELECT arrayJoin([nan, log(x), 0., -0., 1.]) AS a FROM (SELECT materialize(-1.) AS x)) GROUP BY k)
```

All three servers: groups `0:2 1:1 nan:2`, type `Float64`, nunique `3`

**float-identity: The canonical key on a Nullable(Float64) and on a Float32** (`float-key-canonical-nullable`)

```sql
SELECT (SELECT arrayStringConcat(arraySort(groupArray(concat(ifNull(toString(k), 'NULL'), ':', toString(n)))), ' ') FROM (SELECT if(isNaN(a), nan, a + 0) AS k, count() AS n FROM values('a Nullable(Float64)', (nan), (NULL), (0), (-0.), (NULL)) GROUP BY k)) AS nullable_groups, (SELECT arrayStringConcat(arraySort(groupArray(concat(toString(k), ':', toString(n)))), ' ') FROM (SELECT if(isNaN(a), toFloat32(nan), toFloat32(a + 0)) AS k, count() AS n FROM values('a Float32', (nan), (0), (-0.), (1.5)) GROUP BY k)) AS float32_groups, toTypeName(if(isNaN(toFloat32(1)), toFloat32(nan), toFloat32(toFloat32(1) + 0))) AS float32_type
```

All three servers: nullable_groups `0:2 NULL:2 nan:1`, float32_groups `0:2 1.5:1 nan:1`, float32_type `Float32`

**signed-zero: The reductions over (-0.), (0)** (`signed-zero-minus-first`)

```sql
SELECT toString(minOrNull(a)) AS min, toString(maxOrNull(a)) AS max, toString(ifNull(sum(a), 0)) AS sum, toString(avgOrNull(a)) AS mean, toString(quantileExactInclusiveOrNull(0.5)(a)) AS median FROM values('a Float64', (-0.), (0))
```

All three servers: min `-0`, max `-0`, sum `0`, mean `0`, median `0`

**signed-zero: The reductions over (0), (-0.)** (`signed-zero-plus-first`)

```sql
SELECT toString(minOrNull(a)) AS min, toString(maxOrNull(a)) AS max, toString(ifNull(sum(a), 0)) AS sum, toString(avgOrNull(a)) AS mean, toString(quantileExactInclusiveOrNull(0.5)(a)) AS median FROM values('a Float64', (0), (-0.))
```

All three servers: min `0`, max `0`, sum `0`, mean `0`, median `0`

**signed-zero: The reductions over (-0.)** (`signed-zero-minus-only`)

```sql
SELECT toString(minOrNull(a)) AS min, toString(maxOrNull(a)) AS max, toString(ifNull(sum(a), 0)) AS sum, toString(avgOrNull(a)) AS mean, toString(quantileExactInclusiveOrNull(0.5)(a)) AS median FROM values('a Float64', (-0.))
```

All three servers: min `-0`, max `-0`, sum `0`, mean `0`, median `-0`

**signed-zero: Where a -0 comes from: rounding, ceiling, a product, a negation** (`signed-zero-sources`)

```sql
SELECT toString(round(materialize(-0.4))) AS round, toString(ceil(materialize(-0.4))) AS ceil, toString(materialize(-1.) * 0) AS product, toString(negate(materialize(0.))) AS negation
```

All three servers: round `-0`, ceil `-0`, product `-0`, negation `-0`

**enum-order: An Enum declared 'b' = 1, 'a' = 2, 'c' = -1: sorted, min, max, and the type as the server writes it** (`enum-order`)

```sql
SELECT arrayStringConcat(groupArray(toString(a)), ' ') AS sorted, toString(min(a)) AS min, toString(max(a)) AS max, toTypeName(min(a)) AS type FROM (SELECT a FROM values('a Enum8(\'b\' = 1, \'a\' = 2, \'c\' = -1)', ('a'), ('b'), ('c')) ORDER BY a ASC NULLS LAST)
```

All three servers: sorted `c b a`, min `c`, max `a`, type `Enum8('c' = -1, 'b' = 1, 'a' = 2)`

**enum-order: The same Enum compared with another Enum and with a label** (`enum-compare`)

```sql
SELECT a < b AS a_lt_b, a = 'a' AS eq_label, a < 'b' AS lt_label FROM values('a Enum8(\'b\' = 1, \'a\' = 2, \'c\' = -1), b Enum8(\'b\' = 1, \'a\' = 2, \'c\' = -1)', ('a', 'b'))
```

All three servers: a_lt_b `0`, eq_label `1`, lt_label `0`

**opaque-order: Six UUIDs sorted; whether one with the larger first half is less; min and max** (`uuid-order`)

```sql
SELECT (SELECT arrayStringConcat(groupArray(toString(a)), ' ') FROM (SELECT a FROM values('a UUID', ('00000000-0000-0002-0000-000000000001'), ('00000000-0000-0001-0000-000000000002'), ('00000002-0000-0000-0000-000000000000'), ('00000001-0000-0000-0001-000000000000'), ('00000000-0000-0000-0000-000000000000'), ('61f0c404-5cb3-11e7-907b-a6006ad3dba0')) ORDER BY a ASC NULLS LAST)) AS sorted, toUUID('00000000-0000-0002-0000-000000000001') < toUUID('00000000-0000-0001-0000-000000000002') AS larger_first_half_is_less
```

All three servers: sorted `00000000-0000-0000-0000-000000000000 00000002-0000-0000-0000-000000000000 00000000-0000-0002-0000-000000000001 00000000-0000-0001-0000-000000000002 00000001-0000-0000-0001-000000000000 61f0c404-5cb3-11e7-907b-a6006ad3dba0`, larger_first_half_is_less `1`

**opaque-order: IPv4 and IPv6 addresses sorted** (`ip-order`)

```sql
SELECT (SELECT arrayStringConcat(groupArray(toString(a)), ' ') FROM (SELECT a FROM values('a IPv4', ('10.0.0.2'), ('9.255.255.255'), ('192.168.0.1'), ('2.0.0.10')) ORDER BY a ASC NULLS LAST)) AS ipv4, (SELECT arrayStringConcat(groupArray(toString(a)), ' ') FROM (SELECT a FROM values('a IPv6', ('::2'), ('1::'), ('::ffff:10.0.0.1'), ('2001:db8::1'), ('::1:0:0:0:1')) ORDER BY a ASC NULLS LAST)) AS ipv6
```

All three servers: ipv4 `2.0.0.10 9.255.255.255 10.0.0.2 192.168.0.1`, ipv6 `::2 ::ffff:10.0.0.1 ::1:0:0:0:1 1:: 2001:db8::1`

**decimal-vs-float: Decimal(9, 2) against Float64: 0.10 and 0.1, 1.50 and 1.5, 0.30 and 0.1 + 0.2** (`decimal-vs-float`)

```sql
SELECT arrayStringConcat(groupArray(concat(toString(a), if(a = b, ' = ', if(a < b, ' < ', ' > ')), toString(b))), '; ') AS compared FROM values('a Decimal(9, 2), b Float64', ('0.10', 0.1), ('1.50', 1.5), ('0.30', 0.30000000000000004))
```

All three servers: compared `0.1 = 0.1; 1.5 = 1.5; 0.3 < 0.30000000000000004`

**decimal-vs-float: The same number 0.1 at scale 30 against the float 0.1, and its neighbours** (`decimal-vs-float-scale`)

```sql
SELECT arrayStringConcat(groupArray(concat(toString(a), if(a = b, ' =', if(a < b, ' <', ' >')))), '; ') AS against_float_one_tenth FROM values('a Decimal(38, 30), b Float64', ('0.100000000000000000000000000000', 0.1), ('0.100000000000000005551115123125', 0.1), ('0.100000000000000010000000000000', 0.1), ('0.100000000000000020000000000000', 0.1))
```

All three servers: against_float_one_tenth `0.1 <; 0.100000000000000005551115123125 =; 0.10000000000000001 =; 0.10000000000000002 >`

**decimal-vs-float: 2^53 + 1 as a Decimal and as an Int64, against the float 2^53** (`decimal-vs-float-wide`)

```sql
SELECT d = f AS decimal_equals_float, i = f AS integer_equals_float, i > f AS integer_greater, toFloat64(d) = f AS decimal_as_float_equals FROM values('d Decimal(38, 0), i Int64, f Float64', ('9007199254740993', 9007199254740993, 9007199254740992))
```

All three servers: decimal_equals_float `1`, integer_equals_float `0`, integer_greater `1`, decimal_as_float_equals `1`

**date-vs-time: The date 2026-01-01 against midnight of that day in three zones (three different instants)** (`date-vs-time`)

```sql
SELECT a = utc AS equals_utc_midnight, a = ny AS equals_new_york_midnight, a = tokyo AS equals_tokyo_midnight, toUnixTimestamp(utc) AS utc_instant, toUnixTimestamp(ny) AS new_york_instant, toUnixTimestamp(tokyo) AS tokyo_instant FROM values('a Date, utc DateTime(\'UTC\'), ny DateTime(\'America/New_York\'), tokyo DateTime(\'Asia/Tokyo\')', ('2026-01-01', '2026-01-01 00:00:00', '2026-01-01 00:00:00', '2026-01-01 00:00:00'))
```

All three servers: equals_utc_midnight `1`, equals_new_york_midnight `1`, equals_tokyo_midnight `1`, utc_instant `1767225600`, new_york_instant `1767243600`, tokyo_instant `1767193200`

**date-vs-time: The same date against noon and against the evening before, both in New York** (`date-vs-time-order`)

```sql
SELECT a < noon AS before_noon, a > evening_before AS after_the_evening_before FROM values('a Date, noon DateTime(\'America/New_York\'), evening_before DateTime(\'America/New_York\')', ('2026-01-01', '2026-01-01 12:00:00', '2025-12-31 20:00:00'))
```

All three servers: before_noon `1`, after_the_evening_before `1`

**date-vs-time: A DateTime with no zone, under a session zone of Tokyo** (`date-vs-time-session`)

```sql
SELECT a = plain AS equals_plain, toUnixTimestamp(plain) AS plain_instant, toDateTime(a, 'UTC') = ny AS stated_utc_equals_new_york, toDateTime(a, 'America/New_York') = ny AS stated_new_york_equals_new_york FROM values('a Date, plain DateTime, ny DateTime(\'America/New_York\')', ('2026-01-01', '2026-01-01 00:00:00', '2026-01-01 00:00:00')) SETTINGS session_timezone = 'Asia/Tokyo'
```

Cloud and embedded: equals_plain `1`, plain_instant `1767193200`, stated_utc_equals_new_york `0`, stated_new_york_equals_new_york `1`

**in-null-empty: x IN an empty bound list, for NULL and for 1; and under NOT** (`in-empty-bound`)

```sql
SELECT arrayStringConcat(groupArray(ifNull(toString(a IN {l:Array(Int32)}), 'NULL')), ' ') AS is_in, arrayStringConcat(groupArray(ifNull(toString(NOT (a IN {l:Array(Int32)})), 'NULL')), ' ') AS not_in, any(toTypeName(a IN {l:Array(Int32)})) AS type FROM values('a Nullable(Int32)', (NULL), (1))
```

Parameters: l = `[]`

All three servers: is_in `NULL 0`, not_in `NULL 1`, type `Nullable(UInt8)`

**in-null-empty: The same behind notEmpty(list) AND, with the list empty** (`in-empty-guarded`)

```sql
SELECT arrayStringConcat(groupArray(ifNull(toString(notEmpty({l:Array(Int32)}) AND (a IN {l:Array(Int32)})), 'NULL')), ' ') AS is_in FROM values('a Nullable(Int32)', (NULL), (1), (2))
```

Parameters: l = `[]`

All three servers: is_in `0 0 0`

**in-null-empty: The guarded form and the plain form with the list [1]** (`in-one-guarded`)

```sql
SELECT arrayStringConcat(groupArray(ifNull(toString(notEmpty({l:Array(Int32)}) AND (a IN {l:Array(Int32)})), 'NULL')), ' ') AS guarded, arrayStringConcat(groupArray(ifNull(toString(a IN {l:Array(Int32)}), 'NULL')), ' ') AS plain FROM values('a Nullable(Int32)', (NULL), (1), (2))
```

Parameters: l = `[1]`

All three servers: guarded `NULL 1 0`, plain `NULL 1 0`

**mean-overflow: The mean of two Int64 maxima: as lowered today, through Float64, and over a 128-bit sum** (`mean-overflow`)

```sql
SELECT toString(avgOrNull(a)) AS as_lowered, toString(avgOrNull(toFloat64(a))) AS through_float, toString(avgOrNull(toInt128(a))) AS over_wide_sum, toTypeName(avgOrNull(toInt128(a))) AS type FROM values('a Int64', (9223372036854775807), (9223372036854775807))
```

All three servers: as_lowered `-1`, through_float `9223372036854776000`, over_wide_sum `9223372036854776000`, type `Nullable(Float64)`

**mean-overflow: Three times 2^53 + 1, and 1: the exact mean is 6755399441055745** (`mean-exact`)

```sql
SELECT toString(avgOrNull(a)) AS as_lowered, toString(avgOrNull(toFloat64(a))) AS through_float, toString(avgOrNull(toInt128(a))) AS over_wide_sum FROM values('a Int64', (9007199254740993), (9007199254740993), (9007199254740993), (1))
```

All three servers: as_lowered `6755399441055745`, through_float `6755399441055744`, over_wide_sum `6755399441055745`

**mean-overflow: Two Int128 maxima over a 256-bit sum; two UInt256 maxima, which have nothing wider** (`mean-wider`)

```sql
SELECT (SELECT toString(avgOrNull(a)) FROM (SELECT toInt128('170141183460469231731687303715884105727') AS a FROM numbers(2))) AS int128_as_lowered, (SELECT toString(avgOrNull(toInt256(a))) FROM (SELECT toInt128('170141183460469231731687303715884105727') AS a FROM numbers(2))) AS int128_over_wide_sum, (SELECT toString(avgOrNull(a)) FROM (SELECT toUInt256('115792089237316195423570985008687907853269984665640564039457584007913129639935') AS a FROM numbers(2))) AS uint256_as_lowered, (SELECT toString(avgOrNull(toFloat64(a))) FROM (SELECT toUInt256('115792089237316195423570985008687907853269984665640564039457584007913129639935') AS a FROM numbers(2))) AS uint256_through_float
```

All three servers: int128_as_lowered `-1`, int128_over_wide_sum `1.7014118346046923e38`, uint256_as_lowered `5.78960446186581e76`, uint256_through_float `1.157920892373162e77`

**mean-overflow: The wide form over no value (S4: NULL)** (`mean-empty`)

```sql
SELECT ifNull(toString(avgOrNull(toInt128(a))), 'NULL') AS over_wide_sum FROM values('a Nullable(Int64)', (NULL))
```

All three servers: over_wide_sum `NULL`

**decimal-overflow: The sum of two Decimal(38, 10) maxima: as lowered today, and over a 76-digit sum** (`decimal-sum-overflow`)

```sql
SELECT toString(ifNull(sum(a), 0)) AS as_lowered, toTypeName(sum(a)) AS type, toString(ifNull(sum(toDecimal256(a, 10)), 0)) AS over_wide_sum, toTypeName(sum(toDecimal256(a, 10))) AS wide_type FROM values('a Decimal(38, 10)', ('9999999999999999999999999999.9999999999'), ('9999999999999999999999999999.9999999999'))
```

All three servers: as_lowered `-14028236692093846346337460743.1768211458`, type `Decimal(38, 10)`, over_wide_sum `19999999999999999999999999999.9999999998`, wide_type `Decimal(76, 10)`

**decimal-overflow: The type a decimal sum has, by the precision of its input** (`decimal-sum-types`)

```sql
SELECT toTypeName(sum(a)) AS of_9, toTypeName(sum(b)) AS of_18, toTypeName(sum(c)) AS of_19, toTypeName(sum(d)) AS of_38, toTypeName(sum(e)) AS of_76 FROM values('a Decimal(9, 2), b Decimal(18, 4), c Decimal(19, 4), d Decimal(38, 10), e Decimal(76, 0)', ('1', '1', '1', '1', '1'))
```

All three servers: of_9 `Decimal(38, 2)`, of_18 `Decimal(38, 4)`, of_19 `Decimal(38, 4)`, of_38 `Decimal(38, 10)`, of_76 `Decimal(76, 0)`

**decimal-overflow: The same two maxima added with +** (`decimal-add-overflow`)

```sql
SELECT toString(a + a) AS added FROM values('a Decimal(38, 10)', ('9999999999999999999999999999.9999999999'))
```

All three servers: **error 407**: Decimal math overflow: while executing 'FUNCTION plus(__table1.a : 1, __table1.a :: 1) -> plus(__table1.a, __table1.a) Decimal(38, 10) : 0'. (DECIMAL_

**decimal-overflow: A 76-digit sum brought back to 38 digits: one that fits, and one that does not** (`decimal-narrow-back`)

```sql
SELECT toString(toDecimal128(sum(toDecimal256(a, 10)), 10)) AS back FROM values('a Decimal(38, 10)', ('1.5'), ('2.5'))
```

All three servers: back `4`

**decimal-overflow: The same with the two maxima** (`decimal-narrow-back-overflow`)

```sql
SELECT toString(toDecimal128(sum(toDecimal256(a, 10)), 10)) AS back FROM values('a Decimal(38, 10)', ('9999999999999999999999999999.9999999999'), ('9999999999999999999999999999.9999999999'))
```

All three servers: **error 407**: Decimal convert overflow: 199999999999999999999999999999999999998 is not in range (-170141183460469231731687303715884105728, 1701411834604692317316873

### For #125

**3: {p:DateTime('UTC')} given the epoch as a number: "0"** (`datetime-param-0`)

```sql
SELECT toUnixTimestamp({p:DateTime('UTC')}) AS seconds
```

Parameters: p = `0`

All three servers: **error 41**: Cannot parse DateTime: value 0 cannot be parsed as DateTime('UTC') for query parameter 'p'. (CANNOT_PARSE_DATETIME) (version 26.12.1.396 (official bui

**3: {p:DateTime('UTC')} given 9999 s as a number: "9999"** (`datetime-param-1`)

```sql
SELECT toUnixTimestamp({p:DateTime('UTC')}) AS seconds
```

Parameters: p = `9999`

All three servers: **error 41**: Cannot parse DateTime: value 9999 cannot be parsed as DateTime('UTC') for query parameter 'p'. (CANNOT_PARSE_DATETIME) (version 26.12.1.396 (official 

**3: {p:DateTime('UTC')} given 10000 s as a number: "10000"** (`datetime-param-2`)

```sql
SELECT toUnixTimestamp({p:DateTime('UTC')}) AS seconds
```

Parameters: p = `10000`

All three servers: seconds `10000`

**3: {p:DateTime('UTC')} given the epoch as text: "1970-01-01 00:00:00"** (`datetime-param-3`)

```sql
SELECT toUnixTimestamp({p:DateTime('UTC')}) AS seconds
```

Parameters: p = `1970-01-01 00:00:00`

All three servers: seconds `0`

**3: {p:DateTime('UTC')} given 9999 s as text: "1970-01-01 02:46:39"** (`datetime-param-4`)

```sql
SELECT toUnixTimestamp({p:DateTime('UTC')}) AS seconds
```

Parameters: p = `1970-01-01 02:46:39`

All three servers: seconds `9999`

**3: {p:DateTime('UTC')} given the epoch as ISO text with Z: "1970-01-01T00:00:00Z"** (`datetime-param-5`)

```sql
SELECT toUnixTimestamp({p:DateTime('UTC')}) AS seconds
```

Parameters: p = `1970-01-01T00:00:00Z`

All three servers: **error 457**: Value 1970-01-01T00:00:00Z cannot be parsed as DateTime('UTC') for query parameter 'p' because it isn't parsed completely: only 19 of 20 bytes was par

**3: {p:DateTime64(3, 'UTC')} given the epoch as a number: "0.000"** (`datetime64-param-0`)

```sql
SELECT toUnixTimestamp64Milli({p:DateTime64(3, 'UTC')}) AS milliseconds
```

Parameters: p = `0.000`

All three servers: milliseconds `0`

**3: {p:DateTime64(3, 'UTC')} given 999 s as a number: "999.000"** (`datetime64-param-1`)

```sql
SELECT toUnixTimestamp64Milli({p:DateTime64(3, 'UTC')}) AS milliseconds
```

Parameters: p = `999.000`

All three servers: milliseconds `999000`

**3: {p:DateTime64(3, 'UTC')} given 1000 s as a number: "1000.000"** (`datetime64-param-2`)

```sql
SELECT toUnixTimestamp64Milli({p:DateTime64(3, 'UTC')}) AS milliseconds
```

Parameters: p = `1000.000`

All three servers: **error 41**: Cannot parse DateTime 1000.000: value 1000.000 cannot be parsed as DateTime64(3, 'UTC') for query parameter 'p'. (CANNOT_PARSE_DATETIME) (version 26.1

**3: {p:DateTime64(3, 'UTC')} given 9999 s as a number: "9999.000"** (`datetime64-param-3`)

```sql
SELECT toUnixTimestamp64Milli({p:DateTime64(3, 'UTC')}) AS milliseconds
```

Parameters: p = `9999.000`

All three servers: **error 41**: Cannot parse DateTime 9999.000: value 9999.000 cannot be parsed as DateTime64(3, 'UTC') for query parameter 'p'. (CANNOT_PARSE_DATETIME) (version 26.1

**3: {p:DateTime64(3, 'UTC')} given 10000 s as a number: "10000.000"** (`datetime64-param-4`)

```sql
SELECT toUnixTimestamp64Milli({p:DateTime64(3, 'UTC')}) AS milliseconds
```

Parameters: p = `10000.000`

All three servers: milliseconds `10000000`

**3: {p:DateTime64(3, 'UTC')} given half a second before the epoch, as a number: "-0.500"** (`datetime64-param-5`)

```sql
SELECT toUnixTimestamp64Milli({p:DateTime64(3, 'UTC')}) AS milliseconds
```

Parameters: p = `-0.500`

All three servers: milliseconds `500`

**3: {p:DateTime64(3, 'UTC')} given the epoch as text: "1970-01-01 00:00:00.000"** (`datetime64-param-6`)

```sql
SELECT toUnixTimestamp64Milli({p:DateTime64(3, 'UTC')}) AS milliseconds
```

Parameters: p = `1970-01-01 00:00:00.000`

All three servers: milliseconds `0`

**3: {p:DateTime64(3, 'UTC')} given 1000 s as text: "1970-01-01 00:16:40.000"** (`datetime64-param-7`)

```sql
SELECT toUnixTimestamp64Milli({p:DateTime64(3, 'UTC')}) AS milliseconds
```

Parameters: p = `1970-01-01 00:16:40.000`

All three servers: milliseconds `1000000`

**3: {p:DateTime64(3, 'UTC')} given half a second before the epoch, as text: "1969-12-31 23:59:59.500"** (`datetime64-param-8`)

```sql
SELECT toUnixTimestamp64Milli({p:DateTime64(3, 'UTC')}) AS milliseconds
```

Parameters: p = `1969-12-31 23:59:59.500`

All three servers: milliseconds `-500`

**3: {p:DateTime64(3, 'UTC')} given 1900 as text: "1900-01-01 00:00:00.000"** (`datetime64-param-9`)

```sql
SELECT toUnixTimestamp64Milli({p:DateTime64(3, 'UTC')}) AS milliseconds
```

Parameters: p = `1900-01-01 00:00:00.000`

All three servers: milliseconds `-2208988800000`

**3: The text form under a session zone of Tokyo and US date order** (`datetime-param-session`)

```sql
SELECT toUnixTimestamp({p:DateTime('UTC')}) AS epoch_seconds, toUnixTimestamp64Milli({q:DateTime64(3, 'UTC')}) AS before_epoch_ms, toUnixTimestamp({r:DateTime('UTC')}) AS march_fourth SETTINGS session_timezone = 'Asia/Tokyo', date_time_input_format = 'best_effort_us'
```

Parameters: p = `1970-01-01 00:00:00`, q = `1969-12-31 23:59:59.500`, r = `2026-03-04 05:06:07`

Cloud and embedded: epoch_seconds `0`, before_epoch_ms `-500`, march_fourth `1772600767`

**3: The text form at nanosecond precision and at the ends of both ranges** (`datetime-param-ends`)

```sql
SELECT toUnixTimestamp64Nano({n:DateTime64(9, 'UTC')}) AS one_nanosecond, toUnixTimestamp({p:DateTime('UTC')}) AS datetime_last, toUnixTimestamp64Milli({q:DateTime64(3, 'UTC')}) AS datetime64_last
```

Parameters: n = `1970-01-01 00:00:00.000000001`, p = `2106-02-07 06:28:15`, q = `2299-12-31 23:59:59.999`

All three servers: one_nanosecond `1`, datetime_last `4294967295`, datetime64_last `10413791999999`

**5: The type the server gives a comparison, a membership and a LowCardinality column** (`result-types`)

```sql
SELECT toTypeName(l = 'a') AS comparison, toTypeName(n IN (1)) AS membership_nullable, toTypeName(l) AS low_cardinality, toTypeName(lowerUTF8(l)) AS function_of_low_cardinality, toTypeName(l = 'a' AND n = 1) AS conjunction FROM values('l LowCardinality(String), n Nullable(Int32)', ('a', 1))
```

All three servers: comparison `LowCardinality(UInt8)`, membership_nullable `Nullable(UInt8)`, low_cardinality `LowCardinality(String)`, function_of_low_cardinality `LowCardinality(String)`, conjunction `Nullable(UInt8)`

### For #114

**mod: The type of a % b for every pair of integer types (144 cells)** (`mod-types`)

The same on all three servers. Rows are the dividend, columns the divisor.

| % | Int8 | Int16 | Int32 | Int64 | Int128 | Int256 | UInt8 | UInt16 | UInt32 | UInt64 | UInt128 | UInt256 |
| :-- | :-- | :-- | :-- | :-- | :-- | :-- | :-- | :-- | :-- | :-- | :-- | :-- |
| Int8 | Int16 | Int32 | Int64 | Int64 | Int128 | Int256 | Int16 | Int32 | Int64 | Int64 | Int128 | Int256 |
| Int16 | Int16 | Int32 | Int64 | Int64 | Int128 | Int256 | Int16 | Int32 | Int64 | Int64 | Int128 | Int256 |
| Int32 | Int16 | Int32 | Int64 | Int64 | Int128 | Int256 | Int16 | Int32 | Int64 | Int64 | Int128 | Int256 |
| Int64 | Int16 | Int32 | Int64 | Int64 | Int128 | Int256 | Int16 | Int32 | Int64 | Int64 | Int128 | Int256 |
| Int128 | Int16 | Int32 | Int64 | Int64 | Int128 | Int256 | Int16 | Int32 | Int64 | Int64 | Int128 | Int256 |
| Int256 | Int16 | Int32 | Int64 | Int64 | Int128 | Int256 | Int16 | Int32 | Int64 | Int64 | Int128 | Int256 |
| UInt8 | UInt8 | UInt16 | UInt32 | UInt64 | UInt128 | UInt256 | UInt8 | UInt16 | UInt32 | UInt64 | UInt128 | UInt256 |
| UInt16 | UInt8 | UInt16 | UInt32 | UInt64 | UInt128 | UInt256 | UInt8 | UInt16 | UInt32 | UInt64 | UInt128 | UInt256 |
| UInt32 | UInt8 | UInt16 | UInt32 | UInt64 | UInt128 | UInt256 | UInt8 | UInt16 | UInt32 | UInt64 | UInt128 | UInt256 |
| UInt64 | UInt8 | UInt16 | UInt32 | UInt64 | UInt128 | UInt256 | UInt8 | UInt16 | UInt32 | UInt64 | UInt128 | UInt256 |
| UInt128 | UInt8 | UInt16 | UInt32 | UInt64 | UInt128 | UInt256 | UInt8 | UInt16 | UInt32 | UInt64 | UInt128 | UInt256 |
| UInt256 | UInt8 | UInt16 | UInt32 | UInt64 | UInt128 | UInt256 | UInt8 | UInt16 | UInt32 | UInt64 | UInt128 | UInt256 |

**mod: 7 and -7 by 3 and -3: the server's remainder and quotient, positiveModulo, and the floored pair** (`mod-signs`)

```sql
SELECT arrayStringConcat(groupArray(concat(toString(a), ',', toString(b), ': % ', toString(a % b), ' intDiv ', toString(intDiv(a, b)), ' positiveModulo ', toString(positiveModulo(a, b)), ' floored mod ', toString(moduloOrNull(moduloOrNull(a, b) + b, b)), ' floored div ', toString(intDivOrNull(a - moduloOrNull(moduloOrNull(a, b) + b, b), b)))), '; ') AS pairs FROM values('a Int32, b Int32', (7, 3), (-7, 3), (7, -3), (-7, -3), (-6, 3))
```

All three servers: pairs `7,3: % 1 intDiv 2 positiveModulo 1 floored mod 1 floored div 2; -7,3: % -1 intDiv -2 positiveModulo 2 floored mod 2 floored div -3; 7,-3: % 1 intDiv -2 positiveModulo 1 floored mod -2 floored div -3; -7,-3: % -1 intDiv 2 positiveModulo 2 floored mod -1 floored div 2; -6,3: % 0 intDiv -2 positiveModulo 0 floored mod 0 floored div -2`

**mod: A zero divisor, and the smallest Int64 by -1, through the OrNull functions** (`mod-zero`)

```sql
SELECT ifNull(toString(moduloOrNull(a, b)), 'NULL') AS mod_by_zero, ifNull(toString(intDivOrNull(a, b)), 'NULL') AS div_by_zero, toTypeName(moduloOrNull(a, b)) AS mod_type, ifNull(toString(intDivOrNull(toInt64(-9223372036854775808), toInt64(-1))), 'NULL') AS smallest_by_minus_one FROM values('a Int32, b Int32', (7, 0))
```

All three servers: mod_by_zero `NULL`, div_by_zero `NULL`, mod_type `Nullable(Int64)`, smallest_by_minus_one `NULL`

**mod: The remainder of floats and of decimals, and a float by zero** (`mod-float`)

```sql
SELECT toString(materialize(-7.5) % 2) AS float_remainder, toTypeName(materialize(-7.5) % 2) AS float_type, toString(materialize(7.5) % 0.) AS float_by_zero, ifNull(toString(moduloOrNull(materialize(7.5), 0.)), 'NULL') AS float_by_zero_or_null, toString(toDecimal32('-7.50', 2) % toDecimal32('2.00', 2)) AS decimal_remainder, toTypeName(toDecimal32('-7.50', 2) % toDecimal32('2.00', 2)) AS decimal_type
```

All three servers: float_remainder `-1.5`, float_type `Float64`, float_by_zero `nan`, float_by_zero_or_null `NULL`, decimal_remainder `-1.5`, decimal_type `Decimal(9, 2)`

**built-ins: Which of the candidate server functions exist** (`functions`)

```sql
SELECT arrayStringConcat(arraySort(groupArray(name)), ' ') AS present FROM system.functions WHERE name IN ('lengthUTF8', 'length', 'lowerUTF8', 'upperUTF8', 'substringUTF8', 'substring', 'position', 'startsWith', 'endsWith', 'like', 'toStartOfInterval', 'toYear', 'toMonth', 'toDayOfMonth', 'toHour', 'toMinute', 'toSecond', 'arrayElementOrNull', 'has', 'arrayMap', 'arrayFilter', 'mapKeys', 'mapContains', 'moduloOrNull', 'intDivOrNull', 'positiveModulo', 'lagInFrame', 'isNaN')
```

All three servers: present `arrayElementOrNull arrayFilter arrayMap endsWith has intDivOrNull isNaN lagInFrame length lengthUTF8 like lowerUTF8 mapContains mapKeys moduloOrNull position positiveModulo startsWith substring substringUTF8 toDayOfMonth toHour toMinute toMonth toSecond toStartOfInterval toYear upperUTF8`

**built-ins: .str on 'Zés ÑO' (6 characters, 8 bytes): S19** (`str`)

```sql
SELECT lengthUTF8(s) AS str_len, length(s) AS bytes_len, lowerUTF8(s) AS str_lower, upperUTF8(s) AS str_upper, lower(s) AS lower_by_bytes, substringUTF8(s, 2, 3) AS str_slice, hex(substring(s, 2, 3)) AS bytes_slice, position(s, 'é') > 0 AS contains, startsWith(s, 'Zé') AS starts_with, endsWith(s, 'ÑO') AS ends_with, s LIKE 'Z_s%' AS like_one_character, s LIKE 'Z__s%' AS like_two_bytes FROM values('s String', ('Zés ÑO'))
```

All three servers: str_len `6`, bytes_len `8`, str_lower `zés ño`, str_upper `ZÉS ÑO`, lower_by_bytes `zés Ño`, str_slice `és `, bytes_slice `C3A973`, contains `1`, starts_with `1`, ends_with `1`, like_one_character `1`, like_two_bytes `0`

**built-ins: .str on NULL and on LowCardinality: the types that come back** (`str-types`)

```sql
SELECT ifNull(toString(lengthUTF8(s)), 'NULL') AS len_of_null, toTypeName(lengthUTF8(s)) AS len_type, toTypeName(lowerUTF8(l)) AS lower_of_low_cardinality, toTypeName(lengthUTF8(l)) AS len_of_low_cardinality FROM values('s Nullable(String), l LowCardinality(String)', (NULL, 'a'))
```

All three servers: len_of_null `NULL`, len_type `Nullable(UInt64)`, lower_of_low_cardinality `LowCardinality(String)`, len_of_low_cardinality `LowCardinality(UInt64)`

**built-ins: A slice that starts at index 0** (`str-slice-zero`)

```sql
SELECT substringUTF8(s, 0, 2) AS slice FROM values('s String', ('héllo'))
```

All three servers: **error 135**: Indices in strings are 1-based: while executing function substringUTF8 on arguments __table1.s String String(size = 0), 0_UInt8 UInt8 Const(size = 0, 

**built-ins: .dt parts of 2026-12-31 20:10:05 UTC, in Kolkata, in UTC, and with no zone stated** (`dt-parts`)

```sql
SELECT toYear(t, 'Asia/Kolkata') AS year, toMonth(t, 'Asia/Kolkata') AS month, toDayOfMonth(t, 'Asia/Kolkata') AS day, toHour(t, 'Asia/Kolkata') AS hour, toMinute(t, 'Asia/Kolkata') AS minute_kolkata, toMinute(t, 'UTC') AS minute_utc, toMinute(t) AS minute_unstated, toSecond(t) AS second, toTypeName(toYear(t)) AS year_type, toTypeName(toMinute(t)) AS minute_type FROM values('t DateTime(\'UTC\')', ('2026-12-31 20:10:05'))
```

All three servers: year `2027`, month `1`, day `1`, hour `1`, minute_kolkata `40`, minute_utc `10`, minute_unstated `10`, second `5`, year_type `UInt16`, minute_type `UInt8`

**built-ins: .dt.floor: the type of a bucket of 15 minutes, a day in New York, a month, and 250 ms** (`dt-floor`)

```sql
SELECT toTypeName(toStartOfInterval(t, INTERVAL 15 MINUTE)) AS minutes, toTypeName(toStartOfInterval(t, INTERVAL 1 DAY, 'America/New_York')) AS day, toTypeName(toStartOfInterval(t, INTERVAL 1 MONTH, 'UTC')) AS month, toTypeName(toStartOfInterval(t64, INTERVAL 250 MILLISECOND)) AS milliseconds, toString(toStartOfInterval(t, INTERVAL 1 MONTH, 'UTC')) AS month_value FROM values('t DateTime(\'UTC\'), t64 DateTime64(3, \'UTC\')', ('2026-12-31 20:10:05', '2026-12-31 20:10:05.123'))
```

- play.clickhouse.com: minutes `DateTime('UTC')`, day `DateTime('America/New_York')`, month `DateTime('UTC')`, milliseconds `DateTime64(3, 'UTC')`, month_value `2026-12-01 00:00:00`
- sql-clickhouse.clickhouse.com: minutes `DateTime('UTC')`, day `DateTime('America/New_York')`, month `Date`, milliseconds `DateTime64(3, 'UTC')`, month_value `2026-12-01`
- embedded (chdb): minutes `DateTime('UTC')`, day `DateTime('America/New_York')`, month `DateTime('UTC')`, milliseconds `DateTime64(3, 'UTC')`, month_value `2026-12-01 00:00:00`

**plus, minus: The type of a time or a date plus a length** (`plus-types`)

```sql
SELECT toTypeName(t + INTERVAL 300 SECOND) AS datetime_plus_seconds, toTypeName(t + INTERVAL 5 MILLISECOND) AS datetime_plus_ms, toTypeName(t64 + INTERVAL 1 NANOSECOND) AS datetime64_3_plus_ns, toTypeName(d + INTERVAL 1 DAY) AS date_plus_day, toTypeName(d + INTERVAL 1 HOUR) AS date_plus_hour, toString(d + INTERVAL 1 HOUR) AS date_plus_hour_value FROM values('t DateTime(\'UTC\'), t64 DateTime64(3, \'UTC\'), d Date', ('2026-12-31 20:10:05', '2026-12-31 20:10:05.123', '2026-12-31'))
```

All three servers: datetime_plus_seconds `DateTime('UTC')`, datetime_plus_ms `DateTime64(3, 'UTC')`, datetime64_3_plus_ns `DateTime64(9, 'UTC')`, date_plus_day `Date`, date_plus_hour `DateTime`, date_plus_hour_value `2026-12-31 01:00:00`

**built-ins: .arr on [10, 20, 30]: at 1, 9, 0 and -1; contains; map; filter** (`arr`)

```sql
SELECT length(a) AS len, ifNull(toString(arrayElementOrNull(a, 1)), 'NULL') AS at_1, ifNull(toString(arrayElementOrNull(a, 9)), 'NULL') AS at_9, ifNull(toString(arrayElementOrNull(a, 0)), 'NULL') AS at_0, ifNull(toString(arrayElementOrNull(a, -1)), 'NULL') AS at_minus_1, has(a, 20) AS contains, toString(arrayMap(v -> v + 1, a)) AS mapped, toString(arrayFilter(v -> v > 10, a)) AS filtered FROM values('a Array(UInt8)', ([10, 20, 30]))
```

All three servers: len `3`, at_1 `10`, at_9 `NULL`, at_0 `NULL`, at_minus_1 `30`, contains `1`, mapped `[11,21,31]`, filtered `[20,30]`

**built-ins: A lambda inside a lambda: the inner one shadowing the name, and each numbered by its depth** (`arr-lambda`)

```sql
SELECT toString(arrayMap(v -> arrayMap(v -> v * 2, [v, v + 1]), a)) AS shadowed, toString(arrayMap(_chdf_v0 -> arrayMap(_chdf_v1 -> _chdf_v0 + _chdf_v1, [1, 2]), a)) AS numbered FROM values('a Array(UInt8)', ([10, 20]))
```

All three servers: shadowed `[[20,22],[40,42]]`, numbered `[[11,12],[21,22]]`

**collate: The collation names the server lists, and how many are a plain word** (`collations`)

```sql
SELECT count() AS collations, countIf(match(name, '^[A-Za-z][A-Za-z0-9_]*$')) AS plain_words, max(length(name)) AS longest FROM system.collations
```

All three servers: collations `145`, plain_words `145`, longest `11`

**collate: b, B, é, z, a, Z sorted by bytes and under COLLATE 'en'** (`collate`)

```sql
SELECT (SELECT arrayStringConcat(groupArray(s), ' ') FROM (SELECT s FROM values('s String', ('b'), ('B'), ('é'), ('z'), ('a'), ('Z')) ORDER BY s ASC NULLS LAST)) AS by_bytes, (SELECT arrayStringConcat(groupArray(s), ' ') FROM (SELECT s FROM values('s String', ('b'), ('B'), ('é'), ('z'), ('a'), ('Z')) ORDER BY s ASC NULLS LAST COLLATE 'en')) AS collated
```

All three servers: by_bytes `B Z a b z é`, collated `a b B é z Z`

**built-ins: A map with the key 'a': its keys, and the value at an absent key** (`map`)

```sql
SELECT toString(mapKeys(m)) AS keys, toString(m['b']) AS at_absent, ifNull(toString(if(mapContains(m, 'b'), m['b'], NULL)), 'NULL') AS at_absent_guarded FROM values('m Map(String, UInt8)', (map('a', 1)))
```

All three servers: keys `['a']`, at_absent `0`, at_absent_guarded `NULL`

Statements whose answers differ between servers: 4. Asked of two servers and not three, because they change a setting: 3 (`zero-or-chain-no-rewrite`, `date-vs-time-session`, `datetime-param-session`); they agree. So 73 of 80 give one answer on all three. Statements refused that were expected to answer, or answered that were expected to be refused: none.

## Presence flags and the guard on the flags alone (#125 row 1, O-23)
Asked 2026-11-27T03:00:40Z. `EXPLAIN indexes = 1 SELECT sum(bid) FROM <table> WHERE <form>`: nothing is read. The table is the same currency-pair data on both services, 11 581 517 103 rows ordered by `(base, quote, datetime)`. Granules are selected/all.

| Form | play.clickhouse.com: granules | condition the key was given | sql-clickhouse.clickhouse.com: granules | condition the key was given | Must equal |
| :-- | :-- | :-- | :-- | :-- | :-- |
| specialised: base = a | 318013/1413760 | `(base in ['EUR', 'EUR'])` | 318014/1413761 | `(base in ['EUR', 'EUR'])` | — |
| specialised: base = b | 207828/1413760 | `(base in ['GBP', 'GBP'])` | 207830/1413761 | `(base in ['GBP', 'GBP'])` | — |
| specialised: base = a OR base = b | 525841/1413760 | `(base in 2-element set)` | 525842/1413761 | `(base in 2-element set)` | — |
| specialised: quote = b | 240677/1413760 | `(quote in ['USD', 'USD'])` | 240686/1413761 | `(quote in ['USD', 'USD'])` | — |
| specialised: base = a AND quote = b | 30120/1413760 | `and((quote in ['USD', 'USD']), (base in ['EUR', 'EUR']))` | 30122/1413761 | `and((quote in ['USD', 'USD']), (base in ['EUR', 'EUR']))` | — |
| beside an and, set | 318013/1413760 | `(base in ['EUR', 'EUR'])` | 318014/1413761 | `(base in ['EUR', 'EUR'])` | specialised: base = a |
| beside an and, omitted | 1413760/1413760 | `true` | 1413761/1413761 | `true` | everything |
| beside an or, set | 318013/1413760 | `(base in ['EUR', 'EUR'])` | 318014/1413761 | `(base in ['EUR', 'EUR'])` | specialised: base = a |
| beside an or, omitted | none read | `no index step: the filter is a constant` | none read | `no index step: the filter is a constant` | nothing |
| control: if(flag = 1, criterion, true) | 1413760/1413760 | `true` | 1413761/1413761 | `true` | — |
| guard before an or (1, 1) | 525841/1413760 | `or((base in ['GBP', 'GBP']), (base in ['EUR', 'EUR']))` | 525842/1413761 | `or((base in ['GBP', 'GBP']), (base in ['EUR', 'EUR']))` | specialised: base = a OR base = b |
| guard before an or (1, 0) | 318013/1413760 | `(base in ['EUR', 'EUR'])` | 318014/1413761 | `(base in ['EUR', 'EUR'])` | specialised: base = a |
| guard before an or (0, 1) | 207828/1413760 | `(base in ['GBP', 'GBP'])` | 207830/1413761 | `(base in ['GBP', 'GBP'])` | specialised: base = b |
| guard before an or (0, 0) | 1413760/1413760 | `true` | 1413761/1413761 | `true` | everything |
| guard before an and (1, 1) | 30120/1413760 | `and((quote in ['USD', 'USD']), (base in ['EUR', 'EUR']))` | 30122/1413761 | `and((quote in ['USD', 'USD']), (base in ['EUR', 'EUR']))` | specialised: base = a AND quote = b |
| guard before an and (1, 0) | 318013/1413760 | `(base in ['EUR', 'EUR'])` | 318014/1413761 | `(base in ['EUR', 'EUR'])` | specialised: base = a |
| guard before an and (0, 1) | 240677/1413760 | `(quote in ['USD', 'USD'])` | 240686/1413761 | `(quote in ['USD', 'USD'])` | specialised: quote = b |
| guard before an and (0, 0) | none read | `no index step: the filter is a constant` | none read | `no index step: the filter is a constant` | nothing |

- play.clickhouse.com, `blogs.forex` (`ReplicatedMergeTree`). A substitution left unset while its flag is 0: error 456, "Substitution `a` is not set.".
- sql-clickhouse.clickhouse.com, `forex.forex_v2` (`SharedMergeTree`). A substitution left unset while its flag is 0: error 456, "Substitution `a` is not set.".

The key columns, as `system.columns` gives them (asked 2026-11-27T05:41:54Z): `blogs.forex.base LowCardinality(String), blogs.forex.quote LowCardinality(String), default.dns.domain String`. On play.clickhouse.com the conditional form was asked again on `default.dns`, whose key is `domain String`. The two tables differ in more than the type of their key, so this shows where the form folds and not why:

| Form | Granules | Condition the key was given |
| :-- | :-- | :-- |
| specialised | 2/267491 | `(domain in ['clickhouse.com.', 'clickhouse.com.'])` |
| beside an and, set | 2/267491 | `(domain in ['clickhouse.com.', 'clickhouse.com.'])` |
| control: if(flag = 1, criterion, true) | 2/267491 | `(domain in ['clickhouse.com.', 'clickhouse.com.'])` |

Every form that names what it must equal selects exactly those granules, on both services (12 forms each).

## What each identity may change (#15), and what a browser may read
Asked 2026-11-27T02:03:51Z. A setting that was tried was asked for a value other than the one it has. The Cloud service allows 60 statements an hour, so there only `max_result_rows`, `read_overflow_mode`, `use_query_cache`, `join_use_nulls` were tried, and for the rest the answer is the `readonly` column of `system.settings`, which the tried ones agree with.

| Setting | play.clickhouse.com: value | a change is | sql-clickhouse.clickhouse.com: value | a change is |
| :-- | :-- | :-- | :-- | :-- |
| `enable_http_compression` | `1` | refused 164 | `1` | may change (not tried) |
| `output_format_arrow_compression_method` | `lz4_frame` | refused 164 | `lz4_frame` | may change (not tried) |
| `output_format_arrow_low_cardinality_as_dictionary` | `0` | refused 164 | `0` | may change (not tried) |
| `cancel_http_readonly_queries_on_client_close` | `0` | refused 164 | `1` | may change (not tried) |
| `log_comment` | `''` | refused 164 | `''` | may change (not tried) |
| `use_query_cache` | `0` | refused 164 | `0` | refused 731 |
| `send_progress_in_http_headers` | `0` | refused 164 | `0` | may change (not tried) |
| `http_write_exception_in_output_format` | `0` | refused 164 | `1` | may change (not tried) |
| `max_result_rows` | `1000000` | refused 164 | `10000` (max 10 000) | accepted |
| `result_overflow_mode` | `throw` | refused 164 | `throw` | may change (not tried) |
| `max_rows_to_read` | `20000000000` | refused 164 | `1000000000` (max 1 000 000 000) | may change (not tried) |
| `read_overflow_mode` | `throw` | refused 164 | `break` | accepted |
| `max_execution_time` | `60` | refused 164 | `60` | may change (not tried) |
| `timeout_overflow_mode` | `throw` | refused 164 | `throw` | may change (not tried) |
| `max_rows_to_group_by` | `0` | refused 164 | `0` | may change (not tried) |
| `group_by_overflow_mode` | `throw` | refused 164 | `throw` | may change (not tried) |
| `max_rows_to_sort` | `0` | refused 164 | `0` | may change (not tried) |
| `sort_overflow_mode` | `throw` | refused 164 | `throw` | may change (not tried) |
| `max_rows_in_join` | `0` | refused 164 | `0` | may change (not tried) |
| `join_overflow_mode` | `throw` | refused 164 | `throw` | may change (not tried) |
| `max_rows_in_distinct` | `0` | refused 164 | `0` | may change (not tried) |
| `distinct_overflow_mode` | `throw` | refused 164 | `throw` | may change (not tried) |
| `max_rows_in_set` | `0` | refused 164 | `0` | may change (not tried) |
| `set_overflow_mode` | `throw` | refused 164 | `throw` | may change (not tried) |
| `max_rows_to_transfer` | `0` | refused 164 | `0` | may change (not tried) |
| `transfer_overflow_mode` | `throw` | refused 164 | `throw` | may change (not tried) |
| `aggregate_functions_null_for_empty` | `0` | refused 164 | `0` | may change (not tried) |
| `join_use_nulls` | `0` | refused 164 | `0` | accepted |
| `prefer_column_name_to_alias` | `0` | refused 164 | `0` | may change (not tried) |
| `sql_compatible_division_for_integers` | `0` | refused 164 | `0` | may change (not tried) |
| `enable_analyzer` | `1` | accepted and ignored | `1` | may change (not tried) |
| `transform_null_in` | `0` | refused 164 | `0` | may change (not tried) |
| `session_timezone` | `''` | refused 164 | `''` | may change (not tried) |
| `date_time_input_format` | `best_effort` | refused 164 | `best_effort` | may change (not tried) |
| `optimize_min_equality_disjunction_chain_length` | `3` | refused 164 | `3` | may change (not tried) |
| `decimal_check_overflow` | `1` | refused 164 | `1` | may change (not tried) |
| `cast_keep_nullable` | `0` | refused 164 | `0` | may change (not tried) |
| `validate_enum_literals_in_operators` | `0` | refused 164 | `0` | may change (not tried) |
| `enable_nullable_tuple_type` | `1` | refused 164 | `0` | may change (not tried) |
| `precise_float_parsing` | `1` | refused 164 | `0` | may change (not tried) |
| `compatibility` | `''` | refused 164 | `25.5` | may change (not tried) |
| `readonly` | `1` | refused 164 | `0` | may change (not tried) |

|  | play.clickhouse.com | sql-clickhouse.clickhouse.com |
| :-- | :-- | :-- |
| settings this identity may change, of all | 15 of 2 060 | 1 893 of 1 974 |
| `use_query_cache` with every overflow mode at `throw` | refused 164 | accepted |
| headers a page of another origin may read | X-ClickHouse-Query-Id,X-ClickHouse-Summary,X-ClickHouse-Server-Display-Name,X-ClickHouse-Format,X-ClickHouse-Timezone,X-ClickHouse-Exception-Code,X-ClickHouse-Exception-Tag | X-ClickHouse-Query-Id,X-ClickHouse-Summary,X-ClickHouse-Server-Display-Name,X-ClickHouse-Format,X-ClickHouse-Timezone,X-ClickHouse-Exception-Code,X-ClickHouse-Exception-Tag |
| `access-control-allow-origin` | `*` | `*` |
| a failed query under `wait_end_of_query=1` | HTTP 500, exception code 395, tag (present) | HTTP 500, exception code 395, tag (present) |
| response compression, unasked | `br` | `br` |
| `Authorization: Bearer` with a token that is none | HTTP 403: Invalid authentication: 'Bearer' HTTP Authorization scheme is not supported. (AUTHENTICATION_FAILED) | HTTP 400: JWT decoding error: invalid token supplied. (BAD_ARGUMENTS) |
| hosts that answered, of the requests that asked | 1 of 2 | 1 of 4 |
| `clusterAllReplicas` | refused 497 | refused 497 |

## The mean of a timestamp on the hosted trades table (#110, `mean-overflow`)
Asked 2026-11-27T03:00:39Z of `stockhouse.trades` on the Cloud service, `WHERE sym IN ('NVDA', 'TSLA', 'AAPL')`: 13 754 692 rows, the same in each of 4 runs of one statement (the exact sum did not move). `t` is a `UInt64` of milliseconds.

|  | Value | As a date |
| :-- | --: | :-- |
| first and last `t` | 1 758 889 611 119 to 1 795 643 244 377 | 2025-09-26 to 2026-11-25 |
| the exact sum | 24 457 403 940 803 735 360 |  |
| 2^64 | 18 446 744 073 709 551 616 |  |
| the sum in 64 bits | 6 010 659 867 094 183 744 |  |
| the exact mean | 1778113529608.931654 | 2026-05-07 |
| `avgOrNull(t)`, as `mean` is lowered today | 436989782620.6638 | 1983-11-06 |
| `avgOrNull(toUInt128(t))`, 4 runs | 1778113529608.9316 | 2026-05-07 |
| `avgOrNull(toFloat64(t))`, 4 runs | 1778113529608.932, 1778113529608.9316 | 2026-05-07 |

What each form costs where nothing is read from disk: 100 million generated integers, in milliseconds by the server's own clock. The services are shared, so the fastest run is the figure and every run is shown.

| Form | play.clickhouse.com: fastest | every run | sql-clickhouse.clickhouse.com: fastest | every run |
| :-- | --: | :-- | --: | :-- |
| as lowered | 46 | 46, 46, 46, 50, 55, 50, 62 | 66 | 66, 66 |
| through Float64 | 69 | 117, 71, 74, 71, 69, 71, 77 | 108 | 110, 108 |
| over a 128-bit sum | 164 | 214, 167, 166, 171, 172, 171, 164 | 204 | 207, 204 |

## The two formulas of `pctChange` on real prices (#114)
One hour of `stockhouse.trades`, 2026-11-25T15:00:00.000Z to 2026-11-25T16:00:00.000Z, in the order t, q, i within a symbol. A pair is a trade and the one before it. The two formulas are `p / prev - 1` and `(p - prev) / prev`.

| Symbol | Pairs | Price moved | The two formulas give different floats | Within a factor of two | Largest relative difference | Median | Largest change |
| :-- | --: | --: | --: | --: | --: | --: | --: |
| NVDA | 4 310 | 2 198 | 2 195 | 4 310 | 3.2e-12 | 3.3e-13 | 0.35 % |
| SPY | 35 114 | 20 672 | 20 651 | 35 114 | 7.6e-10 | 1.3e-12 | 0.46 % |

## A float sent as text, under each server's `precise_float_parsing` (L8, decision 0023)
Asked 2026-11-27T02:00:43Z: 600 `Float64` values from a fixed generator, bound as `{l:Array(Float64)}` in their shortest decimal text, compared by the bits the server says it received.

|  | play.clickhouse.com | sql-clickhouse.clickhouse.com |
| :-- | :-- | :-- |
| `precise_float_parsing` | true | false |
| arrived as another value | 0 of 600 | 0 of 600 |

## chdf's pull against the two catalogs (#120)
Asked 2026-11-27T03:01:29Z: the three statements of `src/pull.ts` over every database but the system ones, then `snapshotOf()` and `catalog()`. The limit of `catalog()` is 1 000 000 counted entries.

|  | play.clickhouse.com | sql-clickhouse.clickhouse.com |
| :-- | :-- | :-- |
| the tables statement | 84 rows, 63 898 bytes, 68 ms | 324 rows, 248 498 bytes, 81 ms |
| the columns statement | 1 458 rows, 94 538 bytes, 52 ms | 4 151 rows, 289 001 bytes, 37 ms |
| the dictionaries statement | **error 497**: needs `SELECT ON system.dictionaries` | **error 497**: needs `SELECT ON system.dictionaries` |
| dictionaries the same identity sees in `system.tables`, with a definition it can read, and their columns in `system.columns` | 0, 0, 0 | 19, 19, 55 |
| `snapshotOf()` read | every table | every table |
| `catalog()` on the snapshot as pulled | loaded in 26 ms | E-IR: The snapshot was refused: the table "search_stackoverflow" with no column. Write the snapshot again with this version's chdf pull. |
| tables with no column | none | stackoverflow.search_stackoverflow (View) |
| `catalog()` without them | loaded in 16 ms | loaded in 21 ms |
| the snapshot as JSON | 353 734 bytes | 1 061 417 bytes |
| copies of it that load before `E-CATALOG-SIZE` | 228, which is 332 424 columns | 77, which is 315 161 columns |
| tables, columns | 84, 1 458 | 324, 4 093 |
| engines | ReplicatedMergeTree 56, Proxy 18, ReplicatedReplacingMergeTree 7, View 3 | SharedMergeTree 198, MaterializedView 54, SharedAggregatingMergeTree 20, SharedSummingMergeTree 19, SharedReplacingMergeTree 13, URL 12, View 3, S3Queue 2, Null 2, SharedCollapsingMergeTree 1 |
| opaque columns, by the head of the type | 3: MultiPolygon 1, Point 1, JSON 1 | 103: AggregateFunction(…) 49, SimpleAggregateFunction(…) 24, Dynamic 12, JSON 9, JSON(…) 5, Point 3, MultiPolygon 1 |
| `LowCardinality` columns | 183 | 686 |
| nullable columns | 19 | 275 |
| float columns | 147 | 196 |
| integer columns, and unsigned among them | 527, 263 | 1 363, 969 |
| Enum columns, by how they are numbered | 24: 0..n-1 12, 1..n 9, another numbering 3 | 73: 0..n-1 42, 1..n 23, another numbering 8 |
| an Enum not numbered 1..n | `blogs.noaa.weatherType: Enum8('Normal' = 0, 'Fog' = 1, 'Heavy Fog' = 2, 'Thunder' = 3, 'Small Hail' = 4, 'Hail' = 5, 'Gl` | `geo.cell_towers.radio: Enum8('' = 0, 'CDMA' = 1, 'GSM' = 2, 'LTE' = 3, 'NR' = 4, 'UMTS' = 5)` |
| columns with a closed list; inferred dimensions | 49; 232 | 99; 785 |
| constraints, recognised, and their shapes | 0, 0: none | 8, 0: CHECK length(embedding) = 32 8 |
| sorting-key entries that are expressions | 0 | 43, such as `toDate(created_at)`, `toStartOfMinute(time)`, `toStartOfHour(time)` |
| columns named with a dot | 0 | 111 |
| tables whose name begins with a dot | none | none |
| rows of the largest table | 11 581 517 103 | 3 788 887 685 303 |

### chdf, used on the catalog it pulled
One chain on the Cloud catalog's own table, compiled by chdf from the snapshot and run on the service:

```ts
catalog.db.stockhouse.trades.filter((r) => r.sym.isIn(["NVDA", "TSLA", "AAPL"])).agg((r) => ({ trades: count(), first_t: r.t.min(), last_t: r.t.max(), mean_t: r.t.mean() }))
```

```sql
SELECT count() AS `trades`, minOrNull(_chdf_0.`t`) AS `first_t`, maxOrNull(_chdf_0.`t`) AS `last_t`, avgOrNull(_chdf_0.`t`) AS `mean_t` FROM `stockhouse`.`trades` AS _chdf_0 WHERE (_chdf_0.`sym` IN ({_chdf_p0:String}, {_chdf_p1:String}, {_chdf_p2:String}))
```

Parameters: _chdf_p0 = `NVDA` as `String`, _chdf_p1 = `TSLA` as `String`, _chdf_p2 = `AAPL` as `String`. Plan hash `f0f6ed98be2643648667e5f8a7049156`.

Answer: trades `13754692`, first_t `1758889611119`, last_t `1795643244377`, mean_t `436989782620.6638`. As dates: first 2025-09-26, last 2026-11-25, mean 1983-11-06.

## What `compatibility` holds back on the Cloud service
Asked 2026-11-27T03:03:50Z. The service has `compatibility = '25.5'`. The embedded engine (26.11.1.1) lists 767 session settings whose default changed after that version; 753 of them exist on the service, and **282 have another value there than the embedded engine's default**. The whole list is in `compatibility.json`. Those that touch a type, a parse or a result:

The answer of the probes that differs for it is the type of a month bucket. On the embedded engine, by `compatibility`: not set gives `DateTime('UTC')`, `25.5` gives `Date`, `26.8` gives `Date`. The setting behind it is `to_start_of_interval_preserves_argument_type`, whose default went from 0 to 1 in 26.11: so the 26.8 baseline answers as the Cloud service does.

| Setting | Cloud service | Embedded default | Changed in | Why it changed |
| :-- | :-- | :-- | :-- | :-- |
| `cast_string_to_date_time_mode` | `basic` | `best_effort` | 26.5 | Better usability |
| `count_matches_stop_at_empty_match` | `1` | `0` | 25.6 | New setting. |
| `use_legacy_to_time` | `1` | `0` | 26.7 | Use the new `toTime` function (converting values to the `Time` data type) by default instead of the legacy `to |
| `output_format_json_quote_64bit_integers` | `1` | `0` | 25.8 | Disable quoting of the 64 bit integers in JSON by default |
| `schema_inference_make_columns_nullable` | `1` | `3` | 25.10 | Take nullability information from Parquet/ORC/Arrow metadata by default, instead of making everything nullable |
| `http_write_exception_in_output_format` | `1` | `0` | 25.11 | Changed for consistency across formats |
| `check_conversion_from_numbers_to_enum` | `0` | `1` | 26.1 | New setting |
| `enable_nullable_tuple_type` | `0` | `1` | 26.9 | `Nullable(Tuple)` is now GA. This also applies to the alias `allow_experimental_nullable_tuple_type`. |
| `use_variant_as_common_type` | `0` | `1` | 26.1 | Improves usability. |
| `use_variant_default_implementation_for_comparisons` | `0` | `1` | 26.1 | Enable default implementation for Variant type in comparison functions |
| `ignore_format_null_for_explain` | `0` | `1` | 26.2 | FORMAT Null is now ignored for EXPLAIN queries by default |
| `output_format_arrow_date_as_uint16` | `1` | `0` | 26.2 | Write Date as Arrow DATE32 instead of plain UInt16 by default. |
| `allow_nullable_tuple_in_extracted_subcolumns` | `0` | `1` | 26.9 | `Nullable(Tuple)` is now GA: a `Tuple` subcolumn extracted from a `Tuple`, `Variant`, `Dynamic` or `JSON` colu |
| `optimize_dictget_tuple_element` | `0` | `1` | 26.5 | Rewrite tupleElement(dictGet(..., tuple_of_attrs, ...), N) into a single-attribute dictGet call. |
| `precise_float_parsing` | `0` | `1` | 26.7 | Use the precise (closest-representable) float parsing algorithm by default, now that it is faster than the pre |
| `validate_group_by_all_key_types` | `0` | `1` | 26.9 | The validation of the key types that `GROUP BY ALL` expands the `SELECT` expressions into is kept under `compa |
| `input_format_read_datetime_number_as_raw_value` | `1` | `0` | 26.8 | From 26.8, an unquoted number for a `DateTime`/`DateTime64` column in the `JSON` and `Values`/`Quoted` paths ( |
| `array_count_legacy_uint32_result` | `1` | `0` | 26.10 | `arrayCount` now returns `UInt64` instead of `UInt32`, so that the result is exact for arrays with more than ` |
| `optimize_rewrite_array_filter_length_to_array_count` | `0` | `1` | 26.10 | New setting to rewrite `length(arrayFilter(func, arr))` into `arrayCount(func, arr)`, which does not build the |

## Asked by name, after an audit
Asked 2026-11-27T05:41:54Z, one statement to each service. The first write-up spoke of these from exploratory statements that were not kept.

|  | play.clickhouse.com | sql-clickhouse.clickhouse.com |
| :-- | :-- | :-- |
| `to_start_of_interval_preserves_argument_type` is listed in `system.settings` | `1` | `0` |
| its value | `1` | — |
| changed from its default | `0` | — |
| the type of a month bucket | `DateTime('UTC')` | `Date` |
| tables with a dot in the name | `0` | `1` |
| databases with a dot in the name | `0` | `0` |
| those tables | — | `SharedSummingMergeTree: .inner_id.<uuid>` |
| columns with a dot in the name | `0` | `111` |
| of those, arrays | `0` | `102` |
| the prefixes they share | `0` | `25` |
| the types of the rest | — | `LowCardinality \| String` |
| the sorting key of `stockhouse.trades` | — | `sym, t - (t % 60000)` |
| the engine of `stackoverflow.search_stackoverflow` | — | `View` |
| its definition holds `{text:String}` | — | `1` |
| columns `system.columns` lists for it | `0` | `0` |
| the key columns of the tables the flags were measured on | `blogs.forex.base LowCardinality(String), blogs.forex.quote LowCardinality(String), default.dns.domain String` | `forex.forex_v2.base LowCardinality(String), forex.forex_v2.quote LowCardinality(String)` |

## On the embedded engine alone
Run 2026-11-27T06:06:09Z on 26.11.1.1, by `local.ts`. No hosted service is asked. Each part widens something the hosted run tried on a few points.

### An instant as a parameter (#125 row 3, #109)

| Sent as a number | Tried | Whole seconds refused | Read as another instant |
| :-- | :-- | :-- | :-- |
| `{p:DateTime('UTC')}` | 10 011 | 0 to 9999, every one | none |
| `{p:DateTime64(3, 'UTC')}` | 20 022 | 1000 to 9999, every one | none |

Before the epoch, as a number in `{p:DateTime64(3, 'UTC')}`, in milliseconds as read: `-0.001` is 1, `-0.500` is 500, `-0.999` is 999, `-1.000` is -1000, `-1.500` is -1500, `-999.000` is -999000, `-1000.000` is -1000000, `-9999.000` is -9999000, `-10000.000` is -10000000, `-86400.000` is -86400000.

| Instant | ms | As text, `DateTime64(3)` | As a number, `DateTime64(3)` | As text, `DateTime`, in seconds |
| :-- | :-- | :-- | :-- | :-- |
| 0001-01-01T00:00:00.000Z | -62135596800000 | -62135596800000 | -62135596800000 | 0 |
| 1000-01-01T00:00:00.000Z | -30610224000000 | -30610224000000 | -30610224000000 | 0 |
| 1677-09-21T00:12:43.145Z | -9223372036855 | -9223372036855 | -9223372036855 | — |
| 1899-12-31T23:59:59.999Z | -2208988800001 | -2208988800001 | -2208988800001 | — |
| 1900-01-01T00:00:00.000Z | -2208988800000 | -2208988800000 | -2208988800000 | 0 |
| 1969-12-31T23:59:59.999Z | -1 | -1 | 1 | — |
| 1970-01-01T00:00:00.000Z | 0 | 0 | 0 | 0 |
| 1970-01-01T00:16:40.000Z | 1000000 | 1000000 | error 41 | 1000 |
| 1970-01-01T02:46:39.999Z | 9999999 | 9999999 | error 41 | — |
| 2038-01-19T03:14:08.000Z | 2147483648000 | 2147483648000 | 2147483648000 | 2147483648 |
| 2106-02-07T06:28:15.000Z | 4294967295000 | 4294967295000 | 4294967295000 | 4294967295 |
| 2262-04-11T23:47:16.854Z | 9223372036854 | 9223372036854 | 9223372036854 | — |
| 2299-12-31T23:59:59.999Z | 10413791999999 | 10413791999999 | 10413791999999 | — |
| 2300-01-01T00:00:00.000Z | 10413792000000 | 10413792000000 | 10413792000000 | 4294967295 |
| 3000-01-01T00:00:00.000Z | 32503680000000 | 32503680000000 | 32503680000000 | 4294967295 |
| 9999-12-31T23:59:59.999Z | 253402300799999 | 253402300799999 | 253402300799999 | — |

As text, 7 000 instants (5 000 between 1900-01-01 and 2299-12-31, with seed 12, and 2 000 inside the first 10 000 seconds): misread 0. Under 4 session zones (`UTC`, `Asia/Tokyo`, `America/New_York`, `Asia/Kolkata`) and 3 values of `date_time_input_format` (`basic`, `best_effort`, `best_effort_us`), 120 cells: moved none.

The control: the text `2026-03-04 05:06:07` in `{p:DateTime}`, a slot with no zone, read as seconds by session zone: UTC 1772600767, Asia/Tokyo 1772568367, America/New_York 1772618767, Asia/Kolkata 1772580967.

### A parameter typed in UTC beside a column of another zone, or of none (#125 row 3)
6 400 rows, one a minute, in four tables each ordered by one of the columns, 100 granules each. The instant is 2026-01-03 05:20:00.000 UTC, the 3 201st of 6 400 rows. The session is `America/New_York`. Rows are those from the instant on.

| Key column | By arithmetic | Text, slot typed in UTC: rows | granules | A number, slot of the column's type, as today: rows | granules | Text, slot of the column's type: rows |
| :-- | :-- | :-- | :-- | :-- | :-- | :-- |
| `DateTime` | 3200 | 3200 | 51/100 | 3200 | 51/100 | 2900 |
| `DateTime('Asia/Tokyo')` | 3200 | 3200 | 51/100 | 3200 | 51/100 | 3740 |
| `DateTime64(3)` | 3200 | 3200 | 51/100 | 3200 | 51/100 | 2900 |
| `DateTime64(6, 'America/New_York')` | 3200 | 3200 | 51/100 | 3200 | 51/100 | 2900 |

### The floored pair, from the server's truncating pair (#114 row 4)
Against exact arithmetic. NULL is expected on a zero divisor and for the one pair whose quotient the type cannot hold.

```
mod      = toInt8(if(((moduloOrNull(a, b) != 0) AND ((moduloOrNull(a, b) < 0) != (b < 0))), moduloOrNull(a, b) + b, moduloOrNull(a, b)))
floordiv = toInt8(intDivOrNull(a, b) - ((moduloOrNull(a, b) != 0) AND ((moduloOrNull(a, b) < 0) != (b < 0))))
```

| Pairs | Count | Zero divisors, NULL | `mod` wrong | `floordiv` wrong | The form first proposed, wrong | Types | Noted |
| :-- | :-- | :-- | :-- | :-- | :-- | :-- | :-- |
| Int8, every pair | 65 536 | 256 | none | none | 0 | Nullable(Int8), Nullable(Int8) | floordiv(-128, -1) is 128, which the type does not hold: NULL is expected of both |
| UInt8, every pair | 65 536 | 256 | none | none | not run: unsigned | Nullable(UInt8), Nullable(UInt8) | — |
| Int8, at its ends | 169 | 13 | none | none | 0 | Nullable(Int8), Nullable(Int8) | floordiv(-128, -1) is 128, which the type does not hold: NULL is expected of both |
| UInt8, at its ends | 81 | 9 | none | none | not run: unsigned | Nullable(UInt8), Nullable(UInt8) | — |
| Int16, at its ends | 169 | 13 | none | none | 0 | Nullable(Int16), Nullable(Int16) | floordiv(-32768, -1) is 32768, which the type does not hold: NULL is expected of both |
| UInt16, at its ends | 81 | 9 | none | none | not run: unsigned | Nullable(UInt16), Nullable(UInt16) | — |
| Int32, at its ends | 169 | 13 | none | none | 0 | Nullable(Int32), Nullable(Int32) | floordiv(-2147483648, -1) is 2147483648, which the type does not hold: NULL is expected of both |
| UInt32, at its ends | 81 | 9 | none | none | not run: unsigned | Nullable(UInt32), Nullable(UInt32) | — |
| Int64, at its ends | 169 | 13 | none | none | 18, such as -9223372036854775807, -9223372036854775808: 1, not -9223372036854775807 | Nullable(Int64), Nullable(Int64) | floordiv(-9223372036854775808, -1) is 9223372036854775808, which the type does not hold: NULL is expected of both |
| UInt64, at its ends | 81 | 9 | none | none | not run: unsigned | Nullable(UInt64), Nullable(UInt64) | — |
| Int128, at its ends | 169 | 13 | none | none | 18, such as -170141183460469231731687303715884105727, -170141183460469231731687303715884105728: 1, not -170141183460469231731687303715884105727 | Nullable(Int128), Nullable(Int128) | floordiv(-170141183460469231731687303715884105728, -1) is 170141183460469231731687303715884105728, which the type does not hold: NULL is expected of both |
| UInt128, at its ends | 81 | 9 | none | none | not run: unsigned | Nullable(UInt128), Nullable(UInt128) | — |
| Int256, at its ends | 169 | 13 | none | none | 18, such as -57896044618658097711785492504343953926634992332820282019728792003956564819967, -57896044618658097711785492504343953926634992332820282019728792003956564819968: 1, not -57896044618658097711785492504343953926634992332820282019728792003956564819967 | Nullable(Int256), Nullable(Int256) | floordiv(-57896044618658097711785492504343953926634992332820282019728792003956564819968, -1) is 57896044618658097711785492504343953926634992332820282019728792003956564819968, which the type does not hold: NULL is expected of both |
| UInt256, at its ends | 81 | 9 | none | none | not run: unsigned | Nullable(UInt256), Nullable(UInt256) | — |

Where the quotient leaves the type, the server's own pair: `intDivOrNull(toInt8(-128), toInt8(-1))` is NULL; `moduloOrNull(toInt8(-128), toInt8(-1))` is NULL; `intDivOrNull(toInt64('-9223372036854775808'), toInt64(-1))` is NULL; `moduloOrNull(toInt64('-9223372036854775808'), toInt64(-1))` is NULL.

A float, −7.5 by 2: server intDivOrNull `-3`, its type `Nullable(Int64)`, server remainder `-1.5`, floor of the quotient `-4`, floor type `Float64`, what the floor leaves `0.5`. A decimal, −7.50 by 2.00: **error 43**: Illegal types Decimal(18, 2) and Decimal(18, 2) of arguments of function intDivOrNull: In scope SELECT toString(intDivOr.

### The guard on the flags alone, in its position (#125 row 1)
8 192 rows, 64 symbols of one granule each, ordered by (sym, venue). Each guard stands where it belongs: the `or` as the whole filter, which is beside an `and`; the `and` beside an `or` with one fixed neighbour, `sym = 'S60'`. Rows, sum and granules.

| Shape | Flags | Must equal | Specialised | Direct query | Parameterized view |
| :-- | :-- | :-- | :-- | :-- | :-- |
| an or of two optional criteria, beside an and | (1, 1) | `(sym = 'S07') OR (sym = 'S40')` | 256 rows, sum 786304; 4/64 | 256 rows, sum 786304; 4/64 | 256 rows, sum 786304; 4/64 |
| an and of two optional criteria, beside an or | (1, 1) | `(sym = 'S60') OR ((sym = 'S07') AND (venue = 'V2'))` | 160 rows, sum 1022384; 4/64 | 160 rows, sum 1022384; 4/64 | 160 rows, sum 1022384; 4/64 |
| an or of two optional criteria, beside an and | (1, 0) | `(sym = 'S07')` | 128 rows, sum 122816; 2/64 | 128 rows, sum 122816; 2/64 | 128 rows, sum 122816; 2/64 |
| an and of two optional criteria, beside an or | (1, 0) | `(sym = 'S60') OR (sym = 'S07')` | 256 rows, sum 1113984; 4/64 | 256 rows, sum 1113984; 4/64 | 256 rows, sum 1113984; 4/64 |
| an or of two optional criteria, beside an and | (0, 1) | `(sym = 'S40')` | 128 rows, sum 663488; 2/64 | 128 rows, sum 663488; 2/64 | 128 rows, sum 663488; 2/64 |
| an and of two optional criteria, beside an or | (0, 1) | `(sym = 'S60') OR (venue = 'V2')` | 2144 rows, sum 9163216; 64/64 | 2144 rows, sum 9163216; 64/64 | 2144 rows, sum 9163216; 64/64 |
| an or of two optional criteria, beside an and | (0, 0) | `no criterion` | 8192 rows, sum 33550336; 64/64 | 8192 rows, sum 33550336; 64/64 | 8192 rows, sum 33550336; 64/64 |
| an and of two optional criteria, beside an or | (0, 0) | `(sym = 'S60')` | 128 rows, sum 991168; 2/64 | 128 rows, sum 991168; 2/64 | 128 rows, sum 991168; 2/64 |

The rule in general, on trees of `and`, `or` and `not` over the same table. Each tree is the whole filter, so it stands beside an `and`. Every set of its parameters is compared with the predicate S26 leaves, in rows and in granules, as a direct query and through a parameterized view. `a` stands for the flag of the parameter `{a}`.

| Tree | Written | Sets | Rows that differ | Granules that differ | View: rows | View: granules | Nothing read, said two ways |
| :-- | :-- | :-- | :-- | :-- | :-- | :-- | :-- |
| `or(a, b)` | `(((a = 0) AND (b = 0)) OR ((a = 1 AND (sym = {a})) OR (b = 1 AND (sym = {b}))))` | 4 | none | none | none | none | 0 |
| `and(a, c)` | `((a = 0 OR (sym = {a})) AND (c = 0 OR (venue = {c})))` | 4 | none | none | none | none | 0 |
| `not(or(a, b))` | `(NOT ((a = 1 AND (sym = {a})) OR (b = 1 AND (sym = {b}))))` | 4 | none | none | none | none | 0 |
| `not(and(a, c))` | `(NOT (((a = 1) OR (c = 1)) AND ((a = 0 OR (sym = {a})) AND (c = 0 OR (venue = {c})))))` | 4 | none | none | none | none | 0 |
| `or(or(a, b), d)` | `((((a = 0) AND (b = 0)) AND (d = 0)) OR (((a = 1 AND (sym = {a})) OR (b = 1 AND (sym = {b}))) OR (d = 1 AND (sym = {d}))))` | 8 | none | none | none | none | 0 |
| `or(a, b, d)` | `(((a = 0) AND (b = 0) AND (d = 0)) OR ((a = 1 AND (sym = {a})) OR (b = 1 AND (sym = {b})) OR (d = 1 AND (sym = {d}))))` | 8 | none | none | none | none | 0 |
| `or(fixed, and(a, c))` | `((sym = 'S60') OR (((a = 1) OR (c = 1)) AND ((a = 0 OR (sym = {a})) AND (c = 0 OR (venue = {c})))))` | 4 | none | none | none | none | 0 |
| `or(a, fixed)` | `((a = 1 AND (sym = {a})) OR (sym = 'S60'))` | 2 | none | none | none | none | 0 |
| `or(one criterion of f and g, d)` | `(((f = 0 OR g = 0) AND (d = 0)) OR ((f = 1 AND (g = 1 AND (sym = concat({f}, {g})))) OR (d = 1 AND (sym = {d}))))` | 8 | none | none | none | none | 0 |
| `or(and(a, c), d)` | `((((a = 0) AND (c = 0)) AND (d = 0)) OR ((((a = 1) OR (c = 1)) AND ((a = 0 OR (sym = {a})) AND (c = 0 OR (venue = {c})))) OR (d = 1 AND (sym = {d}))))` | 8 | none | none | none | none | 0 |
| `and(or(a, b), or(d, e))` | `((((a = 0) AND (b = 0)) OR ((a = 1 AND (sym = {a})) OR (b = 1 AND (sym = {b})))) AND (((d = 0) AND (e = 0)) OR ((d = 1 AND (sym = {d})) OR (e = 1 AND (venue = {e})))))` | 16 | none | none | none | none | 2 |
| `and(or(a, b), not(or(d, e)))` | `((((a = 0) AND (b = 0)) OR ((a = 1 AND (sym = {a})) OR (b = 1 AND (sym = {b})))) AND (NOT ((d = 1 AND (sym = {d})) OR (e = 1 AND (venue = {e})))))` | 16 | none | none | none | none | 0 |

The last column counts sets whose specialised query contradicts itself (`sym = 'S07' AND sym = 'S21'`): the server folds it to a constant and shows no index step, and the flagged form selects 0 granules. Both read nothing.

### A decimal beside a float, at several scales (#110 row 8)
0.1 and 0.7 as a `Decimal(38, S)` beside the same as a `Float64`: the server's own comparison, and with the decimal converted by `toFloat64` first.

| Scale | 0.1: server `=` | server `<` | server `>` | `toFloat64(d) = f` | 0.7: server `=` | `toFloat64(d) = f` |
| :-- | :-- | :-- | :-- | :-- | :-- | :-- |
| 1 | 1 | 0 | 0 | 1 | 1 | 1 |
| 2 | 1 | 0 | 0 | 1 | 1 | 1 |
| 9 | 1 | 0 | 0 | 1 | 1 | 1 |
| 10 | 1 | 0 | 0 | 1 | 1 | 1 |
| 18 | 1 | 0 | 0 | 1 | 1 | 1 |
| 19 | 1 | 0 | 0 | 1 | 1 | 1 |
| 30 | 0 | 1 | 0 | 0 | 1 | 1 |
| 37 | 1 | 0 | 0 | 1 | 1 | 1 |

### The smaller facts

- A NaN among three values, in the other reductions (#110 row 2): var `nan`, std `nan`, cov `nan`, corr `nan`, wavg `nan`, first by k `nan`, last by k `3`, count `3`, nunique `3`, median `2`, min `1`, max `3`.
- A lambda of two variables around one of one, named by level (#114 row 6b): `[[111,112],[221,222]]`.
- A length added to a date (#114 row 6d): plus 3 days `2026-02-03`, its type `Date`, plus 1 month `2026-02-28`, month type `Date`, leap day plus 1 year `2029-02-28`, minus 1 month `2026-02-28`, plus 1 hour type `DateTime`, date32 type `Date32`.

A dictionary, by where it is read (#120 row 8a, gap 3):

| Dictionary | Its definition in `system.tables` | `system.columns` | `system.dictionaries`: keys, attributes |
| :-- | :-- | :-- | :-- |
| `rates` | `CREATE DICTIONARY e12d.rates (`base` String, `quote` String, `rate` Float64) PRIMARY KEY base, quote SOURCE(CLICKHOUSE(DATABASE 'e12d' TABLE 'pairs')) LIFETIME(MIN 0 MAX 0) LAYOUT(COMPLEX_KEY_HASHED())` | base String, quote String, rate Float64 | ['base','quote'] ['String','String']; ['rate'] ['Float64'] |
| `venue_names` | `CREATE DICTIONARY e12d.venue_names (`id` UInt8, `name` String) PRIMARY KEY id SOURCE(CLICKHOUSE(DATABASE 'e12d' TABLE 'venues')) LIFETIME(MIN 0 MAX 0) LAYOUT(FLAT()) COMMENT 'Names of venues'` | id UInt64, name String | ['id'] ['UInt64']; ['name'] ['String'] |
