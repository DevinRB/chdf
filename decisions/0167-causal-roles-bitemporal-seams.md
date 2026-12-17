# 0167: Bitemporal causal seams — prior filter bounds, ASOF dual-clock preservation, safe cast unwrapping, and mixed-precision later clocks

- **Date:** 2026-12-17
- **Status:** Adopted
- **Issues:** Closes `#525` (extends decisions `0047`, `0062`, `0159`)
- **Evidence:** `spec/spec.md` (§8.1), `spec/data/verbs.json`, `src/roles.ts`, `src/causal.ts`, `src/types.ts`, `src/frame.ts`, `src/bind.ts`, `src/sql.ts`, `src/local.ts`, `test/roles.ts`, `test/reference.ts`, `test/causal.test.ts`, `test/roles.test.ts`, `test/local.test.ts`, `test/engine.test.ts`, ClickHouse 26.8 & latest conformance, `npm run gates`

## Context

End-to-end use of dual-clock bitemporal chains (decision `0159`) uncovered four tightly coupled seams across role tracking (`src/roles.ts`), causal validation (`src/causal.ts`), type/cast checking (`src/bind.ts`), and `join({ knownAt/recordedAt: "later" })` lowering (`src/frame.ts`, `src/sql.ts`):

1. **Filter-before-`withRoles()` false lookahead and permanent `collapsed` poison:** `src/roles.ts` only recorded upper bounds during `filter()` when `knownAt` or `recordedAt` was *already* declared prior to `filter()`, and its fast-path skipped unroled frames. Filtering a plain scan first (`.filter(r => r.rec_ts.le(cutoff)).withRoles({ ..., recordedAt: { column: "rec_ts" } }).latestBy(...)`) left `bounded`/`boundedRecorded` false, causing `latestBy()` to set `folded`/`foldedRecorded` (`collapsed: true`) and poison every downstream join, while `src/causal.ts` only checked `src.facts.bounded`/`boundedRecorded` rather than `src.boundedCols`.
2. **`asofJoin` unconditionally dropping left clocks:** `src/roles.ts` unconditionally dropped both `knownAt` and `recordedAt` whenever the right input of an `asofJoin` carried those clocks—even when backward `asofJoin` explicitly enforced `right.knownAt <= left.knownAt` via `time: [leftKnownAt, rightKnownAt]` or enforced `right.recordedAt <= left.recordedAt` via `recordedAt: [leftRecordedAt, rightRecordedAt]`. Multi-hop bitemporal `asofJoin` chains could not carry their left clocks forward without unsafe manual re-declaration.
3. **`causal.ts:colOf` breaking across temporal `.cast()`:** Unlike `roles.ts` `unwrapNode()`, `src/causal.ts` `colOf()` only peeled `NAN_TO_NULL`, so aligning temporal precision or nullability inside `join({ where: (l, r) => r.rec.cast(...).le(l.rec) })` or `filter()` broke `provesJoinBound` and `boundedCols`, while `castRefusal` (`src/bind.ts`) refused widening `DateTime -> DateTime64` / `DateTime64(p1) -> DateTime64(p2)` (`p2 >= p1`).
4. **Exact type+nullability requirement in `join({ knownAt/recordedAt: "later" })`:** `src/frame.ts` rejected compatible temporal pairs such as `DateTime('UTC')` with `DateTime64(3, 'UTC')`, `DateTime64(3, 'UTC')` with `DateTime64(6, 'UTC')`, `Date` with `Date32`, or `Nullable(T)` with `T`.

## Decisions

1. **Propagate `boundedCols` through `Facts` and recognize prior bounds in `withRoles()` (`src/roles.ts`, `src/causal.ts`, `spec/spec.md` §8.1):**
   - `Facts` carries `boundedCols: ReadonlySet<string>` populated in `filter()` (unwrapping `NAN_TO_NULL` and safe temporal casts before `bounds()`) and propagated across projections (`select`, `assign`, including safe temporal casts), `rename`, `drop`, `aggregate`, `explode`, `join` (clearing `knownAt[0]`/`recordedAt[0]` when `"later"` overwrites with an unbounded right clock, carrying right-side `inner` bounds, and clearing on `full`), `asofJoin`, `union` (intersection), `latestBy`, `distinct`, `final`, and `withRoles` (`declare`).
   - `step()` excludes frames with non-empty `boundedCols` from the unroled bypass fast-path.
   - `declare()` marks `knownAt` (`bounded`) and `recordedAt` (`boundedRecorded`) bounded when their un-offset clock column is in `base.boundedCols`, provided revisions were not already folded before the filter.
   - `src/causal.ts` enforces `src.boundedCols.has(ka.column)` and `src.boundedCols.has(rec.column)` in `latestBy` (propagating `max()` bounds in `aggregate`, `boundedCols` in `project`/`rename`/`drop`/`union`, and `full`/`inner`/`later`/`recLater` updates in `join`/`asofJoin`) so `safeTemporalCastChain` applies uniformly without typeless `facts` bypasses.
2. **Preserve enforced clocks across backward `asofJoin` (`src/roles.ts`, `spec/spec.md` §8.1, `spec/data/verbs.json`, `test/roles.ts`):**
   - `asofJoin` preserves left `knownAt` (and drops no `knownAt` drop record) when `direction === "backward"`, neither side's `knownAt` carries a bucket `offset`, the right side carries no `assumedLag`, and `time` compares `[left.knownAt.column, right.knownAt.column]`.
   - `asofJoin` preserves left `recordedAt` when neither side's `recordedAt` carries an `offset` and either `recordedAt` specifies `{ left: left.recordedAt.column, right: right.recordedAt.column }` or backward `time` compares `[left.recordedAt.column, right.recordedAt.column]`.
   - `bounded`/`boundedRecorded` stay determined by `left.bounded`/`left.boundedRecorded`, while `folded`/`foldedRecorded` still propagate `left || right` if either side collapsed revisions.
   - All existing cases where right clocks are not bounded by the `asofJoin` (forward joins, event-time joins, right `assumedLag`, cutoff-only `recordedAt`) continue dropping the left clock and reporting the L12 drop.
3. **Unwrap safe temporal precision/nullability casts cleanly (`src/causal.ts`, `src/roles.ts`, `src/bind.ts`, `src/sql.ts`, `src/local.ts`):**
   - Extend `colOf()` in `src/causal.ts` (including in `walkExpr`, `evalColumnTaint`, `project`, `aggregate`, and `provesJoinBound`) and `unwrapNode()`/`peelTemporal()` in `src/roles.ts` to unwrap `Nullable`/`LowCardinality` wrappers and non-narrowing temporal casts (`Date -> Date32`, `DateTime -> DateTime(tz)/DateTime64(p, tz)`, `DateTime64(p1) -> DateTime64(p2)` with `p2 >= p1`), rejecting lossy narrowing/cross-kind casts (`DateTime -> Date`, `DateTime64(6) -> DateTime64(3)`).
   - Allow precision-widening `time -> time` casts (`p2 >= p1` with explicit timezone) in `src/bind.ts` (`castRefusal`), lowered via `toDateTime64(expr, precision, tz)` in `src/sql.ts` (preserving `Nullable` regardless of `cast_keep_nullable`), and preserve argument nullability in `src/local.ts` (`inferNodeRt` for `cast`).
4. **Promote compatible temporal clocks in `join({ knownAt/recordedAt: "later" })` (`src/types.ts`, `src/frame.ts`, `src/sql.ts`, `test/reference.ts`):**
   - Add `laterClockType(a, b)` in `src/types.ts`: promotes `Date`+`Date32` -> `Date32`, `DateTime`+`DateTime64(p)` -> `DateTime64(p)`, `DateTime64(p1)`+`DateTime64(p2)` -> `DateTime64(max(p1, p2))`, and `Nullable` if either operand is nullable, while rejecting mismatched kinds (`Date` vs `DateTime`) or distinct/mismatched timezones (S15, S27) with `E-TYPE`.
   - Propagate promoted left column `RType` in `Frame.join()` schema (`src/frame.ts`), `SQL` lowering (`laterOf`, unwrapping non-nullable right clocks with `assumeNotNull` on `leftJoin` for `join_use_nulls=1` invariance, + unmatched `left` fallback `promoteSql` via `toDate32` / `toDateTime64` / `toNullable`, both standard and `#twoSidedStage` paths in `src/sql.ts`), and `test/reference.ts`.

## Consequences

- Pipelines filtering unroled tables before `.withRoles()` no longer get falsely flagged for lookahead or permanently poisoned with `collapsed: true`.
- Multi-hop bitemporal `asofJoin` chains propagate both `knownAt` and `recordedAt` cleanly without redundant manual re-declarations or false drops.
- Mixing `Date`/`Date32`, `DateTime`/`DateTime64(p)`, or `Nullable` clock columns works seamlessly in both `join({ where })` bounds (via `.cast(...)`) and `join({ knownAt/recordedAt: "later" })` with zero server `schemaDrift` across ClickHouse 26.8 and 26.11.
