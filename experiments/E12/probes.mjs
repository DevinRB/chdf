// The statements, as data. Each is a constant or a `values()` table: none reads a table of the server.
//
//   issue    the decision issue the probe is evidence for
//   row      the row of that issue (the id it uses, or its number)
//   sets     the statement changes a setting, which a `readonly = 1` identity may not: it is skipped on play
//   raises   the server is expected to refuse it. Such a probe travels alone: one refusal fails a whole batch
//   alone    it reads a system table an identity may be refused, so it travels alone as well
//
// The SQL is what chdf emits where it emits something today (`avgOrNull`, `minOrNull`, `ifNull(sum(x), 0)`,
// `quantileExactInclusiveOrNull`, `uniqExact`, `x IN {l:Array(T)}`, `ORDER BY x ASC NULLS LAST`), and the
// candidate for a lowering where there is none yet.

const q = String.raw;

/** Five floats as a column: NaN as written, NaN as the server computes one (log(-1)), 0, -0 and 1. A computed value is not a constant, so it cannot stand in values(). */
const FIVE = "(SELECT arrayJoin([nan, log(x), 0., -0., 1.]) AS a FROM (SELECT materialize(-1.) AS x))";

export const PROBES = [
  // ---- #110: results the spec does not define ---------------------------------------------------------
  {
    id: "nan-compare", issue: 110, row: "nan-compare", title: "NaN under every comparison, a literal list, a bound list and a bound value",
    sql: q`SELECT a = a AS eq, a != a AS ne, a < a AS lt, a <= a AS le, a > a AS gt, a >= a AS ge, a < 1 AS lt_one, a > 1 AS gt_one, (a IN (nan)) AS in_literal, (a IN {l:Array(Float64)}) AS in_bound, (a NOT IN (nan)) AS not_in, (a BETWEEN 0 AND 1) AS between, a = {v:Float64} AS eq_bound, has([nan], a) AS has FROM values('a Float64', (nan))`,
    params: { l: "[nan]", v: "nan" },
  },
  ...[["ASC", "LAST"], ["DESC", "LAST"], ["ASC", "FIRST"], ["DESC", "FIRST"]].map(([dir, nulls]) => ({
    id: `nan-order-${dir.toLowerCase()}-${nulls.toLowerCase()}`, issue: 110, row: "nan-order", title: `ORDER BY a ${dir} NULLS ${nulls} over 1, NaN, NULL, -inf, inf, 0`,
    sql: q`SELECT arrayStringConcat(groupArray(ifNull(toString(a), 'NULL')), ' ') AS sorted FROM (SELECT a FROM values('a Nullable(Float64)', (1), (nan), (NULL), (-inf), (inf), (0)) ORDER BY a ${dir} NULLS ${nulls})`,
  })),
  ...[["first", "(nan), (1), (3)"], ["middle", "(1), (nan), (3)"], ["last", "(1), (3), (nan)"], ["only", "(nan), (nan)"]].map(([where, rows]) => ({
    id: `nan-reduce-${where}`, issue: 110, row: "nan-order", title: `The reductions over ${rows}`,
    sql: q`SELECT toString(minOrNull(a)) AS min, toString(maxOrNull(a)) AS max, toString(quantileExactInclusiveOrNull(0.5)(a)) AS median, toString(avgOrNull(a)) AS mean, toString(ifNull(sum(a), 0)) AS sum, count(a) AS count, uniqExact(a) AS nunique FROM values('a Float64', ${rows})`,
  })),
  {
    id: "zero-in", issue: 110, row: "zero-in", title: "0 against -0: eq, a literal list, a bound list, has, and a list that holds both zeros",
    sql: q`SELECT a = -0. AS eq, (a IN (-0.)) AS in_literal, (a IN {l:Array(Float64)}) AS in_bound, has([-0.], a) AS has, (a IN (0, -0.)) AS in_both_zeros FROM values('a Float64', (0))`,
    params: { l: "[-0]" },
  },
  {
    id: "zero-or-chain", issue: 110, row: "zero-in", title: "The same equality alone, in a chain of two, and in a chain of three (which the server rewrites to IN)",
    sql: q`SELECT a = -0. AS alone, (a = -0. OR a = 1) AS chain_of_two, (a = -0. OR a = 1 OR a = 2) AS chain_of_three FROM values('a Float64', (0))`,
  },
  {
    id: "zero-or-chain-no-rewrite", issue: 110, row: "zero-in", title: "The chain of three with the rewrite turned off", sets: true,
    sql: q`SELECT (a = -0. OR a = 1 OR a = 2) AS chain_of_three FROM values('a Float64', (0)) SETTINGS optimize_min_equality_disjunction_chain_length = 100`,
  },
  {
    id: "zero-in-list-closed", issue: 110, row: "zero-in", title: "A list written with both zeros and no NaN, against 0, -0, NaN and 5",
    sql: q`SELECT arrayStringConcat(groupArray(concat(toString(a), '=', toString(a IN (0, -0., 5)))), ' ') AS member FROM values('a Float64', (0), (-0.), (nan), (5))`,
  },
  {
    id: "float-identity-bits", issue: 110, row: "float-identity", title: "The bits of NaN as written, as 0/0, as inf - inf and as log(-1)",
    sql: q`SELECT hex(reinterpretAsUInt64(nan)) AS written, hex(reinterpretAsUInt64(materialize(0.) / materialize(0.))) AS zero_over_zero, hex(reinterpretAsUInt64(materialize(inf) - materialize(inf))) AS inf_minus_inf, hex(reinterpretAsUInt64(log(materialize(-1.)))) AS log_minus_one`,
  },
  {
    id: "float-identity-group", issue: 110, row: "float-identity", title: "GROUP BY over NaN as written, NaN as log(-1), 0, -0 and 1",
    sql: `SELECT arrayStringConcat(arraySort(groupArray(concat(toString(a), ':', toString(n)))), ' ') AS groups FROM (SELECT a, count() AS n FROM ${FIVE} GROUP BY a)`,
  },
  {
    id: "float-identity-distinct", issue: 110, row: "float-identity", title: "uniqExact and DISTINCT over the same five values",
    sql: `SELECT uniqExact(a) AS nunique, (SELECT count() FROM (SELECT DISTINCT a FROM ${FIVE})) AS distinct_rows FROM ${FIVE}`,
  },
  {
    id: "float-identity-payload", issue: 110, row: "float-identity", title: "Three NaNs that differ in one bit, as group keys",
    sql: q`SELECT count() AS groups FROM (SELECT a FROM (SELECT reinterpretAsFloat64(reinterpretAsUInt64(nan) + number) AS a FROM numbers(3)) GROUP BY a)`,
  },
  {
    id: "float-key-canonical", issue: 110, row: "float-identity", title: "The same five values under a canonical key: if(isNaN(a), nan, a + 0)",
    sql: `SELECT arrayStringConcat(arraySort(groupArray(concat(toString(k), ':', toString(n)))), ' ') AS groups, any(toTypeName(k)) AS type, (SELECT uniqExact(if(isNaN(a), nan, a + 0)) FROM ${FIVE}) AS nunique FROM (SELECT if(isNaN(a), nan, a + 0) AS k, count() AS n FROM ${FIVE} GROUP BY k)`,
  },
  {
    id: "float-key-canonical-nullable", issue: 110, row: "float-identity", title: "The canonical key on a Nullable(Float64) and on a Float32",
    sql: q`SELECT (SELECT arrayStringConcat(arraySort(groupArray(concat(ifNull(toString(k), 'NULL'), ':', toString(n)))), ' ') FROM (SELECT if(isNaN(a), nan, a + 0) AS k, count() AS n FROM values('a Nullable(Float64)', (nan), (NULL), (0), (-0.), (NULL)) GROUP BY k)) AS nullable_groups, (SELECT arrayStringConcat(arraySort(groupArray(concat(toString(k), ':', toString(n)))), ' ') FROM (SELECT if(isNaN(a), toFloat32(nan), toFloat32(a + 0)) AS k, count() AS n FROM values('a Float32', (nan), (0), (-0.), (1.5)) GROUP BY k)) AS float32_groups, toTypeName(if(isNaN(toFloat32(1)), toFloat32(nan), toFloat32(toFloat32(1) + 0))) AS float32_type`,
  },
  ...[["minus-first", "(-0.), (0)"], ["plus-first", "(0), (-0.)"], ["minus-only", "(-0.)"]].map(([order, rows]) => ({
    id: `signed-zero-${order}`, issue: 110, row: "signed-zero", title: `The reductions over ${rows}`,
    sql: q`SELECT toString(minOrNull(a)) AS min, toString(maxOrNull(a)) AS max, toString(ifNull(sum(a), 0)) AS sum, toString(avgOrNull(a)) AS mean, toString(quantileExactInclusiveOrNull(0.5)(a)) AS median FROM values('a Float64', ${rows})`,
  })),
  {
    id: "signed-zero-sources", issue: 110, row: "signed-zero", title: "Where a -0 comes from: rounding, ceiling, a product, a negation",
    sql: q`SELECT toString(round(materialize(-0.4))) AS round, toString(ceil(materialize(-0.4))) AS ceil, toString(materialize(-1.) * 0) AS product, toString(negate(materialize(0.))) AS negation`,
  },
  {
    id: "enum-order", issue: 110, row: "enum-order", title: "An Enum declared 'b' = 1, 'a' = 2, 'c' = -1: sorted, min, max, and the type as the server writes it",
    sql: q`SELECT arrayStringConcat(groupArray(toString(a)), ' ') AS sorted, toString(min(a)) AS min, toString(max(a)) AS max, toTypeName(min(a)) AS type FROM (SELECT a FROM values('a Enum8(\'b\' = 1, \'a\' = 2, \'c\' = -1)', ('a'), ('b'), ('c')) ORDER BY a ASC NULLS LAST)`,
  },
  {
    id: "enum-compare", issue: 110, row: "enum-order", title: "The same Enum compared with another Enum and with a label",
    sql: q`SELECT a < b AS a_lt_b, a = 'a' AS eq_label, a < 'b' AS lt_label FROM values('a Enum8(\'b\' = 1, \'a\' = 2, \'c\' = -1), b Enum8(\'b\' = 1, \'a\' = 2, \'c\' = -1)', ('a', 'b'))`,
  },
  {
    id: "uuid-order", issue: 110, row: "opaque-order", title: "Six UUIDs sorted; whether one with the larger first half is less; min and max",
    sql: q`SELECT (SELECT arrayStringConcat(groupArray(toString(a)), ' ') FROM (SELECT a FROM values('a UUID', ('00000000-0000-0002-0000-000000000001'), ('00000000-0000-0001-0000-000000000002'), ('00000002-0000-0000-0000-000000000000'), ('00000001-0000-0000-0001-000000000000'), ('00000000-0000-0000-0000-000000000000'), ('61f0c404-5cb3-11e7-907b-a6006ad3dba0')) ORDER BY a ASC NULLS LAST)) AS sorted, toUUID('00000000-0000-0002-0000-000000000001') < toUUID('00000000-0000-0001-0000-000000000002') AS larger_first_half_is_less`,
  },
  {
    id: "ip-order", issue: 110, row: "opaque-order", title: "IPv4 and IPv6 addresses sorted",
    sql: q`SELECT (SELECT arrayStringConcat(groupArray(toString(a)), ' ') FROM (SELECT a FROM values('a IPv4', ('10.0.0.2'), ('9.255.255.255'), ('192.168.0.1'), ('2.0.0.10')) ORDER BY a ASC NULLS LAST)) AS ipv4, (SELECT arrayStringConcat(groupArray(toString(a)), ' ') FROM (SELECT a FROM values('a IPv6', ('::2'), ('1::'), ('::ffff:10.0.0.1'), ('2001:db8::1'), ('::1:0:0:0:1')) ORDER BY a ASC NULLS LAST)) AS ipv6`,
  },
  {
    id: "decimal-vs-float", issue: 110, row: "decimal-vs-float", title: "Decimal(9, 2) against Float64: 0.10 and 0.1, 1.50 and 1.5, 0.30 and 0.1 + 0.2",
    sql: q`SELECT arrayStringConcat(groupArray(concat(toString(a), if(a = b, ' = ', if(a < b, ' < ', ' > ')), toString(b))), '; ') AS compared FROM values('a Decimal(9, 2), b Float64', ('0.10', 0.1), ('1.50', 1.5), ('0.30', 0.30000000000000004))`,
  },
  {
    id: "decimal-vs-float-scale", issue: 110, row: "decimal-vs-float", title: "The same number 0.1 at scale 30 against the float 0.1, and its neighbours",
    sql: q`SELECT arrayStringConcat(groupArray(concat(toString(a), if(a = b, ' =', if(a < b, ' <', ' >')))), '; ') AS against_float_one_tenth FROM values('a Decimal(38, 30), b Float64', ('0.100000000000000000000000000000', 0.1), ('0.100000000000000005551115123125', 0.1), ('0.100000000000000010000000000000', 0.1), ('0.100000000000000020000000000000', 0.1))`,
  },
  {
    id: "decimal-vs-float-wide", issue: 110, row: "decimal-vs-float", title: "2^53 + 1 as a Decimal and as an Int64, against the float 2^53",
    sql: q`SELECT d = f AS decimal_equals_float, i = f AS integer_equals_float, i > f AS integer_greater, toFloat64(d) = f AS decimal_as_float_equals FROM values('d Decimal(38, 0), i Int64, f Float64', ('9007199254740993', 9007199254740993, 9007199254740992))`,
  },
  {
    id: "date-vs-time", issue: 110, row: "date-vs-time", title: "The date 2026-01-01 against midnight of that day in three zones (three different instants)",
    sql: q`SELECT a = utc AS equals_utc_midnight, a = ny AS equals_new_york_midnight, a = tokyo AS equals_tokyo_midnight, toUnixTimestamp(utc) AS utc_instant, toUnixTimestamp(ny) AS new_york_instant, toUnixTimestamp(tokyo) AS tokyo_instant FROM values('a Date, utc DateTime(\'UTC\'), ny DateTime(\'America/New_York\'), tokyo DateTime(\'Asia/Tokyo\')', ('2026-01-01', '2026-01-01 00:00:00', '2026-01-01 00:00:00', '2026-01-01 00:00:00'))`,
  },
  {
    id: "date-vs-time-order", issue: 110, row: "date-vs-time", title: "The same date against noon and against the evening before, both in New York",
    sql: q`SELECT a < noon AS before_noon, a > evening_before AS after_the_evening_before FROM values('a Date, noon DateTime(\'America/New_York\'), evening_before DateTime(\'America/New_York\')', ('2026-01-01', '2026-01-01 12:00:00', '2025-12-31 20:00:00'))`,
  },
  {
    id: "date-vs-time-session", issue: 110, row: "date-vs-time", title: "A DateTime with no zone, under a session zone of Tokyo", sets: true,
    sql: q`SELECT a = plain AS equals_plain, toUnixTimestamp(plain) AS plain_instant, toDateTime(a, 'UTC') = ny AS stated_utc_equals_new_york, toDateTime(a, 'America/New_York') = ny AS stated_new_york_equals_new_york FROM values('a Date, plain DateTime, ny DateTime(\'America/New_York\')', ('2026-01-01', '2026-01-01 00:00:00', '2026-01-01 00:00:00')) SETTINGS session_timezone = 'Asia/Tokyo'`,
  },
  {
    id: "in-empty-bound", issue: 110, row: "in-null-empty", title: "x IN an empty bound list, for NULL and for 1; and under NOT",
    sql: q`SELECT arrayStringConcat(groupArray(ifNull(toString(a IN {l:Array(Int32)}), 'NULL')), ' ') AS is_in, arrayStringConcat(groupArray(ifNull(toString(NOT (a IN {l:Array(Int32)})), 'NULL')), ' ') AS not_in, any(toTypeName(a IN {l:Array(Int32)})) AS type FROM values('a Nullable(Int32)', (NULL), (1))`,
    params: { l: "[]" },
  },
  {
    id: "in-empty-guarded", issue: 110, row: "in-null-empty", title: "The same behind notEmpty(list) AND, with the list empty",
    sql: q`SELECT arrayStringConcat(groupArray(ifNull(toString(notEmpty({l:Array(Int32)}) AND (a IN {l:Array(Int32)})), 'NULL')), ' ') AS is_in FROM values('a Nullable(Int32)', (NULL), (1), (2))`,
    params: { l: "[]" },
  },
  {
    id: "in-one-guarded", issue: 110, row: "in-null-empty", title: "The guarded form and the plain form with the list [1]",
    sql: q`SELECT arrayStringConcat(groupArray(ifNull(toString(notEmpty({l:Array(Int32)}) AND (a IN {l:Array(Int32)})), 'NULL')), ' ') AS guarded, arrayStringConcat(groupArray(ifNull(toString(a IN {l:Array(Int32)}), 'NULL')), ' ') AS plain FROM values('a Nullable(Int32)', (NULL), (1), (2))`,
    params: { l: "[1]" },
  },
  {
    id: "mean-overflow", issue: 110, row: "mean-overflow", title: "The mean of two Int64 maxima: as lowered today, through Float64, and over a 128-bit sum",
    sql: q`SELECT toString(avgOrNull(a)) AS as_lowered, toString(avgOrNull(toFloat64(a))) AS through_float, toString(avgOrNull(toInt128(a))) AS over_wide_sum, toTypeName(avgOrNull(toInt128(a))) AS type FROM values('a Int64', (9223372036854775807), (9223372036854775807))`,
  },
  {
    id: "mean-exact", issue: 110, row: "mean-overflow", title: "Three times 2^53 + 1, and 1: the exact mean is 6755399441055745",
    sql: q`SELECT toString(avgOrNull(a)) AS as_lowered, toString(avgOrNull(toFloat64(a))) AS through_float, toString(avgOrNull(toInt128(a))) AS over_wide_sum FROM values('a Int64', (9007199254740993), (9007199254740993), (9007199254740993), (1))`,
  },
  {
    id: "mean-wider", issue: 110, row: "mean-overflow", title: "Two Int128 maxima over a 256-bit sum; two UInt256 maxima, which have nothing wider",
    sql: q`SELECT (SELECT toString(avgOrNull(a)) FROM (SELECT toInt128('170141183460469231731687303715884105727') AS a FROM numbers(2))) AS int128_as_lowered, (SELECT toString(avgOrNull(toInt256(a))) FROM (SELECT toInt128('170141183460469231731687303715884105727') AS a FROM numbers(2))) AS int128_over_wide_sum, (SELECT toString(avgOrNull(a)) FROM (SELECT toUInt256('115792089237316195423570985008687907853269984665640564039457584007913129639935') AS a FROM numbers(2))) AS uint256_as_lowered, (SELECT toString(avgOrNull(toFloat64(a))) FROM (SELECT toUInt256('115792089237316195423570985008687907853269984665640564039457584007913129639935') AS a FROM numbers(2))) AS uint256_through_float`,
  },
  {
    id: "mean-empty", issue: 110, row: "mean-overflow", title: "The wide form over no value (S4: NULL)",
    sql: q`SELECT ifNull(toString(avgOrNull(toInt128(a))), 'NULL') AS over_wide_sum FROM values('a Nullable(Int64)', (NULL))`,
  },
  {
    id: "decimal-sum-overflow", issue: 110, row: "decimal-overflow", title: "The sum of two Decimal(38, 10) maxima: as lowered today, and over a 76-digit sum",
    sql: q`SELECT toString(ifNull(sum(a), 0)) AS as_lowered, toTypeName(sum(a)) AS type, toString(ifNull(sum(toDecimal256(a, 10)), 0)) AS over_wide_sum, toTypeName(sum(toDecimal256(a, 10))) AS wide_type FROM values('a Decimal(38, 10)', ('9999999999999999999999999999.9999999999'), ('9999999999999999999999999999.9999999999'))`,
  },
  {
    id: "decimal-sum-types", issue: 110, row: "decimal-overflow", title: "The type a decimal sum has, by the precision of its input",
    sql: q`SELECT toTypeName(sum(a)) AS of_9, toTypeName(sum(b)) AS of_18, toTypeName(sum(c)) AS of_19, toTypeName(sum(d)) AS of_38, toTypeName(sum(e)) AS of_76 FROM values('a Decimal(9, 2), b Decimal(18, 4), c Decimal(19, 4), d Decimal(38, 10), e Decimal(76, 0)', ('1', '1', '1', '1', '1'))`,
  },
  {
    id: "decimal-add-overflow", raises: true, issue: 110, row: "decimal-overflow", title: "The same two maxima added with +",
    sql: q`SELECT toString(a + a) AS added FROM values('a Decimal(38, 10)', ('9999999999999999999999999999.9999999999'))`,
  },
  {
    id: "decimal-narrow-back", issue: 110, row: "decimal-overflow", title: "A 76-digit sum brought back to 38 digits: one that fits, and one that does not",
    sql: q`SELECT toString(toDecimal128(sum(toDecimal256(a, 10)), 10)) AS back FROM values('a Decimal(38, 10)', ('1.5'), ('2.5'))`,
  },
  {
    id: "decimal-narrow-back-overflow", raises: true, issue: 110, row: "decimal-overflow", title: "The same with the two maxima",
    sql: q`SELECT toString(toDecimal128(sum(toDecimal256(a, 10)), 10)) AS back FROM values('a Decimal(38, 10)', ('9999999999999999999999999999.9999999999'), ('9999999999999999999999999999.9999999999'))`,
  },

  // ---- #125: what is sent for a parameter ---------------------------------------------------------------
  ...[["0", "the epoch as a number"], ["9999", "9999 s as a number"], ["10000", "10000 s as a number"], ["1970-01-01 00:00:00", "the epoch as text"], ["1970-01-01 02:46:39", "9999 s as text"], ["1970-01-01T00:00:00Z", "the epoch as ISO text with Z"]].map(([value, what], i) => ({
    id: `datetime-param-${i}`, raises: [0, 1, 5].includes(i), issue: 125, row: "3", title: `{p:DateTime('UTC')} given ${what}: "${value}"`,
    sql: q`SELECT toUnixTimestamp({p:DateTime('UTC')}) AS seconds`,
    params: { p: value },
  })),
  ...[["0.000", "the epoch as a number"], ["999.000", "999 s as a number"], ["1000.000", "1000 s as a number"], ["9999.000", "9999 s as a number"], ["10000.000", "10000 s as a number"], ["-0.500", "half a second before the epoch, as a number"], ["1970-01-01 00:00:00.000", "the epoch as text"], ["1970-01-01 00:16:40.000", "1000 s as text"], ["1969-12-31 23:59:59.500", "half a second before the epoch, as text"], ["1900-01-01 00:00:00.000", "1900 as text"]].map(([value, what], i) => ({
    id: `datetime64-param-${i}`, raises: [2, 3].includes(i), issue: 125, row: "3", title: `{p:DateTime64(3, 'UTC')} given ${what}: "${value}"`,
    sql: q`SELECT toUnixTimestamp64Milli({p:DateTime64(3, 'UTC')}) AS milliseconds`,
    params: { p: value },
  })),
  {
    id: "datetime-param-session", issue: 125, row: "3", title: "The text form under a session zone of Tokyo and US date order", sets: true,
    sql: q`SELECT toUnixTimestamp({p:DateTime('UTC')}) AS epoch_seconds, toUnixTimestamp64Milli({q:DateTime64(3, 'UTC')}) AS before_epoch_ms, toUnixTimestamp({r:DateTime('UTC')}) AS march_fourth SETTINGS session_timezone = 'Asia/Tokyo', date_time_input_format = 'best_effort_us'`,
    params: { p: "1970-01-01 00:00:00", q: "1969-12-31 23:59:59.500", r: "2026-03-04 05:06:07" },
  },
  {
    id: "datetime-param-ends", issue: 125, row: "3", title: "The text form at nanosecond precision and at the ends of both ranges",
    sql: q`SELECT toUnixTimestamp64Nano({n:DateTime64(9, 'UTC')}) AS one_nanosecond, toUnixTimestamp({p:DateTime('UTC')}) AS datetime_last, toUnixTimestamp64Milli({q:DateTime64(3, 'UTC')}) AS datetime64_last`,
    params: { n: "1970-01-01 00:00:00.000000001", p: "2106-02-07 06:28:15", q: "2299-12-31 23:59:59.999" },
  },
  {
    id: "result-types", issue: 125, row: "5", title: "The type the server gives a comparison, a membership and a LowCardinality column",
    sql: q`SELECT toTypeName(l = 'a') AS comparison, toTypeName(n IN (1)) AS membership_nullable, toTypeName(l) AS low_cardinality, toTypeName(lowerUTF8(l)) AS function_of_low_cardinality, toTypeName(l = 'a' AND n = 1) AS conjunction FROM values('l LowCardinality(String), n Nullable(Int32)', ('a', 1))`,
  },

  // ---- #114: members that wait for a meaning --------------------------------------------------------------
  {
    id: "mod-types", issue: 114, row: "mod", title: "The type of a % b for every pair of integer types (144 cells)",
    sql: `SELECT ${["Int8", "Int16", "Int32", "Int64", "Int128", "Int256", "UInt8", "UInt16", "UInt32", "UInt64", "UInt128", "UInt256"].flatMap((a, _, all) => all.map((b) => `toTypeName(to${a}(7) % to${b}(3)) AS \`${a} % ${b}\``)).join(", ")}`,
  },
  {
    id: "mod-signs", issue: 114, row: "mod", title: "7 and -7 by 3 and -3: the server's remainder and quotient, positiveModulo, and the floored pair",
    sql: q`SELECT arrayStringConcat(groupArray(concat(toString(a), ',', toString(b), ': % ', toString(a % b), ' intDiv ', toString(intDiv(a, b)), ' positiveModulo ', toString(positiveModulo(a, b)), ' floored mod ', toString(moduloOrNull(moduloOrNull(a, b) + b, b)), ' floored div ', toString(intDivOrNull(a - moduloOrNull(moduloOrNull(a, b) + b, b), b)))), '; ') AS pairs FROM values('a Int32, b Int32', (7, 3), (-7, 3), (7, -3), (-7, -3), (-6, 3))`,
  },
  {
    id: "mod-zero", issue: 114, row: "mod", title: "A zero divisor, and the smallest Int64 by -1, through the OrNull functions",
    sql: q`SELECT ifNull(toString(moduloOrNull(a, b)), 'NULL') AS mod_by_zero, ifNull(toString(intDivOrNull(a, b)), 'NULL') AS div_by_zero, toTypeName(moduloOrNull(a, b)) AS mod_type, ifNull(toString(intDivOrNull(toInt64(-9223372036854775808), toInt64(-1))), 'NULL') AS smallest_by_minus_one FROM values('a Int32, b Int32', (7, 0))`,
  },
  {
    id: "mod-float", issue: 114, row: "mod", title: "The remainder of floats and of decimals, and a float by zero",
    sql: q`SELECT toString(materialize(-7.5) % 2) AS float_remainder, toTypeName(materialize(-7.5) % 2) AS float_type, toString(materialize(7.5) % 0.) AS float_by_zero, ifNull(toString(moduloOrNull(materialize(7.5), 0.)), 'NULL') AS float_by_zero_or_null, toString(toDecimal32('-7.50', 2) % toDecimal32('2.00', 2)) AS decimal_remainder, toTypeName(toDecimal32('-7.50', 2) % toDecimal32('2.00', 2)) AS decimal_type`,
  },
  {
    id: "functions", issue: 114, row: "built-ins", title: "Which of the candidate server functions exist",
    sql: q`SELECT arrayStringConcat(arraySort(groupArray(name)), ' ') AS present FROM system.functions WHERE name IN ('lengthUTF8', 'length', 'lowerUTF8', 'upperUTF8', 'substringUTF8', 'substring', 'position', 'startsWith', 'endsWith', 'like', 'toStartOfInterval', 'toYear', 'toMonth', 'toDayOfMonth', 'toHour', 'toMinute', 'toSecond', 'arrayElementOrNull', 'has', 'arrayMap', 'arrayFilter', 'mapKeys', 'mapContains', 'moduloOrNull', 'intDivOrNull', 'positiveModulo', 'lagInFrame', 'isNaN')`,
  },
  {
    id: "str", issue: 114, row: "built-ins", title: ".str on 'Zés ÑO' (6 characters, 8 bytes): S19",
    sql: q`SELECT lengthUTF8(s) AS str_len, length(s) AS bytes_len, lowerUTF8(s) AS str_lower, upperUTF8(s) AS str_upper, lower(s) AS lower_by_bytes, substringUTF8(s, 2, 3) AS str_slice, hex(substring(s, 2, 3)) AS bytes_slice, position(s, 'é') > 0 AS contains, startsWith(s, 'Zé') AS starts_with, endsWith(s, 'ÑO') AS ends_with, s LIKE 'Z_s%' AS like_one_character, s LIKE 'Z__s%' AS like_two_bytes FROM values('s String', ('Zés ÑO'))`,
  },
  {
    id: "str-types", issue: 114, row: "built-ins", title: ".str on NULL and on LowCardinality: the types that come back",
    sql: q`SELECT ifNull(toString(lengthUTF8(s)), 'NULL') AS len_of_null, toTypeName(lengthUTF8(s)) AS len_type, toTypeName(lowerUTF8(l)) AS lower_of_low_cardinality, toTypeName(lengthUTF8(l)) AS len_of_low_cardinality FROM values('s Nullable(String), l LowCardinality(String)', (NULL, 'a'))`,
  },
  {
    id: "str-slice-zero", raises: true, issue: 114, row: "built-ins", title: "A slice that starts at index 0",
    sql: q`SELECT substringUTF8(s, 0, 2) AS slice FROM values('s String', ('héllo'))`,
  },
  {
    id: "dt-parts", issue: 114, row: "built-ins", title: ".dt parts of 2026-12-31 20:10:05 UTC, in Kolkata, in UTC, and with no zone stated",
    sql: q`SELECT toYear(t, 'Asia/Kolkata') AS year, toMonth(t, 'Asia/Kolkata') AS month, toDayOfMonth(t, 'Asia/Kolkata') AS day, toHour(t, 'Asia/Kolkata') AS hour, toMinute(t, 'Asia/Kolkata') AS minute_kolkata, toMinute(t, 'UTC') AS minute_utc, toMinute(t) AS minute_unstated, toSecond(t) AS second, toTypeName(toYear(t)) AS year_type, toTypeName(toMinute(t)) AS minute_type FROM values('t DateTime(\'UTC\')', ('2026-12-31 20:10:05'))`,
  },
  {
    id: "dt-floor", issue: 114, row: "built-ins", title: ".dt.floor: the type of a bucket of 15 minutes, a day in New York, a month, and 250 ms",
    sql: q`SELECT toTypeName(toStartOfInterval(t, INTERVAL 15 MINUTE)) AS minutes, toTypeName(toStartOfInterval(t, INTERVAL 1 DAY, 'America/New_York')) AS day, toTypeName(toStartOfInterval(t, INTERVAL 1 MONTH, 'UTC')) AS month, toTypeName(toStartOfInterval(t64, INTERVAL 250 MILLISECOND)) AS milliseconds, toString(toStartOfInterval(t, INTERVAL 1 MONTH, 'UTC')) AS month_value FROM values('t DateTime(\'UTC\'), t64 DateTime64(3, \'UTC\')', ('2026-12-31 20:10:05', '2026-12-31 20:10:05.123'))`,
  },
  {
    id: "plus-types", issue: 114, row: "plus, minus", title: "The type of a time or a date plus a length",
    sql: q`SELECT toTypeName(t + INTERVAL 300 SECOND) AS datetime_plus_seconds, toTypeName(t + INTERVAL 5 MILLISECOND) AS datetime_plus_ms, toTypeName(t64 + INTERVAL 1 NANOSECOND) AS datetime64_3_plus_ns, toTypeName(d + INTERVAL 1 DAY) AS date_plus_day, toTypeName(d + INTERVAL 1 HOUR) AS date_plus_hour, toString(d + INTERVAL 1 HOUR) AS date_plus_hour_value FROM values('t DateTime(\'UTC\'), t64 DateTime64(3, \'UTC\'), d Date', ('2026-12-31 20:10:05', '2026-12-31 20:10:05.123', '2026-12-31'))`,
  },
  {
    id: "arr", issue: 114, row: "built-ins", title: ".arr on [10, 20, 30]: at 1, 9, 0 and -1; contains; map; filter",
    sql: q`SELECT length(a) AS len, ifNull(toString(arrayElementOrNull(a, 1)), 'NULL') AS at_1, ifNull(toString(arrayElementOrNull(a, 9)), 'NULL') AS at_9, ifNull(toString(arrayElementOrNull(a, 0)), 'NULL') AS at_0, ifNull(toString(arrayElementOrNull(a, -1)), 'NULL') AS at_minus_1, has(a, 20) AS contains, toString(arrayMap(v -> v + 1, a)) AS mapped, toString(arrayFilter(v -> v > 10, a)) AS filtered FROM values('a Array(UInt8)', ([10, 20, 30]))`,
  },
  {
    id: "arr-lambda", issue: 114, row: "built-ins", title: "A lambda inside a lambda: the inner one shadowing the name, and each numbered by its depth",
    sql: q`SELECT toString(arrayMap(v -> arrayMap(v -> v * 2, [v, v + 1]), a)) AS shadowed, toString(arrayMap(_chdf_v0 -> arrayMap(_chdf_v1 -> _chdf_v0 + _chdf_v1, [1, 2]), a)) AS numbered FROM values('a Array(UInt8)', ([10, 20]))`,
  },
  {
    id: "collations", alone: true, issue: 114, row: "collate", title: "The collation names the server lists, and how many are a plain word",
    sql: q`SELECT count() AS collations, countIf(match(name, '^[A-Za-z][A-Za-z0-9_]*$')) AS plain_words, max(length(name)) AS longest FROM system.collations`,
  },
  {
    id: "collate", issue: 114, row: "collate", title: "b, B, é, z, a, Z sorted by bytes and under COLLATE 'en'",
    sql: q`SELECT (SELECT arrayStringConcat(groupArray(s), ' ') FROM (SELECT s FROM values('s String', ('b'), ('B'), ('é'), ('z'), ('a'), ('Z')) ORDER BY s ASC NULLS LAST)) AS by_bytes, (SELECT arrayStringConcat(groupArray(s), ' ') FROM (SELECT s FROM values('s String', ('b'), ('B'), ('é'), ('z'), ('a'), ('Z')) ORDER BY s ASC NULLS LAST COLLATE 'en')) AS collated`,
  },
  {
    id: "map", issue: 114, row: "built-ins", title: "A map with the key 'a': its keys, and the value at an absent key",
    sql: q`SELECT toString(mapKeys(m)) AS keys, toString(m['b']) AS at_absent, ifNull(toString(if(mapContains(m, 'b'), m['b'], NULL)), 'NULL') AS at_absent_guarded FROM values('m Map(String, UInt8)', (map('a', 1)))`,
  },
];
