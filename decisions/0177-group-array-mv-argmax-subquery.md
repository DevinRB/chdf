# 0177. Typed Collection/Pick Reductions, `synthesizeMv()` `argMax`/`argMin`/`first`/`last`, and `subquery()` Agg-Grain / `isIn(frame)`

- **Status:** Accepted
- **Date:** 2026-12-19
- **Package:** `#531`

## Context

Issue `#531` recorded three ergonomics and parity gaps:

1. **No typed collection or unordered pick reductions:** Collecting group values into typed arrays (`groupArray`, `groupUniqArray`), concatenating grouped strings (`stringAgg(sep)`), and arbitrary first/last picks (`any`, `anyLast`) forced callers onto untyped `aggFn.*` (`TOpaque`), breaking static typing, `toLocal()`, safe-mode `loadPlan()`, and reference parity.
2. **`synthesizeMv()` rejected `argMax`/`argMin`/`first`/`last`:** `AggregatingMergeTree` rollups using `AggregateFunction(argMaxOrNull/argMinOrNull/anyOrNull, ...)` (`State` / `Merge`) are a core ClickHouse pattern for latest-state-per-key rollups without `FINAL`, yet `src/mv.ts` threw `E-CAPABILITY`.
3. **`subquery()` (`#495`) limitations:**
   - `subquery()` hardcoded `grain = "row"`, causing `sales.agg(r => ({ delta: r.amount.mean().sub(subquery(globalMean)) }))` to fail with `E-COMBO` even though post-agg composition already supports scalar subqueries.
   - No `col.isIn(singleColFrame)` semi-subquery expression existed for `OR` / `NOT` / `when()` membership checks.
   - `src/sql.ts` skipped empty-subquery `CAST(... AS Nullable(...))` normalization for `Decimal`, `UUID`, `IPv4`, `IPv6`, `Enum`, and `Bool` (and used quoted type strings inside `CAST(x, 'Nullable(...)')`, which breaks `Enum` labels containing single quotes).

Empirical probes were executed against ClickHouse `26.8.51.4` and `26.11.6.4` (under default and JIT `min_count_to_compile_expression=0` profiles) for every lowering below.

## Decision

### 1. Typed collection and pick reductions (`spec/contracts.ts`, `spec/spec.md`, `spec/source.ebnf`)

Add five kernels to `Kernel` (and `sep?: string` to `KernelOptions`):

- **`groupArray(): Agg<TArray<T, false>, false>`** (`CommonKernels<T, N>`):
  - Collects non-`NULL` values into a non-nullable `Array(T)` (ClickHouse strips outer `Nullable` from the element type and returns `[]` on empty/all-`NULL` groups, verified on 26.8 & 26.11 across scalars, nested `Array`, `Map`, `Tuple`, `JSON`, and `LowCardinality(String)`).
  - `.where(cond)` lowers to `groupArrayIf(val, cond)` (never `if(cond, val, NULL)`, avoiding `Variant` widening).
  - `.distinct()` lowers to `groupUniqArray(identity(val))` / `groupUniqArrayIf(identity(val), cond)` so float `-0.0` collapses into `0.0` and all `NaN`s collapse into one `NaN` (S5).
  - Supported in `none`, `cum`, and `over` scopes. `.roll()` fails with `E-CAPABILITY` (existing `Array` guard, ADR 0163: ClickHouse cannot emit `NULL` `Array` below `minPeriods` or on `NULL` time keys).
  - Element order follows ClickHouse execution order (deterministic in `toLocal()` / reference row order); use `argMax`/`argMin` or ordered `first`/`last` when ordering matters.

- **`groupUniqArray(): Agg<TArray<T, false>, false>`** (`CommonKernels<T, N>`):
  - Collects distinct non-`NULL` values into a non-nullable `Array(T)` under S5 equality (wrapping float inputs in `identity()` because raw ClickHouse `groupUniqArray` separates `0.0` and `-0.0`).
  - `.where(cond)` lowers to `groupUniqArrayIf(identity(val), cond)`.
  - `.distinct()` fails with `E-COMBO` (already deduplicates values).
  - Supported in `none`, `cum`, and `over` scopes; `.roll()` fails with `E-CAPABILITY`.

- **`stringAgg(sep: string): Agg<TStr, true>`** (`StringKernels` on `TStr`, `TEnum`, `TAny`):
  - Requires a non-null string separator `sep` (validated via `illFormed` and parameterized as `{p:String}` per L8; `""` is permitted).
  - Lowers via `let1` (evaluating `groupArray`/`groupUniqArray` once per L13) to:
    `if(empty(arr), CAST(NULL AS Nullable(String)), arrayStringConcat(arr, {p:String}))`
  - Empty and all-`NULL` groups return `NULL` (preserving S4 without weakening `LAWS.md` and distinguishing `[""]` -> `""` from empty/all-`NULL` -> `NULL`), verified on ClickHouse 26.8 & 26.11 across `GROUP BY`, `OVER`, `ROWS` windows, and `minPeriods`.
  - `.where(cond)` uses `groupArrayIf`; `.distinct()` uses `groupUniqArray(val)` (and `.where(cond).distinct()` uses `groupUniqArrayIf`).
  - Supported in all five scopes (`none`, `roll.time`, `roll.rows`, `cum`, `over`).
  - Canonical source prints `x.stringAgg(sep: ',')` (or positional `x.stringAgg(',')`), and formula `expr` accepts `stringAgg(col, ',')`.

- **`any(): Agg<T, AggNull<T>>` and `anyLast(): Agg<T, AggNull<T>>`** (`CommonKernels<T, N>`):
  - Unordered pick reductions matching ClickHouse `anyOrNull` / `anyLastOrNull` (and `anyOrNullIf` / `anyLastOrNullIf` under `.where()` so `Array`/`Map` never widen to `Variant`).
  - Skip `NULL` inputs; empty/all-`NULL` groups return `NULL` for scalars, `Tuple`, `JSON`, and `Opaque`, `[]` for `Array`, and `{}` for `Map` (`AggNull<T>`, ADR 0163).
  - Propagate `uint8Bool` for `UInt8`-represented booleans (L9).
  - `.distinct()` fails with `E-COMBO` (symmetric with `first`/`last`/`argMax`/`argMin`).
  - Supported in `none`, `cum`, `over`, and scalar/nullable `roll.*` (`.roll()` fails with `E-CAPABILITY` for `Array`/`Map`/non-nullable opaque).
  - Unlike `first`/`last` (which require total `orderBy` under S1), `any`/`anyLast` are explicitly arbitrary-pick reductions; `advise()` emits `A-NONUNIQUE-ORDER` when the input is not statically proved to have at most one row per partition/group (S10).

- All five kernels are supported in `toLocal()`, `test/reference.ts`, `src/source.ts`, `src/load.ts` (safe mode, L11), `src/model.ts` (`ExactUnion` `replayNode`), and `spec/data/reductions.json` / `spec/data/cells.json`.

### 2. `synthesizeMv()` support for `argMax`, `argMin`, `first`, and `last` (`src/mv.ts`)

Add `"argMax"`, `"argMin"`, `"first"`, and `"last"` to `SUPPORTED_KERNELS`:

- Always emit `OrNull` variants (`argMaxOrNull`, `argMinOrNull`, `anyOrNull`) and `-OrNullIf` variants whenever `.where(cond)` or nullable multi-key `by` tuple guards apply, avoiding `if(cond, val, NULL)` so `Array`/`Map` never widen to `Variant`.
- Output nullability matches `aggRt`: `Array`/`Map` stay non-nullable (`[]`/`{}`); `Tuple`/`JSON`/scalars become `Nullable(...)`.
- **`argMax`/`argMin`:**
  - Single key `k`: `AggregateFunction(argMaxOrNull, V, K)` (or `argMaxOrNullIf, V, K, UInt8`).
  - Priority tuple `[k1, ..., kn]`: build the exact ClickHouse `Tuple(...)` matching `src/sql.ts` (guarding float keys with `NOT isNaN(k)` / `isNaN(k)` prefix elements and adding `isNotNull(k)` for nullable keys to the `-If` condition).
- **`first`/`last`:**
  - Without `orderBy` (when unique key + pinned guarantees `<= 1` row): `AggregateFunction(anyOrNull, V)` (or `anyOrNullIf`).
  - With `orderBy`: reuse the exact `#ordering` tuple structure from `src/sql.ts` (`argMinOrNull` / `argMaxOrNull` over the explicit `Tuple(...)` matching S1/S2/S5, and `-OrNullIf` when `.where()` is present). Existing S1 `E-ORDER` and S19 collate checks run via `frame.sql()`.
- `distinct` remains rejected with `E-CAPABILITY`.
- Verified DDL execution (`CREATE TABLE ... ENGINE = AggregatingMergeTree()`, `CREATE MATERIALIZED VIEW ...`, multi-batch `INSERT`, and `rollupReadSql`) against ClickHouse `26.8.51.4` and `26.11.6.4`.

### 3. `subquery()` agg-grain compatibility, `isIn(singleColFrame)`, and `CAST(... AS Nullable(...))`

1. **Agg-grain compatibility for scalar `subquery()` (`spec/contracts.ts`, `src/expr.ts`):**
   - Extend `Kind` to `"row" | "agg" | "scalar"` with `PeerKind<K>` (`K | "scalar"`, or `Kind` for `"scalar"`) and `CombineKind<A, B>` (`"agg"` dominates `"row"` dominates `"scalar"`), widening `RowValue`, `AggValue`, and `BoolValue` to accept `"scalar"`, and typing `subquery()` as returning `Val<"scalar", SingleColType<S>, true>`.
   - Binary/comparison/logic/fillNull ops (`CoreOps`, `OrderOps`, `NumericOps`, `BoolOps`) accept `PeerKind<K>` and propagate `CombineKind<K, K2>`, so `r.amount.mean().sub(subquery(g))`, `subquery(g).sub(r.amount.mean())`, and `r.amount.mean().sub(subquery(g).coalesce(0))` all type-check while mixing `"row"` and `"agg"` remains a compile-time error. `IfRow` keeps scalar accessors on `"scalar"`, while `CommonKernels`/`SortOps` stay on `"row"` and `AggOps` stays on `"agg"`.
   - At runtime, keep `subquery()` at `grain = "row"` and define `isAggNeutral(ex)` (true when an expression tree contains a `subquery` node and no `col`, `agg`, `window`, `shift`, `var`, `aggCall`, `raw`, or `inSubquery` leaves), permitting mixing an `agg`-grain expression with an `aggNeutral` row expression in binary ops/comparisons (`#operand`), boolean ops (`#logic`), and `multiBuiltin` (`coalesce`/`greatest`/`least`), yielding `grain = "agg"`. `src/local.ts` `evalAggNode()` and `src/sql.ts` already evaluate isolated `subquery` nodes in post-agg expressions.

2. **Semi-subquery `col.isIn(singleColFrame)` (`spec/contracts.ts`, `src/expr.ts`, `src/bind.ts`, `src/sql.ts`, `src/local.ts`, `src/model.ts`, `src/source.ts`, `src/load.ts`, `src/frame.ts`, `src/rewrite.ts`, `src/roles.ts`, `src/causal.ts`, `src/mv.ts`, `test/reference.ts`):**
   - Add dedicated AST node `{ readonly kind: "inSubquery"; readonly arg: ExprNode; readonly plan: PlanNode }` so multi-row semi-subqueries stay cleanly separated from at-most-one-row scalar `subquery()` (`E-LAW`) and from list-of-values `in`.
   - Overload `CoreOps.isIn` with `isIn<S extends Schema>(frame: SingleColFrame<S>): Val<K, TBool, N>;` (allowing `OR`, `NOT`, `when()`, `filter()`, `assign()`, `select()`, and agg-grain expressions).
   - **Validation (`src/bind.ts`):** Require single-column subplan (`E-TYPE`), comparable types via `comparable(arg.rt, col.rt)` (`E-TYPE`, preserving brands, decimal-float, and date-datetime checks per S27), and scalar column types (`E-CAPABILITY` for `Map`/`JSON`/`Tuple`/`Array`/`opaque`, matching `subquery()`). No `atMostOneRow` constraint.
   - **Semantics & L9 setting independence (`src/sql.ts`, `src/local.ts`, `test/reference.ts`):**
     - Semi-join membership over the non-`NULL` values returned by `frame`.
     - If the inner column is nullable, add `isNotNull(col)` inside the subquery so `2 IN (SELECT [1, NULL])` is `false` (matching ClickHouse `semiJoin` and `transform_null_in = 0`) and `NULL IN (SELECT [1, NULL])` stays `NULL` even when `transform_null_in = 1` (L9).
     - For float operands, normalize with `identity()` (`+0.0`/`-0.0` collapse per S5) and guard `if(isNaN(lhs), 0, ...)` so `NaN` never matches `NaN` (S27).
     - If `lhs` is `NULL`, result is `NULL` (including when `frame` is dynamically empty, matching ClickHouse `NULL IN (SELECT ... WHERE 0)`).
     - `src/causal.ts` flags `inSubquery` analogously to `subquery` when embedding a whole-sample frame inside a row-level frame; `src/mv.ts` rejects `inSubquery` with `E-CAPABILITY`.
     - Canonical source prints `arg.isIn(plan)` and round-trips through `parseSource()`; safe-mode `loadPlan()` validates `node.plan` recursively (L11).

3. **Empty-subquery `CAST(... AS Nullable(...))` normalization (`src/sql.ts`):**
   - Widen the scalar kind guard from `string | date | time | int | float` to `SCALAR.test(col.rt.kind)` (adding `bool`, `decimal`, `enum`, `uuid`, `ip`).
   - Emit SQL `CAST(<expr> AS Nullable(<typeText>))` instead of `CAST(<expr>, 'Nullable(<typeText>)')` so `Enum8('a' = 1, ...)` labels containing single quotes are valid SQL, clearing `uint8Bool` on the wrapped column since ClickHouse now produces a true `Nullable(Bool)`.

## Consequences

- `groupArray`, `groupUniqArray`, `stringAgg`, `any`, and `anyLast` compile with full static types, `toLocal()` support, reference parity, safe-mode IR loading, and `ExactUnion` replay exhaustiveness.
- `synthesizeMv()` supports latest-state-per-key `AggregatingMergeTree` rollups using `argMax`, `argMin`, `first`, and `last` with verified `State`/`Merge` DDL.
- Scalar `subquery()` composes directly in `agg()` post-agg expressions, `col.isIn(frame)` enables semi-subquery membership inside `OR`/`NOT`/`when()`, and all scalar `subquery()` types normalize empty results cleanly without Code 125 or Enum quoting errors.
- Normative tables (`spec/data/reductions.json`, `spec/data/cells.json`, `spec/data/signatures.json`, `spec/data/docs.json`) grow to cover the five new kernels and `isIn(frame)`.
