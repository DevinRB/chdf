# 0236: High-throughput fromRows/fromCsv, vectorized LocalFrame fast paths, and nominal Expr hover sub-interfaces

2026-12-31 · accepted · issue #713

**Context.**
1. On explicit-schema `fromRows()`, profiling showed most time spent in regex + `BigInt` ISO-8601 parsing (`parseIsoDateTime`), per-row `Object.keys(row)` scanning even when `{ columns }` was supplied, per-cell `BigInt` bit-shift bounds computation (`checkIntRange`), and per-cell `TextEncoder.encode()` allocations inside `buildColumn`. On `fromCsv()` / `fromTsv()`, `parseDelimitedRecords` allocated one `ParsedCell` object per cell and built quoted fields character-by-character, while untyped inference double-parsed every cell (`inferColumnType` followed by `coerceValue`).
2. `readTableData(table)` in `src/local.ts` eagerly unboxed every `ColumnStorage` TypedArray into `unknown[][]`, and `filter` / single-key `groupBy().agg()` evaluated every cell through `evalRowExpr` and stringified every group key via `groupKeyIdentity`.
3. `Val<K, T, N>` / `Expr<T, N>` / `Agg<T, N>` in `spec/contracts.ts` expanded to a 7- to 8-way anonymous mixin intersection in vanilla TypeScript and TS 7 (`tsgo`, where `ts-plugin` cannot load), and `tsc -p spec --noEmit --diagnostics` reported `2,060,409` instantiations (`443,671` types).

**Decision.**
1. **High-throughput ingestion (`src/rows.ts`, `src/io.ts`, `src/local.ts`).**
   - **`rowsToTable` explicit-schema fast path (`src/rows.ts`):** When `options.columns` is supplied, resolve the schema spec once, validate each row is a plain object, iterate schema column names directly via `Object.hasOwn`, and coerce straight into output arrays without scanning `Object.keys(row)`, `seen`, `rawCols`, or `byName`. Extra keys remain ignored, preserving existing semantics.
   - **ASCII `charCodeAt` ISO-8601 & integer parsers + cached bounds (`src/rows.ts`):** Add `daysFromCivilNum` (integer Gregorian math matching `daysFromCivil`), `POW10_NUM`/`POW10_BIG` lookup tables, `SIGNED_INT_MIN`/`SIGNED_INT_MAX`/`UNSIGNED_INT_MAX` tables in `checkIntRange`, `trimAscii`, `parseStrictAsciiInt`, `parseSignedAsciiDigits`, and zero-allocation `parseIsoDateTimeIntoScratch` for `YYYY-MM-DD` and `YYYY-MM-DD[T ]HH:mm:ss[.fff...][Z]`, falling back to `DATE_RE` / `DATETIME_RE` for negative years, timezone offsets (`[+-]HH:?MM`), and >9 fractional digits.
   - **Single-pass batched UTF-8 & lazy validity (`src/local.ts`):** In `buildColumn`, allocate the LSB-first `validity` bitmap lazily on the first `null` (backfilling preceding bits), and encode variable-length `string` columns straight into a single growing `Uint8Array<ArrayBuffer>` using an inline ASCII (`< 0x80`) loop with `TextEncoder.encodeInto()` fallback for non-ASCII tails (and inline ASCII fast path for `FixedString(N)`).
   - **Zero-`ParsedCell` CSV/TSV scanner + single-pass untyped inference cache (`src/io.ts`, `src/rows.ts`):** Replace `parseDelimitedRecords` with `scanDelimited`, a `charCodeAt` state machine that slices contiguous quoted runs between quotes, streams fields straight into column arrays, buffers multi-column blank lines so trailing EOF blanks are discarded without coercing, inlines default null-token checks (`""`, `NULL`, `null`, `\N`), and coerces explicit-schema columns homogeneously column-by-column. For untyped delimited reads, `inferAndCoerceColumn` caches parsed `bigint`, `Date32` days, and `DateTime64` ticks+precisions during inference so cells are never double-parsed.
2. **Vectorized `LocalFrame` fast paths (`src/local.ts`).**
   - Retain source `ColumnStorage` TypedArrays and `validity` bitmaps lazily inside `LocalData` (`RawColRef` + optional `Int32Array` `selection` vector), materializing `colData` via getter only if a non-vectorized step requires it. `readTableData(table)` still eagerly touches `table.numRows` and `table.col()`, preserving `E-DETACHED` safety (L1, L10), and `buildTable` never aliases source `ArrayBuffer`s across distinct `Table` instances.
   - Add direct TypedArray fast paths for:
     - `filter` comparisons (`LT`/`LTE`/`GT`/`GTE`/`EQ`/`NEQ`, either operand order, literals or bound `param()`) on `int8/16/32/64`, `uint8/16/32/64`, and `float32/64` columns (preserving `NaN`, `-0.0`, and `null` semantics bit-for-bit).
     - `select` preserving `rawCols` and `selection` lazily.
     - Single-key `groupBy` (`int`/`float`/`utf8` keys, including `dropNull`, `-0.0` → `+0` canonicalization, and `NaN` merging per S5) with plain `count()`, `count(col)`, `sum(col)`, `min(col)`, `max(col)`, and `mean(col)` over numeric TypedArrays (using exact `Float64Array` accumulation for 8/16/32-bit integers when `numRows <= 2_097_151`, 64-bit two's-complement wrapping via `wrapInt` for `int64`/`uint64` `sum`, unbounded `bigint` sums + `exactRatioToFloat64` for `int64`/`uint64` `mean`, and `seenState` 0/1/2 for S3 `min`/`max` `NaN` handling).
   - Keep the existing row-based evaluator as the exact fallback for all general expressions, `decimal`/`wide`/`bool`, `where`, `distinct`, `minCount`, and rollup/cube/totals.
3. **Nominal `Expr` / `Agg` hover sub-interfaces (`spec/contracts.ts`).**
   - Define 15 exported nominal interfaces extending the existing operator mixins (`CoreOps`, `NumericOps`, `OrderOps`, `FloatOps`, `BoolOps`, `CommonKernels`, `OrderKernels`, `NumericKernels`, `BoolKernels`, `StringKernels`, `StringAccessors`, `JsonAccessors`, `EnumAccessors`, `DateAccessors`, `TimeAccessors`, `SortOps`, `AggOps`):
     - `RowIntExpr`, `RowFloatExpr`, `RowDecimalExpr`, `RowBoolExpr`, `RowStringExpr`, `RowHintedStringExpr`, `RowDateExpr`, `RowTimeExpr`
     - `AggIntExpr`, `AggFloatExpr`, `AggDecimalExpr`, `AggBoolExpr`, `AggStringExpr`, `AggDateExpr`, `AggTimeExpr`
   - Route `Val<K, T, N>` using non-distributive `[K] extends ["row"]` / `[K] extends ["agg"]` checks so vanilla TS and TS 7 resolve concrete types directly to the named interfaces while preserving `tools/data.ts`'s mixin contract scanning and 100% TS 5.0 compatibility.
   - Reorder `LitExpr<T, N>` from `Expr<T, N> & LitAggOps<T, N> & ConstExpr` to `LitAggOps<T, N> & Expr<T, N> & ConstExpr` so conditional inference `LitExpr<..., false> extends Expr<infer T, infer N>` matches `Expr`'s exact `false` nullability instead of widening `N` to `boolean` through `LitAggCoreOps.eq` (`spec/contracts.test-d.ts:5589-5591`).

**Evidence.**
All measurements run on Node v22.23.5 (linux/x64) and TypeScript 7.1.2 (`node_modules/typescript/bin/tsc`).

`node tools/bench.ts --quick` (5,000 rows × 5 columns):

| Benchmark | Before (median / P95 / throughput) | After (median / P95 / throughput) | Delta |
| :-- | --: | --: | --: |
| `io/fromRows` (explicit schema) | 18.2 ms / 19.6 ms / 275 k rows/s | 9.72 ms / 11.4 ms / 514 k rows/s | 1.87x faster |
| `io/fromCsv` (explicit schema) | 27.0 ms / 28.8 ms / 8.5 MB/s · 185 k rows/s | 21.6 ms / 38.9 ms / 10.6 MB/s · 231 k rows/s | 1.25x faster |

Note: `tools/bench.ts --quick` uses 2 warmup iterations. Steady-state medians (5 warmups, 25 samples, same 5,000-row dataset): `fromRows` explicit `4.60 ms` (`1.09 M rows/s`, **3.96x** vs 18.2 ms baseline), `fromCsv` explicit `9.48 ms` (`527 k rows/s`, **2.85x** vs 27.0 ms baseline), `fromCsv` untyped `11.69 ms` (`428 k rows/s`).

`LocalFrame` 50,000-row `filter(r => r.price.gt(120)).groupBy("symbol").agg({ n: count(), s, mn, mx, av }).collect()` (3 warmups, 10 samples):

| Path | Median | Speedup |
| :-- | --: | --: |
| Row-based fallback (`r.price.add(0)`) | 510.19 ms | 1.0x |
| Vectorized TypedArray fast path | 20.83 ms | **24.5x** |

`node node_modules/typescript/bin/tsc -p spec --noEmit --diagnostics --pretty false`:

| Metric | Before | After | Delta |
| :-- | --: | --: | --: |
| Symbols | 339,089 | 306,547 | -32,542 (-9.6%) |
| Types | 443,671 | 350,677 | -92,994 (-21.0%) |
| Instantiations | 2,060,409 | 1,420,922 | -639,487 (-31.0%) |
| Memory used | 240,607K | 209,902K | -30,705K (-12.8%) |
| Memory allocs | 4,306,112 | 3,728,098 | -578,014 (-13.4%) |
| Check time | 4.978s | 5.122s | +0.144s (within shared-CPU variance) |

TS 7.1.2 diagnostic display names verified on concrete row and aggregate expressions:
`RowIntExpr<TInt<32, true, number>, false>`, `RowFloatExpr<false>`, `RowDecimalExpr<false>`, `RowStringExpr<TStr<string, "">, false>`, `RowBoolExpr<false>`, `RowDateExpr<false>`, `RowTimeExpr<false>`, `AggIntExpr<TInt<64, true, number>, false>`, `AggFloatExpr<false>`, `AggDecimalExpr<false>`, `AggBoolExpr<true>`, `AggStringExpr<TStr<string, "">, true>`, `AggDateExpr<true>`, `AggTimeExpr<true>`.

**Consequences.**
- `fromRows`, `fromCsv`/`fromTsv`, and `LocalFrame` filter+groupBy pipelines run substantially faster with zero new runtime dependencies and identical L1/L4/L5/L10/S3/S5/S14 semantics.
- Vanilla TS and TS 7 hovers show concise nominal expression names instead of 7- to 8-way intersections, and `spec` type instantiations drop by 31% with zero changes to `spec/contracts.test-d.ts`, `spec/rejections.txt` (`368 / 368` pinned rejections pass), or `BUDGETS.md` ceilings.
- All operator mixin interfaces remain intact so `tools/data.ts` and `tools/xref.ts` continue to validate them unchanged.
- Reopen if multi-key `groupBy`, `decimal`/`date`/`datetime` vectorized paths, or zero-copy `buildTable` slicing show up in profiles, or if TS 5.0 floor CI reports any conditional-inference difference on `LitExpr`.
