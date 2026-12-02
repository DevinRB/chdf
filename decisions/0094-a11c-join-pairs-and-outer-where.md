# 0094: A11c join key pairs, two-sided outer/semi/anti `where`, Enum/IP equality (#222, #223)

2026-12-01 · accepted · issues #222 and #223 (A11c) · implements decision 0063

## Context

A11b (#196) left several join key pairs and two-sided `where` conditions on non-inner joins refused by name until:
1. `#221` (decision 0063) ruled that `String` beside `FixedString` (and `FixedString`s of different widths) compare padded with zero bytes;
2. `#222` settled `eq`/`ne` for two `Enum`s with different labels/numbers and `IPv4` beside `IPv6`;
3. an exact lowering existed for wide integers (>64 bits) beside floats on ClickHouse 26.8 (where `toInt128(1e30)` and `accurateCastOrNull(float, 'Int128')` fail or lose precision);
4. a join-algorithm-independent lowering existed for two-sided `where` predicates on `left`, `semi`, `anti`, and `full` joins;
5. a ruling was recorded on mixed-scale >38-digit decimals and composite (`Array`/`Map`/`Tuple`) join keys.

## Decisions

### 1. Enum label equality and IPv4/IPv6 RFC 4291 mapping (#222)
- **Two `Enum`s with different labels/numbers:** `eq` and `ne` lower to `toString(a) = toString(b)` (and `!=`), comparing by label as §5 specifies rather than by underlying integer code. As join keys, both sides emit `toString(k)`; in a full outer join the merged key widens to `String`.
- **`Enum` beside `FixedString`:** `eq`/`ne` and join keys compare `trimRight(toString(enum), char(0))` against `toString(fixed)` so trailing NUL padding matches decision 0063.
- **`IPv4` beside `IPv6`:** adopts ClickHouse's RFC 4291 IPv4-mapped IPv6 semantics (`1.2.3.4` equals `::ffff:1.2.3.4`). As join keys, the `IPv4` side lowers to `toIPv6(k)`; in a full outer join the merged key widens to `IPv6`. The reference interpreter adopts RFC 4291 mapping for `IPv4`/`IPv6` equality.

### 2. `String` beside `FixedString` and different-width `FixedString` join keys (decision 0063, #223)
- Join keys lower the `FixedString` side with `toString(f)` (which drops trailing `\0` bytes identically on 26.8 and 26.11 while preserving interior `\0` bytes) and the `String` side with `trimRight(s, char(0))`.
- In a full outer join the merged key widens to `String`.

### 3. Wide integers (`Int128`, `UInt128`, `Int256`, `UInt256`) beside floats (`Float32`, `Float64`) (#223)
- On 26.8, `accurateCastOrNull(f, 'Int128')` returns `NULL` for every float and `toInt128(1e30)` loses precision.
- The float key side lowers to an exact IEEE-754 bit-extraction expression (evaluating `x` once via `arrayMap`, L13-linear):
  - `NULL`, `NaN`, and `±Inf` produce `NULL`;
  - biased exponent `< 1075` (`|x| < 2^52`) delegates to `to<T>(accurateCastOrNull(_x, 'Int64' | 'UInt64'))` (exact on all servers and returns `NULL` for fractions or out-of-sign values);
  - biased exponent `>= 1075` shifts the 53-bit significand in `UInt256` via `bitShiftLeft` after verifying exact type range bounds (including `-2^127` for `Int128` and `-2^255` for `Int256`).
- Verified bit-exact across all boundary values (`0`, `-0`, `1.5`, `1e30`, `-2^127`, `+2^127`, `-2^255`, `+2^255`, `2^256`, `NaN`, `±Inf`, `NULL`, and `underNull`) on both ClickHouse 26.8 and 26.11 under `min_count_to_compile_expression=0` and all 12 `JOIN_SETTINGS`.

### 4. Two-sided `where` on `left`, `semi`, `anti`, and `full` joins (#223)
- Lowers without non-equi `ON` (so every `join_algorithm` executes identically) and without CTE row-number re-scans (so multi-part MergeTree execution is strictly deterministic):
  - Assigns a single-pass left row id `row_number() OVER () AS _chdf_lid` inside the left input.
  - **`semi`:** `ALL INNER JOIN` on equi keys + `WHERE <where>` + `row_number() OVER (PARTITION BY _chdf_lid) = 1`.
  - **`left` / `anti`:** `ALL LEFT JOIN` on equi keys computing non-nullable `UInt8` match flag `_chdf_m = toUInt8(ifNull((_chdf_seen = 1) AND ifNull(<where>, 0), 0))`, followed by `max(_chdf_m) OVER (PARTITION BY _chdf_lid) AS _chdf_any` and `row_number() OVER (PARTITION BY _chdf_lid) AS _chdf_rn`:
    - `anti` keeps `(_chdf_any = 0) AND (_chdf_rn = 1)`.
    - `left` keeps `(_chdf_m = 1) OR ((_chdf_any = 0) AND (_chdf_rn = 1))` and masks right columns (and `knownAt: "later"`) on `_chdf_m = 1`.
  - **`full`:** CTE-bound (`_chdf_flN`, `_chdf_frN`, L13-linear) `UNION ALL` of Branch 1 (`left` with two-sided `where`) and Branch 2 (`anti` of right against left with the same two-sided `where`).

### 5. Permanently refused join key pairs (#223)
Per `#223`'s acceptance criteria, the following join key pairs remain permanently refused at compile time with explicit guidance to cast or join on scalar keys:
- **Decimals of >38 digits (`Decimal256`) beside a decimal of a different scale:** ClickHouse itself does not compare mixed-scale >38-digit decimals accurately across versions (§17).
- **`UInt256` beside signed integers:** no ClickHouse integer type holds both negative values and values up to `2^256 - 1`.
- **`Array`, `Map`, and `Tuple` join keys:** ClickHouse joins composite keys by raw memory bits (separating `[0.0]` from `[-0.0]` and equating `[NaN]` with `[NaN]`), violating S27 without a general canonicalization function.

## Consequences

- `spec/spec.md` §17 and S27 document Enum label equality, IPv4/IPv6 RFC 4291 mapping, and the permanently refused join key pairs.
- `README.md` and `test/readme.test.ts` update their example `E-CAPABILITY` error from two-sided `where` on a `left` join (now built) to joining on an `Array` key.
- All new join pairs and two-sided outer/semi/anti/full `where` lowerings are pinned under all 12 `JOIN_SETTINGS` on ClickHouse 26.8 & 26.11 and drawn by `PARTNERS` / `joinCase` in `test/generate.ts`.
