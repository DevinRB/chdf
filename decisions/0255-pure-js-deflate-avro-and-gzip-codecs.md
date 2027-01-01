# 0255: Pure-JS RFC 1951 Deflate & RFC 1952 GZIP Codecs (`@chdf/chdf/lake`, `@chdf/chdf/parquet`)

2027-01-01 · accepted · issue #776

**Context.** Under ADR 0252 (`@chdf/chdf/lake`) and ADR 0246 (`@chdf/chdf/parquet`), `hyparquet-compressors` was aliased away to avoid Wasm and runtime dependencies. As a result:
- Deflate-compressed Apache Avro manifest lists and manifest files (`avro.codec = "deflate"`, the default in Spark, Trino, and PyIceberg) failed with `E-CAPABILITY` in pure-JS edge mode.
- Synchronous `PARQUET_COMPRESSORS.GZIP` failed with `E-CAPABILITY`, and both `src/parquet.ts` (`decompressGzipAsync`) and `src/lake.ts` (`decompressGzipBytes`) required Web `DecompressionStream("gzip")`.

Any replacement must preserve zero runtime dependencies, zero `node:*` imports, zero Wasm, strict bounds checking against malformed/zip-bomb payloads, and **+0 B** delta to `core.gzip` and `arrow.gzip`.

**Decision.**

1. **Pure-TS bounds-checked RFC 1951 & RFC 1952 decoders in `src/compress.ts`:**
   - Added `inflateRaw(input, options?)` implementing full RFC 1951 inflate: stored (`00`), fixed Huffman (`01`), and dynamic Huffman (`10`) blocks with code-length alphabet `[16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15]`, length codes `257..285`, distance codes `0..29`, overlapping LZ77 copies, strict Huffman validation (oversubscribed, incomplete, missing EOB, invalid lengths), reserved block type `11` rejection, truncation/bad-distance checks, and `maxOutputBytes` zip-bomb guard (default `256 * 1024 * 1024`, throwing `ChdfError("E-VALUE", ...)`).
   - Added `gunzipSync(input, options?)` implementing RFC 1952 GZIP: single- and multi-member streams, magic `0x1f 0x8b`, method `8`, reserved flag rejection, `FEXTRA`/`FNAME`/`FCOMMENT`/`FHCRC` (header CRC-16) handling, IEEE CRC-32 validation, `ISIZE` mod 2^32 validation, trailing-garbage rejection, and cumulative `maxOutputBytes` guard.
   - Added `inflateAvroDeflate(input, options?)`: delegates to `gunzipSync()` when input starts with `0x1f 0x8b` (which can never begin a valid raw RFC 1951 stream because `BTYPE=11` is reserved) and `inflateRaw()` otherwise.
   - All lookup tables (`deflateTables`, `crc32Table`) are lazily initialized with zero top-level side effects, and neither `src/index.ts` nor `src/arrow.ts` imports the new helpers, keeping `core.gzip` and `arrow.gzip` strictly **+0 B**.

2. **Codec wiring across lake, parquet, and edge builds:**
   - `tools/build.ts` and `demo/build.ts` (`hyparquet-compressors-alias` / `chdf-edge-codecs`): expose `gunzip = (input) => inflateAvroDeflate(input)` and `decompressGzip = (input, outputLength) => gunzipSync(input, outputLength !== undefined ? { maxOutputBytes: outputLength } : undefined)`.
   - `src/parquet.ts`: wire `PARQUET_COMPRESSORS.GZIP` to `gunzipSync(input, { maxOutputBytes: outputLength })` and fall back to `gunzipSync` in `decompressGzipAsync` when `DecompressionStream` is unavailable.
   - `src/lake.ts`: fall back to `gunzipSync` in `decompressGzipBytes` when `DecompressionStream` is unavailable and remove the stale `deflate` match from the `E-CAPABILITY` error mapper (keeping unsupported codecs such as `BROTLI` and Avro `snappy` throwing `E-CAPABILITY`).
   - Updated `docs/object-storage-and-iceberg.md` Section 5.

**Evidence.**
- `test/parquet.test.ts`: round-trips `node:zlib` `deflateRawSync` (`level: 0, 1, 6, 9`), hand-crafted fixed Huffman overlapping LZ77 copies, multi-block fixed-to-stored byte alignment, `gzipSync` with `FEXTRA`/`FNAME`/`FCOMMENT`/`FHCRC`, concatenated multi-member gzip, `inflateAvroDeflate` raw & gzip-wrapped, non-zero `byteOffset` subarrays, malformed RFC 1951/1952 rejection (`E-VALUE`), zip-bomb `maxOutputBytes` guard, `decompressGzipAsync` without `DecompressionStream`, and direct synchronous `hyparquet` GZIP page decode via `PARQUET_COMPRESSORS.GZIP`.
- `test/lake.test.ts`: end-to-end `openIcebergTable()` reading real `deflateRawSync`- and `gzipSync`-compressed Avro manifest lists and manifest files (plus gzipped metadata with `DecompressionStream` absent), and verifying Avro `snappy` still throws `E-CAPABILITY`.
- `tools/build.ts --verify`: neutral edge smoke test (`process`, `Buffer`, `global`, and `DecompressionStream` removed) reads a deflate-compressed Iceberg v2 manifest list and manifest file and decodes GZIP via `PARQUET_COMPRESSORS.GZIP` and `decompressGzipAsync`.

**Consequences.**
- Deflate-compressed Iceberg Avro manifests and synchronous GZIP Parquet pages now work in zero-server edge/browser runtimes without Web `DecompressionStream`, Wasm, or `node:*` imports.
- Pure RFC 1951 + RFC 1952 codec size (minified, excluding shared `src/errors.ts`): `6,019 B` raw / **`2,666 B` gzip** (`11,037 B` raw / `5,110 B` gzip including `src/errors.ts`).
- Entry-point sizes (before -> after): `dist/lake.js` `133,331 B` / `30,454 B` gz -> `134,254 B` / `30,601 B` gz (`+147 B` gz); `dist/parquet.js` `38,790 B` / `9,661 B` gz -> `38,585 B` / `9,589 B` gz (`-72 B` gz); codec body resides in shared `src/compress.ts` chunk `dist/chunks/chunk-SFZXC7A7.js` (`44,059 B` raw / `10,027 B` gz unminified).
- Bundled `src/index.ts` (`core.gzip`: `520,759 B`, pinned `520,600 B`, `+0.0%`) and `src/arrow.ts` (`arrow.gzip`: `44,206 B`, pinned `44,083 B`, `+0.3%`) contain zero deflate/GZIP symbols (**+0 B** from this change; the small baseline delta on `main` @ `7e06616` reflects `@uwdata/flechette` 2.9.0 from `a196f7b`).
- `BROTLI` Parquet pages and non-deflate Avro codecs (such as `snappy`) continue to throw `E-CAPABILITY` and escalate cleanly via `adaptiveExecute()`.
