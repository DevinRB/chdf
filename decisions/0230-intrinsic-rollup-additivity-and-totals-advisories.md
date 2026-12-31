# Decision 0230: Intrinsic `rollup()` Additivity for `count()` and Numeric `sum()`, `withTotals()` Advisory Hygiene, and `tools/bench.ts` Fix

- **Date:** 2026-12-31
- **Status:** Accepted
- **Related:** Issue #704, decision 0057, decision 0161, decision 0188, decision 0198, decision 0224
- **Authority:** `spec/spec.md` (§4.3, §8.1, §13), `spec/data/verbs.json`, `spec/data/docs.json`, `src/{roles,model,bind,local}.ts`, `tools/bench.ts`

## Context

Post-Wave-6 audit on `main` (`ba7cf7f`, issue #704) uncovered three defects across measure-role propagation, `withTotals()` advisories, and repository benchmarks:

1. **Missing intrinsic additivity on `count()` and unannotated numeric `sum()` outputs:**
   - In `createModel()`, a model defining unannotated `revenue: r.revenue.sum()` and `margin: r.margin.sum()` alongside derived `margin_pct: m.margin.div(m.revenue).mul(100)` produced a `summarize()` frame where `margin_pct` inferred `{ kind: "ratio", numerator: "margin", denominator: "revenue", scale: 100 }` while `revenue` and `margin` carried no measure role. Calling `rollup(s1, { by: "region" })` then silently dropped `revenue` and `margin` from `SELECT` (even suppressing `A-ROLLUP-DROPPED` because they were consumed by `margin_pct`) while still summing them inside `margin_pct`.
   - Plain `frame.groupBy("county", "type").agg((r) => ({ sales: count(), total: r.price.sum() })).pipe(rollup({ by: ["type"] }))` threw `E-ROLE` because `aggregate()` in `src/roles.ts` did not tag `count()` or unannotated numeric `sum()` outputs as additive.
   - Decision 0198 explicitly deferred automatic additivity for `count()`/`sum()` to a separate decision record.
2. **`withTotals()` advisory hygiene:**
   - Over branded identifier group keys, `withTotals()` emitted spurious `A-SCHEME-MISMATCH` advisories against its own synthetic `NULL` grand-total branch in both `src/bind.ts` and `src/local.ts`.
   - `isSyntheticTotalsUnion` (`src/bind.ts`) and `isLocalSyntheticTotalsUnion` (`src/local.ts`) drifted from `isWithTotalsUnion` (`src/roles.ts`) and `withTotalsSkipParent` (`src/bind.ts`): they rejected `node.byName === true`, leaking internal synthetic `["inputs", ...]` path segments on schemaless `withTotals().advise()`.
3. **`tools/bench.ts` crash:**
   - `makeQfFrame()` called `r.realized_vol.mean()` on the `nonAdditive` `realized_vol` column produced by `qf.realizedVol()`, crashing `npm run bench` immediately with `E-ROLE`.

## Decision

1. **Synthesize inferred `{ kind: "additive" }` for `count()` and plain numeric `sum()` outputs (`src/roles.ts`, `src/model.ts`, `spec/spec.md`, `spec/data/verbs.json`, `spec/data/docs.json`):**
   - In `src/roles.ts` `aggregate()` (when no `withRollup()`/`withCube()` modifier is present and `!m.distinct`):
     - When `m.kernel === "count"`, synthesize `{ kind: "additive" }` with `inferred` standing (`count()` and `count(col)`, including `.where(...)`).
     - When `m.kernel === "sum"` and `m.options?.minCount === undefined` (excluding `sumOrNull()` and `sum({ minCount })`, whose `NULL` thresholds are not strictly additive across empty sub-groups) and `additive(arg, before, leaves)` did not already preserve a declared additive measure (keeping existing `unit`, `currency`, `unitMultiplier`, and companion columns verbatim), synthesize `{ kind: "additive" }` with `inferred` standing provided `arg` does not reference any column already carrying a measure role in `before` and, when a bare column's `RType` is known, its kind is numeric/bool/`any`.
     - Existing guards remain intact: `nonAdditive` and `ratio` `sum()` continue to fail with `E-ROLE`, single-instant `snapshot` `sum()` continues to produce an unroled output (decision 0057), mismatched-unit `additive + additive` sums produce no role, and `withTotals()`, `distinct()`, `explode()`, `unpivot()`, and duplicating joins drop synthesized additive roles just like declared ones (preserving Wave 3 #661 `withTotals()` safety).
     - `step()` no longer skips `aggregate` on roleless inputs so plain `.groupBy(...).agg({ sales: count(), total: r.price.sum() })` carries inferred additive roles through `pipe(rollup(...))` and `rolesOf(plan, snapshot)` (L12/L15).
   - In `src/model.ts` `summarize()` role propagation (step 6):
     - Explicit model measure `role: { kind: "none" }` now emits `[name, { kind: "none" }]` to `withRoles()` so callers can explicitly suppress synthesized additivity.
     - Unannotated base measures (`def.role === undefined && def.kind !== "derived"`) are left untouched rather than re-declared via `withRoles()`, preserving their `inferred` standing (and any preserved base `unit`/`currency`/companions).
   - Supersedes decision 0198's deferral on automatic `count()`/`sum()` additivity; `A-ROLLUP-DROPPED` continues to fire for genuinely unroled numeric columns (such as `mean()`, `median()`, `min()`, `max()`, `nunique()`, `sumOrNull()`, or raw unroled table columns), and `rollup()` continues to fail with `E-ROLE` when no rollable measure role exists.
2. **Reuse `isWithTotalsUnion` and skip `A-SCHEME-MISMATCH` on synthetic `withTotals()` unions (`src/roles.ts`, `src/bind.ts`, `src/local.ts`):**
   - Export `isWithTotalsUnion` from `src/roles.ts` (accepting `PlanNode` and recognizing both positional `withTotals()` unions and dynamic/schemaless `node.byName === true && node.allowMissing !== false` unions) and reuse it in `src/bind.ts` and `src/local.ts`, deleting the drifted `isSyntheticTotalsUnion` and `isLocalSyntheticTotalsUnion` copies.
   - Guard the union `A-SCHEME-MISMATCH` advisory check with `!transparent` in both `src/bind.ts` and `src/local.ts` so `withTotals()` never warns against its own synthetic `NULL` grand-total row.
3. **Fix `tools/bench.ts`:**
   - Change `avg_vol: r.realized_vol.mean()` to `max_vol: r.realized_vol.max()` in `makeQfFrame()`, matching the `nonAdditive` role of `realized_vol`.

## Evidence

- Updated `test/roles.ts` L12 oracle and `test/roles.test.ts` (including re-pinned `verbs.json` hash, unit tests for `count()`/`sum()` synthesis, preserved `currency`/`unit`, `snapshot`/`sumOrNull()`/`minCount`/`distinct`/mismatched-unit exclusions, and `withTotals()`/`distinct()`/`1:m` join/`{ kind: "none" }` drops).
- Updated `test/model.test.ts` `#599` test (using `mean(amount)` for the unroled numeric column while asserting `count()` and `sum()` roll up automatically) plus regression tests for `createModel` unannotated `revenue`/`margin` + derived `margin_pct`, plain `.agg(...).pipe(rollup(...))`, and explicit `role: { kind: "none" }`.
- Added `test/advisories.test.ts` coverage for branded-identifier `withTotals().advise()` (no spurious `A-SCHEME-MISMATCH`), schemaless `withTotals().advise()` (no leaked synthetic `inputs` path), and `qf.realizedVol` aggregation with `.max()`.
- Updated `test/guide.test.ts` for the revised `summarize`/`rollup` documentation in `spec/data/docs.json`.
- Verified `node tools/bench.ts --quick`, `node tools/build.ts --verify`, and repository gates.

## Consequences

- Summarized `count()` and plain numeric `sum()` columns (including unannotated `createModel` base measures feeding derived ratios) now roll up automatically with `inferred` standing while preserving all `nonAdditive`, `snapshot`, `ratio`, companion-column, `withTotals()`, `distinct()`, and fan-out safety guards.
- `mean()`, `sumOrNull()`, `sum({ minCount })`, `distinct` aggregations, and unroled raw columns remain unroled and continue to surface `A-ROLLUP-DROPPED` (or `E-ROLE` when nothing is rollable).
- `withTotals()` advisory checks stay aligned with `src/roles.ts` across `Frame`, `LocalFrame`, and schemaless dynamic tables.
- `npm run bench` runs cleanly without `E-ROLE`.
