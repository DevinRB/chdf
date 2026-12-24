# Decision 0202: `LitExpr` Aggregate-Compatible Literal Typing and Bare `boolean` Overloads on `BoolOps.and()` / `or()`

- **Date:** 2026-12-24
- **Status:** Accepted
- **Related:** Issue #596 (PR #603), decision 0136, decision 0177
- **Authority:** `spec/contracts.ts`, `spec/spec.md` (§5.4, §6.2)

## Context

PR #603 (#596) fixed runtime and formula support for literals beside aggregate reductions (`lit(1, t.Float64).sub(r.late.sum())`, ``expr`1 - sum(late) / sum(amount)` ``) and bare JS booleans on `.and()` / `.or()` (`r.qty.gt(1).and(true)`, ``where`qty > 1 and true` ``).

However, two static typing gaps remained in `spec/contracts.ts`:
1. `BoolOps.and()` and `BoolOps.or()` accepted only `Typed<K2, TBool | TAny, N2>`, rejecting bare `boolean` literals at type-check time even though runtime accepted them and `OrderOps`/`NumericOps` already had literal overloads.
2. `lit(value, type)` returned `Expr<T, ...>` (`Val<"row", T, ...>`), so fluent expressions such as `lit(1, t.Float64).sub(r.late.sum())`, `lit(2, t.UInt64).mul(count())`, `lit(1, t.Float64).lt(r.late.sum())`, and `lit(true, t.Bool).and(r.late.sum().gt(0))` failed static type checking (`"agg"` is not assignable to `PeerKind<"row">`).

Changing `lit()` to return `Val<"scalar", T, ...>` was tested and rejected because TypeScript cannot call generic overloaded methods on a union `Val<"row", T, N> | Val<"scalar", T, N>` — which broke common ternary fallbacks such as `const x = hasCol ? r[col]!.cast(t.Float64) : lit(0, t.Float64); x.add(y)` (present in `src/packs/genai.ts` and `src/packs/qf/helpers.ts`).

## Decision

1. **Add bare `boolean` literal overloads to `BoolOps.and()` and `BoolOps.or()` (`spec/contracts.ts`):**
   - `and(other: boolean): Val<K, TBool, N>;`
   - `or(other: boolean): Val<K, TBool, N>;`
   - Keeps existing `Typed<K2, TBool | TAny, N2>` overloads unchanged and preserves exact `K` and nullability `N`.
2. **Introduce `LitExpr<T, N> = Expr<T, N> & LitAggOps<T, N>` as the return type of `lit()` (`spec/contracts.ts`):**
   - Because `LitExpr<T, N>` is a strict subtype of `Expr<T, N>`, ternaries combining `r.col` and `lit(...)` collapse cleanly to `Expr<T, N>` with zero breakage to existing callers, packs, or row-only parameters (`TimeBoundExpr`, `IntOffset`, `StrOperand`, `recordedAt.cutoff`, etc.).
   - `LitAggOps<T, N>` adds `Typed<"agg", ...>` binary overloads returning `Val<"agg", ...>` for core (`eq`, `eqNullSafe`, `ne`, `fillNull`, `nullIf`), order (`lt`, `le`, `gt`, `ge`), numeric (`add`, `sub`, `rsub`, `mul`, `div`, `rdiv`, `divOrNull`, `divOrZero`, `floordiv`, `mod`, `pow`), and boolean (`and`, `or`) operators.
   - Adds zero type instantiations to column/frame expressions (`wide catalog` budget stays unchanged).
3. **Preserve negative type safety:**
   - Mixing a row column with an aggregate reduction (`r.amount.mul(r.late.sum())`) remains a static type error and runtime `E-COMBO`.
   - Using an aggregate result produced by `lit(1, t.Float64).sub(r.late.sum())` (`Val<"agg", ...>`) inside `assign()` or ungrouped `filter()` remains a static type error and runtime `E-COMBO`.

## Evidence

Verified with positive, ternary-fallback, and `@ts-expect-error` negative type tests in `spec/contracts.test-d.ts`, `contracts (current)`, `contracts (floor)` (TS 5.0), `type cost`, `xref`, `typecheck`, `node tools/build.ts --verify` (including pack `.d.ts` emit), and full `ci.yml`.

## Consequences

- Zero runtime or SQL changes.
- Eliminates casts for fluent `lit(1, t.Float64).sub(r.late.sum())`, `lit(1, t.Float64).lt(r.late.sum())`, `lit(true, t.Bool).and(r.late.sum().gt(0))`, `r.qty.gt(1).and(true)`, and `r.qty.gt(1).or(false)`, while preserving full assignability to `Expr<T, N>`.
