# 0080: SYN1 — Ibis+ chain ergonomics (record filter, direct records, mapped-key joins, sort helpers, computed groupBy)

2026-11-30 · accepted · issues #195, #265

**Context.** Everyday analytical chains in chdf carried avoidable ceremony compared to Ibis and pandas while preserving the same underlying core plan nodes:
- Filtering by equality or membership required callback boilerplate (`filter((r) => [r.state.is.open, r.status.isIn(["ready", "doing"])])`).
- Simple aggregations, assignments and inline rename/projections required `() => ({ ... })` wrappers even when no row callback was needed (`agg(() => ({ n: count() }))`, `select((r) => ({ pull: r.number, title: r.title }))`).
- Joining tables whose key columns have different names (such as `pulls.closes` and `issues.number`, #195) forced manual projections/renames on both sides, and common join kinds required `{ how: "left" | "semi" | "anti" }`.
- Descending sorts required verbose `{ by: "closed_at", dir: "desc" }` literals in `sortBy` and `orderBy`.
- Grouping by a computed expression (such as `fn.toMonday(r.created_at)` or `r.ts.dt.floor("1mo")`) required a preceding `.assign(...)` step even though the core `aggregate` IR node already stores `keys` as `[name, ExprNode]` pairs.

**Decision.** Add pure ergonomic sugar in `spec/spec.md` and `spec/contracts.ts`, all expanding to existing core plan nodes (§3.1 rule 7) with zero new IR node kinds and zero change to `irVersion`:

1. **Record-shorthand `filter` (`FilterRecord<S>`).** `filter({ col: value, col2: [a, b] })` accepts scalar literals, untyped placeholders (`param` / `param.optional`), and literal arrays with static column and closed/hint domain completion, expanding to `col.eq(value)` / `col.isIn(values)` ANDed. Entries whose value is `undefined` are omitted. Plain `Expr` and `Placeholder` values remain statically rejected from matching `FilterRecord<S>` via `readonly [kindTag]?: never` and `readonly [placeholderTag]?: never`.
2. **Direct record overloads on `agg`, `assign`, `select`, and `groupBy`.** `Frame.agg`, `Grouped.agg`, `Resampled.agg`, `Frame.assign`, and `Frame.groupBy` accept direct records without a callback wrapper. `Frame.select` additionally accepts `SelectRecord<S>` (`{ alias: "col" | RowValue }`) for inline rename/project, expanding to the same `project` (`mode: "select"`) node.
3. **Mapped-key joins (`JoinOn<L, R>`) and convenience verbs (`leftJoin`, `semiJoin`, `antiJoin`).** `join` accepts `on: { leftKey: "rightKey" }` alongside same-named key strings/arrays. Left key names are kept; right keys are dropped as merged keys; any colliding non-key right column receives `suffix` per S9. Expansion emits a `rename` node on the right input only where a right column name changes (identity maps emit no `rename`), and remaps right-side references inside `where(left, right)` accordingly. `leftJoin`, `semiJoin`, and `antiJoin` expand directly to `join` with `how` fixed (`"left"`, `"semi"`, `"anti"`), with `LeftJoinOptions` and `FilterJoinOptions` omitting inapplicable options (`how`, and `suffix`/`knownAt` on semi/anti).
4. **Ergonomic sort specs (`SortOps`, `asc`, `desc`, `SortKeySpec`, `sortBy` callbacks).** Row expressions offer `.asc(options?)` and `.desc(options?)` (`SortOps`), and the core entry point exports `asc(by, options?)` and `desc(by, options?)`, each returning a frozen `SortKeySpec`. `OrderSpec` accepts a single `SortKeySpec` as well as lists, and `Frame.sortBy` accepts callbacks `(r) => SortItem | SortItem[]`.
5. **Computed `groupBy` keys.** `Frame.groupBy` accepts `(r) => ExprRecord` or a direct `ExprRecord`, writing the resulting `[name, ExprNode]` pairs directly into the existing core `aggregate` plan node. `Grouped<S, K>` generalizes `K` to accept either `keyof S` or a computed key `Schema`.

**Evidence.**

- `spec/contracts.test-d.ts` checks positive and negative static typing under both TypeScript 5.0 (`contracts (floor)`) and current TypeScript (`contracts (current)`).
- `test/syn1.test.ts` proves plan/hash equivalence (§3.1 rule 7), role/evidence preservation, edge cases (colliding non-key right columns, swapped keys, `where` remapping, `__proto__` safety), and live ClickHouse execution.
- Dogfood questions in `dogfood/queries.ts` adopt SYN1 forms with unchanged SQL/answers on refactored questions and new coverage for mapped-key `antiJoin` and computed `groupBy`.
- `npm run gates` passes 10/10.

**Consequences.**

- Common chains become substantially shorter and read like Ibis while preserving static schema/domain completion, L2 namespace purity, L10 purity, and canonical plan equivalence.
- Because every SYN1 form expands to existing core plan nodes, `loadPlan`, `toSource`/`parseSource`, the SQL compiler, and the reference interpreter need no new IR node kinds.
- `core` bundle size increases modestly for the builder sugar helpers while staying well below the `100.0 kB` gzip ceiling (decision 0074).
