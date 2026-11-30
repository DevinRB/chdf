# 0069: A date begins at midnight, in UTC unless a zone is given

2026-11-30 · accepted · ruled by the owner · issue #249

**Context.**

- Three things wait for one rule: `last(d)` on a `Date`, `dt.floor` of a `Date`, and `resample` on a `Date`. Each needs the instant a date begins at (§5.1).
- `last` compares a date with now, which is an instant. So the zone decides whether today has begun. At 02:00 UTC on a Tuesday it is 18:00 on Monday in Los Angeles.
- #249 set out four options: midnight in UTC, midnight in a zone the user gives, the whole day in UTC, or refusing.

**Decision.**

1. A date stands for the instant it begins at: 00:00 in a zone, UTC unless one is given. Where midnight does not exist in the zone, it is the first instant of that date there. The owner ruled UTC by default, with the zone as an override.
2. `last(back, { on, tz })` takes the zone as `tz` (contracts). On a `Date` it keeps the dates that begin in `[now − back, now)`. The zone is written into the plan, UTC where none is given, as every default of sugar is (spec §3.1 rule 7). On a time, `tz` is `E-TYPE`: an instant has no zone to begin in.
3. The plan says it with a relative time written as a date: `relativeTime` gains `date`, a zone (contracts `ExprNode`). With it, the node is a `Date32`: the first calendar date in that zone that begins at or after the instant. `last` on a `Date` is `d >= first(now − back) AND d < first(now)`. The column is compared with constants, so the key is read.
4. The SQL of the first date at or after an instant `x` is `addDays(toDate32(subtractNanoseconds(x, 1), z), 1)`. That is the day after the date of the instant before it, which is exact whether or not `x` falls on a midnight. The zone `z` is a `String` parameter, since every value is one (L8).
5. Canonical source writes it `ago(1w, date: 'UTC')` (`spec/source.ebnf`), and the reader takes only a zone in quotes there.
6. `dt.floor` and `resample` on a `Date` follow the same rule when T2 builds them (#230). Their arithmetic is over calendar dates, counted from 1970-01-01.

**Evidence.**

- On 26.8, with the analyzer on and off and with `compile_expressions` at its first sight, and on 26.11:
  - The first date in Los Angeles at or after 2026-11-30 08:00:00 UTC is 2026-11-30, and one nanosecond later it is 2026-12-01.
  - On Kiritimati, at 2262-04-11 23:47:16 UTC, it is 2262-04-13.
  - `toDate32` of 1700 is 1700-01-01, not clamped.
  - A zone sent as `{z:String}` is taken.
  - Over a `MergeTree` ordered by a `Date`, seven days of Los Angeles read 3 of 100 granules and count 11-23 to 11-29.
- `test/engine.test.ts` covers a `Date` and a `Date32` in UTC by default, UTC given, Los Angeles, Kolkata and Kiritimati. It includes now on a midnight, a nanosecond after one, and the example of #249, under three session zones and two `date_time_input_format`s, with the key read.
- The reference interpreter has the calendar of UTC and evaluates a date there. The generator draws `last` on a `Date`, a `Date32` and a nullable `Date` with no zone, beside the times. A mutant without the nanosecond is found at the fourth seed.

**Consequences.**

- `last()` works on daily tables. Someone whose dates are local days passes their zone.
- The reference does not check a zone other than UTC. Those are the server's tz database, which the engine tests pin.
- T2's bullet loses `last()` on a `Date`, which this builds.
