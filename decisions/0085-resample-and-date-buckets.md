# 0085: Resample lowering, bucket fill policies, Date bucketing, and resample roles (L12/time)

2026-12-01 · accepted · issue #230 (T2) · builds decisions 0047 and 0069

**Context.**

- `resample().agg()` and `dt.floor()` on a `Date` / `Date32` were specified and refused by name (`E-CAPABILITY`).
- Decision 0047 (point 13) left `L12/time` open until the lowering of `resample`: the contracts held `validInterval` as `[start, end]` and `knownAt` as `{ column, collapsed? }`, while a resampled frame has only one bucket column (its label, `on`) and no hidden end column.
- Decision 0069 settled the owner's rule for `Date`: a date stands for the instant it begins at (00:00 in `tz`, UTC unless given; where midnight does not exist, the first instant of that date there), and `dt.floor` / `resample` on a `Date` count calendar dates from `1970-01-01`.

**Decision.**

1. **Roles of `resample().agg()` (`L12/time`, §8.1, `spec/contracts.ts`).**
   - `resample().agg()` keeps its column schema (`[on, ...by, ...measures]`); it never adds implicit SQL columns.
   - `Roles.validInterval` widens to hold either two columns (`readonly [start: string, end: string]`) or a bucket interval over one column:
     ```ts
     readonly validInterval?:
       | readonly [start: string, end: string]
       | { readonly column: string; readonly step: Duration; readonly label: "left" | "right" };
     ```
     For `label: "left"` the row describes `[column, column + step)`; for `label: "right"` it describes `[column - step, column)`. Downstream column-tracking verbs (`select`, `rename`, `drop`, `assign`, `groupBy`, `join`, `union`, `withRoles`) follow `column` just as `[start, end]` follows both endpoints.
   - `Roles.knownAt` gains an optional `readonly offset?: Duration` added to `column`:
     ```ts
     readonly knownAt?: { readonly column: string; readonly offset?: Duration; readonly collapsed?: true };
     ```
     On `resample(every, { on, label }).agg(...)`:
     - `eventTime` becomes `on` and `validInterval` becomes `{ column: on, step: every, label }`, both annotated (consequences of the verb, not catalog inference).
     - If the input frame had a `knownAt` column, it is kept where it is a group key or where an output is its `max` (with no `where`, preserving any `offset` and `collapsed`), and dropped and reported otherwise; a bucket-end `knownAt` is never invented when member rows had a `knownAt` that was discarded.
     - If the input frame had `assumedLag` (standing in for `knownAt`), `assumedLag` is dropped and reported as a role about the old event time, and no bucket-end `knownAt` is invented.
     - Otherwise (the input frame had neither `knownAt` nor `assumedLag`), `knownAt` becomes the bucket end: `{ column: on }` when `label === "right"`, or `{ column: on, offset: every }` when `label === "left"` (keeping `collapsed: true` if the frame was folded).
     - Downstream: `select`, `rename`, `drop`, `assign`, `groupBy`, `union`, and `withRoles` preserve `offset` beside `column`; a `filter` or `last` on `column` holds `knownAt` only when `offset` is absent (since `start <= asOf` does not hold `start + step <= asOf`); `join({ knownAt: "later" })` refuses `E-ROLE` when either side's `knownAt` carries an `offset`.

2. **`dt.floor` and `resample` on a `Date` / `Date32` (decision 0069).**
   - Default zone is `"UTC"` unless `tz` is given (so omitting `tz` on a `Date` is valid at every grain).
   - Output runtime type is `DateTime64(stepPrecision, tz)` (nullable iff receiver is nullable for `dt.floor`; always non-nullable for `resample`), which covers the entire `Date` (`1970–2149`) and `Date32` (`1900–2299`) range without 32-bit `DateTime` clamping and matches `DateAccessors.dt.floor(): Expr<TTime, N>` and `Resampled.agg(): ... ColType<TTime, false>`.
   - Calendar steps (`mo`, `q`, `y`) and whole-day fixed steps (`1d`, `1w`, …) floor calendar dates counted from `1970-01-01` via `toDate32` + `positiveModulo` / `addMonths(toDate32(toInt32(0)), …)`, then convert to the first instant of that date in `tz` via `toDateTime64(d32, 0, tz)`.
   - Sub-day fixed steps convert the date to `toDateTime64(toDate32(d), stepPrecision, tz)` and floor in `tz` by the S16 rule.

3. **Bucket lowering, `label`, `fill`, and `stalenessCap` (S15, S16).**
   - Rows with `on IS NULL` are excluded (`WHERE (on IS NOT NULL)`) and the bucket column is non-nullable (`assumeNotNull`).
   - On a `DateTime` / `DateTime64`, the bucket keeps the column's type (`nullable: false`), promoting precision to `DateTime64(stepPrecision, colTz)` only when a fixed step has finer sub-second precision than the column (so `label: "right"` and `fill` remain exact).
   - `fill: "none"` lowers directly to a single `GROUP BY` on the bucket label (`left` or `right`) and any `by` keys (with S5 float key normalization).
   - `fill: "zero" | "locf" | "linear"` computes present buckets once in a `WITH` CTE keyed by an exact integer bucket index `k: Int64` (bijective across calendar months, whole days, and sub-day ticks), expands `[min(k), max(k)]` per `by` group via `min(k) + toInt64(arrayJoin(range(toUInt64(max(k) - min(k) + 1))))` (with `HAVING count() > 0` when `by` is empty so empty inputs produce 0 rows), and `LEFT JOIN`s on `g.k = r.k` and `tuple(g.by…) = tuple(r.by…)` (which matches `NULL` and S5-normalized `NaN` identically under both `join_use_nulls = 0` and `1`).
   - `fill: "zero"` and `fill: "linear"` require numeric measures (`int`, `float`, `decimal`), refusing non-numeric measures with `E-TYPE`. `fill: "locf"` works on every measure type.
   - Present buckets always retain their aggregated values (including `NULL`). Empty buckets strictly inside `[min(k), max(k)]` receive:
     - `zero`: `0` in the measure's exact type;
     - `locf`: the measure value of the latest preceding present bucket (`argMaxIf(tuple(m), k, present) OVER (...)`);
     - `linear`: equal-bucket linear interpolation `prev + (next - prev) * ((k - prev_k) / (next_k - prev_k))` in `Float64` (`argMaxIf` / `argMinIf` over preceding / following present buckets).
   - `stalenessCap` applies uniformly across `zero`, `locf`, and `linear`: an empty bucket whose elapsed physical time `t_ns(k) - t_ns(k_prev)` exceeds `stalenessCap` receives `NULL`, making measures nullable (and refusing non-scalar measures with `notYet`, as in S8 `#194`).
   - `ResampleOptions` and `Resampled` gain an optional `Fill` type parameter (defaulting to `"none"`, preserving backwards compatibility) so `fill: "linear"` types measures as `TFloat` and `stalenessCap` types measures as nullable statically as well as at runtime.

**Consequences.**

- `spec/contracts.ts` updates `Roles`, `DateAccessors.dt.floor`, `ResampleOptions`, `Resampled`, and `Frame.resample`.
- `spec/spec.md` §5.1, §8.1, and §11.3 reflect the settled rules; `spec/data/verbs.json` already states the `resample().agg()` role rule.
- `LAWS.md` rows `L12/time`, `S15/buckets`, and `S16` become checked and pinned in `tools/laws-checked.txt`.
- `dogfood/golden/throughput.sql` climbs to rung 4 native, and `DateAccessors.dt.floor` moves from `specified` to `built`.
