# 0157: Calendar and Period-End Date Primitives (`lastDayOfMonth`, `isEndOfMonth`, `addMonths`, `addDays`, `startOfQuarter`)

- **Date:** 2026-12-16
- **Status:** Adopted
- **Issues:** Closes `#510`
- **Evidence:** `spec/contracts.ts`, `spec/spec.md` (§5.1, §5.4, §5.7), `spec/expr.ebnf`, `spec/source.ebnf`, `spec/data/functions.json`, `src/builtins.ts`, `src/expr.ts`, `test/engine.test.ts`, `test/local.test.ts`, `test/reference.ts`, `dogfood/queries.ts`, ClickHouse `26.8.51.4` (`ch268`), `26.11.6.4` (`chnew`), and embedded `chdb`

## Context

Auditing financial close hygiene and rolling lookback windows in `#510` required dropping down to raw SQL (`toLastDayOfMonth`, `toStartOfQuarter`, `addMonths`, `addDays`), forfeiting type checking, `toLocal()`, reference-interpreter parity, `loadPlan({ mode: "safe" })`, and `seal(..., { requireCausal: true, noAssumptions: true })`.

Empirical probes across ClickHouse `26.8.51.4`, `26.11.6.4`, and embedded `chdb` uncovered several subtle ClickHouse behaviors that a naive 1:1 lowering would miscompile:

1. **`toLastDayOfMonth` and `toStartOfQuarter` downgrade and clamp `Date32` / `DateTime64`:** Calling native `toLastDayOfMonth(Date32('1950-02-15'))` or `toStartOfQuarter(Date32('1950-02-15'))` returns `Date` (`1970-01-01`), clamping pre-1970 values and producing `schemaDrift` if typed as `Date32`. Additionally, `toStartOfInterval(Date32('1950-02-15'), INTERVAL 1 QUARTER)` wraps on ClickHouse `26.8.51.4` (`2129-06-07`), whereas `26.11.6.4` returns `1950-01-01`.
2. **Naive `toDate(col) = toLastDayOfMonth(col)` fails pre-1970, across timezones, and on `Date` max:**
   - Pre-1970 `Date32('1950-02-15')`: both sides clamp to `Date('1970-01-01')`, falsely returning `true`.
   - `Date('2149-06-06')` with naive `toDayOfMonth(addDays(col, 1)) = 1`: `addDays` wraps `Date` `2149-06-06 + 1` back to `1970-01-01` and falsely returns `true` (`toLastDayOfMonth(toDate('2149-06-06'))` also overflows on `26.8` to `1970-01-24`).
   - Timestamps near midnight across time zones require zone conversion (`toDate32(col, tz)`) before adding a day.
3. **`addDays` and `addMonths` on unzoned `DateTime`/`DateTime64` depend on `session_timezone`:** Across DST (`2026-03-08 06:30:00Z`), ClickHouse `addDays(toDateTime(1772951400), 1)` advances `86400s` under `UTC` but `82800s` under `America/New_York`. Under S15, unzoned timestamp columns must be rejected at compile time.
4. **Wide integer offsets (`Int128`, `UInt128`, `Int256`, `UInt256`):** ClickHouse rejects offsets wider than 64 bits with `Code: 43 (ILLEGAL_TYPE_OF_ARGUMENT)`.
5. **Primary-key pruning (`EXPLAIN ESTIMATE`):** Predicates placing `lit(...).addMonths(-1)` / `.addDays(-35)` on the RHS against a `Date`/`Date32` sort key prune parts and granules down to the matching range on both `26.8` and `26.11` (including `min_count_to_compile_expression=0`). On `Date`, `toLastDayOfMonth(d)` and `toStartOfQuarter(d)` also prune `MergeTree` primary keys.

## Decisions

1. **Contract & Grammar (`spec/contracts.ts`, `spec/spec.md`, `spec/expr.ebnf`, `spec/source.ebnf`):**
   - Add `"lastDayOfMonth"`, `"isEndOfMonth"`, `"addMonths"`, `"addDays"`, and `"startOfQuarter"` to `Builtin` (`66 -> 71` built-ins; `400 -> 415` contract members across `DateAccessors`, `TimeAccessors`, and `DynamicAccessors`).
   - On `DateAccessors<N>`: `lastDayOfMonth()`, `isEndOfMonth()`, `startOfQuarter()` take no arguments (`E-TYPE` on `{ tz }` or any arg).
   - On `TimeAccessors<T, N>`: `lastDayOfMonth(options?: { readonly tz?: string })`, `isEndOfMonth(options?: { readonly tz?: string })`, `startOfQuarter(options?: { readonly tz?: string })` read calendar dates in `options.tz` or column zone (`E-TYPE` when neither is present, S15).
   - On both `DateAccessors` and `TimeAccessors`: `addMonths(n)` and `addDays(n)` accept `IntOffset` (integer literal `number | bigint`, `Placeholder<string>` inferred as `Int64`, or `≤64`-bit integer row `Expr`), preserving receiver type and propagating `Nullable` from both receiver and offset; on `DateTime`/`DateTime64`, both require a zoned column (S15).
2. **Exact SQL Lowerings (`src/builtins.ts`):**
   - `lastDayOfMonth` / `startOfQuarter` on `Date`: emit `toLastDayOfMonth(x)` / `toStartOfQuarter(x)` preserving `Date` (and ClickHouse primary-key pruning on `Date`).
   - `lastDayOfMonth` / `startOfQuarter` on `Date32` and `DateTime`/`DateTime64` (via `d32 = toDate32(x, tz)` bound once with `let1`): emit `addDays(addMonths(toDate32(toInt32(0)), (toInt64(toYear(v)) - 1970) * 12 + toInt64(toMonth(v))), -1)` and `addMonths(toDate32(toInt32(0)), (toInt64(toYear(v)) - 1970) * 12 + intDiv(toInt64(toMonth(v)) - 1, 3) * 3)` returning `Date32` (preserving full `1900–2299` range and matching `RType` cleanly with zero `schemaDrift`).
   - `isEndOfMonth`: normalize to `d32` (`hay` on `Date32`, `toDate32(hay)` on `Date`, `toDate32(hay, tz)` on timestamps) and emit `(toDayOfMonth(addDays(d32, 1)) = 1)` returning `Bool` (`UInt8` / `Nullable(UInt8)`, `uint8Bool: true`), handling pre-1970 dates, `Date('2149-06-06')`, DST transitions, and `Nullable` accurately while evaluating the input once.
   - `addMonths` / `addDays`: emit `addMonths(hay, n)` / `addDays(hay, n)` preserving receiver dtype and propagating `Nullable`.
3. **Full-Stack Support (`src/expr.ts`, `src/load.ts`, `src/bind.ts`, `src/formula.ts`, `src/source.ts`, `src/local.ts`, `test/reference.ts`):**
   - Implement matching local and reference evaluation across `Date`, `Date32`, `DateTime`, and `DateTime64` (including DST `"shift"` resolution in `wallToUtc`, matching ClickHouse across spring-forward and fall-back transitions).
   - Untyped parameters passed to `addMonths`/`addDays` bind as `Int64` (S25). Constant RHS window bounds (`r.d.gte(lit(...).addMonths(-1))`) preserve `EXPLAIN ESTIMATE` key pruning.

## Consequences

- Month-end close checks (`r.as_of_date.isEndOfMonth()`, `r.as_of_date.lastDayOfMonth()`) and rolling lookback predicates (`r.as_of_date.gte(lit(t.Date32, "2026-03-31").addMonths(-1))`) express natively without raw SQL across `Date`, `Date32`, `DateTime`, and `DateTime64`, with zero `schemaDrift`, full `toLocal()` / reference parity, safe-mode IR loading, and causal seal compatibility.
