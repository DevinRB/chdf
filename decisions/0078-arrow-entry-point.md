# 0078: The `chdf/arrow` entry point and measured Arrow codec budget

2026-11-30 · accepted · issue #43 · follows decisions 0008, 0011, 0029, 0077

**Context.** Issue #43 (W3) builds the optional `chdf/arrow` entry point specified in §3.2 and §9.3, delivering ArrowStream decoding/encoding (`Table.toArrow`, `Frame.toArrow`), the IPC message framing walk (§9.4 rule 6), batched UTF-8 decoding (§9.3), and codec transparency (L4) across `row_binary`, `arrow_uncompressed`, and `arrow_lz4_worker`. Per §3.2 and `BUDGETS.md`, building `chdf/arrow` sets its measured budget in `BUDGETS.md` and `spec/spec.md` §3.2, and per decision 0008 bundling Flechette requires adding its BSD-3-Clause notice to `NOTICE` in the same pull request.

**Decision.**

1. **Optional entry point `chdf/arrow` (`src/arrow.ts`).** Exposed via `"./arrow": "./src/arrow.ts"` in `package.json`. Importing `"chdf/arrow"` registers its `ArrowCodec` with core (`src/codec.ts`), enabling ArrowStream on `connect()`, `Table.toArrow()`, and `Frame.toArrow()`. Core (`src/index.ts`) imports zero bytes of `src/arrow.ts` or `@uwdata/flechette`.
2. **Zero runtime dependencies in `package.json` `dependencies`.** `@uwdata/flechette@2.8.1` is installed in `devDependencies` and bundled into `chdf/arrow` by esbuild, counted in `arrow.gzip`. Its BSD-3-Clause licence notice and upstream Apache-2.0 attributions (Apache Arrow JS, FlatBuffers) are recorded in `NOTICE` (decision 0008).
3. **Framing walk, batched UTF-8, and built-in LZ4 Frame decoding.**
   - `walkArrowStream()` / `checkArrowFraming()` walk every IPC message and require the 8-byte EOS marker (`0xFFFFFFFF 0x00000000`) at EOF after a schema message (§9.4 rule 6).
   - Utf8 / LargeUtf8 / Binary / LargeBinary / FixedString columns decode lazily via `stringsFromOffsets()` (§9.3, decision 0011).
   - A bounds-checked pure-JS LZ4 Frame decompressor is built in and registered with Flechette for ClickHouse's default `output_format_arrow_compression_method = 'lz4_frame'`, allowing `arrow_lz4_worker` to work even on `readonly = 1` servers where compression cannot be turned off. If a server locks `zstd` with no ZSTD plug-in loaded, `probe.ts` falls back to `row_binary`.
4. **Lossless ClickHouse type reconciliation (L4, L5).**
   - Raw `BigInt64Array` / `BigUint64Array` / `Int32Array` Arrow buffers are read directly (never through Flechette's millisecond `Date`/float conversions), keeping `DateTime64(0..9)`, `Decimal(p, s)`, `Int64..UInt256`, and `Date`/`Date32` exact (L5).
   - ClickHouse-erased Arrow types (`Enum8`/`Enum16`, `DateTime`, `IPv4`, `UUID` big-endian RFC-4122, `IPv6`, `Int128..UInt256`, `Date`/`Date32`, sub-multiple-of-3 `DateTime64` precisions, `LowCardinality`) are reconciled against expected `ResultColumn` metadata (or `chdf:type` Arrow field metadata on `Table.toArrow()` round-trips) only when wire-compatible, so genuine `schemaDrift` (§6.2) is never masked.
   - `verifyResponsePayload` in `src/transport.ts` gates the `X-ClickHouse-Summary` `result_rows` check on `buffered` (`wait_end_of_query=1`), matching §9.4 rule 7 (unbuffered ArrowStream responses send `result_rows: "0"` in response headers before streaming finishes).
5. **Measured budget in `BUDGETS.md` and `spec/spec.md` §3.2.**
   - `tools/budgets.ts` adds `arrow: "src/arrow.ts"` to `ENTRY_POINTS` (with `mainFields: ["module", "main"]` under `platform: "neutral"` so esbuild resolves Flechette's ESM `module` entry).
   - Shared pure `parseDtype`, calendar (`civilDate`/`instantISO`), and IP/UUID helpers move to a leaf module `src/dtype.ts` so `chdf/arrow` pulls zero bytes of the compiler (`sql.ts`, `expr.ts`, `load.ts`) or `rowbinary.ts`.
   - `arrow.gzip` is held in `BUDGETS.md` with a ±10 % pin margin (and removed from the Open table).

**Evidence.**

- Standalone `chdf/arrow` measures `26 943 B` gzip (`81 388 B` minified), including Flechette 2.8.1 decoder + encoder, framing walk, LZ4 Frame decoder, and full 43-type ClickHouse decode/encode.
- `core` (`src/index.ts`) remains isolated with zero bytes of `src/arrow.ts` or `@uwdata/flechette` (verified via esbuild metafile in `test/arrow.test.ts`).
- `L4 [property]` in `test/arrow.test.ts` verifies exact cell-for-cell and `typeText`-for-`typeText` equality between `row_binary`, `arrow_uncompressed`, `arrow_lz4_worker`, and `Table.toArrow()` round-trips on generated plans, every computable fixture, and the 43-type matrix (including multi-batch and 0-row results), on embedded `chdb` and live ClickHouse 26.8.51.4 and 26.11.6.4.

**Consequences.**

- Importing `"chdf/arrow"` automatically enables ArrowStream on connections and unlocks `Table.toArrow()` and `Frame.toArrow()`.
- `L4` moves to checked (`property`) in `tools/laws-checked.txt`.
- `Table.toArrow` moves to `built` in `dogfood/golden/surface.txt`; `Frame.toArrow` moves to D1 (#45) alongside `Frame.collect` until `dogfood/coverage.ts` probes terminals on an attached frame.
