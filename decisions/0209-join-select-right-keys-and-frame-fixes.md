# Decision 0209: Keep Explicitly Selected Right Join Keys in `JoinRightSide` and Clarify `Array` `FilterRecord` Equality

- **Date:** 2026-12-24
- **Status:** Accepted
- **Related:** Issue #613, decision 0080, decision 0150, decision 0188, decision 0189, decision 0193
- **Authority:** `spec/contracts.ts`, `spec/spec.md` (§5.2)

## Context

Issue #613 surfaced five frame-verb and scan correctness bugs across `src/frame.ts`, `src/local.ts`, `src/expr.ts`, and `spec/contracts.ts`:

1. **`tableRef(..., { roles }).final()` and `insertInto(tableRef(..., { roles }))` failed, while `insertInto(t.sample(...))` was wrongly accepted:** `final()` and `insertInto()` inspected only the outermost `PlanNode` instead of unwrapping leading metadata-only `annotate` nodes (unlike `sample()`), and `insertInto()` failed to reject sampled scans (`targetNode.sample !== undefined`).
2. **`pivot()` `Date` literal failure and `restrictAgg()` missing `dictGet`:** Passing a UTC midnight `Date` to `pivot({ on: "d", values: [new Date("2025-01-01T00:00:00Z")] })` on a `Date`/`Date32` column formatted the column name as `"2025-01-01"` but passed the raw `Date` instance to `onExpr.eq(val)`, failing S15 (`is not a calendar date`). Separately, `restrictAgg()` / `localRestrictAgg()` omitted `case "dictGet"`, leaving aggregate arguments inside `dictGet(...)` unrestricted by the pivot predicate.
3. **Mapped-key `join({ on: { user_id: "id" }, select: ["id", "name"] })` silently dropped right's `"id"`:** Both `Frame.#joinWithSelect()`, `LocalFrame.#buildJoinRightKeep()`, and `JoinRightSide` in `spec/contracts.ts` excluded `[outName, srcCol]` whenever `outName === srcCol` and `srcCol` was in `RightKeys<On>`. While omitting `select` intentionally merges and drops right join keys per S9, explicitly listing a right key column in `select` (especially under mapped keys `{ user_id: "id" }` where `"id"` does not even collide with `left`, or on `leftJoin`/`fullJoin` where retaining right's key reveals match presence via S8 `NULL`s) silently dropped the column the caller explicitly asked for.
4. **`filter({ arrayCol: ["a", "b"] })` failed on `Array(...)` columns:** Record-shorthand `filter()` unconditionally routed any JS array value to `col.isIn(value)`, throwing `E-TYPE: "a" is not an array` on `Array(String)` columns (and `LocalFrame`'s `compareNonNull` lacked elementwise array comparison).
5. **Schemaless `u.col("d").inRange("2025-01-01", "2025-02-01")` failed:** On schemaless `ANY` columns, `Ex.inRange()` assumed `DateTime64(9, 'UTC')` for all string bounds instead of recognizing `YYYY-MM-DD` ISO calendar dates (unlike `dt.diff()`).

## Decision

1. **Preserve explicitly selected right key columns in `JoinRightSide` (`spec/contracts.ts`, `spec/spec.md` §5.2, `src/frame.ts`, `src/local.ts`):**
   - When `select` is omitted (`[Sel] extends [undefined]`), S9 behavior is unchanged: right join keys merge and drop (`Exclude<keyof R & string, RightKeys<On>>`).
   - When `select` is provided (`string`, `readonly string[]`, or `{ alias: "rightCol" }`), every explicitly selected right column — including right join keys — is kept in the output schema, receiving `suffix` (default `"_right"`) if and only if its output name collides with a left column (`K extends keyof L ? `${K}${RS}` : K`, or `E-DUPCOL` if the suffixed name also collides), and widening to `OuterCol` (`Nullable`) on `left` and `full` joins (S8).
   - `Frame.#joinWithSelect()` copies any selected right join key to a fresh helper column before remapping/joining so both mapped-key renames and outer-join `NULL`s hold identically to `LocalFrame.#buildJoinRightKeep()`.
2. **Array-aware `filter({ arrayCol: [...] })` shorthand (`spec/spec.md` §5.2, `src/frame.ts`, `src/local.ts`):**
   - For `Array(...)` columns in record-shorthand `filter()`, a single array literal (e.g. `["a", "b"]` or `[]`) expands to `col.eq(value)`, while a non-empty array of arrays (e.g. `[["a", "b"], ["c"]]`) expands to `col.isIn(value)` — matching the existing `FilterRecord<S>` type `Lit<S[K]["dtype"]> | readonly Lit<S[K]["dtype"]>[] | Placeholder<string>` without widening or breaking `FilterRecord<S>`.
   - Implement elementwise array comparison in `LocalFrame`'s `compareNonNull()` matching ClickHouse's exact `Array = Array` semantics (including `NULL`, `NaN`, and `-0` elements).
3. **Companion runtime fixes (`src/frame.ts`, `src/local.ts`, `src/expr.ts`):**
   - Unwrap leading `annotate` wrappers in `Frame.final()` (re-wrapping them and replaying `finalized` + `step` so `tableRef(..., { roles }).final()`, `tableRef(...).final().withRoles(roles)`, and `loadPlan()` produce identical IR and role facts) and `Frame.insertInto()`, and reject sampled targets (`targetNode.sample !== undefined`) in `insertInto()`.
   - In `Frame.pivot()` and `LocalFrame.pivot()`, reject invalid `Date` values with `E-TYPE`, reject non-midnight UTC `Date` values against `Date`/`Date32` columns with `E-TYPE` (S15), and pass the formatted `"YYYY-MM-DD"` calendar date string to `onExpr.eq(...)` for UTC midnight `Date` values on `Date`/`Date32` columns. Walk `dictGet` (keys and optional `default`) and `lambda` nodes in `restrictAgg()` and `localRestrictAgg()`, add aggregate-grain overloads to `dictGet()` in `spec/contracts.ts` matching its existing runtime `grainOf()` semantics, and prevent `resolveDeferred()` from returning a still-deferred self-reference when chaining `.as()`/`.eq()` on fallback `dictGet()` or schemaless formulas.
   - In `Ex.inRange()`, infer `Date32` for `YYYY-MM-DD` ISO calendar date strings on schemaless `ANY` columns (matching `dt.diff()`), and reject incompatible mixed date/timestamp bounds with `E-TYPE` (S27).

## Evidence

Verified across unit tests (`test/builders.test.ts`, `test/expr.test.ts`, `test/local.test.ts`), contract type tests (`spec/contracts.test-d.ts`), live ClickHouse 26.8 and latest (`chnew`) engine tests under default settings and `min_count_to_compile_expression=0`, `node tools/build.ts --verify`, and gates (`spec lock`, `size`, `type cost`, `xref`, `contracts (current)`, `rejections`, `typecheck`).

## Consequences

- Zero new IR node kinds; `irVersion` remains `"1.0.0"`.
- `join({ on: { a: "b" }, select: ["b", ...] })` and `join({ on: "a", select: ["a", ...] })` never silently drop explicitly selected right columns across `Frame`, `LocalFrame`, and static TypeScript schemas.
- `FilterRecord` requires no breaking type change; both `filter({ tags: ["a", "b"] })` and `filter({ tags: [["a", "b"], ["c"]] })` work end-to-end on ClickHouse and `toLocal()`.
