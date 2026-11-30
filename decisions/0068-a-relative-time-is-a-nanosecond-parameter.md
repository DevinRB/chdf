# 0068: A relative time is a parameter in nanoseconds, typed in UTC

2026-11-30 · accepted · issue #229

**Context.**

- `ago(d)` and `last(d)` built and refused by name when compiled. Spec §10 says pass 1 turns a relative time into a parameter, bound where an instant is given and listed in `relative` where not (§11.3). It did not say what the parameter is called, what type it has, or how `now` is given and snapped.
- S25 said a relative time takes the type of the column beside it, at that column's precision in UTC, as a literal does. Beside a `DateTime`, that is whole seconds. Now minus a length is rarely a whole second: `now` comes from a clock, with milliseconds or more, and a length may be `1500ms`. A value of the column's precision has to be rounded, and the right rounding depends on the comparison: up for `>=` and `<`, down for `>` and `<=`. One relative time can stand in both.
- A literal has no such problem: a literal finer than its column is refused (S23), since the user wrote it. Nobody writes `now`.
- `ago()` standing alone, as in `select({ at: ago("1h") })`, has no column beside it at all.

**Decision.**

1. A relative time is a parameter of the printer's own, typed `DateTime64(9, 'UTC')`, whatever stands beside it. It is sent as text in UTC, like every instant (S15). `ago()` is that type wherever it stands.
2. Now, a relative time of no length, is `_chdf_now`. Every other length is `_chdf_ago0`, `_chdf_ago1` and so on, numbered in the order the plan first meets it. Two nodes of one length share one parameter.
3. `sql({ now })` takes an instant with a zone designator, as a literal beside a time is read (S15). It is snapped to the plan's grid: the last instant of the grid at or before it, the grid counted from the epoch. Each parameter is bound to that minus its length, in `params`. `asOf` is the snapped instant as text in UTC with `Z`, its fraction only where it has one. Without `now`, `relative` lists each parameter's name, type and length.
4. A relative time before 1677, the first instant `DateTime64(9)` holds, is `E-TYPE` where it is resolved.
5. Lengths are fixed: `ago` and `last` take a `FixedDurationInput` (contracts). So no zone enters a relative time, and the issue's bullet about months and years has nothing to apply to.
6. `last()` on a `Date` still refuses by name. Which instant a date begins at is the owner's question in #249, with `dt.floor` and `resample` on a `Date` (T2, #230).

**Evidence.**

- On 26.8, with the analyzer on and off and with `compile_expressions` at its first sight, and on 26.11: `DateTime` compared with `{p:DateTime64(9, 'UTC')}` is exact at one nanosecond either side of a second. Over a `MergeTree` ordered by a `DateTime`, the condition reads the key, 8 of 125 granules, and gives the right count.
- `test/engine.test.ts` pins `last`, `ago`, a now with a fraction, a now with an offset, a cached grid, and the parameters sent by hand. That is over a column of no zone, of three zones, of seconds, milliseconds and microseconds, under three session zones and three `date_time_input_format`s, with the key read. It is also pinned on the baseline server under each profile, and on 26.11.
- `test/reference.test.ts`: the interpreter evaluates a relative time at a given now. The generator draws `ago()` beside a time and the verb `last`, from a stream of their own. A table of times has lengths that land on its values and between them, and both agree on every case. An off-by-one-nanosecond mutant is found at the fourth seed.

**Consequences.**

- The SQL of a relative time does not depend on the column it is compared with, and nothing is rounded.
- S25's sentence on what `relative` reports is replaced: a relative time is `DateTime64(9, 'UTC')`, not the column's precision.
- A terminal that binds the relative times itself does what `sql({ now })` does, on the same grid.
- The dogfood questions measure from now with `ago()` and `last()`. The report gives every question one instant through `sql({ now })`, which answers #79.
