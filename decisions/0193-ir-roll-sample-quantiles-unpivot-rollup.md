# Decision 0193: Wave 4 Analytical IR & SQL Extensions (Centered/Forward `roll`, `sample`, `quantiles`/`topK`/`windowFunnel`, `unpivot`, and `withRollup`/`withCube`)

- **Date:** 2026-12-22
- **Status:** Accepted
- **Related:** Issue #580, Decisions 0041, 0058, 0087, 0097, 0136, 0139, 0177, 0178, 0188, 0189, 0191
- **Authority:** `spec/spec.md` (§5.2, §5.3, §5.7, §8.1, §8.2, §13), `spec/contracts.ts`, `spec/source.ebnf`, `LAWS.md` (L1, L2, L8, L9, L10, L11, L12, L13)

## Context

Issue #580 completes the Wave 4 analytical IR and ClickHouse SQL extensions that could not be expressed cleanly through earlier syntactic-sugar waves alone:

1. **Centered and forward-looking `roll()` frames:** `roll()` previously supported only trailing windows (`rows: n` or `window: d`, ending at `CURRENT ROW`), preventing centered moving averages (`preceding: 2, following: 2`) and forward-looking event-study or label windows (`preceding: 0, following: "1h"`).
2. **Table sampling (`Frame.sample()`):** ClickHouse supports `SAMPLE k [OFFSET m]` directly on MergeTree tables configured with `SAMPLE BY`, but chdf had no typed IR or SQL lowering for `SAMPLE` without dropping to `chdf.query()`.
3. **Typed analytical reductions (`quantiles`, `topK`, `windowFunnel`):** Multi-level quantiles, frequent-item `topK`, and conversion-funnel `windowFunnel` previously required opaque `aggFn.*.with(...).as(...)` escapes (rejected by `loadPlan({ mode: "safe" })`, untyped in `toLocal()`, and unverified across ClickHouse settings).
4. **Wide-to-long reshaping (`Frame.unpivot()`):** While `pivot()` reshaped long-to-wide, melting wide metric columns into `(name, value)` rows had no typed verb or schema-checked SQL lowering.
5. **Multi-level subtotals (`Grouped.withRollup()` & `Grouped.withCube()`):** `withTotals()` emitted a single grand-total row via `union()`, leaving hierarchical prefix subtotals (`WITH ROLLUP`) and power-set cross-tabulations (`WITH CUBE`) unexpressed.

## Decision

### 1. Centered & Forward-Looking `roll({ preceding, following, ... })`
- Extend `RollOptions`, `WindowPartitionOptions`, and `WindowSpec` in `spec/contracts.ts` to accept `{ preceding, following }` alongside existing `{ rows }` and `{ window }` forms (for both row-count frames and fixed-duration time frames).
- **Canonical IR backward compatibility:**
  - Trailing windows (`following` omitted or `0` / `"0ns"`) canonicalize identically to existing IR (`{ kind: "rows", orderBy, n: preceding + 1 }` or `{ kind: "time", on, length, closed }` with `following` omitted), preserving byte-for-byte identical canonical plans and SQL for every trailing query.
  - Forward-looking windows (`following > 0`) store `following: number` (rows) or `following: FixedDuration` (time); time frames allow `length: 0ns` when `following` is positive (pure forward window `[t, t + following]`).
- **SQL lowering (`src/sql.ts`):**
  - Row frames emit `ROWS BETWEEN <n - 1> PRECEDING AND <following> FOLLOWING` (or `CURRENT ROW` when `following` is omitted).
  - Time frames emit `RANGE BETWEEN <back> AND <fwd>`, where `<back>` is `CURRENT ROW` when `preceding = 0ns` or `<backOffset> PRECEDING` otherwise (`backOffset = closed === "both" ? backNs / tickNs : (backNs - 1n) / tickNs`), and `<fwd>` is `<fwdOffset> FOLLOWING` (`fwdOffset = fwdNs / tickNs`) when `following` is present or `CURRENT ROW` otherwise. Pass 1 validates both `backOffset` and `fwdOffset` against ClickHouse's `2,147,483,646` tick `RANGE` limit.
- **Causality (`src/causal.ts`, L11):** Any `roll` window with `following` present is reported as forward look-ahead by `checkCausal()` (for both row and time frames) and participates in `allowLookahead` column exemptions identically to `lead()` / negative `shift()`.
- **Canonical source (`spec/source.ebnf`, `src/source.ts`):** Forward `roll` prints and round-trips as `.roll(preceding: ..., following: ..., ...)`.

### 2. `Frame.sample(rateOrRows, { offset? })` & `LocalFrame.sample()`
- Add optional `sample?: SampleSpec` (`{ k: number; offset?: number }`) on the `scan` plan node (`src/plan.ts`).
- `rateOrRows` validates as either a fraction in `(0, 1]` or a positive integer `>= 1` (`E-TYPE` otherwise); optional `offset` validates as a fraction in `[0, 1)` or non-negative integer (`E-TYPE` otherwise).
- `Frame.sample()` applies only to direct table scans (combining cleanly with `.final()` in either order; rejecting non-scan frames, duplicate `.sample()`, and catalog views with `E-TYPE`).
- **SQL lowering (`src/sql.ts`):** Emits `SAMPLE <k> [OFFSET <m>]` strictly **after** `AS <alias>` and **after** `FINAL` (`FROM db.tbl AS _t0 FINAL SAMPLE 0.1 OFFSET 0.2`), matching ClickHouse parser grammar.
- **Advisory (`A-SAMPLE-NO-KEY`):** When a catalog snapshot describes the scanned table and records no `samplingKey`, `advise()` emits `A-SAMPLE-NO-KEY`.
- **Local execution (`src/local.ts`, L10):** `LocalFrame.sample()` is pure and deterministic (zero `Math.random()` or clock access), selecting rows via a 32-bit SplitMix/Murmur3 hash of the row index so fractional `offset` windows partition the table deterministically (e.g., `sample(0.5)` and `sample(0.5, { offset: 0.5 })` are disjoint halves covering 100% of rows).

### 3. Typed Reductions: `quantiles`, `topK`, and `windowFunnel`
- Add `"quantiles"`, `"topK"`, and `"windowFunnel"` to `Kernel` in `spec/contracts.ts`, lowering cleanly in safe-mode `loadPlan({ mode: "safe" })`, canonical source `toSource()`/`parseSource()`, `toLocal()`, `test/reference.ts`, and `tools/reductions.ts`:
  - **`expr.quantiles(levels, { approx? })`** (`NumericKernels`): takes a non-empty array of probabilities in `[0, 1]` (canonicalized into `options.ps`), returns `Agg<TArray<TFloat>, false>`. Lowers to `if(counted() = 0, CAST([] AS Array(Float64)), quantilesExactInclusive[Distinct](...)(...))` (or `quantiles[Distinct]` when `approx: true`, with wide-int/Decimal casting and `groupUniqArray` + R-7 interpolation for exact distinct wide ints/Decimals, symmetric with `quantile()`). Returns `[]` on empty/all-NULL groups under both `aggregate_functions_null_for_empty=0` and `1` (L9), and `[NaN, ...]` on all-`NaN` groups (S3). Exact `quantiles` on large inputs emits `A-EXACT-LARGE`. Supports `none`, `over`, `cum`; rejects `roll` with `E-CAPABILITY` (non-nullable `Array`).
  - **`expr.topK(k, { loadFactor? })`** (`CommonKernels`): takes a positive integer `k` and optional integer `loadFactor >= 1`, returns `Agg<TArray<T>, false>`. Lowers to `topK[If]({k:UInt64}[, {lf:UInt64}])(identity(val)[, cond])`, stripping outer `Nullable` and `LowCardinality` and returning `[]` on empty/all-NULL groups under all settings (L9). Rejects `.distinct()` with `E-COMBO` and `.roll()` with `E-CAPABILITY`.
  - **`windowFunnel(window, ts, ...conds)` / `windowFunnel({ window, on?, conditions, mode? })`** (top-level export from `src/index.ts`): takes a non-negative fixed duration (for `Date`/`Date32`/`DateTime`/`DateTime64` timestamps) or non-negative integer window (for up to 64-bit integer timestamps), 1–32 boolean condition expressions, and optional ClickHouse mode (`"strict_deduplication" | "strict_order" | "strict_increase" | "strict_once"`). Omitting `{ on }` in the options form resolves from the frame's `eventTime` role in `agg()`/`groupBy().agg()`/`select()`/`assign()` (failing with `E-TYPE` if absent). Returns `Agg<TInt<8, false>, false>` (`UInt8`). Lowers to `ifNull(windowFunnel[If]({w:UInt64}[, {mode:String}])(tsExpr, cond1, ...[, rowCond]), toUInt8(0))`, mapping `DateTime64`, `Date32`, and signed integers monotonically to `UInt64` via `bitXor(..., 2^63)` (working around ClickHouse's `Code: 43` rejection of `DateTime64`/signed ints), coercing `Nullable(Bool)` conditions via `ifNull(..., false)`, skipping `NULL` timestamps via `isNotNull(ts)`, and guaranteeing `UInt8` `0` on empty groups under `aggregate_functions_null_for_empty=0/1` (L9). Rejects `.distinct()` with `E-COMBO`; supports all five scopes (`none`, `over`, `cum`, `roll.rows`, `roll.time`). Both `src/local.ts` and `test/reference.ts` implement ClickHouse-exact funnel semantics across all five modes (including Kuhn bipartite matching on equal-timestamp ties for `strict_once`), verified on both ClickHouse 26.8 and 26.12.

### 4. `Frame.unpivot({ columns, nameAs?, valueAs? })` & `LocalFrame.unpivot()`
- Add `unpivot` plan node (`{ kind: "unpivot", source, columns, nameAs, valueAs }`) to `PlanNode`.
- Requires a non-empty list of unique existing columns; defaults `nameAs` to `"name"` and `valueAs` to `"value"`, rejecting name collisions (`E-DUPCOL`).
- Unifies column types across `columns` via `unionColType` / `UnionCol` (widening compatible types losslessly, e.g., `Int32` + `Int64` -> `Int64`, `Nullable` + non-null -> `Nullable`, and rejecting incompatible mixes such as `String` + `Int64` with `E-TYPE`).
- **SQL lowering (`src/sql.ts`):** Lowers to parallel ClickHouse `ARRAY JOIN {p:Array(String)} AS _chdf_u0, [cast_c1, cast_c2, ...] AS _chdf_u1` (parameterizing column names per L8, casting values via `#castFullKey`, independent of `join_use_nulls`, L9).
- **Roles, evidence & causality:** Drops roles on unpivoted columns, drops row-uniqueness roles (`uniqueKeys`, `uniqueOrder`, `tieBreakSeq`) and `additive` measures on preserved columns (matching `explode`, L12), clears uniqueness proofs and domain proofs on unpivoted/output columns, and merges look-ahead taint of all unpivoted columns onto `valueAs`.

### 5. `Grouped.withRollup()` & `Grouped.withCube()` (and `LocalGrouped` parity)
- Add optional `modifier?: "rollup" | "cube"` on the `aggregate` plan node (`src/plan.ts`). Requires at least one scalar group key (`E-TYPE` on empty keys or non-scalar `Array`/`Map`/`Tuple`/`JSON` keys, S8) and forbids combining with `withTotals()`, `{ totals: true }`, `resample()`, or each other (`E-TYPE`).
- **SQL lowering (`src/sql.ts`):** Emits `GROUP BY <qualifiedKeys> WITH ROLLUP` / `WITH CUBE`, projecting each grouped key as `if(grouping(k) = 1, CAST(NULL AS Nullable(T)), CAST(k AS Nullable(T))) AS "name"` so subtotal and grand-total rows unambiguously produce SQL `NULL` (avoiding ClickHouse's non-nullable default-value ambiguity and alias-shadowing `Code: 184`). Subsequent verbs never fuse into a stage with `group.modifier` (closing the stage cleanly before any downstream `filter`, `project`, `sort`, `distinct`, `limit`, `limitBy`, or `union`).
- **Empty input behavior:** Matches ClickHouse `GROUP BY ... WITH ROLLUP / WITH CUBE` (0 rows on empty input, or when `dropNull` removes all rows) across SQL, `toLocal()`, and `test/reference.ts`.
- **Roles, evidence & causality:** Drops group-key clocks/dimensions/identifiers/uniqueness proofs (while retaining `max(...)`-aggregated clocks), strips `notNull` from group-key domain proofs, enforces `singleInstant` and companion-qualifier `E-ROLE` checks against pinned columns only (since subtotal/grand-total rows collapse across all group keys), drops downstream measure roles (subtotal rows overlap across grouping levels), and marks the output `wholeSample = true` in `checkCausal()`.

## Consequences

- All five analytical capabilities compile to pure parameterized ClickHouse SQL without `aggFn` or `sql` escape hatches, validate under `loadPlan({ mode: "safe" })`, round-trip through `toSource()`/`parseSource()`, preserve full static TypeScript schemas, and run with parity in `toLocal()` and `test/reference.ts`.
- Every new cell in `spec/data/reductions.json` (`quantiles`, `topK`, `windowFunnel`) is verified against both ClickHouse `26.8` and latest (`26.12.3.7`) under default and JIT-compiled settings.
- `synthesizeMv()` rejects `scan.sample`, `unpivot`, and `aggregate.modifier` with `E-CAPABILITY`.
- All 11 new contract members (`windowFunnel`, `Frame.unpivot`, `Frame.sample`, `Grouped.withRollup`, `Grouped.withCube`, `LocalFrame.unpivot`, `LocalFrame.sample`, `LocalGrouped.withRollup`, `LocalGrouped.withCube`, `CommonKernels.topK`, `NumericKernels.quantiles`) are built and exercised in `dogfood/uses.ts` and `dogfood/queries.ts`, staying within pinned `BUDGETS.md` ceilings with zero ceiling raises.
