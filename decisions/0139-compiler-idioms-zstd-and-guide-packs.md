# 0139. Compiler idioms, pure-TS Zstd ArrowStream decompression, and guide pack modularization

**Date:** 2026-12-10
**Status:** Accepted
**Closes:** #423

## Context

Wave C3 closes six ergonomic, protocol, and scalability gaps in the core compiler and documentation packaging:

1. **Zstd-compressed `ArrowStream` responses:** ClickHouse supports `output_format_arrow_compression_method = 'zstd'`, which compresses repetitive analytical batches 5–10× smaller than uncompressed or LZ4 Arrow streams. Previously `src/arrow.ts` threw `E-CAPABILITY` for `CompressionType.ZSTD`, forcing Zstd-capable servers onto `RowBinaryWithNamesAndTypes` fallback.
2. **Higher-order array operations and `ARRAY JOIN`:** Users had `arr.map`, `arr.filter`, `arr.at`, `arr.contains`, and `arr.sum`, but lacked `arr.exists`, `arr.all`, `arr.distinct`, `arr.sort`, `arr.flatten`, and row-unnesting (`ARRAY JOIN` / `LEFT ARRAY JOIN`).
3. **ClickHouse `JSON` subcolumns and `Tuple` elements:** Native ClickHouse `JSON` columns and `Tuple(...)` columns were parsed as opaque without typed path or positional extraction.
4. **Window predicates and sort keys (`QUALIFY` ergonomics):** Using window functions (`rowNumber().over(...)`, `sum().over(...)`, `shift(...)`) inside `filter()` or `sortBy()` threw `E-CAPABILITY`, forcing manual `.assign()` + `.filter()` + `.drop()` boilerplate.
5. **Open question O-5 and S19 `collate`:** Exact `quantile(p)` / `median()` on `Decimal` columns threw `E-CAPABILITY` (O-5), and sort-key `collate` threw `E-CAPABILITY` despite its grammar already being specified in S19.
6. **`@chdf/chdf/guide` bundle headroom:** `guide.gzip` stood at 34,312 B against a 35,000 B ceiling (688 B remaining) because all 109 optional domain-pack doc entries (`qf`, `macro`, `futures`, `otel`, `analytics`) were bundled statically inside `spec/data/docs.json`.

## Decision

### 1. Pure-TypeScript RFC 8878 Zstd decompression (`src/arrow.ts`)

- Implement and export `decompressZstd(src: Uint8Array, expectedSize?: number): Uint8Array` inside `src/arrow.ts` with zero external dependencies and zero `node:*` imports (L10 pure).
- Supports standard Zstd frames, skippable frames, Raw/RLE/Compressed blocks, FSE-decoded sequence streams (predefined, RLE, custom, and repeat tables), 1-stream and 4-stream Huffman-compressed/treeless literal sections, repeat offsets, optional 4-byte frame checksum, and strict bounds validation against corrupted or truncated inputs.
- Register `CompressionType.ZSTD` in Flechette's codec registry (`ensureCodecs()`) and advertise `supportsCompression: (kind) => kind === "lz4" || kind === "zstd"`.
- Verified bit-for-bit against embedded ClickHouse (`chdb`) with `FORMAT ArrowStream SETTINGS output_format_arrow_compression_method = 'zstd'` across small (raw/RLE), large (multi-batch FSE+Huffman), high-entropy, nullable, decimal, and array tables.

### 2. Higher-order array built-ins and `Frame.explode()` (`ARRAY JOIN`)

- Add five array built-ins to `Builtin`, `ArrayAccessors`, `src/expr.ts`, `src/bind.ts`, `src/sql.ts`, `src/source.ts`, and `src/local.ts`:
  - `arr.exists(fn)` -> `arrayExists(x -> ..., a)` (`TBool`)
  - `arr.all(fn)` -> `arrayAll(x -> ..., a)` (`TBool`)
  - `arr.distinct()` -> `arrayDistinct(a)` (`TArray<E, false>`, dropping `NULL` elements to match ClickHouse `arrayDistinct`)
  - `arr.sort()` -> `arraySort(a)` (`TArray<E, EN>`)
  - `arr.flatten()` -> `arrayFlatten(a)` (`TArray<ArrayFlattenOf<E>>`)
- Add `explode` to `PlanNode`, `Frame`, `LocalFrame`, `spec/source.ebnf`, `spec/spec.md` (§5.2, §8.1), and `spec/data/verbs.json`:
  - `frame.explode(column, options?: { as?: string; outer?: boolean })` expands an `Array(T)` column into one row per element.
  - Default `outer: false` emits `ARRAY JOIN src AS _chdf_e0`.
  - With `outer: true`, verified on ClickHouse (`chdb`) that native `LEFT ARRAY JOIN` on `Array(Int32)` emits default `0` rather than `NULL` under both `join_use_nulls=0` and `join_use_nulls=1`. To guarantee L9 setting independence and S8-consistent scalar nullability, `outer: true` on scalar element types lowers to `ARRAY JOIN if(empty(a), [CAST(NULL AS Nullable(T))], arrayMap(_chdf_x -> CAST(_chdf_x AS Nullable(T)), a)) AS _chdf_e0` (avoiding `arrayMap` when the array is already `Array(Nullable(T))`), while non-scalar element types (`Array`, `Map`, `Tuple`) lower to `LEFT ARRAY JOIN`.
  - Role & evidence propagation: `explode` drops row-uniqueness roles (`tieBreakSeq`, `uniqueOrder`, `uniqueKeys`), drops `additive` measures (since row count fans out), drops any role/measure on a replaced column, clears `totalOrder`/`orderCols`, and propagates causal taint in `checkCausal()`.

### 3. Typed ClickHouse `JSON` subcolumns and `Tuple` accessors

- Add `TJson` (`t.JSON`) and `TTuple<Items>` (`t.Tuple(...items)`) to `ValidType`, `TypeSpecs`, `src/types.ts`, `src/catalog.ts`, `src/load.ts`, and `spec/spec.md` (§6.1).
- Add `jsonPath(path: string, type: TypeSpec<U, UN>)` on `JSON`, `String`, and `Opaque` expressions:
  - Strictly validates `path` against `/^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)*$/` (`E-TYPE` otherwise, L8-safe against SQL injection).
  - On native `JSON` columns, lowers to `accurateCastOrNull(col.\`a\`.\`b\`, 'Nullable(T)')` for scalar targets (returning `NULL` on missing paths or type mismatches, verified on `chdb`) and `CAST(col.\`a\`.\`b\` AS T)` for non-scalar targets.
  - On `String` or `Opaque` columns, lowers to `JSONExtract(col, {p0:String}, ..., 'Nullable(T)')` with bound string parameters for path segments (L8).
- Add `tupleAt(index)` on `Tuple` expressions:
  - 1-based positive integer index validated at compile time against the tuple's element count (`E-TYPE` out of range or non-integer).
  - Lowers to `tupleElement(col, index)` preserving exact element dtype and nullability (`Or<N, TupleElemNull<Items, I>>`).

### 4. Auto-staged windows in `filter()` and `sortBy()` (`QUALIFY` ergonomics)

- Remove the `E-CAPABILITY` restriction on window and shift expressions inside `filter()` and `sortBy()` in `src/bind.ts`.
- When a `filter` predicate or `sort` key contains any `window` or `shift` node, `src/sql.ts` automatically stages the window expressions into hidden inner projection columns (`_chdf_w0`, `_chdf_w1`, ...), evaluates the `WHERE` or `ORDER BY` in the outer stage referencing those aliases, and projects only the real user columns.
- `src/rewrite.ts` prevents pushing windowed predicates below upstream stages, `src/evidence.ts` enforces S1 total-order proofs on windowed `filter`/`sortBy` expressions, `src/causal.ts` walks them for lookahead violations, and `src/local.ts` supports partition `over()` windows in `filter()` and `sortBy()`.

### 5. O-5 exact `Decimal` quantiles and S19 sort `collate`

- **O-5 (Closed):** Remove the `E-CAPABILITY` throw on exact `quantile(p)` / `median()` over `Decimal` columns. ClickHouse's `quantileExactInclusive` rejects `Decimal` inputs directly (Code 43); lowering converts inputs via `toFloat64` (`quantileExactInclusiveOrNull(p)(toFloat64(x))`), returning `Nullable(Float64)` consistent with S11 and `test/reference.ts`. For `.distinct()` exact `Decimal` quantiles, lowering deduplicates in `Decimal` space via `groupUniqArray` before converting to `Float64` and applying R-7 linear interpolation, preserving distinctness above $2^{53}$.
- **S19 `collate`:** Remove the `E-CAPABILITY` throw on sort-key `collate`. Validate collation names strictly against `/^[A-Za-z][A-Za-z0-9_]*$/` (L8), enforce `String`/`LowCardinality(String)`/`Nullable(String)` sort keys (`E-TYPE` on non-String keys), and emit `COLLATE '<name>'` after direction and `NULLS FIRST|LAST` (`ORDER BY col ASC NULLS LAST COLLATE 'en'`, verified on `chdb` because ClickHouse rejects `COLLATE` before `ASC`/`NULLS`). Preserved across `sortBy`, `window`, `shift`, `agg`, `latestBy`, `loadPlan`, and canonical source (`spec/source.ebnf`). `toLocal().sortBy()` throws `E-UNSUPPORTED-LOCAL` when `collate` is set rather than diverging from ClickHouse ICU collations.

### 6. Structural `@chdf/chdf/guide/packs` modularization

- Move the 109 optional domain-pack doc entries (`qf`, `macro`, `futures`, `otel`, `analytics`) out of `spec/data/docs.json` into `spec/data/pack-docs.json`, validated by `packDocsProblems()` in `tools/data.ts`.
- Expose a new subpath export `@chdf/chdf/guide/packs` (`src/guide-packs.ts` exporting `packDocs` and `registerPackDocs()`, auto-registering on import via thin pure `src/guide-registry.ts`, marked in `package.json` `sideEffects`).
- `@chdf/chdf/guide` renders a compact one-line Optional Domain Packs index when pack docs are not loaded, and renders the full pack breakdown once `@chdf/chdf/guide/packs` is imported.
- Auto-import `@chdf/chdf/guide/packs` in `src/cli.ts` (`chdf guide`), `src/ts-plugin.ts`, `demo/`, and `tools/guide.ts` (CLI mode, excluding `--size`) so CLI, IDE hovers, and Playground retain 100% of pack docs out of the box.
- Reduces `guide.gzip` from 34.3 kB to ~29.4 kB (over 5.6 kB below the 35,000 B ceiling), permanently unblocking future packs without raising the budget ceiling.

## Consequences

- `spec/contracts.ts`, `spec/spec.md`, `spec/expr.ebnf`, `spec/source.ebnf`, and `spec/data/` are updated together in lockstep.
- `core.gzip` grows modestly (~9 kB for pure-TS Zstd + compiler idioms) while remaining comfortably below its 256,000 B ceiling; `guide.gzip` drops sharply below its 35,000 B ceiling. `BUDGETS.md` measured pins are updated via `npm run budgets -- --pin` without changing any ceiling.
- `package.json` exports grow from 14 to 15 subpaths (`./guide/packs`), verified 1:1 by `tools/build.ts --verify`.
