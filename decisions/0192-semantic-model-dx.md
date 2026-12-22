# Decision 0192: Semantic Model Authoring & Request Ergonomics (Inline `Sem` Inference, Static `SummarizedSchema` & Curried `summarize`/`rollup`, Typed Derived Measures & Inline Dimensions, `SemanticTable.select()`, `model.toJsonSchema()`, `safeValidateRequest()`, and `where` Equality-Map Shorthand)

- **Date:** 2026-12-22
- **Status:** Accepted
- **Related:** Issue #578, Decisions 0082, 0097, 0098, 0131, 0137, 0176, 0182
- **Authority:** `spec/spec.md` (§3.2, §4.3, §4.6), `spec/contracts.ts`, `LAWS.md` (L1, L2, L8, L10, L11)

## Context

An everyday-ergonomics audit (Issue #578) identified seven recurring points of friction when authoring declarative semantic models and executing governed analytical requests:

1. **Unchecked inline `createModel(source, overlay)`:** When calling `createModel(source, overlay)` without explicitly passing a generated `Sem` type parameter, `SemanticModel<C>` defaulted `Sem` to `SemanticCatalogTypes` (`measures: string`, `dimensions: string`, `relations: Record<string, string>`). Typos such as `measures: ["revnue_typo"]` or `by: "rel_typo.col"` compiled without error.
2. **Widened `SummarizedSchema` and curried `summarize()`/`rollup()`:** `SummarizedSchema` typed every named measure and derived dimension as `ColType<TAny, boolean>`, forcing non-null assertions (`r.checked!`) and `.untyped().union(...)` workarounds downstream (including in `dogfood/queries.ts`'s `laws` query). Curried `summarize(spec)` and `rollup(spec)` discarded the input schema and returned `Frame<Schema>`.
3. **Untyped derived measures, rigid inline dimensions, and unconstrained `unique`:**
   - Derived measure callbacks `expr: (m) => ...` typed `m` as `Record<string, Expr<TAny, boolean>>`, missing sibling measure autocomplete and typo detection.
   - Inline `dimensions` required a table-wide callback `(r) => ({ ... })`, disallowing concise per-dimension records, `{ expr, description }` metadata objects, or bare column / dotted-relation strings.
   - `TableSemanticDef.unique` accepted arbitrary `string` names rather than constraining to `keyof S & string`, allowing typos in uniqueness declarations to silently slip past `tsc`.
4. **No typed drill-through on `SemanticTable`:** Requesting detail rows with relation expansion worked via untyped JSON `AnalyticalRequest.select`, but `SemanticTable` lacked a typed `.select(...)` method matching `Frame.select(...)` with declared relation paths and derived dimensions.
5. **No direct `model.toJsonSchema(options?)`:** Generating a JSON Schema for a semantic model's governed `AnalyticalRequest` contract required importing `toJsonSchema` from `@chdf/chdf/io` separately even though model schema generation is pure and zero-dependency.
6. **Fail-fast-only `validateRequest()`:** `validateRequest()` threw on the first `ChdfError`, forcing UI form builders and LLM tool loops to submit multiple round trips to discover every invalid field, disallowed dimension, or policy breach in a request.
7. **Verbose `AnalyticalRequest.where` for simple equality filters:** Filtering by simple equality or membership in JSON requests always required `[{ col: "region", op: "eq", value: "US" }, { col: "status", op: "in", value: ["open", "pending"] }]` rather than supporting the concise equality-map shorthand `{ region: "US", status: ["open", "pending"] }` familiar from `Frame.filter()`.

## Decision

1. **Infer `Sem` directly from inline `createModel(source, overlay)` & support model extension `createModel(baseModel, overlay)`:**
   - Add `InferOverlaySemantics<C, O>` and `MergeSemantics<Base, Added>` in `spec/contracts.ts` so `createModel(source, overlay)` infers declared `measures`, `measureTypes`, `dimensions`, `dimensionTypes`, and `relations` directly from an inline `const O` overlay for both `Catalog<C>` and frame-map `M` sources, catching measure/dimension/relation typos at compile time with zero explicit generic arguments.
   - Keep explicit `createModel<C, Sem>(source, overlay?)` and `createModel(source)` 100% backward-compatible (defaulting `O` to `ModelOverlay<NoInfer<C>, Sem>` and preserving `Sem` when no overlay is given).
   - Add a `createModel(baseModel, overlay)` overload that clones and layers an inline overlay onto an existing `SemanticModel<C, BaseSem>` (merging inferred semantics with `BaseSem`), enabling zero-type-parameter layered models where derived measures receive full static sibling types from `baseModel`.
   - Relax the `Sem` constraint on `SemanticModel<C, Sem = SemanticCatalogTypes>` and internal semantic helper types (while keeping `Sem extends SemanticCatalogTypes` on `createModel` / `semanticOverlay` inputs) to prevent eager constraint-checking instantiations in TypeScript 5.0 and 7.1.
2. **Static `SummarizedSchema` & `RollupSchema` + typed curried `summarize(spec)` and `rollup(spec?)`:**
   - Extend `SemanticTableTypes` with optional `measureTypes?: Schema` and `dimensionTypes?: Schema`, and emit both in `chdf pull` (`typesOf()` and `typesDirOf()` in `src/pull.ts`) by deriving offline `Field` dtypes for every snapshot-declared measure and derived dimension.
   - Thread `MT`, `DT`, `RCols`, and `Rel` into `SemanticTable` and `SummarizedSchema<S, Spec, MT, DT, RCols>` so named measures preserve their exact `ColType` (instead of `ColType<TAny, boolean>`), derived dimensions preserve `DT`, relation-expanded `by` paths preserve `RCols`, and inline `by` expression records preserve their expression types.
   - Add `RollupSchema<S, Spec, DT, RCols>` preserving `by`, `every`/`on` bucket, and `columns` (or all schema columns when `columns` is omitted) statically on `SemanticTable.rollup()`, direct `rollup(frameOrTable, spec?)`, and curried `rollup(spec?)`.
   - Type curried `summarize(spec)` as `(frame: Frame<S>) => Frame<SummarizedSchema<S, Spec>>` and curried `rollup(spec?)` as `(frame: Frame<S>) => Frame<RollupSchema<S, Spec>>` so `frame.pipe(summarize(...))` and `frame.pipe(rollup(...))` retain full static schemas.
3. **Typed derived measures, inline dimension `{ expr, description }`, and constrained `unique`:**
   - Add `DerivedMeasureRow<M, MT>` (matching `HavingRow<M, MT>`): derived measure callbacks `expr: (m) => ...` receive statically typed `Expr<T, N>` accessors for every declared measure `M` (using `MT[K]` when known, `Expr<TAny, boolean>` otherwise) whenever `Sem` is provided (`createModel<C, Sem>`, `TableSemanticDef<S, M, MT>`, or layered `createModel(baseModel, overlay)`).
   - Extend `TableSemanticDef.dimensions` to accept either a table-wide callback `(r) => DimensionDefRecord<S>` or a record mapping dimension names to `DimensionDef<S>`: a bare `Expr` (`RowValue`), a column/dotted-relation string, a per-dimension callback `(r) => RowValue`, or a `{ expr, description? }` descriptor object (whose `description` is preserved in `describe()` and `toOverlay()`). Also allow per-measure callbacks `(r) => AggExpr` inside record-form `measures`.
   - Constrain `TableSemanticDef<S>.unique` to `readonly (keyof S & string)[] | readonly (readonly (keyof S & string)[])[]`, rejecting misspelled column names at compile time while keeping runtime validation intact.
4. **Typed drill-through `SemanticTable.select(...)`:**
   - Add `SemanticTable.select(...)` supporting variadic column / derived-dimension / dotted-relation names (`st.select("id", "dim", "rel.col")`), alias records (`st.select({ id: "id", region: "customer.region", doubled: ... })`), and row callbacks (`st.select((r) => ({ ... }))` where `r` exposes base columns, derived dimensions, and declared relation paths `RCols`).
   - Expands required relations via the existing `expandRelations` machinery (enforcing §8.4 `E-LAW` fan-out refusal on non-unique equi-join targets and supporting dual-clock as-of relations), compiles purely to core plan nodes (§3.1 rule 7), and rejects empty projections (`E-TYPE`) or duplicate output names (`E-DUPCOL`).
5. **`SemanticModel.toJsonSchema(options?)` via pure extraction (`src/jsonschema.ts`):**
   - Extract `toJsonSchema` and `semanticModelToJsonSchema` (pure, zero-dependency) from `src/io.ts` into `src/jsonschema.ts`, with `JsonSchema*` contracts hoisted into `spec/contracts.ts` and re-exported from `src/io.ts` and `dist/io.d.ts` for full backward compatibility.
   - Add `model.toJsonSchema(options?)` to `SemanticModel`, delegating cleanly to `semanticModelToJsonSchema` (L10 pure, deterministic, deeply frozen per L2).
6. **Non-throwing multi-error `safeValidateRequest(model, raw, policy?)`:**
   - Export `safeValidateRequest` from core `src/index.ts` and add `model.safeValidateRequest(raw, policy?)` to `SemanticModel`, returning a frozen `SafeValidateResult`: `{ ok: true, value: ValidatedAnalyticalRequest }` on success or `{ ok: false, errors: readonly ValidationIssue[] }` on failure, where each `ValidationIssue` carries `{ path, code, message, suggestion? }`.
   - Unify `validateRequest` and `safeValidateRequest` onto a single core validator so `validateRequest` remains fail-fast (throwing the first `ChdfError` with identical codes and messages) while `safeValidateRequest` collects all independent validation issues (unknown keys, `from`, `select`, `by`, `measures`, `where`, `having`, `timeRange`, `recordedAt`, `orderBy`, `cursor`, `limit`, `offset`, `totals`, `compare`, and `RequestPolicy` checks) in one deterministic pass.
7. **`AnalyticalRequest.where` equality-map shorthand (`WhereEqualityMap`):**
   - Extend `AnalyticalRequest.where` to accept either `readonly WhereExpr[]` (existing form) or a plain object `WhereEqualityMap` (`{ readonly [column: string]: WhereValue | readonly WhereValue[] | null | undefined }`).
   - Normalization rules (applied in both `validateRequest` and `safeValidateRequest`, producing canonical `readonly WhereExpr[]` on `ValidatedAnalyticalRequest.where`):
     - `undefined` entries are ignored.
     - `null` becomes `{ col, op: "isNull" }`.
     - An array becomes `{ col, op: "in", value: [...] }`.
     - Any other scalar (`string | number | boolean | bigint`) becomes `{ col, op: "eq", value }`.
     - Plain objects whose keys look like an unwrapped `WhereExpr` (`{ col, op, ... }`, `{ and: [...] }`, `{ or: [...] }`, or `{ not: ... }`) are rejected with `E-IR` and a suggestion to wrap them in an array unless the target table actually has a column or derived dimension with that name.
   - Every normalized clause goes through the exact same column lookup, dtype check, relation hop check, `allowFilterDimensions` check, `maxWhereClauses` cap, and `requiredFilters` RLS injection as explicit `WhereExpr[]` clauses (L8, L11).
   - Update `semanticModelToJsonSchema()` so `parameters.properties.where` emits `anyOf: [arraySchema, equalityMapSchema]` (with `additionalProperties: false` when `allowFilterDimensions` is closed and `maxProperties: policy.maxWhereClauses` when capped).

## Consequences

- Inline semantic models gain full compile-time safety without codegen boilerplate; generated `<Name>Semantics` models gain exact static output types (eliminating `.untyped()` and `!` workarounds in `dogfood/queries.ts` `laws`); derived measures, curried `summarize`/`rollup`, drill-through `select()`, JSON Schema export, multi-error form/LLM validation, and equality-map filters all compose cleanly under L1, L2, L8, L10, and L11.
- The built contract surface grows by 4 members (`561` -> `565` built members in `dogfood/golden/surface.txt`: `safeValidateRequest`, `SemanticModel.safeValidateRequest`, `SemanticModel.toJsonSchema`, `SemanticTable.select`).
- `size` and `type cost` stay within pinned `BUDGETS.md` margins with zero ceiling raises; the O-19 `guide()` size baseline in `test/guide.test.ts` is re-measured (`npm run guide -- --size`) for the combined 565-member surface (`chdf/guide` `42.6 kB` gzip vs `64.0 kB` ceiling).
