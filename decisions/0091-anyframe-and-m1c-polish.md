# 0091 — `AnyFrame` / `AnyTable`, enriched `chdf/guide`, and M1C differential polish (#54, #83, #109)

Date: 2026-12-01
Issues: #54, #83, #109

## Decisions

### 1. Schema-erased `AnyFrame` and `AnyTable` (#54)

`Frame<S>` and `Table<S>` are invariant in `S` because `col(name: K)` and verb inputs are contravariant in `keyof S`. Previously `AnyFrame` declared only `toIR()`, forcing heterogeneous collections such as `dogfood/queries.ts`, dashboards, test suites and `chdf check` to invent their own structural interfaces (`Compilable`).

- Add `AnyTable` in `spec/contracts.ts` as the schema-erased supertype of `Table<S>`, carrying every schema-independent member: `numRows`, `columns`, `meta`, `rows(): IterableIterator<Readonly<Record<string, unknown>>>`, `toArrow()`, and `detach()`.
- Expand `AnyFrame` in `spec/contracts.ts` with every schema-independent inspection, execution-option, metadata, and terminal method on `Frame<S>`: `untyped()`, `cached()`, `bind()`, `sql()`, `toIR()`, `advise()`, `checkCausal()`, `roles()`, `ledger()`, `info()`, `schema()`, `estimate()`, `explain()`, `collect()`, `head()`, `show()`, `stream()`, and `toArrow()` (returning `AnyTable` from the table terminals).
- Delete `Compilable` from `dogfood/queries.ts` and type `Question.frame` as `() => AnyFrame`.
- Both `AnyFrame` and `AnyTable` are pure supertypes of `Frame<S>` and `Table<S>` (zero runtime cost).

### 2. Enriched `chdf/guide` generated from data (#83)

`guide()` previously listed names and semantic rules without call signatures, without an example chain, without package version or built-surface status, and carried two LaTeX fragments plus multi-code shared `when` strings from §13.

- Split multi-code rows in `spec/spec.md` §13 so every error and advisory code has its own dedicated "Raised when" sentence, and replace the two raw LaTeX expressions in §8.1 (`$\text{knownAt} \le \text{asOf}$`) and §13 (`$2^{53}$`) with plain text (`` `knownAt <= asOf` `` and `2^53`). Update `spec/data/errors.json` and `spec/data/verbs.json` accordingly.
- Generate `spec/data/signatures.json` from `tools/data.ts` (and verify it in `tools/xref.ts`) holding:
  - the package version from `package.json`;
  - the unbuilt surface from `dogfood/golden/surface.txt` (members that refuse with `E-CAPABILITY`);
  - compact call signatures for every `Frame` / `Grouped` / `Resampled` verb, expression/reduction operator, and top-level constructor extracted from `spec/contracts.ts`;
  - one canonical example chain exercising `tableRef`, `t.*`, `(r) => ...`, `param`, `groupBy().agg()`, `sortBy`, `limit`, `bind`, `sql()`, and `collect()`.
- Render those sections in `src/guide.ts` (still zero hardcoded DSL prose in `src/guide.ts`: everything comes from `spec/data/`), and verify in `test/guide.test.ts` by extracting and executing the guide's own example chain.

### 3. Wide-integer `quantile` / `median` and outer `ORDER BY` after `sortBy().limit().filter()` (#109)

- **Wide-integer `quantile` / `median` (S11):** ClickHouse refuses `quantileExactInclusive` on `Int128`, `UInt128`, `Int256` and `UInt256` (error 43). Lower non-distinct and approximate quantiles of 128/256-bit integers through `toFloat64`, matching S11 ("returns Float64"). For exact `.distinct()` quantiles of 128/256-bit integers, collect distinct values in full integer width first via `groupUniqArray`, convert each distinct value to `Float64`, sort, and apply R-7 linear interpolation with the parameterised `p` slot so values above `2^53` are not merged before deduplication (S5, S11). Remove `quantile-wide-int` from `KNOWN` in `test/differential.ts`.
- **`pow-out-of-range`:** Remains pinned in `KNOWN` with `until: [26, 11, 1, 2942]` as an upstream ClickHouse bug fixed in `26.11.1.2942`, verified both ways across the matrix until both baseline and embedded engines pass `26.11.1.2942`.
- **Outer `ORDER BY` on order-preserving stage closure (§5.2, §10):** When an order-preserving verb (`filter`, `project`, `drop`, `rename`, `limit`, or an alias-hygiene split) closes a stage that holds an `ORDER BY` (such as `sortBy(a).limit(3).filter(p)`), carry the sort keys out as hidden columns and repeat `ORDER BY` on the outer stage using the same mechanism windows already use (`#closeKeepingOrder`). SQL now guarantees §5.2's order preservation across stage boundaries and parallel execution, and allows windows after `sortBy().limit().filter()`.
