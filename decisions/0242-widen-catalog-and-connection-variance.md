# 0242: Widen accepting Catalog and Connection type positions to accept narrowed semantics

2027-01-01 · accepted · issue #742

**Context.** `Catalog<C, Sem>` and `Connection<C, Sem>` carry a second `Sem = SemanticCatalogTypes` type parameter (decision 0233) so `CatalogTable` propagates static `entityKeys` into row-preserving frame chains and domain packs. During Wave E3 dogfooding (#736 / PR #741), passing a typed-semantics catalog (`Catalog<Chdf, ChdfSemantics>` from `dogfood/model.ts`) to `createMcpServer({ catalog: model })` failed type-checking because `McpServerOptions.catalog` was typed as single-argument `Catalog<any>` (= `Catalog<any, SemanticCatalogTypes>`). When the second type argument is not `any`, TypeScript falls back to structural comparison of `db` / `CatalogTable`, rejecting narrowed `Sem` catalogs and connections. An audit of `spec/contracts.ts`, `src/`, and `tools/build.ts` found the same single-argument variance trap on `AnyConnection`, `SealOptions.catalog`, `MvSynthesisOptions.catalog`, `SealableQuery`, `semanticOverlay()`, `McpServerOptions.conn` / `McpServerOptions.catalog`, `src/seal.ts`, `src/mv.ts`, and `dist/mcp.d.ts`.

**Decision.** Widen every accepting (input) `Catalog` and `Connection` type position to accept any `Sem`, while keeping return types that intentionally default `Sem = SemanticCatalogTypes` unchanged:

1. **Public contracts (`spec/contracts.ts`):**
   - `Catalog.db`: guard `0 extends 1 & C` so `Catalog<any, any>["db"]` resolves table schemas to `CatalogTable<DynamicSchema, string>` rather than `CatalogTable<any, string>` (preventing `RowOf<any>` from evaluating `Val<"row", any, any>` to `InvalidVal<string>` in unannotated `SealableQuery` factories or `AnyConnection.db` lookups).
   - `AnyConnection = Connection<any, any>` (automatically widening `@chdf/chdf/sources` helpers taking `AnyConnection`).
   - `SealOptions.catalog?: Catalog<any, any>`.
   - `MvSynthesisOptions.catalog?: Catalog<any, any>`.
   - `SealableQuery = AnyFrame | ((cat: Catalog<any, any>) => AnyFrame)`.
   - `semanticOverlay` overload 1: `source: Catalog<C, any>` (matching `createModel()` overload 1).
2. **Implementation & published declarations (`src/mcp.ts`, `src/seal.ts`, `src/mv.ts`, `tools/build.ts`):**
   - Widen `McpServerOptions.conn?: Connection<any, any>`, `McpServerOptions.catalog?: Catalog<any, any> | CatalogSnapshot`, `isCatalogLike`, and `offlineCatalog` in `src/mcp.ts`, and mirror `McpServerOptions` in `tools/build.ts`'s `dist/mcp.d.ts` template.
   - Re-export `SealableQuery` from `spec/contracts.ts` in `src/seal.ts` (removing the stale duplicate `Catalog`-only alias) and widen `compileOne` / `sealOne` catalog bindings to `Catalog<any, any>`.
   - Widen `resolveCatalogScanCols(cat: Catalog<any, any> | undefined, ...)` in `src/mv.ts`.
3. **Dogfood & regression coverage (`dogfood/queries.ts`, `spec/contracts.test-d.ts`, `tools/build.ts`, `test/mcp.test.ts`):**
   - Replace the `catalog: snapshot as unknown as CatalogSnapshot` workaround in `dogfood/queries.ts` (`mcp-semantic-tools-wave-d1`) with `catalog: model` (`Catalog<Chdf, ChdfSemantics>`).
   - Pin assignability of narrowed `Catalog<C, Sem>` and `Connection<C, Sem>` (both `type` and `interface` semantic shapes), plus unannotated `SealableQuery` factories, across `AnyConnection`, `SealOptions`, `MvSynthesisOptions`, `SealableQuery`, `semanticOverlay()`, and `McpServerOptions` under both TS 5.0 (`contracts (floor)`) and TS 7.0 (`contracts (current)` and `build.ts --verify`), plus runtime execution in `test/mcp.test.ts`.

**Evidence.** Verified by `node tools/build.ts --verify` (TS 5.0 + TS 7.0 declaration checks across all 20 subpaths), `node tools/gates.ts` (`spec lock`, `contracts (floor)`, `contracts (current)`, `typecheck`, `xref`, `size`, `type cost`, `rejections`), and `node --test test/mcp.test.ts test/dogfood.test.ts test/sealed.test.ts test/mv.test.ts test/security.test.ts test/model.test.ts test/pack.test.ts` (all passing with zero golden or budget changes).

**Consequences.** Any `Catalog<C, Sem>` or `Connection<C, Sem>` with pulled or inline narrowed semantics passes seamlessly into `createMcpServer()`, `seal()`, `synthesizeMv()`, `semanticOverlay()`, and all `AnyConnection`-accepting source helpers without casts or `.snapshot` fallbacks. Zero runtime or bundle-size overhead. Reopen only if `Catalog` or `Connection` gains a third type parameter in the future.
