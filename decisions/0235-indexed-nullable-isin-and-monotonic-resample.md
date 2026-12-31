# Decision 0235: Indexed `Nullable` `isIn(subquery)`, Monotonic `resample()` Buckets, and Single-Scan `WITH FILL` (Wave C3)

- **Date:** 2026-12-31
- **Status:** Accepted
- **Related:** Issue #712, Decision 0069, Decision 0085, Decision 0177, Decision 0224
- **Authority:** `LAWS.md` (L8, L9, L13, S15/buckets, S16, S27), `spec/contracts.ts`, `spec/spec.md` (§5.1, §7, §10)

## Context

An audit of `src/sql.ts` identified three ClickHouse execution bottlenecks at scale:

1. **`Nullable` `isIn(singleColFrame)`** (decision 0224) emitted `arrayMap((_chdf_xN, _chdf_sN) -> (((argX IN _chdf_sN) OR (isNull(_chdf_xN) AND NULL)) AND materialize(notEmpty(_chdf_sN))), [lhs], [(SELECT groupUniqArray(_chdf_iv) FROM (<subStage>) AS _chdf_isN)])[1]`. That blinded `MergeTree` primary-key granule pruning (`Condition: true`, `Granules: 100/100`) and degraded lookups to `O(N × |S|)` array scans.
2. **`resample()` and `dt.floor()`** buckets emitted non-monotonic `reinterpretAsInt64(ts)` / `positiveModulo` / `toDate32` arithmetic, disabling `AggregatingInOrderTransform` (`optimize_aggregation_in_order = 1`) and primary-key range pruning on time-ordered `MergeTree` tables.
3. **`resample({ fill })`** referenced an unmaterialized `WITH _chdf_rN AS (...)` CTE twice (once for the dense `range()` grid, once for the `LEFT JOIN`), causing ClickHouse `26.8.51.4` to execute `ReadFromMergeTree` twice on the raw table under default settings (`enable_materialized_cte = 0`).

## Verified ClickHouse `26.8.51.4` & `26.12.3.7` Behavior

All lowerings were probed directly against `clickhouse/clickhouse-server:26.8` (`26.8.51.4`) and `clickhouse/clickhouse-server:latest` (`26.12.3.7`) before implementation:

### 1. `Nullable` `isIn(subquery)` indexing & 3VL semantics
- On a `MergeTree ORDER BY nk` table (`allow_nullable_key = 1`, `index_granularity = 100`, 10,000 rows, 100 granules, 2-element subquery `[150, 151, NULL]`):
  - Prior `arrayMap` / `groupUniqArray`: `Condition: true`, `Granules: 100/100` (full scan on both servers).
  - `(isNotNull(nk) AND (assumeNotNull(nk) IN (SELECT assumeNotNull(s) FROM sub WHERE isNotNull(s))))`: `Condition: and((assumeNotNull(nk) in 2-element set), (nk isNotNull))`, `Granules: 2/100` (both servers).
  - `(isNotNull(nk) AND (nk IN (SELECT assumeNotNull(s) FROM sub WHERE isNotNull(s))))`: `Condition: and((nk in 2-element set), (nk isNotNull))`, **`Granules: 1/100`** (both servers).
- In 3VL expression context (`.assign`, `SELECT`, `when`, `GROUP BY`, `HAVING`, `OR`, `NOT`, `notIn`, `UNION ALL`, `arrayMap`, aggregates, windows, nested `isIn(subquery)`), hoisting the non-NULL subquery once into a stage-level CTE `_chdf_isN` and emitting:
  `if(isNull(x), if(isNotNull((SELECT toUInt8(1) FROM _chdf_isN LIMIT 1)), NULL, toUInt8(0)), toUInt8((argX IN _chdf_isN)))`
  (with `if(isNaN(assumeNotNull(x)), toUInt8(0), ...)` for floats) builds a hash `Set` (`CreatingSet Set: subquery1` in `EXPLAIN actions = 1`), preserves exact S27/decision 0224 truth tables across empty, all-`NULL`, only-`NaN`, mixed-hit, and mixed-miss subqueries under both `transform_null_in = 0` and `1` and `min_count_to_compile_expression = 0`, and emits each subquery AST strictly once (L13).

### 2. `toStartOfInterval` pre-1970, post-2106, timezone, and monotonicity behavior
- On `26.8.51.4`, `toStartOfInterval(dt64, INTERVAL 1 minute | 1 hour | 1 day | 1 week | 1 month)` returns 32-bit `DateTime`/`Date` and clamps pre-1970 timestamps to `1970-01-01` (and `Date32('1969-12-31')` wraps to `2106-02-06`).
- On `26.8.51.4`, `toStartOfInterval(toDate('2149-06-06'), toIntervalDay(7))` clamps to `2106-02-07T06:28:15Z`.
- On **both** `26.8.51.4` and `26.12.3.7`, 2-argument `toStartOfInterval(ts, toInterval<Unit>({_chdf_p:Int64}))` (no 3rd timezone argument, which disables monotonicity and yields `Granules: 100/100`):
  - Preserves exact types without clamping across `1900..2260+` for:
    - `DateTime('UTC')` with `toIntervalSecond` (whole-second steps, including `1d`, `2d`, `1w` anchored to Thursday `1970-01-01`),
    - `DateTime64(3, 'UTC')` with `toIntervalMillisecond` (whole-ms steps, including `1d`, `2d`, `1w`),
    - `DateTime64(6, 'UTC')` with `toIntervalMicrosecond` (whole-µs steps),
    - `DateTime64(9, 'UTC')` with `toIntervalNanosecond` (all ns steps).
  - Unlocks `AggregatingInOrderTransform` under `optimize_aggregation_in_order = 1` and primary-key granule pruning (e.g. `Granules: 65/100` for `>= '2026-01-01 01:00:00'`), even with bound `Int64` interval parameters (L8).
  - For 16-bit `Date` (`1970-01-01..2149-06-06`), `toStartOfInterval(d, toIntervalMonth(n))` returns `Date` (never clamps at `2106`) and unlocks `AggregatingInOrderTransform` across all zones (`UTC`, `America/New_York`, `America/Sao_Paulo`).
- Non-UTC sub-day `toStartOfInterval` anchors at `1970-01-01 00:00:00 UTC` rather than `1970-01-01 00:00:00` in `tz` (diverging for `America/New_York` `6h`, `Asia/Kolkata` `1h`, `Europe/London` `6h`, `America/Sao_Paulo` `6h`, and `Pacific/Kiritimati` `6h`), `DateTime64(0, 'UTC')` widens to `DT64(3)` under `toIntervalMillisecond` and clamps pre-1970 under `toIntervalSecond` on `26.8`, and `Date32` wraps on `26.8`. Those stay on the existing exact `#bucketPlan` arithmetic.
- Adding `+ step` (`plus(toStartOfInterval(...), step)`) for `label: "right"` avoids `reinterpretAsInt64`/`toDecimal128` arithmetic, though `EXPLAIN PIPELINE` reports `AggregatingInOrderTransform: false` for `label: "right"` on both servers.

### 3. Single-scan `resample({ fill })` (`WITH FILL` vs CTE)
- `enable_materialized_cte` defaults to `0` on both `26.8.51.4` and `26.12.3.7`.
- On `26.8.51.4`, unmaterialized `WITH _r AS (...) SELECT ... FROM (grid) LEFT JOIN _r` executes `ReadFromMergeTree` twice (`ReadFromMergeTree=2`); on `26.12.3.7` the analyzer rewrites it to `ARRAY JOIN` (`ReadFromMergeTree=1`).
- On **both** `26.8.51.4` and `26.12.3.7`, `ORDER BY by... ASC NULLS LAST, k ASC WITH FILL STEP 1 INTERPOLATE (p AS toUInt8(0))`:
  - Scans the raw table strictly once (`ReadFromMergeTree=1`).
  - Preserves `AggregatingInOrderTransform` when `aggStage` groups by monotonic `toStartOfInterval(...)` and computes `k = intDiv(reinterpretAsInt64(b), stepUnits)` in the wrapper `SELECT`.
  - Fills strictly per-series across multi-key `by`, decreasing `k` across groups, negative `k`, `NULL`, `NaN`, `-inf`, `inf`, `LowCardinality(Nullable(String))`, `Enum8`, `Tuple(String, Int32)`, empty input, and single-row input.
  - Preserves `-0.0` vs `+0.0` and `NaN` on present (`p = 1`) rows.
  - **Exception on `26.8.51.4`:** Synthesizing a gap row for a non-nullable `Enum8`/`Enum16` without value `0` (top-level or inside a non-nullable `Tuple`) throws `Code: 691 (UNKNOWN_ELEMENT_OF_ENUM)`. Top-level non-nullable `Enum` measures are wrapped with `toNullable(...)` inside the `WITH FILL` stage and unwrapped with `assumeNotNull(...)` on present rows. Non-nullable `Tuple` measures containing non-nullable `Enum` (and `map`/`opaque` `by` keys) fall back cleanly to the CTE + `LEFT JOIN` shape (still benefiting from monotonic `GROUP BY` inside the CTE).

## Decision

1. **Positive 2VL filter lowering for `Nullable` `isIn(subquery)` (`src/sql.ts` `#restrictExpr`, `#flag`, `#inSubquery`):**
   - Strictly positive 2VL positions (top-level `WHERE`/`HAVING`/`agg.where`/`join` conditions, recursing only through positive `AND`/`OR` and positive `#flag` presence-flag leaves — never under `NOT`) emit `(isNotNull(x) AND (x IN (<nonNullSub>)))` when no LHS adaptation is needed (unwrapped via `let1` only for non-simple expressions), pruning `1/100` granules on `Nullable` primary keys with zero CTE.
   - When `adaptLhs` or float `isNaN` guards apply, emit `(isNotNull(x) AND [if(isNaN(xNn), 0, ...)] (adaptLhs(xNn) IN (<nonNullSub>)))`.
   - Subquery stages with nullable projections always filter `WHERE isNotNull(val)` and project `assumeNotNull(val)` so ClickHouse builds a non-nullable hash `Set`. Plain column-ref `Span`s are unwrapped when pushing `isNotNull` onto an earlier `WHERE` to preserve monotonic source-map ownership.
2. **Single-emit 3VL CTE lowering for `Nullable` `isIn(subquery)` (`src/sql.ts` `Stage.ctes`, `#naming`, `#print`, `#inSubquery`):**
   - Expression contexts (`.assign`, `SELECT`, `when`, `GROUP BY`, `HAVING`, `notIn`, `NOT`, `OR`-under-`NOT`) hoist the filtered non-NULL subquery once into a stage-level CTE `_chdf_isN` (saving/restoring `stage.ctes` on `#naming` rollback) and emit `if(isNull(x), if(isNotNull((SELECT toUInt8(1) FROM _chdf_isN LIMIT 1)), NULL, toUInt8(0)), ...)` with hash `Set`-backed `IN`.
   - `test/sourcemap.ts` allows `LIMIT 1` inside `_chdf_isN` emptiness probes and `ORDER BY ... WITH FILL STEP 1` inside `aggregate` stages (mirroring existing `resample` fill and `asofJoin` rules).
3. **Monotonic `toStartOfInterval` buckets (`src/sql.ts` `#bucketPlan`):**
   - Use 2-arg `toStartOfInterval(src, toInterval<Unit>(param))` (no timezone argument, L8-parameterized step) for UTC `DateTime`/`DateTime64(3|6|9)` fixed steps where `outRt.text === src.rt.text` (both `label: "left"` and `label: "right"` via `plus(...)`), and `toDateTime64(toStartOfInterval(d, toIntervalMonth(param)), 0, tzSlot)` for `Date` calendar steps with `label: "left"` across all zones.
   - Keep exact `#bucketPlan` arithmetic for zoned non-UTC `DateTime`/`DateTime64`, `DateTime64(0|1|2|4|5|7|8)`, `Date` whole-day/multi-day steps (avoiding `26.8`'s `2106-02-07` clamping), and `Date32`.
4. **Single-scan `WITH FILL` in `resample({ fill })` (`src/sql.ts` `#resample`):**
   - When `monoBucket` is available, group `aggStage` by `toStartOfInterval(...)` and derive `k = intDiv(...)` in the wrapper `SELECT`, preserving `AggregatingInOrderTransform` even on filled resamples.
   - Replace the double-scan `WITH cte AS (...) LEFT JOIN` with single-scan `ORDER BY by... ASC NULLS LAST, k ASC WITH FILL STEP 1 [INTERPOLATE (p AS toUInt8(0))]`, wrapping top-level non-nullable `Enum` measures with `toNullable`/`assumeNotNull`.
   - Fall back to the CTE + `LEFT JOIN` shape only when a measure is a non-nullable `Tuple` containing non-nullable `Enum` or when a `by` key is `map`/`opaque`.

## Evidence

- `test/sql.test.ts`: asserts 2VL vs 3VL split (including `NOT`, `notIn`, `OR`-under-`NOT`, presence flags, and nested `inSubquery` L13 single-emit count), monotonic `toStartOfInterval` vs exact fallbacks, single-scan `WITH FILL` vs `Tuple(Enum8)` CTE fallback, and clean `mapFaults()`.
- `test/engine.test.ts`: verifies `EXPLAIN indexes = 1` primary-key pruning (`<= 2/100` granules) on `MergeTree ORDER BY nk`, full 3VL/2VL truth tables across 5 subquery shapes × `transform_null_in = 0/1` × `min_count_to_compile_expression = 1000/0`, `GROUP BY` and nested `isIn(subquery)`, `EXPLAIN PIPELINE` `AggregatingInOrderTransform`, `EXPLAIN` `ReadFromMergeTree = 1` for `resample({ fill })`, `1969-12-31` / `1970-01-01` / `2149-06-06` / `2260-06-15` / DST transitions, non-nullable `Enum8` (no `0` member) via `WITH FILL`, and non-nullable `Tuple(Enum8, Int32)` via CTE fallback.
- `dogfood/golden/`: updated via `npm run golden` (pure SQL improvements on 8 golden queries, `31 insertions, 33 deletions`; zero changes to fixture results or `spec/rejections.txt`).
- `test/sql.test.ts`: `50/50` passing; `node tools/xref.ts` clean (`20 laws, 27 rules, 27 questions, 48 codes`).
- Live verification on both ClickHouse `26.8.51.4` (`:28123`) and `26.12.3.7` (`:28141`) under both default settings and `min_count_to_compile_expression=0`:
  - `test/engine.test.ts`: `172/172` in all 4 cells.
  - `test/reference.test.ts` (`CHDF_REFERENCE_CASES=250`): `27/27` in all 4 cells. (A `CHDF_REFERENCE_CASES=5000` HTTP run exceeded the 10-minute per-command timeout.)
  - `test/reference-m2.test.ts` (including updated ADR 0235 shape assertions): `9/9` in all 4 cells (`250/250` `resample()` cases agreeing: `73` direct `fill: "none"`, `177` single-scan `WITH FILL`, `52` monotonic `toStartOfInterval`, `177` `INTERPOLATE` presence flag, `131` `locf`/`linear` `argMaxIf`, `61` `linear` `argMinIf`, `116` `stalenessCap`, `113` `Date`/`Date32`, `78` calendar steps, `104` `by`-partitioned `WITH FILL`).

## Consequences

- `Nullable` `isIn(subquery)` filters now prune `MergeTree` primary-key granules (`100/100 -> 1/100` on the benchmark table) and look up via hash `Set`s instead of `groupUniqArray` linear scans.
- 3VL `Nullable` `isIn(subquery)` expressions stay L9-identical under `transform_null_in = 0/1` and L13-linear while using hash `Set` lookups and `LIMIT 1` emptiness checks.
- UTC `DateTime`/`DateTime64(3|6|9)` and `Date` calendar `resample()` queries unlock `AggregatingInOrderTransform` and primary-key pruning without sacrificing pre-1970 or post-2106 S16 correctness.
- `resample({ fill })` eliminates the redundant raw-table scan on ClickHouse `26.8.51.4` without requiring non-default `enable_materialized_cte = 1`.
