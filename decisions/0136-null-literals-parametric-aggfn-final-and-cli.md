# Decision 0136: Typed NULL literals, formula NULLs, parametric `aggFn.*`, `scan.final` (`FINAL`), proved-unique native ASOF, and CLI ergonomics

**Status:** Accepted  
**Date:** 2026-12-10  
**Package:** Wave B3 (#420)  
**Affects:** `spec/contracts.ts`, `spec/spec.md`, `spec/expr.ebnf`, `spec/source.ebnf`, `spec/data/verbs.json`, `spec/data/docs.json`, `spec/data/signatures.json`, `src/expr.ts`, `src/formula.ts`, `src/plan.ts`, `src/load.ts`, `src/frame.ts`, `src/roles.ts`, `src/bind.ts`, `src/sql.ts`, `src/source.ts`, `src/causal.ts`, `src/cli.ts`, `tools/build.ts`, `.github/workflows/ci.yml`

## Context

Wave B3 (#420) closes six high-ROI compiler, runtime, and CLI gaps ahead of `0.2.0` stable:

1. **`lit(null, type)` and `null` in `expr` / `where` formulas:** `spec/contracts.ts` already declares `lit(null, type)` and `LiteralValue = null | CanonicalText | readonly LiteralValue[]`, but `src/expr.ts:1560` and `src/formula.ts:195` still threw `E-CAPABILITY`.
2. **Parametric `aggFn.*`:** `KnownAggFn` already lists ClickHouse parametric aggregates (`topK`, `topKWeighted`, `quantiles`, `quantileExact`, `windowFunnel`, `sequenceMatch`, `sequenceCount`, `groupArraySorted`, etc.), and `ExprNode` (`aggCall`) + `spec/source.ebnf` + `src/source.ts` + `src/causal.ts` already model `params?: readonly ExprNode[]`, yet `src/load.ts` rejected non-empty `params` and no builder emitted them.
3. **`scan.final` (`FINAL`):** `spec/contracts.ts:971` already declares `scan.final: boolean`, `spec/spec.md` §8.1 already specifies `FINAL` role propagation, and `spec/data/errors.json` already defines `A-FINAL-LARGE`, yet `src/plan.ts` and `src/load.ts` locked `final` to `false` and `src/sql.ts` did not emit `FINAL`.
4. **Native `ASOF JOIN` fast path:** `src/sql.ts` only emitted native ClickHouse `ASOF LEFT/INNER JOIN` when `node.tieBreak === "unique"`, falling back to row-number deduplication even when Pass 1 already statically proved the right-hand side unique on `(on, rightTime)` (e.g., after `groupBy`, `resample`, or `latestBy`).
5. **CLI ergonomics:** `src/cli.ts` silently accepted unknown flags, lacked `--version` and per-subcommand `--help`, did not `await` async `run` factories, lacked `--sql`/`--dry-run`/`--now`/`--file` on `run` and `--json` on `check`, and surfaced raw Node ESM/TS import errors.
6. **Edge/neutral runtime verification & dogfood coverage:** `tools/build.ts --verify` verified static import graphs and `.d.ts` parity but did not execute `dist/` entry points in a Node-global-free runtime, CI did not run `node tools/build.ts --verify`, and `dogfood/queries.ts` did not yet exercise `rollup()`, `fromRequest()`/`validateRequest()`, `.tap()`, or `asof` model relations.

## Decisions

### 1. Typed NULL literals (`lit(null, type)`) and formula NULL support

- **Contract (`spec/contracts.ts`):** `lit` is overloaded so `lit(null, type)` always returns `Expr<T, true>` regardless of whether `type` is `t.Int64` or `t.Nullable(t.Int64)` (while non-null `lit(value, type)` preserves `Expr<T, N>`).
- **Scalar-only constraint (S8):** `lit(null, type)` accepts any scalar `TypeSpec` (`bool`, `int`, `float`, `decimal`, `string`, `enum`, `date`, `time`, `uuid`, `ip`, with or without `Nullable` / `LowCardinality` wrappers) and rejects non-scalar targets (`Array`, `Map`, `Tuple`, opaque) with `E-TYPE`, because ClickHouse cannot construct `Nullable(Array/Map/Tuple)`.
- **Canonical IR & source (`spec/source.ebnf`):** `lit(null, type)` emits `{ kind: "lit", type: "Nullable(<baseType>)", value: null }`. `loadPlan` allows `value: null` if and only if `type` is `Nullable(<scalar>)` (preserving the existing rejection of wrapper types on non-null literals). Canonical source formats typed NULLs as `null:Nullable(<baseType>)` (`typed = ( number | string | list | "null" ), ws, ":", ws, type`).
- **SQL lowering (`src/sql.ts`):** Verified against embedded ClickHouse (`chdb`) across all scalar types (`Int64`, `Decimal(18, 4)`, `DateTime64(3, 'UTC')`, `Enum8`, `Bool`, `UUID`, `IPv4`, `FixedString(4)`), including under `min_count_to_compile_expression = 0`. Lowers to `CAST(NULL AS Nullable(<baseType>))` with no bound parameter slot (L8-safe via `typeText()`, deterministic under L15).
- **Escape hatches (`fn.*`, `aggFn.*`, `sql`):** Passing bare `null` fails with `E-TYPE` directing callers to `lit(null, type)` (replacing the former `E-CAPABILITY` stub, matching spec §5.5).
- **Formulas (`spec/expr.ebnf`, `src/formula.ts`):**
  - Add `"null"` to `primary` and `"isNull" | "notNull" | "fillNull"` to `function` in `spec/expr.ebnf` (and update `spec/expr.corpus`).
  - `isNull(x)`, `notNull(x)`, and `fillNull(x, fallback)` delegate directly to their fluent methods (`x.isNull()`, `x.notNull()`, `x.fillNull(...)`).
  - Comparing with `null` (`x = null`, `x != null`, `null = x`, etc.) delegates to the fluent comparison rule and fails with `E-TYPE` (`NULL is tested with isNull(), never compared.`), preserving S3 and preventing the classic SQL `WHERE x = NULL` footgun.
  - Arithmetic and boolean operators pairing `null` with a typed scalar expression (`price + null`, `null + price`, `flag and null`) inherit the peer expression's scalar type (S23) via `lit(null, peerType)` (including lazily for unbound formulas outside callbacks). Standalone `null` (`expr\`null\``) fails with `E-TYPE` requiring `lit(null, type)`.

### 2. Parametric `aggFn.*` (`aggFn.<name>.with(...params)(...args)`)

- **Contract (`spec/contracts.ts`):** `AggFnCall` gains `.with(...params: readonly Interpolation[]): (...args: readonly Interpolation[]) => Agg<TOpaque, true>`.
- **Validation (`src/expr.ts`, `src/load.ts`, `src/bind.ts`):**
  - `.with()` requires at least one parameter (`E-TYPE` if empty).
  - Parameters must be constant literal or typed parameter expressions (`lit`, non-optional scalar `param`, or unary `NEG` of a constant); columns, reductions, windows, and raw SQL are rejected with `E-TYPE`/`E-COMBO`.
  - Scalar `call` nodes continue to reject non-empty `params` in `loadPlan`. `aggCall` nodes with constant `params` are accepted in trusted mode and in safe mode when the function is listed in `allowFunctions` (L11).
- **SQL lowering (`src/sql.ts`):** Verified against embedded ClickHouse (`chdb`) under default settings and `min_count_to_compile_expression = 0` for `topK`, `topKWeighted`, `groupArraySorted`, `quantiles`, `windowFunnel` (with numeric and string mode parameters), and `sequenceMatch`. ClickHouse accepts bound query parameters inside parametric aggregate parameter lists (`fn({p0:T}, ...)(args)`), preserving L8 parameterization for all user values including hostile strings.

### 3. `scan.final` (`FINAL`) end-to-end

- **Contract (`spec/contracts.ts`, `spec/spec.md`, `spec/data/verbs.json`, `spec/data/docs.json`):** Add `Frame.final(): Frame<S>`, valid directly on a table scan (`db.analytics.orders.final().filter(...)`); calling `.final()` after any other verb fails with `E-TYPE`.
- **IR & source (`src/plan.ts`, `src/load.ts`, `spec/source.ebnf`, `src/source.ts`):** Allow boolean `scan.final` in `PlanNode` and `loadPlan` (non-boolean values remain rejected). Canonical source prints `scan(db, tbl, final: true)` when `final` is true and keeps `scan(db, tbl)` when false.
- **SQL lowering (`src/sql.ts`):** Verified against embedded ClickHouse (`chdb`) with a `ReplacingMergeTree` table: ClickHouse requires the table alias *before* `FINAL`, so `FROM db.tbl AS _chdf_0 FINAL` is emitted (both at top level and inside join subqueries).
- **Roles, causality, and advisories (`src/roles.ts`, `src/causal.ts`, `src/bind.ts`):** Per spec §8.1 (L12), a `final: true` scan drops `appendOnly` and `lateness` and marks `knownAt` as `collapsed` (reported by `checkCausal()` as a lookahead/revision-collapse violation). `advise()` emits `A-FINAL-LARGE` on `final: true` scans of tables whose estimated row count exceeds `100,000`.

### 4. Broadened native ClickHouse `ASOF JOIN` fast path

- In `src/sql.ts`, `#asofJoin` now takes the native `ASOF LEFT/INNER JOIN` fast path whenever either `node.tieBreak === "unique"` **or** Pass 1 (`this.bound.seen.proofs`) statically proved (`verdict === "proved"`) a unique key set on `node.right` covered by `(on, rightTime, pinned)` — subject to all existing native-ASOF safety preconditions (no `validateMatch`, non-nullable timestamps, non-nullable non-float join keys with no `meetsNothing` conversion).
- Only `"proved"` uniqueness (e.g., from `groupBy`, `resample`, `latestBy`, `distinct`) qualifies — never `"assumed"` catalog annotations — so tie-breaking semantics (S10, S20) and rewrite invariance (L3) remain strictly preserved.

### 5. CLI ergonomics & edge runtime verification

- `src/cli.ts`: Add `--version`/`-v` (matching `COMPILER_VERSION`), per-subcommand `--help`/`-h`, complete `BOOLEAN_FLAGS` set, strict per-subcommand unknown-flag rejection with `nearest()` spelling suggestions, async factory `await` plus `--sql`/`--dry-run`/`--now`/`--file` on `chdf run`, `--json` output on `chdf check`, and actionable TypeScript/ESM module load diagnostics.
- `tools/build.ts --verify` and `.github/workflows/ci.yml`: Execute a neutral runtime smoke test importing `dist/index.js`, `dist/sealed.js`, `dist/arrow.js`, and `dist/io.js` with `process`, `Buffer`, and `global` removed (Web globals only), and run `node tools/build.ts --verify` in CI's `static & budgets` job.

## Consequences

- `test/permalinks.ts` updates two obsolete "unimplemented" rejection fixtures (`scan.final: true` -> non-boolean `scan.final: 1`; `aggCall` with `params` -> tested as safe-mode-refused / trusted-accepted alongside scalar `call` with `params` and non-constant `aggCall` `params` refused in both modes).
- `test/expr.test.ts` updates the former `fee = null` `E-CAPABILITY` expectation to verify `E-TYPE` (`NULL is tested with isNull(), never compared.`) plus positive tests for `null` in typed contexts and `isNull`/`notNull`/`fillNull`.
- `dogfood/golden/surface.txt` grows by 1 built/compiling member (`Frame.final`: `338 / 338`), and `dogfood/queries.ts` expands to cover `rollup()`, `fromRequest()`/`validateRequest()`, `.tap()`, `asof` model relations, and Wave B3 features.
- `chdf/guide` gzip size stays strictly below the `35,000 B` ceiling.
