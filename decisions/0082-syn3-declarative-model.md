# 0082: SYN3 — Declarative semantic model (`chdf/model`), `summarize()`, `rollup()`, and validated JSON requests

2026-11-30 · accepted · issues #267, #168 (SYN3)

**Context.**

- Issue #168 designed declarative analytics over chdf's existing chain kernel: named measures, derived dimensions, declared m:1 relations, `summarize()`, role-driven `rollup()`, and validated JSON analytical requests.
- The owner confirmed the post-M1C ordering in decision 0079: ship SYN3 immediately after SYN1 and SYN2, before A18 and PERF1, so UI controls, AI agents, dogfood questions, and M4 sealing can target one validated declarative model.
- Core bundle size is 94.4 kB gzip against the 100.0 kB ceiling, with A18, PERF1, and M3 still to land in core. Following #168's recommendation ("The core stays small (I6): it ships as a pack plus one addition to the model"), the semantic model runtime ships as a dedicated subpath entry point `chdf/model` while `CatalogSnapshot` and `chdf pull` carry the model definitions as validated data.

**Decision.**

1. *Named measures, derived dimensions, and m:1 relations in the catalog snapshot and `.d.ts`.*
   - `TableInfo` in `CatalogSnapshot` gains optional `measures?: readonly NamedMeasure[]`, `dimensions?: readonly NamedDimension[]`, and `relations?: readonly TableRelation[]`.
   - `NamedMeasure` and `NamedDimension` store their expressions as validated core IR expression nodes (`TABLES[1]` in `src/load.ts`), rejecting raw SQL fragments (`raw`), duplicate names, and oversized trees at snapshot load time (L8, L11, L13).
   - `TableRelation` stores `{ name, to: { database?, table }, on: [[leftKey, rightKey], ...], expect: "1:1" | "m:1", how?: "left" | "inner" }`. Fan-out cardinalities (`"m:m"`, `"1:m"`) are rejected at load time, and all referenced tables and columns must exist in the snapshot.
   - `src/pull.ts` (`snapshotOf`, `typesOf`) accepts optional `semantics?: readonly TableSemanticsOverlay[]`, writes those declarations into `catalog.json`, and emits `export type <Name>Semantics = { ... }` into `catalog.d.ts` when any table carries semantic declarations (leaving snapshots without semantics byte-for-byte unchanged).
2. *Dedicated `chdf/model` entry point (`src/model.ts`).*
   - Exported from `package.json` as `"./model": "./src/model.ts"`, measured and pinned in `BUDGETS.md` as `model.gzip`, with zero runtime dependencies and L10 purity. `chdf` imports nothing from `chdf/model`.
   - Exports `createModel`, `summarize`, `rollup`, `fromRequest`, `validateRequest`, and `semanticOverlay`.
   - `createModel(cat, overlay?)` reads snapshot-stored semantics (via internal `catalogSemantics(cat)`) and merges optional inline TypeScript declarations (`measures`, `dimensions`, `relations`, `unique`). Each table on `model.db.<db>.<table>` exposes `.frame`, `.summarize(spec)`, `.rollup(spec?)`, `.measures`, `.dimensions`, and `.relations`.
3. *`summarize()` expands to core plan nodes (§3.1 rule 7).*
   - Supports `by` (table columns, derived dimensions, dotted relation paths such as `"customer.region"` or multi-hop `"lease.property.market"`, or inline computed records), `measures` (declared measure names, inline `AggRecord`, or a mix), `where` (predicates, `where\`...\``, `FilterRecord` including dotted relation keys, or arrays), `last`, `every`, `on`, `tz`, `orderBy` (defaulting to ascending by bucket and group keys so order is total and stated), `limit`, and `offset`.
   - Every relation hop expands to a mapped-key join with `expect: "m:1" | "1:1"` and checks `joined.advise()` for `A-FANOUT`: where the target table has no uniqueness evidence on its right join keys (§8.4), `summarize()` refuses with `E-LAW` instead of advising, because a fan-out multiplies every measure.
   - Returns a standard `Frame`, so any core verb or terminal continues naturally.
4. *Role-driven `rollup()` prevents silent re-aggregation bugs (§8.1, I2).*
   - Reads `frame.roles().current.measures`:
     - `additive` reduces via `.sum()`;
     - `ratio` reduces via `r[numerator].sum().div(r[denominator].sum())` (multiplied by `scale` if present), or `r[col].wavg(r[denominator])` when only the denominator is present, and refuses with `E-ROLE` if neither is available — never averaging a ratio;
     - `snapshot` reduces via `.last()` only when every column of `entityKey` is present in `by`, refusing with `E-ROLE` across entities and `E-ORDER` without an event-time clock.
   - Explicitly requesting a column with no measure role, or calling `rollup()` on a frame with no measure roles, refuses with `E-ROLE`.
5. *Validated JSON request-as-data (`validateRequest`, `fromRequest`) for UI controls, AI agents, and M4 sealing (L8, L11).*
   - Validates untrusted plain JSON `AnalyticalRequest` objects (`from`, `by`, `measures`, `rollup`, `where`, `last`, `every`, `on`, `tz`, `orderBy`, `limit`, `offset`) against own properties only, rejecting `__proto__`, unknown keys, unknown operators, and unknown model names.
   - Closed `WhereOp` set (`eq`, `ne`, `lt`, `lte`, `gt`, `gte`, `in`, `isNull`, `notNull`, `contains`, `startsWith`, `endsWith`, `between`); all values pass through chdf's typed parameter builders and closed domain checks (L8, S25).
   - Optional `RequestPolicy` (`allowTables`, `allowMeasures`, `allowDimensions`, `allowRelations`, `maxLimit`) enforces least-authority sealing (`E-IR` for disallowed names, `E-BUDGET` for limits past `maxLimit`, auto-capping omitted limits at `maxLimit`).

**Consequences.**

- `core.gzip` grows by less than 0.5 kB (only optional snapshot schema validation in `src/catalog.ts`), keeping core comfortably under its 100.0 kB ceiling.
- Zero new IR node kinds; every `summarize()`, `rollup()`, and `fromRequest()` output is a standard `Frame` whose `planHash()`, `toSource()`, and SQL match hand-written chains identically.
- `dogfood/tables.ts`, `dogfood/catalog.json`, `dogfood/catalog.d.ts`, `dogfood/model.ts`, and `dogfood/queries.ts` adopt the semantic model directly.
