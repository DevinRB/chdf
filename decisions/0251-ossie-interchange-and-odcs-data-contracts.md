# 0251: `@chdf/chdf/ossie` (Apache Ossie/OSI) and `@chdf/chdf/contracts` (ODCS v3.2 + vectorized stats)

2027-01-01 · accepted · issue #754

**Context.** Teams sharing governed semantic layers and data contracts across BI tools, lakehouse catalogs, and AI agents increasingly exchange models via **Apache Ossie** (incubating, formerly Open Semantic Interchange / OSI) and **Open Data Contract Standard (ODCS) v3.2.0**. At the same time, ClickHouse users want Pandera-style column and distribution drift checks (null-rate, uniqueness, range, regex, approximate quantiles, and two-sample hypothesis tests) executed inside ClickHouse in a single pass instead of exporting rows to Python. Core `@chdf/chdf` must remain at **zero runtime dependencies**, retain **0 B delta to `core.gzip`**, and keep `guide.gzip` well below `63,000 B`.

**Decision.**

1. **New zero-dependency subpath `@chdf/chdf/ossie` (`src/ossie.ts`, `dist/ossie.{js,d.ts}`):**
   - Pure synchronous (L10) bidirectional converter exporting `fromOssie(doc, options?)` and `toOssie(model, options?)`.
   - Supports both the flat v0.2.0-compatible root layout (default) and the v0.1.x `semantic_model[]` envelope (`options.layout: "v0.1"`, with `options.modelName` disambiguation when multiple models exist).
   - Maps datasets (`source`, `primary_key`, `unique_keys`), fields/dimensions, temporal markers (`dimension.is_time: true` ↔ `roles.eventTime`), metrics (including `Measure.kind`: `additive` ↔ `"additive"`, `snapshot` ↔ `"semi_additive"`, `ratio` ↔ `"ratio"`, `nonAdditive` ↔ `"non_additive"`, derived measures ↔ `"derived"`, plus `unit`, `currency`, `entity_key`, `numerator`, `denominator`, `scale`, `filters`, and portable `OSSIE_SQL_2026` / `CLICKHOUSE` expressions), relationships (`equi` `1:1`/`m:1` and `asof`), and `ai_context`.
   - Preserves exact ClickHouse `typeText`, `roles`, `Measure` roles, validated chdf IR expression nodes, and relation details in `nonportable_extensions.chdf` when `includeChdfExtensions !== false` so `toOssie()` → `fromOssie()` → `createModel()` round-trips losslessly while still importing vendor-neutral Ossie documents without `chdf` extensions.
   - Fails explicitly with `ChdfError` (`E-TYPE`, `E-NAME`, `E-DUPCOL`, `E-CAPABILITY`) on invalid documents, unsupported spec versions, unsupported dialects (in `strict: true`), model-scoped cross-dataset metrics (in `strict: true`), dangling relationship references, duplicate names, or reserved `_chdf_` prefixes.

2. **New zero-dependency subpath `@chdf/chdf/contracts` (`src/contracts-odcs.ts`, `dist/contracts-odcs.{js,d.ts}`):**
   - Emits to `dist/contracts-odcs.{js,d.ts}` (not `dist/contracts.d.ts`, which continues to ship `spec/contracts.ts`).
   - Bidirectional ODCS v3.2.0 converter exporting `fromOdcs(doc, options?)` and `toOdcs(input, options?)`:
     - Accepts `DefinedTable`, `TableInfo`, `CatalogSnapshot`, `ModelDescription`, `SemanticModel`, or plain `{ database, table, columns }` schema specs.
     - Maps `apiVersion: "v3.2.0"`, `kind: "DataContract"`, `id`, `version`, `status`, `name`, `domain`, `description`, ODCS 3.2 `context` (AI context), `tags`, `slaProperties`, `team`, `servers`, `customProperties`, table/column `properties` (`logicalType`, `physicalType`, `required`/nullability, `primaryKey`/`primaryKeyPosition`, `semanticType`, `enum`), and `quality` rules (`library` metrics `rowCount`, `nullValues`, `missingValues`, `duplicateValues`, plus lossless `engine: "chdf"` custom rules for `range`, `regex`, `quantileTDigest`, `welchTTest`, and `mannWhitneyUTest`).
     - Unwraps `TableRoles` (`{ inferred, annotated }`) on export and emits catalog-valid `ColumnInfo` (`dtype`, `keys`, `domain`) and `TableRoles` on import so `fromOdcs()` output feeds directly into `catalog()` and `runDataChecks()`.
   - Pandera-style single-`SELECT` vectorized data checks exporting `compileDataChecks(target, checks, options?)` (L10 pure) and `runDataChecks(target, checks, options?)`:
     - Compiles `rowCount`, `nullRate`, `unique` (`uniqExact` vs `count()`), `range` (`minIf`/`maxIf` + `countIf` out-of-range), `regex` (`match(assumeNotNull(toString(col)), {_chdf_dc_N:String})`), `quantileTDigest`, `welchTTest`, and `mannWhitneyUTest` into **one L8-parameterized ClickHouse `SELECT`** (supporting `Connection`, attached `Frame` via `frameTransport`, `Transport`, or duck-typed `queryAsync`/`query` sessions).
     - All user values (regex patterns, range bounds, `WhereExpr` slice predicates, table-level `where`) are bound out-of-band as `{_chdf_dc_N:<Type>}` parameters; identifiers are validated via `ident()`/`userName()` and backtick-quoted via `quote()` (L8).

3. **Live ClickHouse verification findings (`ch268` `26.8.51.4` & `chnew` `26.12.3.7`, default & `min_count_to_compile_expression=0`):**
   - `welchTTest(x, g)` returns `Tuple(t_statistic Float64, p_value Float64)`; `mannWhitneyUTest(x, g)` returns `Tuple(u_statistic Float64, p_value Float64)`; `quantileTDigest(p)(x)` returns `Float32`.
   - **Empty / one-sided slice guard:** Both `mannWhitneyUTestIf(...)` and `mannWhitneyUTestOrNullIf(...)` throw `Code 36 BAD_ARGUMENTS: Aggregate function mannWhitneyUTest require both samples to be non empty` when total rows > 0 and either sample is empty (even inside `if(countIf(...) >= 1, ...)` because ClickHouse executes aggregates unconditionally before post-aggregation `if`). Using streaming `mannWhitneyUTestIfState(...)` paired with `finalizeAggregation(if(n0 >= 1 AND n1 >= 1, state, arrayReduce('mannWhitneyUTestState', [toFloat64(0), toFloat64(1)], [toUInt8(0), toUInt8(1)])))` avoids Code 36 across empty tables, empty slices, one-sided slices, and all-NULL inputs without buffering rows via `groupArray`.
   - **NaN / non-finite parity:** On `ch268` (`26.8.51.4`), `welchTTest` with `NaN` inputs returned `(NaN, 0)` whereas `chnew` (`26.12.3.7`) returned `(NaN, NaN)`. Filtering inputs with `isNotNull(col) AND isFinite(toFloat64(assumeNotNull(col)))` and guarding projections with `isFinite(tupleElement(..., k))` produces identical `Nullable(Float64)` results on both servers and across `Int*`, `Float*`, `Decimal*`, and `Nullable(*)` columns.
   - **RowBinary NULL validity bitmap:** `decodeRowBinaryRaw()` exposes raw `col.readValue(row)` alongside `col.validity`; `executeSingleSelect()` checks `col.validity && (col.validity[0]! & 1) === 0` so `Nullable(Float64)` NULL cells (e.g., zero-variance `welchTTest`) decode as `null` rather than `0`.
   - **Overlapping predicates:** Drift checks compute `countIf(_ok AND b AND c)` and report `status: "error"` with `overlapCount` instead of silently dropping overlapping rows.
   - **Type-universal range min/max:** `range` projects `toString(minIf(col, isNotNull(col)))` / `toString(maxIf(col, isNotNull(col)))` guarded by `countIf(isNotNull(col)) > 0`, supporting numeric, `Decimal`, `Date32`, `DateTime`, and `String` columns uniformly.
   - **Verified live matrix:** `test/ossie-contracts.test.ts` passed **11/11** on all 4 cells:
     - `ch268` (`26.8.51.4`) default: `11/11`
     - `ch268` (`26.8.51.4`) `min_count_to_compile_expression=0`: `11/11`
     - `chnew` (`26.12.3.7`) default: `11/11`
     - `chnew` (`26.12.3.7`) `min_count_to_compile_expression=0`: `11/11`

4. **Packaging & governance:**
   - Registered `"./ossie"` and `"./contracts"` across all 9 subpath integration points (`package.json`, `tools/build.ts`, `test/guide.test.ts`, `site/generate.ts`, `docs/semver.md` as `Experimental`, `test/m6.test.ts`, `test/pack.test.ts`, `tools/smoke-tarball.ts`; `demo/build.ts` untouched so `test/demo.test.ts` remains minimal). Total `package.json` exports: `21 -> 23`.
   - Added concise 1-sentence entries for `fromOssie`, `toOssie`, `fromOdcs`, `toOdcs`, `compileDataChecks`, and `runDataChecks` to `spec/data/docs.json`.
   - Zero changes to `src/index.ts`, `spec/contracts.ts`, `spec/spec.md`, or `LAWS.md`.

**Consequences.**
- Core bundle impact: **+0 B** (zero edits to `src/index.ts`; `core.gzip` measured `507,954 B` vs `512,000 B` ceiling; `guide.gzip` measured `57,945 B` vs `63,000 B` target / `64,000 B` ceiling).
- Both new subpaths contain zero `node:*` built-ins, zero Arrow/Flechette imports, zero `hyparquet` imports, and zero runtime dependencies, verified in Node ESM, CJS `require(esm)`, TypeScript 5.0/7.0, and the neutral edge smoke test (`process`/`Buffer`/`global` stripped).
- Reopen if Apache Ossie finalizes v1.0 schema field names or if ClickHouse adds native non-throwing empty-slice handling to `mannWhitneyUTest`.
