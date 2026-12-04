# 0107: M2 expression ergonomics (`now`, `dt.diff`, `round`, `str.concat`)

- **Date:** 2026-12-04
- **Status:** Adopted
- **Issues:** #50 (`dt.diff`), #60 (`round`), #77 (`str.concat`), #250 (`now`)
- **Evidence:** ClickHouse 26.8.51.4 and 26.11.6.4 live probes across all numeric, temporal, and string types; `dogfood/queries.ts`, `dogfood/tables.ts`, `dogfood/export.ts`, `test/engine.test.ts`, `test/reference.test.ts`, `test/typetable.ts`

## Context

Dogfooding the repository status report exposed four recurring expression ergonomics gaps tracked for M2:

1. **#250 (`now()`):** `last(d)` expands to `[ago(d), now)`, which canonical source (§5.4) printed as `ago(0ns)` — a spelling `ago()` refuses (`E-TYPE`) because user-written durations must be positive. Chains had no way to express the relative current instant directly (for example, to compute open-item age against `sql({ now })` without hardcoding a timestamp).
2. **#50 (`dt.diff`):** `plus` and `minus` shift a timestamp or date by a duration, not by another instant. Computing elapsed time (pull-request cycle time, latency, age) required pre-computing `hours_open` in JavaScript inside `dogfood/export.ts`.
3. **#60 (`round`):** Status tables printed unrounded floats (`37.199999999999996`, `66.33333333333333`) because `NumericOps` had no rounding operator with a defined tie-breaking rule and result type.
4. **#77 (`str.concat`):** Queries had no built-in way to join strings (such as formatting an issue number as `#n`), forcing formatting into the report renderer.

## Findings (ClickHouse 26.8 & 26.11 verification)

Live probes against ClickHouse `26.8.51.4` and `26.11.6.4` (under default settings and `min_count_to_compile_expression = 0`) established the exact cross-version behavior:

1. **Rounding (`round` vs. `roundBankers`):** ClickHouse's `round(x, n)` uses inconsistent tie breaking across types (half-to-even for floats, half-away-from-zero for integers and decimals). By contrast, `roundBankers(x, n)` implements exact **half-to-even (IEEE 754 banker's rounding)** uniformly across `Float32`, `Float64`, `Int8..Int256`, `UInt8..UInt256`, and `Decimal32..Decimal256` (verified exact to 42 significant digits on `Decimal256`), preserves `NULL`, `NaN`, `±Inf`, `-0`, and the exact receiver type, and accepts a bound `Int8` parameter `{p:Int8}` in scalar, aggregate, and window contexts identically on 26.8 and 26.11. (Only out-of-range overflow boundaries differ across server versions: `roundBankers(INT64_MIN, -1)` wraps to `9223372036854775800` on 26.8 vs. two's-complement `9223372036854775806` on 26.11, and `roundBankers(DBL_MAX, 2)` overflows to `inf` on 26.8 vs. returning `DBL_MAX` unchanged on 26.11 — consistent with S14's native server overflow model for fixed-width types.)
2. **Instant difference (`dt.diff`):** Converting `DateTime64(3)` values past year 2262 (e.g., `2299-12-31`) through `toUnixTimestamp64Nano` fails with ClickHouse error 407 (`DECIMAL_OVERFLOW`), and subtracting two `Float64` epoch timestamps suffers catastrophic cancellation (~10 bits of nanosecond precision lost). Extracting signed ticks via `toInt128(reinterpretAsInt64(x)) * 10^(9 - p)` for `DateTime64(p)` (guarded for `Nullable`) and `toInt128(toInt64(x)) * 10^9` for `DateTime`, subtracting in `Int128`, and converting the delta to `Float64` divided by the exact unit denominator (`1e3`..`6.048e14`, all exact in IEEE 754 binary64) is exact, overflow-free across 1900–2299 for all precisions `0..9`, timezone-independent (S15), and identical on 26.8 and 26.11. For two `DateTime` operands, `(toInt64(a) - toInt64(b))` directly avoids `Int128`; for `Date`/`Date32`, `toInt64(toDate32(a)) - toInt64(toDate32(b))` computes exact calendar day differences across 1900–2299.
3. **String concatenation (`str.concat`):** ClickHouse's `concat(a, b, ...)` handles `String`, `LowCardinality(String)`, `Nullable(String)`, and `LowCardinality(Nullable(String))` uniformly (returning `NULL` when any argument is `NULL`); wrapping `FixedString(N)` arguments in `substring(x, 1)` matches `str.len`/`str.lower`/`str.slice` (#212).

## Decision

1. **`now()` (#250):**
   - Add `now(): Expr<TTime, false>` to `spec/contracts.ts`, core exports (`src/index.ts`), `expr`/`where` formulas (`spec/expr.ebnf`), and canonical source (`spec/source.ebnf`, `src/source.ts`).
   - `now()` emits the existing zero-offset relative-time IR node `{ kind: "relativeTime", back: { kind: "fixed", ns: "0" } }`, so `last()` expansions and `now()` share one canonical IR representation and plan hash (L15).
   - Canonical source prints zero-offset relative times as `now()` (or `now(date: '...')` for relative dates) while `parseSource` continues accepting legacy `ago(0ns)`.
2. **`dt.diff(other, unit)` (#50):**
   - Add `TimeDiffUnit = "ns" | "us" | "ms" | "s" | "m" | "h" | "d" | "w"` and built-in `"dt.diff"` (`args: [receiver, other]`, `options: { unit }`).
   - Offered on `TimeAccessors.dt` for all `TimeDiffUnit` values (accepting timestamp expressions, UTC timestamp literals, `now()`/`ago()`, or `param()` placeholders) and on `DateAccessors.dt` for `"d" | "w"` (accepting `Date`/`Date32` expressions, date literals, or placeholders). Mixing dates and timestamps fails with `E-TYPE` (S27).
   - Returns `Float64` (`Expr<TFloat, Or<N, N2>>`), positive when receiver is later than `other`, `NULL` when either operand is `NULL`.
   - Remove `hours_open` computation from `dogfood/export.ts` (exporting raw `closed_at` on `pulls` instead) and compute open/review durations in chdf via `dt.diff` and `now()`.
3. **`round(decimals?)` (#60):**
   - Add `round(decimals?: number): Val<K, T, N>` to `NumericOps` (available on both row `Expr` and `Agg` reductions) and built-in `"round"` (`args: [receiver]`, `options: { decimals? }`, omitted when `0` so `x.round()` and `x.round(0)` have identical IR/hash).
   - `decimals` must be a finite integer in `[-30, 30]` (default `0`; negative values round left of the decimal point), failing with `E-TYPE` otherwise.
   - Uses **half-to-even (banker's rounding)** via ClickHouse `roundBankers(x)` (for `0`) or `roundBankers(x, {_chdf_p:Int8})` (for non-zero), preserving the receiver's numeric type and nullability.
   - Use `.round(2)` in `dogfood/tables.ts` / `dogfood/queries.ts` (`ci`, `review`, `open-pulls`, `pulls-by-milestone`, `spec-pulls`) so status tables show at most two decimal places.
4. **`str.concat(first, ...rest)` (#77):**
   - Add `str.concat(first, ...rest)` to `StringAccessors.str` and built-in `"str.concat"` (`args: [receiver, ...parts]` with at least one part, `options: {}`).
   - Accepts one or more `string` literals or `TStr` row expressions; returns `Expr<TStr, ...>` (nullable iff receiver or any part is nullable); lowers to ClickHouse `concat(...)` with `FixedString` wrapped via `substring(x, 1)`.
   - Also available in `expr` formulas (`str.concat(...)`, `dt.diff(...)`, `round(...)`, `now()`).
   - Exercise `str.concat` in `dogfood/queries.ts` returning `#n` as a column.

## Consequences

- `Builtin` grows from 25 to 28 closed names (`"str.concat"`, `"dt.diff"`, `"round"`).
- `spec/data/types.json`, `spec/data/functions.json`, `spec/data/signatures.json`, `spec/data/docs.json`, `dogfood/catalog.json`, `dogfood/catalog.d.ts`, and `dogfood/golden/` update in the same PR.
- Closes #50, #60, #77, and #250.
