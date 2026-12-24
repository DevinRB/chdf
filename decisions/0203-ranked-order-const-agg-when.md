# Decision 0203: Ranked-Window `E-ORDER` Enforcement, Aggregate-Compatible `param`/`ago`/`agoDate`/`now` (`LitExpr`), and `when()` Ergonomics

- **Date:** 2026-12-24
- **Status:** Accepted
- **Related:** Issue #611, decision 0073, decision 0118, decision 0150, decision 0182, decision 0184, decision 0202
- **Authority:** `spec/contracts.ts`, `spec/spec.md` (§5.1, §5.3)

## Context

Issue #611 surfaced three compiler, evidence, and typing bugs in core expressions and ranked windows:

1. **Missing `E-ORDER` / `ledger()` enforcement on newer ranked window kernels (`src/evidence.ts`):**
   - `KERNEL` in `src/evidence.ts` listed `first`, `last`, `ewm`, `rowNumber`, `rank`, and `denseRank`, omitting `ntile`, `percentRank`, `cumeDist`, and `nthValue` (added in decision 0150).
   - As a result, `ntile()` and `nthValue()` silently bypassed S1 total-order validation and `ledger()` role-assumption recording even on non-unique or missing `orderBy`, and `percentRank()` / `cumeDist()` failed to reject missing `orderBy` with `E-ORDER`.
2. **Row-independent `param(name, type)`, `ago()`, `agoDate()`, and `now()` rejected beside aggregates:**
   - `grainOf()` and `isAggCompatible()` in `src/expr.ts` only treated bare `"lit"` nodes as aggregate-compatible. Typed parameters (`param("rate", t.Float64)`), relative-time expressions (`ago("7d")`, `agoDate("7d")`, `now()`), and pure constant expression trees failed with `E-COMBO` when composed with aggregate reductions (for example, `r.price.sum().mul(param("rate", t.Float64))`, `r.ts.max().gt(ago("7d"))`, or `when([[r.price.sum().gt(param("min", t.Float64)), r.price.sum()]], param("fallback", t.Float64))`).
   - In `spec/contracts.ts`, typed `param(name, type)`, `param.optional(name, type)`, `ago()`, `agoDate()`, and `now()` still returned `Expr<T, N>` instead of `LitExpr<T, N>`, and `Val<"agg", T, N>` lacked peer overloads accepting `LitExpr` on the right-hand side (`agg.op(const)`).
   - In `src/local.ts`, `evalAggNode` did not evaluate `relativeTime` nodes (`ago`, `agoDate`, `now`).
3. **Five runtime and static-typing gaps in `when()` (`src/expr.ts`, `src/formula.ts`, `src/bind.ts`, `src/sql.ts`, `src/local.ts`, `spec/contracts.ts`, `test/reference.ts`):**
   - Bare JavaScript `Array` literals (e.g., `when([[r.flag, r.tags]], [])`, `when(r.flag, ["a"], ["b"])`) threw `E-TYPE`.
   - `null` in non-`otherwise` branches (e.g., `when([[r.flag, null]], r.price)`, `when(r.flag, null, r.price)`, and formula ``expr`if(flag, null, price)` `` / ``expr`when(flag, null, price)` ``) threw `E-TYPE` instead of inferring the value type from typed siblings and marking the output nullable.
   - `ANY` / dynamic columns in `when()` failed with `expected any, got Float64` instead of reconciling with typed sibling branches.
   - Untyped `param()` (`Placeholder`) in `when()` branches or `otherwise` failed instead of binding its type from typed siblings (failing `E-PARAM` only when no typed branch exists).
   - Lossless numeric widening across `when()` branches (e.g., `Int32` + `Int64`, `UInt32` + `Float64`, `Int64` + `UInt64` → `Int128`, `Decimal` + `Int32`) threw `E-TYPE` instead of matching `fillNull()` / `coalesce()` widening rules.

## Decision

1. **Ranked-window `E-ORDER` and `ledger()` parity (`src/evidence.ts`):**
   - Add `ntile`, `percentRank`, `cumeDist`, and `nthValue` to `KERNEL`.
   - Classify `rank`, `denseRank`, `percentRank`, and `cumeDist` as tie-invariant (`partial: true`): they still require an `orderBy` (`E-ORDER` when missing), while partial order suffices (decision 0073).
   - Classify `ntile` and `nthValue` as tie-dependent (matching `rowNumber`, `first`, `last`): they require a total order within each partition (S1), reject missing or non-unique `orderBy` with `E-ORDER`, and record uniqueness role assumptions in `ledger()`.
2. **Aggregate-compatible row-independent constants (`src/expr.ts`, `src/local.ts`, `spec/contracts.ts`):**
   - Extend `isAggCompatible()` to accept `lit`, `param`, `relativeTime`, scalar `subquery`, and pure constant expression trees containing no `col`, `agg`, `window`, `shift`, `var`, `aggCall`, `raw`, or `inSubquery` nodes, and route `grainOf()` through `isAggCompatible()`.
   - Evaluate `relativeTime` inside `evalAggNode` in `src/local.ts`.
   - Update typed `param(name, type)`, `param.optional(name, type)`, `ago()`, `agoDate()`, and `now()` in `spec/contracts.ts` to return `LitExpr<T, N>` (a strict subtype of `Expr<T, N>` so ternaries with row columns collapse cleanly to `Expr<T, N>` without `Val<"scalar">` union method-call breakage; decision 0202).
   - Tag `LitExpr` with a non-exported `ConstExpr` brand (`ConstTyped<T, N> = Typed<"row", T, N> & ConstExpr`) and route binary peer parameters on `CoreOps`, `OrderOps`, `NumericOps`, and `BoolOps` through a mapped lookup `PeerArg<K, K2, T, N> = PeerArgMap<K2, T, N>[K]` (returning `Typed<K2, T, N>` unchanged for `"row"` and `"scalar"`, and `Typed<K2, T, N> | ConstTyped<T, N>` only for `"agg"`), alongside `ConstTyped` support in `coalesce()`, `greatest()`, `least()`, `all()`, `any()`, `concat()`/`concatWs()`, and `Agg`-grain `when()`. This enables both `agg.op(const)` and `const.op(agg)` without widening `Kind`, adding extra `Val<"agg">` interfaces, or adding unions/overloads to `Val<"row">`, while keeping `r.col` beside aggregates and standalone `LitExpr` as an `agg()` measure statically rejected.
3. **`when()` runtime, SQL, local, reference, and static typing fixes (`src/expr.ts`, `src/formula.ts`, `src/bind.ts`, `src/sql.ts`, `src/local.ts`, `test/reference.ts`, `spec/contracts.ts`):**
   - **Array literals:** Accept bare JS `Array` literals in `when()` branches and `otherwise` (including `[]` beside a typed array sibling and `[null, ...]` nullable-element arrays; rejecting empty-only, all-`null`-element, nested, `undefined`, or mixed-element arrays with `E-TYPE`).
   - **`null` branches:** Accept `null` in any branch or `otherwise`, inferring the value type from typed sibling branches and marking the output nullable (still failing `E-TYPE` when all branches and `otherwise` are `null`/`undefined`, or when `null` is paired with a non-nullable compound type such as `Array`/`Map` per S8). Formula `if()` / `when()` peer selection skips `null` and `any` peers when typed siblings exist.
   - **`ANY` reconciliation:** Reconcile `ANY` / dynamic columns with typed sibling branches instead of demanding `any` on every branch.
   - **Untyped `param()`:** Accept untyped `Placeholder` in branches and `otherwise`, emitting an untyped `param` node that Pass 1 (`src/bind.ts`) binds to the reconciled sibling type (failing `E-PARAM` only when no typed sibling exists).
   - **Lossless numeric widening:** Widen numeric branches using `fullKeyType` (matching `fillNull()` / `coalesce()`), rejecting lossy pairs such as `Int64` + `Float64` or `Decimal` + `Float64` with `E-TYPE`. `src/sql.ts` casts widened branches via `commonBuiltInType` / `#castFullKey` while leaving identical-type `multiIf(...)` SQL unchanged. Fix `src/local.ts` `inferNodeRt` `isFill` detection so `IS_NULL(x)` only strips nullability when the `otherwise` expression matches `x`.

## Evidence

- Unit, binder, builder, formula, evidence, local-execution, and contract type tests covering all three fixes (both TS 5.0 floor and current TS), plus `dogfood/queries.ts` (`ci-duration-percentiles` and `workflow-window-join-ergonomics` S1 order fixes and new `ci-const-agg-and-when` dogfood query exercising the #611 capabilities).
- Live ClickHouse engine tests verified against both baseline (`26.8`) and latest ClickHouse server containers under default settings and `min_count_to_compile_expression=0`.

## Consequences

- `ntile()` and `nthValue()` calls whose `orderBy` does not cover a unique key set now fail with `E-ORDER` as required by S1 (including `dogfood/queries.ts`'s `ci-duration-percentiles` and `workflow-window-join-ergonomics`, updated to include `created_at` alongside `duration_s` and `id`).
- Identical-type `when()` SQL (`multiIf`) is byte-for-byte unchanged; widened numeric `when()` branches emit explicit lossless casts matching `coalesce()` and `fillNull()`.
- `param(name, type)`, `param.optional(name, type)`, `ago()`, `agoDate()`, and `now()` return `LitExpr<T, N>` (assignable to `Expr<T, N>`).
