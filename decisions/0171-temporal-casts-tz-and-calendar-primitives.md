# 0171: Safe temporal `cast()` rules, `{ tz }` on `addMonths`/`addDays`, and remaining calendar primitives

- **Date:** 2026-12-17
- **Status:** Adopted
- **Issues:** Closes `#529` (extends decisions `0107`, `0157`)
- **Evidence:** `spec/contracts.ts`, `spec/spec.md`, `spec/expr.ebnf`, `spec/source.ebnf`, `spec/data/`, `src/bind.ts`, `src/builtins.ts`, `src/expr.ts`, `src/formula.ts`, `src/load.ts`, `src/local.ts`, `src/model.ts`, `src/source.ts`, `src/sql.ts`, `src/types.ts`, `test/reference.ts`, `test/engine.test.ts`, `test/local.test.ts`, `test/model.test.ts`, `test/bind.test.ts`, `test/builders.test.ts`, `test/builtins.test.ts`, `test/load.test.ts`, `test/source.test.ts`, `test/expr.test.ts`, `dogfood/uses.ts`, `dogfood/queries.ts`, `npm run gates`

## Context

Three calendar and temporal ergonomics gaps remained after `#510` (decision `0157`) and `#522`:

1. **Temporal `cast()` parity split (`src/bind.ts`, `src/sql.ts`, `src/local.ts`, `test/reference.ts`):** `castRefusal()` previously allowed only identity temporal casts, `Date -> Date32`, and same-precision same-family `DateTime`/`DateTime64` time-zone re-tagging. Casting `DateTime(tz)` / `DateTime64(p, tz)` to `Date32`, widening `DateTime(tz)` to `DateTime64(p, tz)`, upcasting `DateTime64(p1, tz)` to `DateTime64(p2, tz)` (`p2 >= p1`), narrowing `DateTime64(0, tz)` to `DateTime(tz)`, and zoning `Date` / `Date32` via `.cast(t.DateTime(tz))` / `.cast(t.DateTime64(p, tz))` failed SQL compilation with `E-CAPABILITY`, while `toLocal()` executed unchecked temporal conversions (using UTC day arithmetic instead of column/target time zones and silently accepting casts rejected by ClickHouse compilation).
   Empirical probes against ClickHouse `26.8.51.4` and `26.11.6.4` established four server behaviors that must govern checked lowerings:
   - `toDateTime64(toDate('1970-01-01'), p, 'Asia/Tokyo')` and `CAST(toDate('1970-01-01') AS DateTime64(p, 'Asia/Tokyo'))` silently shift `1970-01-01` forward to `1970-01-02 00:00:00` in eastern time zones (`UTC+`), whereas `toDateTime64(toDate32(d), p, tz)` returns exact `1970-01-01 00:00:00`.
   - `toDateTime(...)` and even `accurateCast(..., 'DateTime(...)')` silently wrap values outside `[1970-01-01 00:00:00 UTC, 2106-02-07 06:28:15 UTC]` (`Date('2120-01-01')` wraps to `1983-11-24`; `Date('1970-01-01')` in `Asia/Tokyo` wraps to `1970-01-02`; `DateTime64(0)` at `1950-02-15` wraps to `2086-03-23`).
   - `DateTime64(9)` ends at `2262-04-11 23:47:16.854775807 UTC`, so upcasting `Date32` (`1900–2299`) or `DateTime64(p1 < 9)` above that bound throws `DECIMAL_OVERFLOW` (`Code 407`) on `26.8` while silently clamping to `2262-04-11` on `26.11`.
   - `toDate32(DateTime(tz))` and `toDate32(DateTime64(p, tz))` evaluate the calendar date in the column's zone and preserve pre-1970 dates cleanly.
2. **`addMonths` / `addDays` lacked `{ tz }` (`S15`):** Unlike `lastDayOfMonth({ tz })`, `isEndOfMonth({ tz })`, and `startOfQuarter({ tz })`, `addMonths(n)` and `addDays(n)` rejected unzoned `DateTime`/`DateTime64` columns with `E-TYPE` because they accepted no `{ tz }` option.
3. **Missing calendar primitives:** Common reporting operations still required opaque `fn.*` escapes: `startOfMonth()`, `startOfYear()`, `startOfWeek()`, `endOfQuarter()`, `endOfYear()`, `addYears(n)`, `addWeeks(n)`, and calendar `dt.diff(other, "mo" | "q" | "y")`. Server probes showed ClickHouse `toStartOfMonth`, `toStartOfYear`, `toMonday`, and `toStartOfWeek(..., 1)` clamp pre-1970 `Date32`/`DateTime64` values to `1970-01-01` (`Date`), `toMonday(toDate('1970-01-01'))` clamps Thursday `1970-01-01` to `'1970-01-01'` instead of `'1969-12-29'`, and `dateDiff('month'|'quarter'|'year', b, a)` uses each operand's own zone (breaking anti-symmetry and `S15` when zones differ or are missing unless a single explicit `tz` 4th argument is provided).

## Decision

1. **Temporal `cast()` matrix across compiler, SQL, `toLocal()`, and `test/reference.ts`:**
   - Extract `temporalCastRefusal(from, to)` so `bind.ts` and `local.ts` enforce the exact same temporal conversion rules (throwing `E-CAPABILITY` with the same diagnostic message when refused, while `toLocal()` preserves `#415` `String -> Date/Date32/DateTime*` strict parsing).
   - **Allowed temporal casts:**
     - Identity (`from.text === to.text`).
     - `Date -> Date32`: `toDate32(arg)`.
     - Zoned `DateTime(tz)` / `DateTime64(p, tz)` -> `Date32`: `toDate32(arg)` (uses source zone; preserves pre-1970).
     - `Date -> DateTime64(p, tz)` (`zoneOf(to) !== undefined`): `toDateTime64(toDate32(arg), p, tz)` (avoids `1970-01-01` eastern-zone wrap bug).
     - `Date32 -> DateTime64(p, tz)` (`zoneOf(to) !== undefined`): `toDateTime64(arg, p, tz)` for `0 <= p <= 8`; when `p === 9`, guard `toInt64(toDateTime64(x, 0, tz)) > 9223372036` with `throwIf(..., 'Timestamp is out of range for DateTime64(9)')` so `2262-04-12..2299-12-31` fail loudly on both `26.8` and `26.11`.
     - `Date -> DateTime(tz)` (`zoneOf(to) !== undefined`) and `DateTime64(0, tz?) -> DateTime(tz)`: compute seconds `sec` (`toInt64(toDateTime64(toDate32(x), 0, tz))` for `Date`; `reinterpretAsInt64(x)` for `DateTime64(0)`) and range-guard with `throwIf(sec < 0 OR sec > 4294967295, 'Timestamp is out of range for DateTime')` before `toDateTime(..., tz)` (never silently wrapping `[1970-01-01 00:00:00Z, 2106-02-07 06:28:15Z]` bounds, matching `toLocal()` `E-TYPE`).
     - `DateTime` / `DateTime64(p1)` -> `DateTime64(p2)` (`p2 >= p1`):
       - Require explicit target zone whenever source has a zone (refusing zone-stripping per `S15`); allow unzoned-to-unzoned precision upcasts (zone-free rescaling) and unzoned-to-zoned (`toTimeZone`/`toDateTime64(..., p2, tz)`).
       - Same precision & family -> `toTimeZone(arg, tz)`; upcast to `0 <= p2 <= 8` -> `toDateTime64(arg, p2[, tz])`; upcast from `p1 < 9` to `p2 === 9` -> guard `reinterpretAsInt64(x) > floor((2^63 - 1) / 10^(9 - p1))` with `throwIf` so `26.8` and `26.11` fail uniformly above `2262-04-11 23:47:16.854775807 UTC`.
   - **Refused temporal casts (`E-CAPABILITY`):**
     - `Date32 -> Date` and any `DateTime* -> Date` (ClickHouse `Date` silently clamps/wraps pre-1970 and post-2149 values; cast to `Date32` instead).
     - `Date32 -> DateTime(tz)` (ClickHouse `DateTime` silently wraps pre-1970 and post-2106 values; cast to `DateTime64(0, tz)` instead).
     - Unzoned `DateTime` / `DateTime64(p)` -> `Date32` (`S15`: calendar date requires a time zone).
     - `Date` / `Date32` -> unzoned `DateTime` / `DateTime64(p)` (`S15`: midnight requires an explicit target time zone).
     - Zoned `DateTime*` -> unzoned `DateTime*` (cannot strip an explicit time zone per `S15`).
     - `DateTime64(p)` (`p > 0`) -> `DateTime*` and `DateTime64(p1)` -> `DateTime64(p2)` (`p2 < p1`) (lossy sub-second truncation).
   - **Local & reference parity:** `local.ts` uses `localWallParts` in source zone for `DateTime* -> Date32`, `wallToUtc(..., tz, "shift")` in target zone for `Date/Date32 -> DateTime*(tz)`, enforces `[0, 4294967295]` for `DateTime` and `[-2^63, 2^63-1]` ticks for `DateTime64(9)`. `test/reference.ts` mirrors the exact same allowed/refused rules and zone/range behavior.
2. **`{ tz?: string }` on calendar shifts (`addMonths`, `addDays`, `addYears`, `addWeeks`):**
   - `TimeAccessors` (and `DynamicAccessors`) accept optional `{ readonly tz?: string }` on `addMonths(n, options?)`, `addDays(n, options?)`, `addYears(n, options?)`, and `addWeeks(n, options?)`. `DateAccessors` accepts no `tz` option (`E-TYPE` at compile time and runtime).
   - SQL applies `fn(toTimeZone(arg, tz), n)` when `tz !== colTz` and converts back to `colTz` (or unzoned `toDateTime(toInt64(...))` / `toDateTime64(toDecimal128(...))` matching `#bucketPlan` / `dt.floor`), preserving receiver type and zone in all cases while fixing `S15` on unzoned columns when `{ tz }` is supplied. Formula syntax `addMonths(ts, n, 'tz')` etc. places trailing `tz` at positional slot `1`.
3. **Remaining calendar primitives & calendar `dt.diff` (`Builtin` grows 71 -> 78):**
   - Add 7 core built-ins to `spec/contracts.ts`, `src/builtins.ts`, `src/expr.ts`, `src/model.ts`, `src/formula.ts`, `src/source.ts`, `src/load.ts`, `src/local.ts`, `test/reference.ts`, and grammars:
     - `startOfMonth(options?)`: `toStartOfMonth(arg)` returning `Date` when receiver is `Date`; `addDays(d32, 1 - toInt32(toDayOfMonth(d32)))` via `let1` returning `Date32` on `Date32` and timestamps.
     - `startOfYear(options?)`: `toStartOfYear(arg)` returning `Date` when receiver is `Date`; `makeDate32(toYear(...), 1, 1)` returning `Date32` on `Date32` and timestamps.
     - `startOfWeek(options?)`: ISO Monday start (`1` = Monday) returning `Date32` for all temporal receivers via `addDays(d32, 1 - toInt32(toDayOfWeek(d32)))` (avoiding ClickHouse's `1970-01-01` clamping on `Date('1970-01-01'..'1970-01-04')` whose ISO Monday is `'1969-12-29'`).
     - `endOfQuarter(options?)`: returning `Date32` for all temporal receivers via `makeDate32(toYear(d32), intDiv(toMonth(d32) - 1, 3) * 3 + 3, if(toMonth(d32) BETWEEN 4 AND 9, 30, 31))` (avoiding `Date` `'2149-06-06'` overflow and pre-1970 clamping).
     - `endOfYear(options?)`: returning `Date32` for all temporal receivers via `makeDate32(toYear(...), 12, 31)` (avoiding `Date` `'2149-06-06'` overflow).
     - `addYears(n, options?)` & `addWeeks(n, options?)`: calendar shifts via ClickHouse `addYears` / `addWeeks`, accepting `IntOffset` (<=64-bit integer literals, expressions, or `param()`), preserving receiver type and `Nullable`, with optional `{ tz }` on timestamps.
   - Extend `TimeDiffUnit` with `"mo" | "q" | "y"`:
     - On `DateAccessors.dt.diff(other, unit)` (`unit: "d" | "w" | "mo" | "q" | "y"`): lowers `"mo" | "q" | "y"` to `toFloat64(dateDiff('month'|'quarter'|'year', other, recv))`. Rejects `{ tz }`.
     - On `TimeAccessors.dt.diff(other, unit, options?)`: fixed units `"ns".."w"` reject `{ tz }` and remain timezone-independent; calendar units `"mo" | "q" | "y"` accept optional `{ tz?: string }` and require an effective zone (`options.tz` or common `zoneOf(recv) === zoneOf(other)`, failing `E-TYPE` per `S15` when either side is unzoned or zones differ without `{ tz }`), lowering to `toFloat64(dateDiff('month'|'quarter'|'year', other, recv, effTz))`. Formula `dt.diff(a, b, unit, tz?)` maps trailing `tz` after two positional args (`unit` + optional `tz`).

## Consequences

- Temporal casts and all 78 built-ins execute identically across ClickHouse `26.8 LTS`, ClickHouse `26.11+` (default and JIT `min_count_to_compile_expression=0`), `toLocal()`, and `test/reference.ts` with zero silent wrapping/clamping and zero schema drift.
- MergeTree primary-index pruning works for constant RHS bounds built with `startOfMonth`, `startOfYear`, `startOfWeek`, `endOfQuarter`, `endOfYear`, `addYears`, and `addWeeks` without emitting false `A-KEY-FILTER` / `A-KEY-WRAPPED` advisories.
