# 0189. Window & join ergonomics: reusable `window()`, single-call rankings, `lag`/`lead` with `default`, `asofJoin` mapped keys & role-defaulted `tieBreak`, `crossJoin`, `fullJoin`, and inline join `{ select }`

**Status:** Accepted  
**Date:** 2026-12-22  
**Related:** #571, decisions 0062, 0065, 0073, 0080, 0087, 0089, 0090, 0093, 0094, 0150, 0159, 0178, 0182, 0183, 0188

## Context

Analytical and time-series pipelines in `chdf` (including `dogfood/queries.ts` and `src/packs/`) repeatedly hit five window and join ergonomics gaps:

1. **Repeated window specifications & two-step rankings:** Computing several rankings or window aggregates over the same partition/order requires repeating `.over({ by: "workflow" })` and `{ orderBy: ["duration_s", "id"] }` on every expression (e.g. `dogfood/queries.ts`'s `ci-duration-percentiles`), and even a single-call ranking like `rowNumber` cannot pass `{ by, orderBy }` in one call.
2. **Verbose `shift` sign conventions and missing out-of-bounds fill:** Callers must remember `shift(1)` = backward vs `shift(-1)` = forward, and filling partition edges with a default value via `.shift(1).fillNull(0)` conflates "shifted past the partition boundary" with "the shifted row existed and held `NULL`".
3. **`asofJoin` key renames and mandatory `tieBreak` boilerplate:** Unlike `join`/`leftJoin`, `asofJoin` previously accepted only same-named `on` keys (forcing pre-join renames when left and right key names differed) and required explicit `tieBreak` even when the right frame already declared `tieBreakSeq` or covering `uniqueOrder` / `uniqueKeys` roles.
4. **Synthetic `lit(1, t.UInt8)` cross-join hacks & missing `fullJoin` shorthand:** `src/packs/analytics.ts` (`dauMau`) and `src/packs/qf/tail.ts` (`stressGrid`) worked around the lack of `crossJoin()` by assigning a dummy constant key column on both frames, joining on it, and dropping it. Full outer joins lacked a symmetric `fullJoin()` convenience method alongside `leftJoin()`, `semiJoin()`, and `antiJoin()`.
5. **Pre-join `.select(...)` boilerplate:** Picking or aliasing a subset of right-side columns during a join required wrapping `right.select(...)` manually while carefully keeping join keys, `where` columns, `asofJoin` time/tieBreak/recordedAt columns, and role columns alive.

All five improvements lower cleanly on both `Frame<S>` and `LocalFrame<S>` with zero new `PlanNode` kinds, zero changes to `spec/source.ebnf`, and full parity across ClickHouse 26.8, latest ClickHouse (`26.12.3.7`), `test/reference.ts`, and `toLocal()`.

## Decision

1. **Reusable `window(options?)` spec helper (`WindowSpec<K>`) & single-call rankings:**
   - Export `window(options?)` from `chdf` (`src/index.ts`, `spec/contracts.ts`), returning a frozen, non-thenable `WindowSpec<"partition" | "roll">` object validating options eagerly:
     - Partition/order spec (`WindowSpec<"partition">`): `{ by?, orderBy?, support? }`.
     - Rolling spec (`WindowSpec<"roll">`): `{ rows, orderBy?, by?, minPeriods?, support? }` or `{ window, on?, closed?, by?, minPeriods?, support? }` (matching `RollOptions`; mutually incompatible combinations like `rows` + `window`, `rows` + `closed`/`on`, `window` + `orderBy`, or `minPeriods` without `rows`/`window` fail with `E-TYPE`).
   - Only configured fields appear as own enumerable data properties on the frozen `WindowSpec` instance (with prototype stubs for optional fields so property inspection succeeds while `{ ...w }` copies only configured spec fields and never methods).
   - **Window scope semantics:**
     - `agg.over(w)`: when `w` is a rolling `WindowSpec<"roll">` (`rows` or `window` set), delegates directly to `agg.roll(w)` (returning `Expr<T, true>`, and rejecting ranking kernels with `E-COMBO`). When `w` is a partition `WindowSpec<"partition">`, applies `{ by: w.by, support: w.support }` over the full partition — preserving `chdf`'s core distinction between `.over()` (whole partition) and `.cum()` (running cumulative) — while automatically propagating `w.orderBy` into any ranking (`rowNumber`, `rank`, `denseRank`, `ntile`, `percentRank`, `cumeDist`, `nthValue`) or ordered reduction (`first`, `last`, `ewm`) inside `agg` that did not pass its own explicit `orderBy`.
     - `agg.cum(w)`: accepts `WindowSpec<"partition">`, preserving omitted-`by` defaulting (`entityKeys`, §8.5) vs explicit `by: []`, and rejects rolling specs with `E-TYPE`.
     - `agg.roll(w)`: accepts `WindowSpec<"roll">` (rejecting partition-only specs lacking `rows`/`window` with `E-TYPE`), preserving omitted-`by` and omitted-`on` role defaulting (§8.5).
     - `expr.shift(n, w)`, `expr.lag(n, w)`, `expr.lead(n, w)`, `expr.diff(n, w)`, `expr.pctChange(n, w)`: accept `WindowSpec<"partition">` directly or via `{ ...w, default }`, rejecting rolling specs with `E-TYPE`.
   - **Bound helpers on `WindowSpec`:** `w.rowNumber()`, `w.rank()`, `w.denseRank()`, `w.ntile(n)`, `w.percentRank()`, `w.cumeDist()`, `w.nthValue(expr, n)` — each returning a `"row"`-grain `Expr` equivalent to `<fn>().over(w)` (and rejecting rolling specs with `E-COMBO`).
   - **Single-call rankings accepting `by` (or `WindowSpec`) directly:** `rowNumber`, `rank`, `denseRank`, `ntile`, `percentRank`, `cumeDist`, and `nthValue` remain 100% backward-compatible when `by` is omitted (returning `Agg`), and return a ready-to-use `"row"`-grain `Expr` scoped via `.over(...)` when `{ by, orderBy? }` (including explicit `{ by: [] }`) or a `WindowSpec<"partition">` is passed directly.

2. **`lag(n?, opts?)` & `lead(n?, opts?)` aliases + out-of-bounds `default` fill on `shift`/`lag`/`lead`:**
   - Add `lag(n?, opts?)` (default `n = 1`, requires safe integer `n >= 0`; lowers to `shift(n, opts)`, causal backward) and `lead(n?, opts?)` (default `n = 1`, requires safe integer `n >= 0`; lowers to `shift(-n, opts)`, forward lookahead flagged by `checkCausal()` when `n > 0`).
   - Add optional `default?: Lit<T> | Typed<"row" | "scalar", T, N2> | null` to `shift`, `lag`, and `lead` options (validated against receiver type `T`, including S23 range checks and S25 closed-domain checks):
     - **Exact SQL-standard out-of-bounds semantics with zero new IR:** `default` fills ONLY rows where the shifted position falls outside the partition boundary, preserving genuine `NULL` values present on in-partition rows.
     - For known non-nullable columns (`!this.rt.nullable && this.rt.kind !== "any"`), an in-partition row can never be `NULL`, so `shift(..., { default })` lowers to `shifted.fillNull(default)` (`ifNull(lagInFrame(...), default)`), narrowing static nullability to `Expr<T, N2>` (`false` for non-null defaults).
     - For nullable or dynamic columns (`this.rt.nullable || this.rt.kind === "any"`), `shift(..., { default })` lowers via a zero-IR partition-edge marker `when([[lit(1, t.UInt8).shift(n, scope).isNull(), default]], shifted)`, preserving actual in-partition `NULL`s and typing the result as `Expr<T, Or<N, N2>>` (`true` when `this` is nullable).
     - Both lowerings use existing canonical IR (`shift` + `case`), so ClickHouse 26.8, latest ClickHouse (`26.12.3.7`), `min_count_to_compile_expression=0`, `test/reference.ts`, `toLocal()`, `toSource()`/`parseSource()`, and `checkCausal()` agree identically.

3. **Widened `JoinOn<L, R>`, `asofJoin` mapped keys, and role-defaulted `asofJoin.tieBreak`:**
   - Widen `JoinOn<L, R>` across `join`, `leftJoin`, `fullJoin`, `semiJoin`, `antiJoin`, and `asofJoin` to accept single keys, arrays of keys, `{ leftKey: "rightKey" }` maps, and mixed arrays (`["sym", { venue: "exchange" }]`).
   - `asofJoin` expands mapped keys cleanly via right-side rename (remapping `time[1]`, `tieBreak`, `validateMatch`, and `recordedAt` references transparently) on `Frame` and directly via key pairs on `LocalFrame`.
   - Make `AsofOptions.tieBreak` optional. When omitted on `Frame.asofJoin`:
     1. If the right frame declares `roles.tieBreakSeq`, default `tieBreak` to that column (ascending, NULLs last).
     2. Otherwise, if the right frame declares `uniqueOrder: true` with `eventTime === rightTime` and every `entityKeys` column covered by `on` (or `uniqueKeys: true` with non-empty `entityKeys` covered by `on`), default `tieBreak` to `"unique"`.
     3. Otherwise (and on `LocalFrame`, which carries no roles), throw `E-TYPE` directing the caller to pass `tieBreak` or declare `tieBreakSeq`/`uniqueOrder`.
     Explicit `tieBreak` always overrides role defaults.

4. **`crossJoin`, `fullJoin`, and inline join `{ select }` on `Frame<S>` and `LocalFrame<S>`:**
   - **`crossJoin(right, options?)`:** Accepts optional `{ where?, suffix?, select? }`. Extends the existing `"join"` IR node's `how` field with `"cross"` (`on: []`, `nullsEqual: false`, `expect: "m:m"`, `validate: false`, no `knownAt`/`recordedAt`), requiring zero new `PlanNode` kinds and zero `spec/source.ebnf` changes (`toSource()` prints `.join(right, on: [], how: "cross", ...)` and `parseSource()` round-trips it cleanly). Compiles to native ClickHouse `CROSS JOIN` (verified across `auto`, `hash`, `parallel_hash`, `grace_hash`, `partial_merge`, and `full_sorting_merge` join algorithms, `join_use_nulls = 0/1`, `min_count_to_compile_expression = 0`, and empty left/right tables), does not emit spurious `A-FANOUT`, preserves `checkCausal()` availability checks on `where`, propagates roles consistently with `m:m` inner joins, and supports predicate pushdown and column pruning in `src/rewrite.ts`. Replaces the synthetic `lit(1, t.UInt8)` hacks in `src/packs/analytics.ts` (`dauMau`) and `src/packs/qf/tail.ts` (`stressGrid`).
   - **`fullJoin(right, options)`:** Convenience method forwarding to `join(right, { ...options, how: "full" })` on `Frame` and `LocalFrame`, symmetric with `leftJoin`/`semiJoin`/`antiJoin`.
   - **Optional inline `{ select }` right-column picker on `join`, `leftJoin`, `fullJoin`, `asofJoin`, and `crossJoin`:** Accepts a column name, column list (`["name", "tier"]`), or alias map (`{ r_name: "name" }`), narrowing the static `Joined` schema to include only the picked/aliased right-side columns (while preserving join keys, `where`/`validateMatch`/`time`/`tieBreak`/`recordedAt`/`knownAt` references, and role metadata transparently during the join, excluding unpicked opaque/colliding right columns before the join, and honoring S8 outer-join nullability and S9 suffixing).

5. **Wiring, dogfood, and documentation:**
   - Wire `fullJoin` and `crossJoin` into `UnopenedTable` (`src/frame.ts`), `FRAME_VERB_METHODS` (`src/ts-plugin.ts`), `spec/spec.md`, `spec/data/verbs.json`, `spec/data/docs.json`, `tools/data.ts`, `dogfood/coverage.ts`, `dogfood/uses.ts`, `dogfood/queries.ts`, `test/reference.ts`, and `test/reference.test.ts`.

## Consequences

- Zero new `PlanNode` kinds, zero runtime dependencies, zero `source.ebnf` grammar changes, and full parity between `Frame<S>` and `LocalFrame<S>`.
- Existing serialized `Plan` JSONs remain 100% backward-compatible (`irVersion: "1.0.0"`, L16); `"cross"` is an additive `how` mode on `"join"` with strict `on: []` validation in `loadPlan()`.
- `spec/spec.md`, `spec/contracts.ts`, `spec/data/*`, `dogfood/golden/*`, `README.md`, `AGENTS.md`, and `BUDGETS.md` update in the same PR.
