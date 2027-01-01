# 0250: Ingest quarantine, static `cols.*` selectors, Malloy-style `nest()`, fanout-safe multi-fact CTEs, and `Connection.withPlugin()`

2027-01-01 · accepted · issue #753

**Context.** Five high-leverage developer-ergonomics and correctness capabilities were queued together as Wave F8a (#753): Pydantic-style batch ingest validation and quarantine in `conn.insert()`, static composable `cols.*` column selectors, Malloy-style single-`SELECT` `nest()` roll-ups, Databricks-style `cardinality` annotations with fanout-safe `1:m` / multi-fact pre-aggregated lowering in semantic models, and Kysely-style `Connection.withPlugin()` hooks (shipping `camelCasePlugin()` and `tenantRlsPlugin()`). All five needed to land without adding any new IR node kinds, without modifying the frozen `spec/source.ebnf` or `spec/expr.ebnf` grammars, without adding runtime dependencies, and while preserving L2 immutability, L8 parameterization/quoting, L10 sync purity, and L11 safe `loadPlan()` / canonical source round-trips.

Because baseline `core.gzip` on `main` (`a01dcaf`) was already `507,954 B` against the `512,000 B` ceiling (decision 0145), this ADR is explicitly authorized to raise `core.gzip.max` conservatively to **`544,000 B`** (`+32 kB`) while keeping `core.typical.gzip`, `guide.gzip`, `sealed.gzip`, domain packs, and TypeScript type-check instantiations lean.

**Decision.**

1. **Evolved `conn.insert()` (Pydantic-style ingest safety, `src/insert.ts`, `src/connect.ts`, `src/errors.ts`, `spec/contracts.ts`):**
   - Extend `InsertOptions` with `validate?: "strict" | "lax"`, `aliases?: Readonly<Record<string, string>>`, `onInvalidRow?: "throw" | "skip" | "quarantine"`, `deadLetter?: DeadLetterSink` (`{ table?; handler? }`), `checks?: readonly InsertCheckRule[]`, and `enforceChecks?: boolean`; extend `InsertResult` with `rowsSkipped`, `rowsQuarantined`, `quarantined`, and `errors`.
   - `validate: "strict"` (default) rejects mismatched types, lossy coercions, and lossy `InstantValue` precision truncation (`raw.ticks % factor !== 0n`, while still permitting lossless trailing-zero scaling). `validate: "lax"` enables documented safe coercions while still rejecting out-of-range values and invalid enums.
   - Collect **all** failing cells per row and batch into `ChdfError.issues` (and `InsertResult.errors`), preserving the first issue's error code for backwards compatibility with existing single-cell tests.
   - Evaluate `CHECK` rules (from `defineTable()` constraints duck-typed without importing `src/ddl.ts`, catalog constraints, or explicit `checks`) via a pure-JS recursive-descent evaluator (`evaluateCheckExpression`, zero `eval` / `new Function`). Non-boolean operands stay untyped in `parseAnd`/`parseOr` when no boolean operator is present (so `notEmpty(sku)`, `length(note)`, etc. receive raw cell values), and expressions referencing a column absent from `checkScope` (such as a cell that already failed validation) return `undefined` instead of emitting cascading false-positive `CHECK` failures.
   - Route quarantined rows through `deadLetter.handler` and/or `deadLetter.table` using L8-quoted `JSONEachRow` writes directly on the writer handle (no recursion into `conn.insert()`).

2. **Static composable `cols.*` column selectors (`src/cols.ts`, `src/frame.ts`, `src/local.ts`, `src/index.ts`, `spec/contracts.ts`):**
   - Export frozen, non-thenable `cols` namespace (`all`, `numeric`, `string`, `temporal`, `measures`, `dimensions`, `byType`, `matching`, `exclude`, `prefix`, `suffix`) with composable `.exclude(...)`, `.and(...)` / `.intersect(...)`, and `.or(...)` / `.union(...)` combinators.
   - Add `ColSelector` overloads on `Frame` and `LocalFrame` for `select()`, `drop()`, `assignEach()`, and `groupBy()` while preserving existing exact `MergeSelectItems` / `MergeGroupItems` overloads.
   - Desugar purely at verb call time to matched column names and existing core IR nodes (`project`, `groupBy`, etc.) — **zero new IR node kinds**.

3. **Malloy-style `nest()` (`src/frame.ts`, `src/local.ts`, `src/classify.ts`, `src/load.ts`, `src/bind.ts`, `src/sql.ts`, `spec/contracts.ts`):**
   - Add `Frame.nest(name, spec)` and `LocalFrame.nest(name, spec)` (plus `UnopenedTable.prototype` trap and inline literal `nest: 2` in `strict(Fr.prototype, ...)` / `strict(LocalFrameImpl.prototype, ...)` to avoid circular ESM TDZ).
   - Desugar completely to existing IR nodes (`groupBy`, `agg`, `call("tuple", ...)`, `cast(..., Tuple(...))`, and `groupArray` / `groupUniqArray` with optional `.where(...)`) — **zero new IR node kinds** and zero changes to `spec/source.ebnf` or `spec/expr.ebnf`.
   - Allow `fn === "tuple"` in `src/classify.ts` (`checkFunction`), `src/load.ts` (`held` safe-mode round-trip), `src/bind.ts` (`cast` to matching non-null `Tuple`), `src/sql.ts` (positional `Tuple(...)` `RType` inference), and `src/local.ts` (`validateNode`, `evalRowExpr`, and recursive `nullable`/`tuple` conversion in `fromInternal` so nested `Int32`/`Decimal`/`Date`/`Instant` values match ClickHouse `ArrowStream` cell-for-cell).
   - Compiles to a **single `SELECT`** containing `groupArray[If](accurateCast(tuple(...), 'Tuple(...)'))` / `groupUniqArray[If](...)` and round-trips cleanly through `canonicalize()` / `loadPlan(..., { mode: "safe" })` and `toSource()` / `parseSource(..., { mode: "safe" })`.

4. **Databricks-style `cardinality` & fanout-safe `1:m` / multi-fact lowering (`src/model.ts`, `src/catalog.ts`, `spec/contracts.ts`):**
   - Add optional `cardinality?: "1:1" | "m:1" | "1:m" | "m:n"` to `TableRelation`, `EquiRelationDef`, `ModelDescription.tables[].relations[]`, and the `RELATION` schema validator in `src/catalog.ts`, while keeping `expect` restricted to `"1:1" | "m:1"` (preserving eager `E-ROLE` refusal of `expect: "m:m"`).
   - Guard row-level joins (`expandRelations`) against `1:m` / `m:n` fanout with `E-ROLE`.
   - In `summarizeImpl`, detect references to `1:m` / `m:n` relations (via declared dotted measures such as `"lines.total_qty"` or inline `AggRecord` expressions) and lower via `tryLowerFanoutSafeSummarize` into existing core IR nodes (`groupBy` + `agg` + `join` / `crossJoin`):
     - **Path 1 (conformed dimensions present on every referenced fact table):** pre-aggregate base and each fact table independently by `byKeys`, then join `1:1` (supports non-additive aggregates such as `nunique()`).
     - **Path 2 (child fact lacks parent group key):** pre-aggregate each child table by its join right-keys first, then join `m:1` onto the filtered parent frame and decompose `sum`, `count`, `min`, `max`, and `mean` across the outer group keys — refusing non-decomposable aggregates (e.g., `nunique()`, `distinct`, filtered aggs) and cross-table mixed expressions loudly with `E-ROLE`.

5. **Kysely-style `Connection.withPlugin()` (`src/plugins.ts`, `src/connect.ts`, `src/index.ts`, `spec/contracts.ts`):**
   - Add `conn.withPlugin(plugin)` returning a new immutable scoped `Connection` sharing the underlying transport with isolated query caches (preventing cross-tenant cache bleed), leaving the base connection untouched (L2).
   - Execute `transformFrame`, `transformQuery`, `afterQuery`, and `transformResult` in registration order; execute `transformInsert` **outer-to-inner (reverse / onion order)** so outer key-mapping adapters (like `camelCasePlugin()`) translate app keys to DB column names before inner invariants (like `tenantRlsPlugin()`) validate tenant isolation.
   - Ship built-in `camelCasePlugin()` (zero-copy `TableImpl` rename wrapper on results, key/alias translation on inserts with `E-DUPCOL` collision refusal instead of silent overwrite) and `tenantRlsPlugin({ column, value, exemptTables?, allowRawQuery? })` (injects L8-parameterized leaf `scan` predicate using reserved `_chdf_rls_<column>`, recurses into joins/unions/subqueries, rejects missing columns unless exempted, rejects `rawQuery` unless `allowRawQuery: true`, rejects reserved-param overrides with `E-PARAM`, and validates/auto-injects tenant column on inserts).

**Budgets.** Baseline (`main` @ `a01dcaf`) vs. Wave F8a measured with `npm run budgets`:

| Budget | Baseline (`a01dcaf`) | Wave F8a | Delta | Limit / Status |
| :-- | --: | --: | --: | :-- |
| `core.gzip` | 507 954 B | 520 600 B | +12 646 B | pinned 520 600 ±10% (+0.0%; ceiling raised to 544 000 B) |
| `core.typical.gzip` | 330 979 B | 337 702 B | +6 723 B | pinned 337 702 ±10% (+0.0%) |
| `core.gzip.max` | 512 000 B (ceiling) | 520 600 B | +12 646 B | ceiling raised `512 000` → **`544 000` B** (`23 400 B` headroom) |
| `guide.gzip` | 57 393 B | 57 861 B | +468 B | ceiling 64 000 B (well under 63 000 B) |
| `arrow.gzip` | 44 059 B | 44 083 B | +24 B | pinned 44 083 ±10% (+0.0%) |
| `sealed.gzip` | 59 805 B | 59 829 B | +24 B | pinned 59 829 ±10% (+0.0%) |
| `packs.qf.gzip` | 76 458 B | 76 492 B | +34 B | pinned 76 492 ±10% (+0.0%) |
| `packs.qf.single.gzip` | 38 504 B | 38 532 B | +28 B | ceiling 40 000 B |
| `packs.macro.gzip` | 50 844 B | 50 868 B | +24 B | pinned 50 868 ±10% (+0.0%) |
| `packs.futures.gzip` | 46 250 B | 46 279 B | +29 B | pinned 46 279 ±10% (+0.0%) |
| `packs.otel.gzip` | 47 042 B | 47 072 B | +30 B | pinned 47 072 ±10% (+0.0%) |
| `packs.analytics.gzip` | 50 480 B | 50 508 B | +28 B | pinned 50 508 ±10% (+0.0%) |
| `packs.genai.gzip` | 48 735 B | 48 764 B | +29 B | pinned 48 764 ±10% (+0.0%) |
| `packs.ops.gzip` | 49 983 B | 50 008 B | +25 B | pinned 50 008 ±10% (+0.0%) |
| `types.current.instantiations` | 687 409 | 688 765 | +1 356 | pinned 688 765 ±5% (+0.0%) |
| `types.floor.instantiations` | 987 134 | 988 211 | +1 077 | measured, not gated |

**Evidence.** Verified live with `test/wave-f8a.test.ts` across all 4 ClickHouse server/profile cells (`NO_PROXY=127.0.0.1`):
- Baseline `ch268` (`26.8.51.4`, `http://127.0.0.1:28123`), default settings: **10 / 10 passed**.
- Baseline `ch268` (`26.8.51.4`, `http://127.0.0.1:28123`), `min_count_to_compile_expression=0`: **10 / 10 passed**.
- Latest `chnew` (`26.12.3.7`, `http://127.0.0.1:28141`), default settings: **10 / 10 passed**.
- Latest `chnew` (`26.12.3.7`, `http://127.0.0.1:28141`), `min_count_to_compile_expression=0`: **10 / 10 passed**.

Specifically verified live on both servers: quarantined inserts writing L8-quoted `JSONEachRow` rows to `dlq_orders` plus `deadLetter.handler` callbacks; `camelCasePlugin()` + `tenantRlsPlugin()` auto-injecting `tenant_id` on insert, rejecting cross-tenant `tenantId: "beta"` with `E-ROLE` (onion order), and isolating reads with `{_chdf_rls_tenant_id:String}`; single-`SELECT` `nest()` matching `toLocal()` cell-for-cell (including `Nullable(String)` and `Int32` inside `Array(Tuple(...))`); and both Path 1 (conformed-dim multi-fact with non-additive `nunique()`) and Path 2 (key-aligned `1:m` + multi-fact `sum()`) matching exact ground truth without fanout double-counting.

**Consequences.** Zero new IR node kinds, zero frozen grammar changes, zero new runtime dependencies, `guide.gzip` remains well under `63,000 B`, and `core.gzip` sits at `520,600 B` under the new `544,000 B` ceiling (`23,400 B` headroom). Reopen if ClickHouse alters `accurateCast(tuple(...), 'Tuple(...)')` semantics or `groupArrayIf` null handling under future server releases.
