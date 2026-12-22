# 0182. `when()` `Agg`-grain & exact non-nullability, `AnyTable` I/O/`toLocal`, `SemanticTable` `summarize`/`rollup`, strict `ScopedRoles<Col>`, and builder/contract parity

**Status:** Accepted  
**Date:** 2026-12-22  
**Related:** #570, decisions 0080, 0081, 0082, 0091, 0118, 0121, 0150, 0159, 0177, 0178

## Context

An audit of `spec/contracts.ts` against runtime builders and compiler lowerings (verified under both TypeScript 5.0 floor and TypeScript 7.1 current) surfaced six contract-vs.-runtime mismatches:

1. **`when()` grain and nullability (`spec/contracts.ts` vs. `src/expr.ts`):** Runtime `when()` already evaluates at `"agg"` grain when given aggregate conditions or outcomes (`outGrain = "agg"`), and emits non-nullable types whenever every branch outcome and `otherwise` are non-null. However, `spec/contracts.ts` restricted `when()` conditions to `BoolValue` (`"row" | "scalar"`), rejected `Agg` outcomes, and unconditionally widened the return nullability to `boolean`.
2. **`AnyTable` writers and `toLocal()` (`src/io.ts`, `spec/contracts.ts`, `src/local.ts`):** `toJson()`, `toMarkdown()`, and `toSerializableRows()` accept `AnyTable` (returned by `AnyFrame` terminals such as `collect()`), whereas `toCsv()`, `toTsv()`, `toNdjson()`, and `toLocal()` only accepted `Table<S>`.
3. **`summarize()` and `rollup()` with `SemanticTable` (`spec/contracts.ts` vs. `src/model.ts`):** Runtime `summarize(table, spec)` and `rollup(table, spec?)` already unwrap `SemanticTable` entries from `createModel().db`, but `spec/contracts.ts` only exposed `Frame<S>` and curried overloads.
4. **Partial column checking in `ScopedRoles<Col>` (`spec/contracts.ts`):** `ScopedRoles<Col>` constrained only `dimensions` and `identifiers` to `Col`, leaving `eventTime`, `entityKeys`, `tieBreakSeq`, `validInterval`, `knownAt`, `recordedAt`, and `measures` (including ratio `numerator`/`denominator`, snapshot `entityKey`, and companion columns `currencyColumn`, `unitColumn`, `qualifiedBy`) typed as unconstrained `string`, even though `withRoles()` validates every named column at runtime (`named()` in `src/roles.ts`).
5. **Builder and contract parity gaps:**
   - `ResampleOptions.by` required `readonly K[]` even though both `Frame.resample()` and `LocalFrame.resample()` accept a single key `K` (matching `groupBy`, `limitBy`, `dedup`, and `latestBy`).
   - Variadic `Frame.unionByName` and `LocalFrame.unionByName` omitted an optional trailing `UnionByNameOptions` argument already supported at runtime (`{ allowMissing: false }`).
   - `ArrayAccessors.arr.at` and `arr.slice` omitted `Placeholder<string>` even though `intArg()` in `src/expr.ts` already handles untyped `param()` placeholders.
   - `CoreOps.coalesce`, `OrderOps.greatest`/`least`, and free `coalesce`/`greatest`/`least` constrained peers to receiver kind `K` instead of `PeerKind<K>`, preventing `subquery()` (`"scalar"` kind) from participating directly in TypeScript.
   - `asofJoin.tieBreak` already supported full `SortKey[]` (`dir`, `nulls`) in the IR, `loadPlan`, `toSource`/`parseSource`, Pass 1 binding, SQL lowering (`argMax`/`argMin`/`argMaxIf`/`argMinIf`), reference interpreter, and `LocalFrame` execution, yet `AsofOptions.tieBreak`, `Fr.asofJoin`, and `LocalFrameImpl.asofJoin` accepted only bare column names.
6. **Deferred `expr`/`where` formula method chaining (`src/expr.ts`):** Top-level `expr\`...\`` / `where\`...\`` formulas defer column resolution until bound to a frame verb, yet only a handful of methods (`and`, `or`, `not`, `between`, `clamp`, `nullIf`, `mapValues`, `as`, `argMax`/`argMin`, `where`, `distinct`, `over`/`cum`/`roll`) forwarded `isDeferred(this)`, causing common chains like ``expr`price * 2`.round(2)`` or ``expr`a`.fillNull(0)`` to fail outside callbacks.

## Decision

1. **Extend `when()` in `spec/contracts.ts`:**
   - Export `BoolAggValue = Typed<"agg" | "scalar", TBool | TAny, boolean>`.
   - Add `Agg`-grain overloads to `when()` mirroring the row-grain overloads (bare JavaScript literals and `Typed<"agg" | "scalar", T, N>` expressions, returning `Agg<T, N>`), while also permitting `"scalar"` (`subquery()`) outcomes in row-grain `when()`.
   - Preserve exact non-nullability: return `N = false` when every branch outcome and `otherwise` are non-null (`Typed<..., false>` or non-null bare JS literals), and `N = true` when `otherwise` is omitted or `null`, or when any branch/fallback outcome is nullable (`true` or `boolean`).
   - Keep mixing `"row"` and `"agg"` grains in `when()` a compile-time error.
2. **Accept `AnyTable` in `toCsv`, `toTsv`, `toNdjson`, and `toLocal`:**
   - Widen `toCsv`, `toTsv`, `toNdjson` (`src/io.ts`) to `AnyTable` (matching `toJson` and `toMarkdown`).
   - Add an `AnyTable` overload to `toLocal` (`spec/contracts.ts`, `src/local.ts`) returning `LocalFrame<DynamicSchema>` while preserving `LocalFrame<S>` for typed `Table<S>`.
3. **Add `SemanticTable` overloads to `summarize()` and `rollup()`:**
   - Expose `summarize<S, M, D, const Spec extends SummarizeSpec<S, M, D>>(table: SemanticTable<S, M, D>, spec: Spec): Frame<SummarizedSchema<S, Spec>>` and `rollup<S, M, D>(table: SemanticTable<S, M, D>, spec?: RollupSpec<S>): Frame<Schema>` in `spec/contracts.ts` and `src/model.ts`.
4. **Constrain all column references in `ScopedRoles<Col>`:**
   - Parameterize `Measure<Col extends string = string>` (defaulting to `string` for backwards compatibility) so `currencyColumn`, `unitColumn`, `qualifiedBy`, ratio `numerator`/`denominator`, and snapshot `entityKey` are constrained to `Col`.
   - Declare non-column role flags directly on both `Roles` and `ScopedRoles<Col>` (preserving `surface().interfaces["Roles"]` enumeration while avoiding expensive `Omit` instantiation on wide schemas), and constrain `entityKeys`, `eventTime`, `tieBreakSeq`, `validInterval`, `knownAt.column`, `recordedAt.column`, `measures`, `dimensions`, and `identifiers` in `ScopedRoles<Col>` to `Col`.
5. **Close builder/contract parity gaps:**
   - `ResampleOptions.by`: `K | readonly K[]`.
   - `Frame.unionByName` and `LocalFrame.unionByName`: add variadic overload `(...args: readonly [...Others, UnionByNameOptions<AllowMissing>])` forwarding `AllowMissing` into `UnionByNameMany` / `LocalUnionByNameMany`.
   - `ArrayAccessors.arr.at` and `arr.slice`: accept `Placeholder<string>`.
   - `CoreOps.coalesce`, `OrderOps.greatest`/`least`, and free `coalesce`/`greatest`/`least`: accept `Typed<PeerKind<K>, ...>` and compute return kind via short-circuiting `CombinePartsKind` (returning `K` directly when receiver `K` is `"row"` or `"agg"` to keep wide-catalog instantiation cost flat).
   - `AsofOptions.tieBreak`, `Fr.asofJoin`, `LocalFrameImpl.asofJoin`, and Pass 1 `src/bind.ts`: add `AsofTieBreakKey<R> = (keyof R & string) | SortKeySpec<keyof R & string>` and parse `SortKeySpec` entries (`asc()`, `desc()`, `{ by, dir, nulls, collate }`) over right-side column names.
6. **Forward `isDeferred` across common `Ex` methods (`src/expr.ts`):**
   - Forward `isDeferred(this)` (and `isDeferred(other)` for binary ops) across comparisons (`eq`, `ne`, `lt`, `le`, `gt`, `ge`, `inRange`, `isIn`), null/type ops (`isNull`, `notNull`, `fillNull`, `cast`), arithmetic/math (`add`, `sub`, `mul`, `div`, `pow`, `floordiv`, `mod`, `neg`, `abs`, `widen`, `round`, `floor`, `ceil`, `sign`, `ln`, `log2`, `log10`, `exp`, `sqrt`, `erf`, `erfc`, `isNaN`, `nanToNull`), map/string/temporal ops (`at`, `unbrand`, `matches`, `keys`, `plus`, `minus`), and reductions/shifts (`count`, `nunique`, `sum`, `sumOrNull`, `first`, `last`, `groupArray`, `groupUniqArray`, `stringAgg`, `any`, `anyLast`, `shift`, `diff`, `pctChange`, `mean`, `min`, `max`, `quantile`, `median`, `std`, `var`, `cov`, `corr`, `wavg`, `ewm`), preserving `"agg"` grain across deferred `when()` and `multiBuiltin()` (and permitting literal expressions alongside `"agg"` expressions in `multiBuiltin()`, matching `when()`). Schemaless frame binding and `build.exprOf()` continue to reject unbound deferred formulas per S23.

## Consequences

- `when()` calls whose branches and `otherwise` are non-null now infer `ColType<T, false>` rather than `ColType<T, boolean>`, matching runtime ClickHouse types and eliminating spurious nullability downstream.
- `ScopedRoles<Col>` catches column typos in `withRoles()` and `createModel()` overlays at compile time across every role field; dynamic role preset factories in domain packs continue to return `ScopedRoles<never>`.
- Wide-catalog type instantiation count stays within the existing `BUDGETS.md` margin without raising any budget ceiling.
