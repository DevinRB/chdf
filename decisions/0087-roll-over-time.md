# 0087: Rolling windows over time (`roll({ window, on, closed })`)

2026-12-01 · accepted · issue #259 (T3e, the fifth part of #231)

**Context.**

- Decision 0072 lowered `roll({ rows })` and `minPeriods`, splitting rolling windows over elapsed time (`roll({ window, on, closed })`), the §8.5 default `on` column, the `[HYP M1]` tick-scaled `RANGE` offset measurement on `DateTime64`, and open question O-11 into #259.
- S17 specifies that a time window covers `(t − w, t]` (or `[t − w, t]` with `closed: "both"`), includes every row that shares the order value, and yields `NULL` below `minPeriods` values of the joint sample (S21).

**Empirical measurements on ClickHouse 26.8.51.4 and 26.11.6.4** (default and `min_count_to_compile_expression=0`):

1. **Direct `RANGE OFFSET` on `DateTime64(p)` is not implemented** (`Code: 48 NOT_IMPLEMENTED`) on both `26.8.51.4` and `26.11.6.4`. Projecting via `reinterpretAsInt64(on)` yields exact signed 64-bit tick counts since 1970-01-01 00:00:00 UTC across all precisions `0..9`, pre-1970 negative timestamps, and all IANA time zones (physical UTC instants across DST).
2. **`RANGE OFFSET` caps numeric offsets at `2,147,483,646` (`INT32_MAX − 1`)** (`Code: 36 BAD_ARGUMENTS`) on both `26.8.51.4` and `26.11.6.4` regardless of `ORDER BY` column type (`Int64`, `UInt64`, `Int128`, `Float64`, `DateTime`, `Date`), and rejects `INTERVAL` offsets (`Code: 36`). This settles `[HYP M1]`: exact tick-scaled `RANGE` windows cover up to ~5.88M years on `Date`/`Date32`, ~68.09 years on `DateTime`/`DateTime64(0)`, ~24.85 days on `DateTime64(3)`, ~35.79 minutes on `DateTime64(6)`, and ~2.147 seconds on `DateTime64(9)`.
3. **Nullable time columns diverge across server versions under raw `RANGE`:** on `26.8.51.4`, `ORDER BY nullable_ts ASC NULLS LAST RANGE BETWEEN w PRECEDING AND CURRENT ROW` leaks non-NULL rows into the `NULL` row's frame, whereas `26.11.6.4` isolates them.
4. **O-11 (same-timestamp peer exclusion without a `rows:` frame):** neither `26.8.51.4` nor `26.11.6.4` supports SQL:2011 `EXCLUDE TIES`/`GROUP`/`CURRENT ROW` (`Code: 62 SYNTAX_ERROR`), and both reject multi-column `ORDER BY` in `RANGE OFFSET` frames (`Code: 36: The RANGE OFFSET window frame requires exactly one ORDER BY column`). Opened as owner decision issue #293 (`kind:decision`, `owner`).

**Decision.**

1. **Tick expression and exact offset.** Every `Date`, `Date32`, `DateTime`, and `DateTime64(0..9)` column is supported in `roll({ window, on })`:
   - `Date` / `Date32` (`tickNs = 86_400_000_000_000n`): `toInt32(on)`
   - `DateTime` (`tickNs = 1_000_000_000n`): `toInt64(toUInt32(on))`
   - `DateTime64(p)` (`tickNs = 10^(9−p)` ns): `reinterpretAsInt64(on)`
   - Exact tick offset for any fixed positive window `wNs` nanoseconds:
     - `closed: "right"` (`(t − w, t]`): `offset = (wNs − 1n) / tickNs`
     - `closed: "both"` (`[t − w, t]`): `offset = wNs / tickNs`
   - Emits `ORDER BY <tickExpr> ASC NULLS LAST RANGE BETWEEN <offset> PRECEDING AND CURRENT ROW`.
2. **Server offset ceiling refused by name.** When `offset > 2_147_483_646n`, pass 1 refuses with `E-CAPABILITY` rather than silently truncating precision or emitting SQL the server rejects.
3. **Nullable `on` columns (S3, S17).** A row whose `on` time is `NULL` has no timestamp: it is excluded from every non-NULL row's window and receives `NULL` as its own window result. Lowered identically on all server versions by adding `isNull(on)` to `PARTITION BY`, using `ifNull(<tickExpr>, toInt64(0))` (or `toInt32(0)` for dates) in `ORDER BY`, and guarding the output with `if(isNull(on), NULL, ...)` (combined with `minPeriods` when `minPeriods > 0`).
4. **Default `on` written at the verb (§8.5).** `roll({ window })` without `on` is accepted by the expression builder and resolved to the frame's `eventTime` role column by the enclosing verb (`select`, `assign`, etc.) before storing the plan node, refusing with `E-TYPE` when the frame has no `eventTime` role.
5. **All 60 cells of `roll.time` established.** `tools/reductions.ts` derives and verifies all 60 cells of `roll.time` on embedded, `26.8.51.4`, and `26.11.6.4` under every profile, leaving zero unknown cells in `spec/data/reductions.json`.

**Consequences.**

- `fixtures/market.ts` `"a rolling quantity"` promotes to `waits: null` and agrees across all four sources.
- `dogfood/queries.ts` `ci-trend` climbs to rung 4 native (40/40 dogfood questions native).
- `S17` becomes checked and pinned in `tools/laws-checked.txt` (45/48 rows checked).
- O-11 remains tracked for owner confirmation in #293.
