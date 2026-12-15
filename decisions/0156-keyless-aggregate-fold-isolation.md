# 0156: Two-stage isolation for compound-only keyless `agg()` measures

- **Date:** 2026-12-15
- **Status:** Adopted
- **Issues:** Closes `#159`
- **Evidence:** `src/sql.ts`, `spec/spec.md` §17, `test/sql.test.ts`, `test/engine.test.ts`, `test/generate.ts`, `test/reference.test.ts`, `ClickHouse/ClickHouse#129880`, ClickHouse `chdb` (`26.11.1.1`), `26.8.51.4`, and `26.11.6.4`

## Context

Under ClickHouse's `optimize_redundant_comparisons` pass on builds prior to `26.11.1.1609` (including embedded `chdb 3.6.0` / `26.11.1.1` and `26.8.51.4`, fixed upstream in `ClickHouse/ClickHouse#129880`), an unsatisfiable comparison directly over aggregate functions in an ungrouped (`GROUP BY ()` / keyless) `SELECT`—such as `SELECT toBool((ifNull(sum(qty), 0) > 7) AND (ifNull(sum(qty), 0) < 0)) FROM t` or `(sum(qty) = 7) AND (sum(qty) = 0)`—is constant-folded to `false`. Once folding removes every aggregate function from the `SELECT` list, ClickHouse no longer treats the query as an aggregation: it returns `N` rows on an `N`-row table and `0` rows on an empty table instead of the `1` row required by S4/S14.

Decision 0039 (point 6) already isolated post-aggregation projections over keyless `agg()` (`agg().select(...)`, `agg().drop(...)`, `agg().assign(...).select(...)`) into a two-stage query whenever no bare reduction measure remained in the outer `SELECT`, leaving directly written compound measures on `agg(...)` itself vulnerable.

## Decision

Extend the same invariant directly to `case "aggregate"` in `src/sql.ts` without modifying AST identities or public contracts:

1. **Trigger condition:** When compiling a non-bucketed keyless `agg()` (`!node.bucket && node.keys.length === 0`) whose kept output measures are non-empty and include **no** bare `agg` or `aggCall` measure (`!keptMeasures.some(([, expr]) => expr.kind === "agg" || expr.kind === "aggCall")`), traverse `keptMeasures` recursively—stopping at `agg`, `aggCall`, and `subquery`, and visiting `isFillNull` (`otherwise` then `branches[0][1]`) cleanly—to collect and deduplicate every top-level `agg`/`aggCall` subexpression by `canonicalText`.
2. **Inner aggregate isolation:** Evaluate the deduplicated `agg`/`aggCall` leaves in an inner keyless `agg()` stage (`s.group = { at, keys: [] }`) via `#naming`, close that stage via `this.#close(innerAgg, at)`, and evaluate the compound outer expressions in the outer stage over the resulting inner input columns (`#extracted`). Queries that include at least one bare measure (such as `agg((r) => ({ n: count(), b: ... }))`) keep their existing single-stage SQL unchanged.
3. **Invariant preservation:**
   - **AST & source maps (§10):** Tracking extracted nodes in `Printer.#extracted` (mapped to outer stage input columns) and `Printer.#aggPlanAt` avoids cloning/mutating AST nodes (preserving `nodeType` and `dictGet` identity maps) while attributing inner column references in the outer expression to their expression paths wrapping the `aggregate` plan node.
   - **Optional parameter flags (S26):** Because inner reductions are already closed behind `innerAgg`, `#flags` treats `#extracted` nodes as `false` in the outer stage so optional parameters inside `.where(...)` are never lifted into outer `(NOT ...)` guards, while optional parameters elsewhere in the outer expression still behave normally.
   - **`let1`/`isBetween`/`#size`/`subquery` (L13):** `#isSimple` treats `#extracted` leaves as simple column references, `#size` treats them as size `1`, `#windowed` skips recursing into them, and `case "subquery"` saves, clears, and restores `#extracted` and `#aggPlanAt` so nested subqueries stay isolated.

## Consequences

- `trades.agg((r) => ({ b: r.qty.sum().gt(7).and(r.qty.sum().lt(0)) }))` and sibling compound-only keyless `agg()` shapes reliably return `1` row on both populated and empty tables across `chdb`, ClickHouse `26.8.51.4`, and `26.11.6.4` under default and JIT profiles.
- Common `agg()` shapes with at least one bare reduction (`count()`, `sum()`, `mean()`, etc.) emit identical single-stage SQL with zero overhead.
- `test/sql.test.ts`'s L13 `let1` aggregate-purity check exercises `groupBy().agg()` and multi-measure `agg()` (where aggregates enter `let1` directly), while standalone compound keyless `agg()` evaluates its reduction once in the inner stage without `arrayMap`.
