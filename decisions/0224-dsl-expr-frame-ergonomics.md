# Decision 0224: DSL, Expressions & Frames Ergonomics (Audit Wave 6-A)

- **Date:** 2026-12-27
- **Status:** Accepted
- **Related:** Issue #672 (Audit Wave 6-A, Tier-2 items #1–#8), Decision 0040, Decision 0098, Decision 0150, Decision 0177, Decision 0178, Decision 0184, Decision 0188, Decision 0189, Decision 0193, Decision 0203, Decision 0219, Decision 0221
- **Authority:** `spec/contracts.ts`, `spec/spec.md` (§5.2, §5.3, §5.4, §7 S27), `LAWS.md` (L8, L9, L10, L11, L12, L13, S3, S4, S8, S23, S25, S26, S27)

## Context

The v0.4.0-beta.1 comprehensive audit identified eight Tier-2 ergonomics gaps across the core DSL, expressions, formulas, and frame builders:

1. **`WindowSpec` JSDoc and `{ window: w }` on `diff()` / `pctChange()`:** `WindowSpec` JSDoc in `spec/contracts.ts` (and §5.3 of `spec/spec.md`) recommended object spread `{ ...w, default }`, which crashes at runtime with `E-TYPE` whenever `w` carries `support`. Meanwhile `diff()` and `pctChange()` rejected `{ window: w }` even though `shift()`, `lag()`, and `lead()` accepted it (decision 0219).
2. **`col.isIn([lit(...)])` rejected `LitExpr`:** Passing typed `lit(...)` (or relative-time `ago()`/`agoDate()`/`now()`) expressions inside `col.isIn([...])` / `col.notIn([...])` failed with `E-TYPE` because `isIn()` ran every element directly through `canonical()` instead of unwrapping constant `Ex` nodes.
3. **Inconsistent `NULL` semantics between `isIn([])` and `isIn(emptyFrame)`:** Under S27, `NULL.isIn([])` and empty bound lists return `false` (`isIn([]).not()` keeps all rows including `NULL`). However, `col.isIn(emptyFrame)` (decision 0177) checked `if(isNull(x), NULL, ...)` before checking whether the subquery produced any non-`NULL` rows, returning `NULL` for `NULL` rows even when the subquery was empty or contained only `NULL`s.
4. **`insertInto()` lacked inline `params`:** Unlike `Frame.sql({ params })` and execution terminals (`ExecOptions.params`), `frame.insertInto(target, options?)` rejected `{ params }` and forced callers to chain `.bind(params).insertInto(...)`.
5. **`withTotals()` failed on schemaless `tableRef`:** `Fr.prototype.withTotals()` rejected group keys with `rt.kind === "any"` (`E-TYPE: withTotals() cannot null-fill non-scalar group key ... of type any`), preventing `tableRef("db", "tbl").groupBy("k").agg(...).withTotals()`.
6. **`sample()` and `final()` rejected `expect()` wrappers:** Both `final()` and `sample()` unwrapped leading `annotate` (`withRoles()`) nodes to reach the underlying `scan`, but threw `E-TYPE` when `expect()` appeared on the table handle (or between `withRoles()` and `sample()`/`final()`).
7. **`unionColType()` did not recurse into `Tuple`, and `when()` rejected named vs unnamed `Tuple` branches:** `unionByName()` and `when()` failed to unify compatible `Tuple` columns/branches whose element types losslessly widened (e.g. `Tuple(Int32, String)` + `Tuple(Int64, Nullable(String))`) or differed only in field naming (`Tuple(a Int32, b String)` vs `Tuple(Int32, String)`).
8. **Formula parser missed hints for `safeDiv` and bare string helpers:** Calling `safeDiv(a, b)` or bare string helpers (`upper`, `lower`, `trim`, `len`, `length`, `contains`, `startsWith`, `endsWith`, `replace`, `substring`, `substr`, `split`, etc.) in `expr\`...\`` / `where\`...\`` fell outside Levenshtein edit distance of `divOrNull`/`divOrZero` and `str.*`, producing no actionable `Did you mean ...?` hint.

## Decision

### 1. Fix `WindowSpec` JSDoc and support `{ window: w }` on `diff()` and `pctChange()`
- Update `WindowSpec` JSDoc in `spec/contracts.ts` and §5.3 of `spec/spec.md` to remove the `{ ...w, default }` spread recommendation and document `.shift(n, w, { default })`, `{ window: w, default }`, and `{ window: w }`.
- Export `PartitionWindowOptions` (`{ readonly window: WindowSpec<"partition">; readonly by?: never; readonly orderBy?: never }`), have `ShiftWindowOptions` extend it, and accept `PartitionOrder | PartitionWindowOptions` on `NumericKernels.diff()` and `NumericKernels.pctChange()`.
- In `src/expr.ts` `extractPartitionOptions()`, allow `"window"` for `"diff"` and `"pctChange"` (continuing to reject `{ default }`, rolling `WindowSpec`s, non-`WindowSpec` `{ window }`, and combining `{ window }` with `{ by }`/`{ orderBy }` with `E-TYPE`). Formula calls ``expr`diff(x, ${{ window: w }})` `` and ``expr`pctChange(x, 1, ${{ window: w }})` `` resolve nested deferred `WindowSpec`s automatically via `resolveOptionsObject()`.

### 2. Accept `LitExpr` inside `col.isIn([...])` and `col.notIn([...])`
- Widen `CoreOps.isIn` and `CoreOps.notIn` array overloads in `spec/contracts.ts` to `readonly (Lit<T> | ConstTyped<Peer<T>, false>)[] | Placeholder<string>` (using covariant `ConstTyped` with `N = false`, rejecting `lit(null, ...)` and non-constant `Expr` columns statically).
- In `src/expr.ts` `Ex.prototype.isIn()`, accept constant `Ex` elements with `node.kind === "lit"` (rejecting `null` literals with `E-TYPE`, validating `comparable(this.rt, value.rt)` with S27 `castOneSide` guidance, checking closed `Enum` domains with `E-VALUE`, and enforcing S27 `noNaN` rejection) and `node.kind === "relativeTime"` (validating `comparable`), while continuing to reject `Placeholder` / `param` nodes with `E-PARAM` and computed/column `Ex` nodes with `E-TYPE`. Track `tupleHasNullable` across both receiver and list elements in `src/expr.ts`, `src/bind.ts`, and `src/sql.ts`.
- In `src/sql.ts` `case "in"`, lower cross-type S27 `LitExpr` pairs (`Decimal` vs `Int` / differing-scale `Decimal`, `IPv4` vs `IPv6`, differing `Enum`s, `FixedString` vs `String`/differing `FixedString`, `Float` vs integer `0`, and differing `Tuple` types) via binary parenthesized `OR` chains of S27 equality (`pairEq`), keeping same-type lists on compact `(x IN (...))`.
- Update `test/reference.ts` `#in()` to track each element's prepared `Ty`, update `src/model.ts` `replayNode()` `case "in"` to replay `lit`/`relativeTime` items via `ex(v)`, and update filter object shorthand in `src/frame.ts` / `src/local.ts` for `Array` columns holding `[lit([...], ...)]`.

### 3. Align `NULL` semantics between `isIn([])` and `isIn(emptyFrame)` (revising decision 0177)
- Align `col.isIn(frame)` with S27 empty-set disjunction semantics (`isIn([])` and empty bound lists): when `frame` produces zero non-`NULL` rows (either empty or all-`NULL`), `col.isIn(frame)` evaluates to `false` even when `col` is `NULL`, so `col.isIn(emptyFrame).not()` keeps all rows including `NULL`s.
- When `frame` produces at least one non-`NULL` row (including a `Float64` row with `NaN`, since `NULL = NaN` is `NULL` in 3-valued logic), `NULL.isIn(frame)` remains `NULL` under all server settings (including `transform_null_in = 1`, L9).
- **SQL lowering (`src/sql.ts` `case "inSubquery"`):**
  - For non-nullable `lhs`, preserve native `(argX IN (SELECT ...))` (with `if(isNaN(x), 0, ...)` for floats and S27 `Enum`/`FixedString`/`IPv4`-`IPv6` adaptation).
  - For nullable `lhs` (including schemaless `ANY`), materialize the subquery's deduplicated non-`NULL` values once via `(SELECT groupUniqArray(_chdf_iv) FROM (<subStage>) AS _chdf_isN)` and bind both `lhs` and the scalar array subquery outside the lambda via 2-argument `arrayMap((_chdf_xN, _chdf_sN) -> (((argX IN _chdf_sN) OR (isNull(_chdf_xN) AND NULL)) AND materialize(notEmpty(_chdf_sN))), [lhs], [subSql])[1]` (with `if(isNaN(_chdf_xN), 0, ...)` for floats). Evaluating both operands outside the lambda preserves L13 single evaluation, allows aggregates and window functions in `lhs`, and keeps L9 independence across default, `transform_null_in = 1`, and `min_count_to_compile_expression = 0`.
- Update `src/local.ts` (`evalInSubquery` / `evalRowExpr`) and `test/reference.ts` (`case "inSubquery"`) to filter only `null` (preserving `NaN` for emptiness detection while skipping `NaN` during non-NULL equality) and return `false` when `items.length === 0` before checking `target === null`.

### 4. Inline `params` option on `insertInto()`
- Add optional `readonly params?: { readonly [param: string]: BindValue }` to `InsertIntoOptions` in `spec/contracts.ts`, matching `SqlOptions.params` (S26).
- Allow `"params"` in `Fr.prototype.insertInto()` (`src/frame.ts`, including `strict(Fr.prototype).insertInto`) and forward `opts.params` into `this.sql({ ..., params })`, preserving full L8/S26 binding validation, optional parameter omission/flagging, and shifted source maps.

### 5. Support `withTotals()` on schemaless `tableRef`
- In `Fr.prototype.withTotals()` (`src/frame.ts`), allow group keys whose runtime type is `ANY` (`dCol.rt.kind === "any"`): emit them on the detail projection only, skip nullability casting for `ANY` measures, and combine detail and grand-total branches via `unionByName(..., { allowMissing: true })` (keeping typed `withTotals()` on identical `union(...)` IR/SQL so existing typed plans and goldens are unchanged).
- In `src/sql.ts` `#union` (`byName: true`), emit bare `NULL` for missing columns with `tCol.rt.kind === "any"` (and skip `#castFullKey` when `tCol.rt.kind === "any"`), letting ClickHouse infer `Nullable(T)` from the detail branch's concrete server column type while remaining L11-valid in `loadPlan()` and L12-valid in `toSource()`/`parseSource()`.
- Update `withTotalsSkipParent()` (`src/bind.ts`) and `isWithTotalsUnion()` (`src/roles.ts`) to recognize the schemaless `unionByName({ allowMissing: true })` shape so `A-CTE-RESCAN` is not falsely emitted and `additive`/`snapshot` measure roles are still dropped (preserving H-22 soundness).

### 6. Allow `sample()` and `final()` to unwrap `expect()`
- In `src/frame.ts`, generalize the leading wrapper loop in both `Fr.prototype.final()` and `Fr.prototype.sample()` to unwrap both `"annotate"` (`withRoles`) and `"expect"` wrappers in any order (`while (cur.kind === "annotate" || cur.kind === "expect")`), apply `final: true` or `sample: spec` on the underlying `scan`, and replay all wrappers from innermost to outermost via `#rewrapScan()`, recomputing `facts` and `proof` (including `finalized()` roles and causal certificates) so `tbl.expect(...).sample(...)` / `tbl.expect(...).final()` produce the exact same canonical IR, `planHash`, `ledger()`, and `loadPlan()`/`toSource()` round-trip as `tbl.sample(...).expect(...)` / `tbl.final().expect(...)`.

### 7. Recurse `unionColType()` into `Tuple` & reconcile named vs unnamed `Tuple` branches in `when()`
- **Exact reconciliation rule (`src/types.ts` `unionColType()`, `src/expr.ts` `mergeWhenTypes()`, `src/builtins.ts` `commonBuiltInType()`, `src/bind.ts`, `test/reference.ts`):**
  1. Two `Tuple`s unite iff they have the same arity and every positional element pair recursively unites via `unionColType(a[i], b[i])` (inheriting lossless numeric/temporal/string/IP/nullable/nested-composite widening and rejecting lossy pairs such as `Int64` + `Float64`, `Decimal` + `Float64`, or mismatched time zones with `E-TYPE`).
  2. **Field naming:** If both tuples declare `elementNames` with identical non-empty names at every position (`aNames[i] === bNames[i]`), the unified tuple preserves those field names (`Tuple(a Int64, b Nullable(String))`). If either tuple is unnamed, partially named, or has any differing field name (`Tuple(a Int32, b String)` vs `Tuple(Int32, String)` or `Tuple(x Int32, y String)`), field names are dropped to an unnamed positional tuple (`Tuple(Int32, String)`).
- **SQL & Local lowering:**
  - `src/sql.ts` `#castFullKey()` casts widened/re-named tuples via `CAST(val AS Tuple(...))` (and falls back to element-wise `let1` + `tuple(...)` reconstruction whenever any nested element requires `Int128`/`UInt128 -> Decimal` conversion that ClickHouse's direct `CAST` rejects with Code 70).
  - `src/local.ts` adds recursive `Tuple` element conversion in `evalCast()` and `castUnionVal()`, ensuring widened integer/decimal/string/nested-tuple elements receive the exact target JS representation (`bigint` vs `number`, trimmed `FixedString`, etc.).
- **TypeScript contracts (`spec/contracts.ts`):**
  - Recurse `UnionDType` into `TTuple` (and nested `TArray`/`TMap`) with a depth cap of 4 and generic `ValidType` short-circuit so TS instantiation cost stays bounded.
  - Add `WhenPeer<T>` and `TTuple` reconciliation in `WhenMerge<A, B>` across `when()` overloads.

### 8. Formula parser typo/hint suggestions for `safeDiv` and bare string helpers
- Add `unknownFnHint()` in `src/formula.ts` ahead of the `nearest()` fallback:
  - Suggest `divOrNull(a, b) or divOrZero(a, b)` for `safeDiv` / `safe_div`.
  - Suggest canonical `str.*` built-ins for common aliases (`substring`/`substr` -> `str.slice`, `length`/`strlen`/`charLength` -> `str.len`, `ltrim`/`rtrim`/`lpad`/`rpad`, snake_case variants) and dynamically match any bare `<name>` against `<ns>.<name>` suffixes across `BUILTINS` and `FORMULA_HELPERS` (covering `upper`, `lower`, `trim`, `trimLeft`, `trimRight`, `len`, `contains`, `icontains`, `startsWith`, `endsWith`, `like`, `ilike`, `replace`, `replaceOne`, `replaceRegex`, `slice`, `split`, `match`, `extract`, `extractAll`, `padLeft`, `padRight`, `position`, etc.) while keeping existing messages unchanged for unrelated unknown names.

## Evidence

- Targeted unit, builder, binder, formula, SQL, local-execution, and spec-lock tests (`test/expr.test.ts`, `test/sql.test.ts`, `test/local.test.ts`, `test/builders.test.ts`, `test/bind.test.ts`, `test/speclock.test.ts`), `node tools/xref.ts`, and contract type assertions in `spec/contracts.test-d.ts`.
- Live ClickHouse execution verified against both baseline (`26.8.51.4`) and latest (`26.12.3.7`) server containers under default settings, `min_count_to_compile_expression=0`, and `transform_null_in=1` for items #2, #3, #4, #5, #6, and #7.
- Dogfood query added in `dogfood/queries.ts` exercising all Wave 6-A ergonomics.

## Consequences

- `WindowSpec` documentation matches runtime behavior and composes uniformly via `{ window: w }` across `shift`, `lag`, `lead`, `diff`, and `pctChange`.
- `col.isIn([lit(...)])` works seamlessly with typed and cross-type literals under S27, and `isIn(emptyFrame)` agrees with `isIn([])` and empty bound lists on `NULL` rows across ClickHouse, `LocalFrame`, and the reference interpreter.
- `insertInto({ params })`, schemaless `withTotals()`, `expect().sample()` / `expect().final()`, recursive `Tuple` widening/reconciliation in `unionByName()` / `when()`, and formula helper hints remove recurring day-to-day DSL friction with zero new IR node kinds and zero new error or advisory codes (count remains 48).
