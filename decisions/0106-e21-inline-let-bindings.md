# 0106: Size-bounded inline lowering for `let1`/`let2` local bindings (E21 / PERF2)

- **Date:** 2026-12-04
- **Status:** Adopted
- **Issues:** #269 (PERF2)
- **Evidence:** `experiments/E21/README.md`, `experiments/E21/results.ch268.json`, `experiments/E21/results.chnew.json`, `test/load.test.ts` (L13 nested row operators), `test/engine.test.ts`, `test/reference.test.ts`, `test/reference-mutants.test.ts`

## Context

In `src/sql.ts`, `let1` and `let2` bind intermediate values for multi-reference semantic lowerings (`broughtBack`, `exact`, `quotient`, `whole` signed `floordiv`/`mod`, `decimalCompared`, `NAN_TO_NULL`, `guarded`, `accurateCast`, `at`, `isIn`, `between`/`inRange`, wide-int `quantile`, and temporal bucket/resample helpers). Previously, `let1` and `let2` unconditionally emitted `arrayMap(_chdf_x -> ..., [expr])[1]` to guarantee single-evaluation and linear SQL growth under deep nesting (law L13, decisions 0040 and 0045).

Issue #269 (PERF2) asked whether `arrayMap(...)[1]` degrades throughput by more than 15% on large scans (10M–50M rows) compared with `WITH` aliases or direct expression inlining, and if so, to optimize the lowering without breaking L13 or §10's alias-free stage invariant.

## Findings (E21)

Experiment E21 measured six representative `let1`/`let2` workloads on ClickHouse `26.8.51.4` and `26.11.6.4` under both default settings and `min_count_to_compile_expression = 0` at 10M and 50M rows:

- Every fast vectorized workload regressed well beyond 15% under `arrayMap(...)[1]` vs. direct inlining at 50M rows (default settings):
  - `decimal_arith_nullable` (`broughtBack`): **+23.6%** (26.8), **+46.9%** (26.11); up to **+74.2%** under JIT (26.11, 10M).
  - `int_floordiv` (`whole`): **+30.7%** (26.8), **+26.3%** (26.11); **+28.2%** to **+55.6%** under JIT (26.11).
  - `float_key_norm`: **+39.7%** (26.8), **+44.2%** (26.11); **+91.4%** (26.8, 10M) and **+110.9%** (26.11, 50M) under JIT.
  - `float_nan_to_null`: **+26.4%** (26.8), **+40.8%** (26.11).
- Peak query memory also dropped 15%–48% without `arrayMap` (avoiding per-block `ColumnArray` offset buffers).
- Direct inlining matched or outperformed `WITH` aliases because ClickHouse's ActionsDAG performs common subexpression elimination across identical pure scalar subexpressions while keeping full SIMD vectorization and LLVM JIT fusion.

## Decision

Update `let1` and `let2` in `src/sql.ts` to take body closures (`(x: Frag) => Frag` and `(x: Frag, y: Frag) => Frag`) and inline any operand that satisfies `canInline(frag)`:

1. **Size cap (`INLINE_MAX = 160` characters):** `canInline` walks `Frag` iteratively (L13) and short-circuits in $O(1)$ time as soon as accumulated text exceeds 160 characters. Any larger operand falls back to `arrayMap(_chdf_x -> ..., [expr])[1]` (or partial single-variable `arrayMap` in `let2` when only one operand exceeds the cap).
2. **Purity guard:** `canInline` refuses any fragment containing aggregates (`Call`), window closures (`Over`, `Windowed`, `\bOVER\b`), lambdas (`->`), or subqueries (`\bSELECT\b`), so aggregates, windows, and higher-order expressions are never duplicated.
3. **Precedence safety (`atom`):** Inlined non-atomic fragments are wrapped in parentheses `(frag)` so operator precedence inside `body` cannot capture or leak across operands; atomic fragments (`Ref`, identifiers, bound parameters, and single-element `Span`s wrapping them) substitute bare.
4. **No change to `wideWhole`:** `wideWhole` (Float -> Int128/256 bit extraction) binds multiple derived bit-field variables (`_chdf_x`, `_chdf_u`, `_chdf_e`, `_chdf_f`) in nested lambdas and remains unchanged.

## Consequences

- Typical column and short compound expressions (`a + b`, `x.floordiv(y)`, `x.nanToNull()`, `x.dt.floor(...)`, nullable `isIn`/`between`, and `Decimal(38, s)` arithmetic) emit clean, `arrayMap`-free SQL, recovering **24%–47%** throughput (and up to **2×** under JIT compilation) and cutting peak memory by **15%–48%**.
- Deeply nested expressions cross `INLINE_MAX` within 1–2 nesting levels and switch to `arrayMap`, keeping generated SQL size and compile time strictly linear in expression depth (verified by `test/load.test.ts` across every row operator).
- Zero alias introduction: §10's alias-free intra-stage invariant (decision 0039) and all 48/48 laws remain intact.
