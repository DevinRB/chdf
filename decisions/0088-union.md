# 0088: Lowering `union()` (`UNION ALL` and `#181` constant `-0`/`0`)

2026-12-01 · accepted · issues #234 (J3), #181

**Context.**

- `union(...others)` builds a `union` plan node, validates schema equality by column name, type text, and nullability (§5.2), propagates roles (§8.1), and drops uniqueness proofs (§8.4), while refusing compilation (`E-CAPABILITY: Compiling union()`).
- Issue #181 found that ClickHouse coalesces `-0.0` and `0.0` in a `UNION ALL` of constant float rows (returning the first sign twice).

**Empirical measurements on ClickHouse 26.8.51.4 and 26.11.6.4** (default, `prefer_column_name_to_alias=1`, and `min_count_to_compile_expression=0`):

1. **Constant `-0`/`0` coalescing (#181) affects floats and float-bearing composites:**
   - `SELECT toFloat64(-0.0) AS x UNION ALL SELECT toFloat64(0.0) AS x` returns `-0`, `-0` on both `26.8.51.4` and `26.11.6.4`, even when wrapped in subqueries with `ORDER BY ... LIMIT 1`.
   - The same coalescing occurs for `Float32`, `Nullable(Float64)`, `Array(Float64)` (`[-0]` / `[-0]`), and `Map(String, Float64)` (`{'a':-0}` / `{'a':-0}`).
   - Wrapping each float-bearing branch projection in `materialize(...)` preserves `-0` and `0` identically across all of those types on both servers, including under JIT (`min_count_to_compile_expression=0`).
2. **Parenthesized `UNION ALL` branches compose with every ClickHouse stage form:**
   - `((SELECT ...) UNION ALL (SELECT ...))` works on both `26.8.51.4` and `26.11.6.4` when branches contain `ORDER BY ... LIMIT`, `DISTINCT`, `WITH` CTEs (such as `resample()` fills), nested `UNION ALL`, empty inputs, and downstream `WHERE`/`ORDER BY`/`LIMIT` stages.

**Decision.**

1. **`UNION ALL` in the first input's column order.** Each input is lowered as its own stage, aligned by column name to the first input's output column order (after pass 2 column pruning), aliased to internal `_chdf_u0, _chdf_u1, ...`, and wrapped in parentheses joined by ` UNION ALL `. Downstream verbs (`filter`, `project`, `sortBy`, `limit`, `groupBy`) join the outer stage directly.
2. **Preserve `-0` and `0` (#181).** Any output column of a `UNION ALL` branch whose runtime type is a float or contains a float (`Float32`, `Float64`, `Array`/`Map` containing one, or opaque type mentioning `Float32`/`Float64`) is wrapped in `materialize(...)`. When a branch has sealed hostile names, extra forced columns not in the union's live output, or a keyless aggregate with a float column, that branch closes into a subquery first before aligning and materializing.
3. **Chain identity, pass 2, source maps, and `info()`.** As specified in §8.1, a `union`'s primary chain is `inputs[0]`, and `inputs[1..n-1]` are independent chains with paths `[..., "inputs", k]`. Pass 2 rewrites and prunes all inputs uniformly to the union's live columns. `info()` traces column origins through `union`, keeping an origin (and its declared/observed domain) only when every input shares the exact same `(database, table, column)` origin (§8.1).

**Consequences.**

- Closes #234 (J3) and #181.
- Removes `"union()"` from `NOT_LOWERED` in `test/roles.test.ts` and `"Frame.union"` from `NOT_COMPILED` in `test/reference.test.ts`.
- Reference interpreter, property generator, source map verifier, and dogfood queries cover `union()`.
