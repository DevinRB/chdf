// Tests for Wave F4 (#749, ADR 0246):
// - Shared pure-TS codecs in src/compress.ts (LZ4 block, Hadoop LZ4, RFC 8878 Zstd, GZIP via DecompressionStream)
// - @chdf/chdf/parquet round-trip, lossless ChDtype mapping, column projection, HTTP Range row-group pruning
// - Cloudflare Basin Catalog helpers & serverless pullIcebergRestCatalog() (Bearer, OAuth2, WebCrypto SigV4)
// - chdf pull --iceberg-rest CLI (zero ClickHouse server required)
// - Federated & lake advisories (A-FEDERATED-JOIN, A-REMOTE-PUSHDOWN, A-HIVE-PRUNING-MISSED) + loadPlan parity

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { deflateRawSync, gzipSync, zstdCompressSync } from "node:zlib";
import { ByteWriter, ParquetWriter } from "hyparquet-writer/src/index.js";
import { parquetRead } from "hyparquet/src/index.js";
import { runCli } from "../src/cli.ts";
import {
  decodeLz4Block,
  decodeLz4Hadoop,
  decodeZstd,
  gunzipSync,
  inflateAvroDeflate,
  inflateRaw,
} from "../src/compress.ts";
import { isDateValue, isDecimalValue, isInstantValue } from "../src/dtype.ts";
import { ChdfError } from "../src/errors.ts";
import { catalog, count, loadPlan, t, tableRef } from "../src/index.ts";
import { snapshotOf, table } from "./snapshots.ts";
import {
  PARQUET_COMPRESSORS,
  decompressGzipAsync,
  parquetToLocal,
  readParquet,
  readParquetMetadata,
  writeParquet,
} from "../src/parquet.ts";
import { DateValueImpl, DecimalValueImpl, InstantValueImpl } from "../src/result.ts";
import { fromArrow, fromRows } from "../src/io.ts";
import {
  basin,
  basinCatalogDDL,
  basinCatalogEndpoint,
  icebergS3,
  postgres,
  pullIcebergRestCatalog,
  r2,
  s3,
  typesOf,
} from "../src/sources.ts";

/** Minimal valid literal-only raw LZ4 block encoder for unit/Parquet tests. */
function encodeLz4LiteralOnlyBlock(input: Uint8Array): Uint8Array {
  if (input.byteLength === 0) return new Uint8Array(0);
  const out: number[] = [];
  if (input.byteLength < 15) {
    out.push(input.byteLength << 4);
  } else {
    out.push(0xf0);
    let rem = input.byteLength - 15;
    while (rem >= 255) {
      out.push(255);
      rem -= 255;
    }
    out.push(rem);
  }
  for (let i = 0; i < input.byteLength; i++) out.push(input[i]!);
  return new Uint8Array(out);
}

/** Encode a minimal Hadoop LZ4 framed stream `[u32be outLen][u32be inLen][rawBlock]`. */
function encodeLz4HadoopChunks(input: Uint8Array, chunkSize = 16): Uint8Array {
  const parts: Uint8Array[] = [];
  let total = 0;
  for (let off = 0; off < input.byteLength; off += chunkSize) {
    const slice = input.subarray(off, Math.min(input.byteLength, off + chunkSize));
    const compressed = encodeLz4LiteralOnlyBlock(slice);
    const hdr = new Uint8Array(8);
    const view = new DataView(hdr.buffer);
    view.setUint32(0, slice.byteLength, false);
    view.setUint32(4, compressed.byteLength, false);
    parts.push(hdr, compressed);
    total += hdr.byteLength + compressed.byteLength;
  }
  const out = new Uint8Array(total);
  let p = 0;
  for (const part of parts) {
    out.set(part, p);
    p += part.byteLength;
  }
  return out;
}

/** Minimal RFC 8878 Zstd raw-block frame encoder (fallback if zlib.zstdCompressSync is absent). */
function encodeZstdFrame(input: Uint8Array): Uint8Array {
  if (typeof zstdCompressSync === "function") {
    return new Uint8Array(zstdCompressSync(input));
  }
  const maxBlock = 128 * 1024;
  const parts: Uint8Array[] = [];
  const hdr = new Uint8Array(5);
  new DataView(hdr.buffer).setUint32(0, 0xfd2fb528, true);
  hdr[4] = 0x20; // single segment + 1-byte FCS (only for <=255) -> use 4-byte FCS below
  const fhdr = new Uint8Array(9);
  const fdv = new DataView(fhdr.buffer);
  fdv.setUint32(0, 0xfd2fb528, true);
  fhdr[4] = 0x80; // fcsFlag = 2 (4 bytes), singleSeg = 0
  fhdr[5] = 0; // window descriptor
  fdv.setUint32(5, input.byteLength, true);
  const hdrFull = new Uint8Array(10);
  const dv = new DataView(hdrFull.buffer);
  dv.setUint32(0, 0xfd2fb528, true);
  hdrFull[4] = 0x80;
  hdrFull[5] = 0;
  dv.setUint32(6, input.byteLength, true);
  parts.push(hdrFull);
  if (input.byteLength === 0) {
    parts.push(new Uint8Array([1, 0, 0]));
  } else {
    for (let off = 0; off < input.byteLength; off += maxBlock) {
      const end = Math.min(input.byteLength, off + maxBlock);
      const len = end - off;
      const last = end === input.byteLength ? 1 : 0;
      const bh = last | (0 << 1) | (len << 3);
      parts.push(new Uint8Array([bh & 0xff, (bh >>> 8) & 0xff, (bh >>> 16) & 0xff]));
      parts.push(input.subarray(off, end));
    }
  }
  const total = parts.reduce((s, p) => s + p.byteLength, 0);
  const out = new Uint8Array(total);
  let pos = 0;
  for (const p of parts) {
    out.set(p, pos);
    pos += p.byteLength;
  }
  return out;
}

test("L4, L10 [fixture]: src/compress.ts decodeLz4Block, decodeLz4Hadoop, and decodeZstd handle valid streams and reject corruption", () => {
  const sample = new TextEncoder().encode("ABCD".repeat(40));
  // Raw LZ4 block with match copy (overlapping offset = 4, litLen = 4, matchLen = 156 -> 15 + 137)
  const rawMatch = new Uint8Array([
    0x4f, // litLen=4, matchLenBase=15+4=19
    65, 66, 67, 68, // "ABCD"
    4, 0, // offset = 4
    137, // extra matchLen = 137 -> total 19 + 137 = 156 -> 4 + 156 = 160
  ]);
  assert.deepEqual(decodeLz4Block(rawMatch, 160), sample);

  // Literal-only long varint (> 270 bytes)
  const longText = new TextEncoder().encode("hello-parquet-lz4-".repeat(20));
  assert.deepEqual(decodeLz4Block(encodeLz4LiteralOnlyBlock(longText), longText.byteLength), longText);

  // Empty block
  assert.equal(decodeLz4Block(new Uint8Array(0), 0).byteLength, 0);

  // Bounds / corruption checks
  assert.throws(() => decodeLz4Block(new Uint8Array([1, 2]), 0), (e: unknown) => e instanceof ChdfError && e.code === "E-STREAM-TRUNCATED");
  assert.throws(() => decodeLz4Block(rawMatch, 159), (e: unknown) => e instanceof ChdfError && e.code === "E-STREAM-TRUNCATED");
  assert.throws(() => decodeLz4Block(rawMatch, 161), (e: unknown) => e instanceof ChdfError && e.code === "E-STREAM-TRUNCATED");
  assert.throws(() => decodeLz4Block(new Uint8Array([0x10, 65, 0, 0]), 5), (e: unknown) => e instanceof ChdfError && e.code === "E-STREAM-TRUNCATED");
  assert.throws(() => decodeLz4Block(new Uint8Array(0), -1), (e: unknown) => e instanceof ChdfError && e.code === "E-STREAM-TRUNCATED");

  // Hadoop framed LZ4 multi-chunk
  const hadoop = encodeLz4HadoopChunks(longText, 32);
  assert.deepEqual(decodeLz4Hadoop(hadoop, longText.byteLength), longText);
  // Raw fallback under LZ4 codec
  assert.deepEqual(decodeLz4Hadoop(rawMatch, 160), sample);

  // Zstd round-trip
  const zstdBytes = encodeZstdFrame(longText);
  assert.deepEqual(decodeZstd(zstdBytes, longText.byteLength), longText);
});

test("L5, L10 [fixture]: writeParquet -> readParquetMetadata -> readParquet -> parquetToLocal round-trips types and nulls losslessly", async () => {
  const inputTable = fromRows(
    [
      {
        id: 1n,
        u64: 18_446_744_073_709_551_615n,
        n32: -42,
        px: 192.5,
        flag: true,
        sym: "AAPL",
        dt: new DateValueImpl(20454), // 2026-01-01
        ts: new InstantValueImpl(1_767_225_600_123_456n, 6, "UTC"),
        amt: new DecimalValueImpl(1234567890123456789n, 6),
        uid: "550e8400-e29b-41d4-a716-446655440000",
        note: "first",
      },
      {
        id: 2n,
        u64: 7n,
        n32: 0,
        px: 400.25,
        flag: false,
        sym: "SPY",
        dt: new DateValueImpl(20455),
        ts: new InstantValueImpl(1_767_225_601_999_999n, 6, "UTC"),
        amt: new DecimalValueImpl(-987654n, 6),
        uid: "6ba7b810-9dad-11d1-80b4-00c04fd430c8",
        note: null,
      },
    ],
    {
      columns: {
        id: t.Int64,
        u64: t.UInt64,
        n32: t.Int32,
        px: t.Float64,
        flag: t.Bool,
        sym: t.String,
        dt: t.Date32,
        ts: t.DateTime64(6, "UTC"),
        amt: t.Decimal(24, 6),
        uid: t.UUID,
        note: t.Nullable(t.String),
      },
    },
  );

  for (const codec of ["UNCOMPRESSED", "SNAPPY"] as const) {
    const pqBytes = writeParquet(inputTable, {
      codec,
      kvMetadata: { "chdf:test": "wave-f4" },
    });
    const meta = await readParquetMetadata(pqBytes);
    assert.equal(meta.numRows, 2);
    assert.equal(meta.numRowGroups, 1);
    assert.equal(meta.keyValueMetadata?.["chdf:test"], "wave-f4");
    assert.equal(meta.columns.length, 11);
    assert.equal(meta.columns.find((c) => c.name === "u64")?.typeText, "UInt64");
    assert.equal(meta.columns.find((c) => c.name === "amt")?.typeText, "Decimal(24, 6)");
    assert.equal(meta.columns.find((c) => c.name === "note")?.nullable, true);
    assert.equal(meta.columns.find((c) => c.name === "note")?.codec, codec);

    const outTable = await readParquet(pqBytes, { metadata: meta });
    assert.equal(outTable.numRows, 2);
    const rows = [...outTable.rows()] as Record<string, unknown>[];
    assert.equal(rows[0]!["id"], 1n);
    assert.equal(rows[0]!["u64"], 18_446_744_073_709_551_615n);
    assert.equal(rows[0]!["n32"], -42);
    assert.equal(rows[0]!["px"], 192.5);
    assert.equal(rows[0]!["flag"], true);
    assert.equal(rows[0]!["sym"], "AAPL");
    assert.ok(isDateValue(rows[0]!["dt"]) && rows[0]!["dt"].days === 20454);
    assert.ok(isInstantValue(rows[0]!["ts"]) && rows[0]!["ts"].ticks === 1_767_225_600_123_456n && rows[0]!["ts"].precision === 6);
    assert.ok(isDecimalValue(rows[0]!["amt"]) && rows[0]!["amt"].unscaled === 1234567890123456789n && rows[0]!["amt"].scale === 6);
    assert.equal(rows[0]!["uid"], "550e8400-e29b-41d4-a716-446655440000");
    assert.equal(rows[0]!["note"], "first");
    assert.equal(rows[1]!["note"], null);
    assert.ok(isDecimalValue(rows[1]!["amt"]) && rows[1]!["amt"].unscaled === -987654n);

    // Local analytics via parquetToLocal()
    const agg = (await parquetToLocal(pqBytes))
      .filter((r) => (r as Record<string, any>).px.gt(200))
      .agg((r) => ({ n: count(), total: (r as Record<string, any>).px.sum() }))
      .collect();
    const aggRow = [...agg.rows()][0] as Record<string, unknown>;
    assert.equal(aggRow["n"], 1n);
    assert.equal(aggRow["total"], 400.25);
  }

  // Plain row-array writeParquet()
  const plainPq = writeParquet([
    { k: "a", v: 10 },
    { k: "b", v: null },
  ]);
  const plainTbl = await readParquet(plainPq);
  assert.deepEqual([...plainTbl.rows()], [
    { k: "a", v: 10 },
    { k: "b", v: null },
  ]);

  // Unknown projected column throws E-NAME
  await assert.rejects(
    () => readParquet(plainPq, { columns: ["missing_col"] }),
    (e: unknown) => e instanceof ChdfError && e.code === "E-NAME",
  );
});

test("L4, L10 [fixture]: readParquet() decodes ZSTD, LZ4_RAW, LZ4 (Hadoop), and GZIP (Web DecompressionStream) pages", async () => {
  const rowCount = 40;
  const columnData = [
    { name: "id", data: Array.from({ length: rowCount }, (_, i) => i) },
    { name: "label", data: Array.from({ length: rowCount }, (_, i) => `item_${i % 5}_${"x".repeat(12)}`) },
  ];
  const schema = [
    { name: "root", num_children: 2 },
    { name: "id", type: "INT32" as const, repetition_type: "REQUIRED" as const },
    { name: "label", type: "BYTE_ARRAY" as const, converted_type: "UTF8" as const, repetition_type: "REQUIRED" as const },
  ];

  const writeWithCodec = (
    codec: "ZSTD" | "LZ4_RAW" | "LZ4" | "GZIP",
    compress: (bytes: Uint8Array) => Uint8Array,
  ): Uint8Array => {
    const writer = new ByteWriter();
    const pw = new ParquetWriter({
      writer,
      schema,
      codec,
      compressors: {
        SNAPPY: (input) => input,
        [codec]: compress,
      },
    });
    pw.write({ columnData, rowGroupSize: 20, pageSize: 64 });
    pw.finish();
    return writer.getBytes();
  };

  const cases: readonly [string, Uint8Array][] = [
    ["ZSTD", writeWithCodec("ZSTD", (b) => encodeZstdFrame(b))],
    ["LZ4_RAW", writeWithCodec("LZ4_RAW", (b) => encodeLz4LiteralOnlyBlock(b))],
    ["LZ4", writeWithCodec("LZ4", (b) => encodeLz4HadoopChunks(b, 24))],
    ["GZIP", writeWithCodec("GZIP", (b) => new Uint8Array(gzipSync(b)))],
  ];

  for (const [label, bytes] of cases) {
    const meta = await readParquetMetadata(bytes);
    assert.equal(meta.numRows, rowCount, `${label} numRows`);
    assert.equal(meta.columns[0]?.codec, label, `${label} codec metadata`);
    const tbl = await readParquet(bytes);
    assert.equal(tbl.numRows, rowCount, `${label} decoded rows`);
    const rows = [...tbl.rows()] as Record<string, unknown>[];
    assert.equal(rows[0]!["id"], 0, `${label} row 0 id`);
    assert.equal(rows[39]!["id"], 39, `${label} row 39 id`);
    assert.equal(rows[7]!["label"], "item_2_xxxxxxxxxxxx", `${label} row 7 label`);
  }

  // Sync GZIP entry in PARQUET_COMPRESSORS decodes RFC 1952 GZIP pages synchronously and guards output length
  const samplePlain = new TextEncoder().encode("sync-gzip-parquet-page-".repeat(16));
  const sampleGz = new Uint8Array(gzipSync(samplePlain));
  assert.deepEqual(PARQUET_COMPRESSORS["GZIP"]!(sampleGz, samplePlain.byteLength), samplePlain);
  assert.throws(
    () => PARQUET_COMPRESSORS["GZIP"]!(sampleGz, 8),
    (e: unknown) => e instanceof ChdfError && e.code === "E-VALUE",
  );

  // Also verify hyparquet calls PARQUET_COMPRESSORS.GZIP directly when bypassing readParquet's async pre-pass
  const gzipPq = cases.find(([label]) => label === "GZIP")![1];
  const directRows = await new Promise<Record<string, unknown>[]>((resolve, reject) => {
    parquetRead({
      file: {
        byteLength: gzipPq.byteLength,
        slice: (s, e) => gzipPq.slice(s, e ?? gzipPq.byteLength).buffer,
      },
      rowFormat: "object",
      utf8: true,
      compressors: PARQUET_COMPRESSORS,
      onComplete: (res) => resolve(res as Record<string, unknown>[]),
    }).catch(reject);
  });
  assert.equal(directRows.length, rowCount);
  assert.equal(directRows[0]!["id"], 0);
  assert.equal(directRows[39]!["id"], 39);
  assert.equal(directRows[7]!["label"], "item_2_xxxxxxxxxxxx");
});

function testCrc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.byteLength; i++) {
    crc ^= bytes[i]!;
    for (let k = 0; k < 8; k++) crc = (crc & 1) !== 0 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function buildCustomGzip(
  plain: Uint8Array,
  opts: {
    readonly extra?: Uint8Array;
    readonly name?: string;
    readonly comment?: string;
    readonly headerCrc?: boolean;
    readonly corruptHeaderCrc?: boolean;
  } = {},
): Uint8Array {
  const flg =
    (opts.extra ? 0x04 : 0) |
    (opts.name !== undefined ? 0x08 : 0) |
    (opts.comment !== undefined ? 0x10 : 0) |
    (opts.headerCrc ? 0x02 : 0);
  const enc = new TextEncoder();
  const parts: number[] = [0x1f, 0x8b, 8, flg, 0, 0, 0, 0, 0, 255];
  if (opts.extra) {
    parts.push(opts.extra.byteLength & 0xff, (opts.extra.byteLength >>> 8) & 0xff, ...opts.extra);
  }
  if (opts.name !== undefined) parts.push(...enc.encode(opts.name), 0);
  if (opts.comment !== undefined) parts.push(...enc.encode(opts.comment), 0);
  if (opts.headerCrc) {
    const hcrc = (testCrc32(new Uint8Array(parts)) & 0xffff) ^ (opts.corruptHeaderCrc ? 0x0001 : 0);
    parts.push(hcrc & 0xff, (hcrc >>> 8) & 0xff);
  }
  const rawDeflate = deflateRawSync(plain);
  const crc = testCrc32(plain);
  const isize = plain.byteLength >>> 0;
  const trailer = new Uint8Array(8);
  const tv = new DataView(trailer.buffer);
  tv.setUint32(0, crc, true);
  tv.setUint32(4, isize, true);
  const out = new Uint8Array(parts.length + rawDeflate.byteLength + 8);
  out.set(parts, 0);
  out.set(rawDeflate, parts.length);
  out.set(trailer, parts.length + rawDeflate.byteLength);
  return out;
}

/** Encode a single fixed-Huffman block using a raw bit writer for targeted edge-case tests. */
function packBits(pairs: readonly (readonly [value: number, bits: number])[]): Uint8Array {
  const bytes: number[] = [];
  let cur = 0;
  let bitCount = 0;
  for (const [val, n] of pairs) {
    for (let i = 0; i < n; i++) {
      cur |= ((val >>> i) & 1) << bitCount;
      bitCount++;
      if (bitCount === 8) {
        bytes.push(cur);
        cur = 0;
        bitCount = 0;
      }
    }
  }
  if (bitCount > 0) bytes.push(cur);
  return new Uint8Array(bytes);
}

test("L4, L10 [fixture]: pure-JS inflateRaw, gunzipSync, and inflateAvroDeflate decode RFC 1951/1952 streams and reject invalid inputs", async () => {
  const enc = new TextEncoder();
  const isValErr = (e: unknown): boolean => e instanceof ChdfError && e.code === "E-VALUE";

  // 1. Empty payload & stored block (level 0)
  const empty = new Uint8Array(0);
  assert.deepEqual(inflateRaw(new Uint8Array(deflateRawSync(empty, { level: 0 }))), empty);
  assert.deepEqual(gunzipSync(new Uint8Array(gzipSync(empty, { level: 0 }))), empty);
  assert.deepEqual(inflateAvroDeflate(new Uint8Array(deflateRawSync(empty, { level: 0 })), { maxOutputBytes: 0 }), empty);

  const storedInput = enc.encode("stored-block-payload-".repeat(20));
  const storedRaw = new Uint8Array(deflateRawSync(storedInput, { level: 0 }));
  assert.deepEqual(inflateRaw(storedRaw), storedInput);

  // 2. Fixed Huffman block (short literal-only + overlapping LZ77 copy built explicitly)
  const shortFixed = enc.encode("hi");
  assert.deepEqual(inflateRaw(new Uint8Array(deflateRawSync(shortFixed, { level: 1 }))), shortFixed);
  // Hand-built fixed Huffman block: BFINAL=1, BTYPE=01, lit 'A'(65 => 0x30+65=0x71, 8b MSB-first),
  // len=6 (code 260 => 0b0000100, 7b MSB-first), dist=1 (code 0 => 0b00000, 5b), EOB 256 (0b0000000, 7b).
  const revBits = (v: number, n: number): number => {
    let r = 0;
    for (let i = 0; i < n; i++) {
      r = (r << 1) | (v & 1);
      v >>>= 1;
    }
    return r;
  };
  const fixedOverlap = packBits([
    [1, 1],
    [1, 2],
    [revBits(0x30 + 65, 8), 8],
    [revBits(260 - 256, 7), 7],
    [0, 5],
    [0, 7],
  ]);
  assert.deepEqual(inflateRaw(fixedOverlap), enc.encode("AAAAAAA"));

  // 3. Dynamic Huffman (level 6 & 9) including overlapping LZ77 copies and mixed literal/match data
  const overlapData = enc.encode("ABCD".repeat(4000) + "X".repeat(5000));
  const dynRich = new Uint8Array(
    Array.from({ length: 65536 }, (_, i) => ((i * 7 + (i >>> 5)) ^ ((i % 13) * 19)) & 0xff),
  );
  for (const data of [overlapData, dynRich]) {
    for (const level of [0, 1, 6, 9] as const) {
      const rawDef = new Uint8Array(deflateRawSync(data, { level }));
      assert.deepEqual(inflateRaw(rawDef), data, `inflateRaw level ${level}`);
      assert.deepEqual(inflateAvroDeflate(rawDef), data, `inflateAvroDeflate raw level ${level}`);
      const gz = new Uint8Array(gzipSync(data, { level }));
      assert.deepEqual(gunzipSync(gz), data, `gunzipSync level ${level}`);
      assert.deepEqual(inflateAvroDeflate(gz), data, `inflateAvroDeflate gzip level ${level}`);
    }
  }

  // Non-zero byteOffset subarray views work identically
  const padded = new Uint8Array(17 + storedRaw.byteLength + 9);
  padded.set(storedRaw, 17);
  assert.deepEqual(inflateRaw(padded.subarray(17, 17 + storedRaw.byteLength)), storedInput);

  // 4. Multi-block stream: fixed Huffman followed by byte-aligned stored block
  // Block 2's 3-bit header (BFINAL=1, BTYPE=00) immediately follows EOB at bit 18 (ending at bit 21 -> 3 padding bits before byte 3).
  const multiBlock = packBits([
    [0, 1], // Block 1 BFINAL=0
    [1, 2], // Block 1 BTYPE=01 (fixed)
    [revBits(0x30 + 66, 8), 8], // 'B'
    [0, 7], // EOB (ends at bit 18)
    [1, 1], // Block 2 BFINAL=1
    [0, 2], // Block 2 BTYPE=00 (stored; byte-aligns to byte 3)
  ]);
  const storedTail = new Uint8Array([0x02, 0x00, 0xfd, 0xff, 0x43, 0x44]); // LEN=2, NLEN=~2, "CD"
  const combined = new Uint8Array(multiBlock.byteLength + storedTail.byteLength);
  combined.set(multiBlock, 0);
  combined.set(storedTail, multiBlock.byteLength);
  assert.deepEqual(inflateRaw(combined), enc.encode("BCD"));

  // 5. GZIP optional headers (FEXTRA, FNAME, FCOMMENT, FHCRC) & multi-member concatenation
  const hdrPayload = enc.encode("rfc1952-optional-headers-".repeat(10));
  const customGz = buildCustomGzip(hdrPayload, {
    extra: new Uint8Array([0x41, 0x50, 0x02, 0x00, 0xaa, 0xbb]),
    name: "manifest.avro",
    comment: "chdf-test-comment",
    headerCrc: true,
  });
  assert.deepEqual(gunzipSync(customGz), hdrPayload);

  const m1 = new Uint8Array(gzipSync(enc.encode("member-one:")));
  const m2 = new Uint8Array(gzipSync(enc.encode("member-two")));
  const multiGz = new Uint8Array(m1.byteLength + m2.byteLength);
  multiGz.set(m1, 0);
  multiGz.set(m2, m1.byteLength);
  assert.deepEqual(gunzipSync(multiGz), enc.encode("member-one:member-two"));
  assert.throws(() => gunzipSync(multiGz, { maxOutputBytes: 15 }), isValErr);

  // 6. Malformed RFC 1951 streams reject with E-VALUE
  assert.throws(() => inflateRaw(new Uint8Array(0)), isValErr);
  assert.throws(() => inflateRaw(new Uint8Array([0x07])), isValErr); // BTYPE = 11
  assert.throws(() => inflateRaw(new Uint8Array([0x01, 0x02, 0x00, 0x00, 0x00])), isValErr); // bad NLEN
  assert.throws(() => inflateRaw(storedRaw.subarray(0, storedRaw.byteLength - 3)), isValErr); // truncated stored
  assert.throws(() => inflateRaw(new Uint8Array([0x05])), isValErr); // truncated dynamic header
  // Dynamic Huffman with oversubscribed code-length tree (2 code lengths of 1 + 1 of 1)
  const oversubCl = packBits([
    [1, 1],
    [2, 2],
    [0, 5], // numLit = 257
    [0, 5], // numDist = 1
    [0, 4], // numCl = 4 (symbols 16, 17, 18, 0)
    [1, 3],
    [1, 3],
    [1, 3],
    [0, 3],
  ]);
  assert.throws(() => inflateRaw(oversubCl), isValErr);
  // Fixed Huffman bad distance > output size (empty output, len=3, dist=1)
  const badDist = packBits([
    [1, 1],
    [1, 2],
    [revBits(257 - 256, 7), 7],
    [0, 5],
    [0, 7],
  ]);
  assert.throws(() => inflateRaw(badDist), isValErr);

  // 7. Malformed RFC 1952 GZIP streams reject with E-VALUE
  const validGz = new Uint8Array(gzipSync(enc.encode("integrity-check-payload")));
  assert.throws(() => gunzipSync(validGz.subarray(0, 5)), isValErr); // truncated header
  assert.throws(() => gunzipSync(validGz.subarray(0, validGz.byteLength - 2)), isValErr); // truncated trailer
  const badMagic = validGz.slice();
  badMagic[0] = 0x00;
  assert.throws(() => gunzipSync(badMagic), isValErr);
  const badMethod = validGz.slice();
  badMethod[2] = 9;
  assert.throws(() => gunzipSync(badMethod), isValErr);
  const badFlg = validGz.slice();
  badFlg[3] = 0x20;
  assert.throws(() => gunzipSync(badFlg), isValErr);
  const badCrc = validGz.slice();
  badCrc[badCrc.byteLength - 8] = (badCrc[badCrc.byteLength - 8]! ^ 0xff);
  assert.throws(() => gunzipSync(badCrc), isValErr);
  const badIsize = validGz.slice();
  badIsize[badIsize.byteLength - 1] = (badIsize[badIsize.byteLength - 1]! ^ 0x01);
  assert.throws(() => gunzipSync(badIsize), isValErr);
  const badHdrCrc = buildCustomGzip(hdrPayload, { headerCrc: true, corruptHeaderCrc: true });
  assert.throws(() => gunzipSync(badHdrCrc), isValErr);
  const trailingGarbage = new Uint8Array(validGz.byteLength + 3);
  trailingGarbage.set(validGz, 0);
  trailingGarbage.set([1, 2, 3], validGz.byteLength);
  assert.throws(() => gunzipSync(trailingGarbage), isValErr);

  // 8. Zip-bomb maxOutputBytes guard
  const bomb = new Uint8Array(deflateRawSync(new Uint8Array(100_000)));
  const bombGz = new Uint8Array(gzipSync(new Uint8Array(100_000)));
  assert.throws(() => inflateRaw(bomb, { maxOutputBytes: 1024 }), isValErr);
  assert.throws(() => gunzipSync(bombGz, { maxOutputBytes: 1024 }), isValErr);
  assert.throws(() => inflateAvroDeflate(bomb, { maxOutputBytes: 1024 }), isValErr);
  assert.throws(() => inflateAvroDeflate(bombGz, { maxOutputBytes: 1024 }), isValErr);
  assert.throws(() => inflateRaw(bomb, { maxOutputBytes: -1 }), isValErr);

  // 9. decompressGzipAsync falls back to pure-JS gunzipSync when DecompressionStream is absent
  const prevDS = (globalThis as { DecompressionStream?: unknown }).DecompressionStream;
  Object.defineProperty(globalThis, "DecompressionStream", { value: undefined, configurable: true, writable: true });
  try {
    assert.deepEqual(await decompressGzipAsync(validGz), enc.encode("integrity-check-payload"));
  } finally {
    Object.defineProperty(globalThis, "DecompressionStream", { value: prevDS, configurable: true, writable: true });
  }
});

test("L10 [fixture]: readParquet() uses HTTP Range requests with column projection, row-group pruning, and HEAD 403 fallback", async () => {
  const rows = Array.from({ length: 120 }, (_, i) => ({
    id: i,
    keep: `k_${i}`,
    heavy: "Z".repeat(200) + `_${i}`,
  }));
  const pqBytes = writeParquet(rows, { rowGroupSize: 20 });
  const totalBytes = pqBytes.byteLength;

  const ranges: string[] = [];
  let headCount = 0;
  let totalFetched = 0;

  const mockFetch = (async (_url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const method = (init?.method ?? "GET").toUpperCase();
    const hdrs = new Headers(init?.headers);
    if (method === "HEAD") {
      headCount++;
      // Simulate signed S3 URL forbidding HEAD so GET bytes=0-0 Content-Range fallback is exercised
      return new Response(null, { status: 403 });
    }
    const range = hdrs.get("range");
    assert.ok(range, "expected HTTP Range header");
    ranges.push(range);
    const m = /^bytes=(\d+)-(\d+)$/.exec(range);
    assert.ok(m, `unexpected Range format: ${range}`);
    const start = Number(m[1]);
    const end = Math.min(totalBytes - 1, Number(m[2]));
    const slice = pqBytes.subarray(start, end + 1);
    totalFetched += slice.byteLength;
    return new Response(slice.slice(), {
      status: 206,
      headers: {
        "content-range": `bytes ${start}-${end}/${totalBytes}`,
        "content-length": String(slice.byteLength),
      },
    });
  }) as typeof globalThis.fetch;

  const tbl = await readParquet("https://example.invalid/events.parquet", {
    columns: ["id", "keep"],
    rowStart: 40,
    rowEnd: 60,
    fetch: mockFetch,
    initialFetchSize: 1024,
  });

  assert.equal(headCount, 1);
  assert.ok(ranges.length >= 2, `expected multiple Range requests, got ${ranges.length}`);
  assert.ok(totalFetched < totalBytes, `expected Range pruning (${totalFetched} B < ${totalBytes} B)`);
  assert.equal(tbl.numRows, 20);
  assert.deepEqual(tbl.columns.map((c) => c.name), ["id", "keep"]);
  const outRows = [...tbl.rows()] as Record<string, unknown>[];
  assert.equal(outRows[0]!["id"], 40);
  assert.equal(outRows[19]!["keep"], "k_59");
});

test("L8, L10 [fixture]: basin(), basinCatalogEndpoint(), and basinCatalogDDL() validate identifiers and emit L8-safe SQL/DDL", () => {
  assert.equal(basinCatalogEndpoint("acc123", "my-lake"), "https://catalog.cloudflarestorage.com/acc123/my-lake");
  assert.throws(() => basinCatalogEndpoint("bad/account", "lake"), (e: unknown) => e instanceof ChdfError && e.code === "E-NAME");
  assert.throws(() => basinCatalogEndpoint("acc123", "bad bucket"), (e: unknown) => e instanceof ChdfError && e.code === "E-NAME");

  const ddl = basinCatalogDDL({
    database: "r2_cat",
    accountId: "acc123",
    bucket: "my-lake",
    namedCollection: "basin_creds",
  });
  assert.match(ddl, /CREATE DATABASE `r2_cat`/);
  assert.match(ddl, /ENGINE = DataLakeCatalog\('https:\/\/catalog\.cloudflarestorage\.com\/acc123\/my-lake', basin_creds\)/);
  assert.match(ddl, /catalog_type = 'rest'/);
  assert.throws(
    () => basinCatalogDDL({ database: "d", accountId: "acc", bucket: "b", namedCollection: "nc", token: "tok" }),
    (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE",
  );

  const frame = basin({
    accountId: "acc123",
    bucket: "my-lake",
    namespace: "prod",
    table: "orders",
    columns: { id: t.UInt64, amt: t.Float64 },
  });
  assert.match(frame.sql().sql, /FROM `my_lake`\.`prod\.orders`/);
});

test("L8, L10 [fixture]: pullIcebergRestCatalog() speaks all 4 Iceberg REST endpoints with Bearer, OAuth2, and WebCrypto AWS SigV4", async () => {
  const mkMockFetch = (
    seen: { url: string; method: string; headers: Headers; body?: string }[],
    options: { requirePrefix?: boolean; oauth?: boolean } = {},
  ): typeof globalThis.fetch =>
    (async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const u = String(url);
      const method = (init?.method ?? "GET").toUpperCase();
      const headers = new Headers(init?.headers);
      const entry: { url: string; method: string; headers: Headers; body?: string } = {
        url: u,
        method,
        headers,
        ...(typeof init?.body === "string" ? { body: init.body } : {}),
      };
      seen.push(entry);

      const parsed = new URL(u);
      const path = parsed.pathname.replace(/^\/iceberg(?=\/)/, "");
      if (options.oauth && path === "/v1/oauth/tokens" && method === "POST") {
        return Response.json({ access_token: "oauth-tok-123", token_type: "bearer" });
      }
      if (path === "/v1/config") {
        return Response.json({ defaults: options.requirePrefix ? { prefix: "lake" } : {} });
      }
      const pfx = options.requirePrefix ? "/v1/lake" : "/v1";
      if (path === `${pfx}/namespaces`) {
        return Response.json({ namespaces: [["prod", "finance"], ["ignored"]] });
      }
      if (path === `${pfx}/namespaces/${encodeURIComponent("prod\x1ffinance")}/tables`) {
        return Response.json({ identifiers: [{ namespace: ["prod", "finance"], name: "trades" }] });
      }
      if (path === `${pfx}/namespaces/${encodeURIComponent("prod\x1ffinance")}/tables/trades`) {
        return Response.json({
          "metadata-location": "s3://lake/metadata/00001.json",
          metadata: {
            location: "s3://lake/prod/finance/trades",
            "current-schema-id": 1,
            schemas: [
              {
                "schema-id": 1,
                fields: [
                  { id: 1, name: "trade_id", required: true, type: "long" },
                  { id: 2, name: "sym", required: true, type: "string" },
                  { id: 3, name: "price", required: false, type: "decimal(18, 4)" },
                  { id: 4, name: "ts", required: true, type: "timestamptz" },
                  { id: 5, name: "day", required: true, type: "date" },
                  { id: 6, name: "tags", required: false, type: { type: "list", "element-id": 7, element: "string", "element-required": true } },
                  { id: 8, name: "meta", required: false, type: { type: "map", "key-id": 9, key: "string", "value-id": 10, value: "double", "value-required": false } },
                  { id: 11, name: "pair", required: false, type: { type: "struct", fields: [{ id: 12, name: "a", required: true, type: "int" }] } },
                ],
              },
            ],
            "default-spec-id": 0,
            "partition-specs": [{ "spec-id": 0, fields: [{ "source-id": 5, name: "day", transform: "identity" }] }],
          },
        });
      }
      return new Response("Not found", { status: 404 });
    }) as typeof globalThis.fetch;

  // 1. Bearer token + prefix from /v1/config + namespace filter
  const bearerSeen: { url: string; method: string; headers: Headers; body?: string }[] = [];
  const snap = await pullIcebergRestCatalog({
    url: "https://polaris.example.invalid",
    warehouse: "wh_main",
    namespaces: ["prod.finance"],
    token: "secret-bearer",
    pulledAt: "2027-01-01T00:00:00Z",
    fetch: mkMockFetch(bearerSeen, { requirePrefix: true }),
  });
  assert.equal(bearerSeen.length, 4);
  assert.ok(bearerSeen[0]!.url.endsWith("/v1/config?warehouse=wh_main"));
  assert.ok(bearerSeen.every((r) => r.headers.get("authorization") === "Bearer secret-bearer"));
  assert.equal(snap.tables.length, 1);
  const tb = snap.tables[0]!;
  assert.equal(tb.database, "prod_finance");
  assert.equal(tb.table, "trades");
  assert.equal(tb.columns.find((c) => c.name === "price")?.typeText, "Nullable(Decimal(18, 4))");
  assert.equal(tb.columns.find((c) => c.name === "ts")?.typeText, "DateTime64(6, 'UTC')");
  assert.equal(tb.columns.find((c) => c.name === "day")?.keys.partition, true);
  assert.equal(tb.columns.find((c) => c.name === "tags")?.typeText, "Array(String)");
  assert.equal(tb.columns.find((c) => c.name === "meta")?.typeText, "Map(String, Nullable(Float64))");
  const dts = typesOf(snap, { typeName: "Lake" });
  assert.match(dts, /prod_finance/);
  assert.match(dts, /trades/);

  // 2. OAuth2 client credentials
  const oauthSeen: { url: string; method: string; headers: Headers; body?: string }[] = [];
  await pullIcebergRestCatalog({
    url: "https://polaris.example.invalid",
    namespaces: ["prod.finance"],
    auth: { kind: "oauth2", clientId: "cid", clientSecret: "csec", scope: "PRINCIPAL_ROLE:ALL" },
    fetch: mkMockFetch(oauthSeen, { oauth: true }),
  });
  assert.equal(oauthSeen[0]!.method, "POST");
  assert.match(oauthSeen[0]!.body ?? "", /grant_type=client_credentials/);
  assert.equal(oauthSeen[1]!.headers.get("authorization"), "Bearer oauth-tok-123");

  // 3. WebCrypto AWS SigV4
  const sigv4Seen: { url: string; method: string; headers: Headers; body?: string }[] = [];
  await pullIcebergRestCatalog({
    url: "https://s3tables.us-east-1.amazonaws.com/iceberg",
    namespaces: ["prod.finance"],
    auth: {
      kind: "sigv4",
      region: "us-east-1",
      accessKeyId: "AKIAEXAMPLE",
      secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
      sessionToken: "sess-tok",
    },
    now: new Date("2027-01-01T00:00:00Z"),
    fetch: mkMockFetch(sigv4Seen),
  });
  const authHdr = sigv4Seen[0]!.headers.get("authorization") ?? "";
  assert.match(authHdr, /^AWS4-HMAC-SHA256 Credential=AKIAEXAMPLE\/20270101\/us-east-1\/s3tables\/aws4_request, SignedHeaders=/);
  assert.match(authHdr, /Signature=[0-9a-f]{64}$/);
  assert.equal(sigv4Seen[0]!.headers.get("x-amz-date"), "20270101T000000Z");
  assert.equal(sigv4Seen[0]!.headers.get("x-amz-security-token"), "sess-tok");
  assert.equal(
    sigv4Seen[0]!.headers.get("x-amz-content-sha256"),
    "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
  );
});

test("L8 [fixture]: chdf pull --iceberg-rest runs serverless without ClickHouse server or chdb", async () => {
  const seenAuth: string[] = [];
  const server = createServer((req, res) => {
    seenAuth.push(req.headers.authorization ?? "");
    const u = new URL(req.url ?? "/", "http://127.0.0.1");
    res.setHeader("content-type", "application/json");
    if (u.pathname === "/v1/config") {
      res.end(JSON.stringify({ defaults: { prefix: "cat" } }));
      return;
    }
    if (u.pathname === "/v1/cat/namespaces") {
      res.end(JSON.stringify({ namespaces: [["analytics"]] }));
      return;
    }
    if (u.pathname === "/v1/cat/namespaces/analytics/tables") {
      res.end(JSON.stringify({ identifiers: [{ namespace: ["analytics"], name: "events" }] }));
      return;
    }
    if (u.pathname === "/v1/cat/namespaces/analytics/tables/events") {
      res.end(
        JSON.stringify({
          metadata: {
            "current-schema-id": 0,
            schemas: [{ "schema-id": 0, fields: [{ id: 1, name: "id", required: true, type: "long" }] }],
          },
        }),
      );
      return;
    }
    res.statusCode = 404;
    res.end("{}");
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as { port: number };
  const tmpDir = mkdtempSync(join(tmpdir(), "chdf-iceberg-cli-"));
  const prevEnv = process.env["CHDF_TEST_ICEBERG_TOKEN"];
  process.env["CHDF_TEST_ICEBERG_TOKEN"] = "env-secret-tok";

  try {
    const outJson = join(tmpDir, "catalog.json");
    const outDts = join(tmpDir, "catalog.d.ts");
    const out: string[] = [];
    const err: string[] = [];
    const code = await runCli(
      [
        "pull",
        "--iceberg-rest",
        `http://127.0.0.1:${addr.port}`,
        "--warehouse",
        "wh1",
        "--env",
        "CHDF_TEST_ICEBERG_TOKEN",
        "--namespace",
        "analytics",
        "--out",
        outJson,
        "--types",
        outDts,
        "--now",
        "2027-01-01T00:00:00Z",
        "--json",
      ],
      {
        stdout: (s) => out.push(s),
        stderr: (s) => err.push(s),
        disableChdb: true,
      },
    );
    assert.equal(code, 0, err.join("\n"));
    const parsed = JSON.parse(out.join("")) as { ok: boolean; tables: number };
    assert.equal(parsed.ok, true);
    assert.equal(parsed.tables, 1);
    assert.ok(seenAuth.every((a) => a === "Bearer env-secret-tok"));
    const snap = JSON.parse(readFileSync(outJson, "utf8")) as { tables: { database: string; table: string }[] };
    assert.equal(snap.tables[0]?.database, "analytics");
    assert.equal(snap.tables[0]?.table, "events");
    assert.match(readFileSync(outDts, "utf8"), /events/);
  } finally {
    if (prevEnv === undefined) delete process.env["CHDF_TEST_ICEBERG_TOKEN"];
    else process.env["CHDF_TEST_ICEBERG_TOKEN"] = prevEnv;
    server.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("§13, L12 [fixture]: advise() emits A-FEDERATED-JOIN, A-REMOTE-PUSHDOWN, and A-HIVE-PRUNING-MISSED with negative controls and loadPlan parity", () => {
  const localOrders = tableRef("analytics", "orders", { id: t.UInt64, amt: t.Float64 });
  const pgUsers = postgres({ namedCollection: "pg_ro", table: "users", columns: { id: t.UInt64, email: t.String } });
  const pgOrders = postgres({ namedCollection: "pg_ro", table: "pg_orders", columns: { id: t.UInt64, amt: t.Float64 } });
  const s3HiveNoSetting = s3("https://bucket.s3.amazonaws.com/events/year=2026/month=*/*.parquet", {
    auth: { kind: "nosign" },
    columns: { year: t.Int32, sym: t.String },
  });
  const s3HiveWithSetting = s3("https://bucket.s3.amazonaws.com/events/year=2026/month=*/*.parquet", {
    auth: { kind: "nosign" },
    hivePartitioning: true,
    columns: { year: t.Int32, sym: t.String },
  });
  const s3Plain = s3("https://bucket.s3.amazonaws.com/events.parquet", {
    auth: { kind: "nosign" },
    columns: { id: t.UInt64 },
  });
  const iceUnfiltered = icebergS3({
    url: "https://bucket.s3.amazonaws.com/ice/trades",
    auth: { kind: "nosign" },
    columns: { dt: t.Date32, px: t.Float64 },
  });
  const r2Hive = r2({
    accountId: "acc123",
    bucket: "lake",
    key: "dt=2027-01-01/*.parquet",
    auth: { kind: "nosign" },
    columns: { dt: t.String },
  });

  const cat = catalog(snapshotOf([table("analytics", "orders", [["id", "UInt64"], ["amt", "Float64"]])])) as unknown as {
    frame(p: unknown): { advise(): readonly { readonly code: string }[] };
  };

  // 1. A-FEDERATED-JOIN positive + negative controls
  const fedJoin = localOrders.join(pgUsers, { on: ["id"] });
  assert.ok(fedJoin.advise().some((a) => a.code === "A-FEDERATED-JOIN"));
  // loadPlan round-trip (L12)
  assert.ok(cat.frame(loadPlan(fedJoin.toIR(), { mode: "trusted" })).advise().some((a) => a.code === "A-FEDERATED-JOIN"));
  // Heterogeneous remote + remote
  assert.ok(pgUsers.join(s3Plain, { on: ["id"] }).advise().some((a) => a.code === "A-FEDERATED-JOIN"));
  // Negative controls: semiJoin, pre-aggregated right side, same single source kind
  assert.equal(localOrders.semiJoin(pgUsers, { on: ["id"] }).advise().some((a) => a.code === "A-FEDERATED-JOIN"), false);
  const pgAgg = pgUsers.groupBy("id").agg(() => ({ n: count() }));
  assert.equal(localOrders.join(pgAgg, { on: ["id"] }).advise().some((a) => a.code === "A-FEDERATED-JOIN"), false);
  assert.equal(pgUsers.join(pgOrders, { on: ["id"] }).advise().some((a) => a.code === "A-FEDERATED-JOIN"), false);

  // 2. A-REMOTE-PUSHDOWN positive + negative controls
  const badPred = pgUsers.filter((r) => r.email.str.match("^a@b"));
  assert.ok(badPred.advise().some((a) => a.code === "A-REMOTE-PUSHDOWN"));
  assert.ok(pgOrders.filter((r) => r.amt.add(1).gt(10)).advise().some((a) => a.code === "A-REMOTE-PUSHDOWN"));
  assert.ok(cat.frame(loadPlan(badPred.toIR(), { mode: "trusted" })).advise().some((a) => a.code === "A-REMOTE-PUSHDOWN"));
  // Negative control: simple comparison is pushdownable
  assert.equal(pgUsers.filter((r) => r.id.gt(10n)).advise().some((a) => a.code === "A-REMOTE-PUSHDOWN"), false);

  // 3. A-HIVE-PRUNING-MISSED positive + negative controls
  assert.ok(s3HiveNoSetting.advise().some((a) => a.code === "A-HIVE-PRUNING-MISSED"));
  assert.ok(s3HiveNoSetting.filter((r) => r.year.eq(2026)).advise().some((a) => a.code === "A-HIVE-PRUNING-MISSED"));
  assert.ok(s3HiveWithSetting.advise().some((a) => a.code === "A-HIVE-PRUNING-MISSED"));
  assert.ok(r2Hive.advise().some((a) => a.code === "A-HIVE-PRUNING-MISSED"));
  assert.ok(iceUnfiltered.advise().some((a) => a.code === "A-HIVE-PRUNING-MISSED"));
  assert.ok(cat.frame(loadPlan(s3HiveNoSetting.toIR(), { mode: "trusted" })).advise().some((a) => a.code === "A-HIVE-PRUNING-MISSED"));
  // Negative controls
  assert.equal(s3HiveWithSetting.filter((r) => r.year.eq(2026)).advise().some((a) => a.code === "A-HIVE-PRUNING-MISSED"), false);
  assert.equal(s3Plain.advise().some((a) => a.code === "A-HIVE-PRUNING-MISSED"), false);
  assert.equal(iceUnfiltered.filter((r) => r.px.gt(10)).advise().some((a) => a.code === "A-HIVE-PRUNING-MISSED"), false);
});

test("L5 [fixture]: (#790) raw non-UTF8 binary/WKB BYTE_ARRAY round-trips losslessly through writeParquet -> readParquet -> getBytes() and Table.toArrow()", async () => {
  const wkbPoint = new Uint8Array(21);
  const view = new DataView(wkbPoint.buffer);
  view.setUint8(0, 1);
  view.setUint32(1, 1, true);
  view.setFloat64(5, -122.4194, true);
  view.setFloat64(13, 37.7749, true);
  const rawBadUtf8 = new Uint8Array([0xff, 0xfe, 0x80, 0x00, 0xc0, 0xaf, 0x42]);

  const bytes = writeParquet([
    { id: 1, wkb: wkbPoint, payload: rawBadUtf8, label: "sf" },
    { id: 2, wkb: null, payload: new Uint8Array([0x01, 0x81, 0x02]), label: "oak" },
  ]);

  const tbl = await readParquet(bytes);
  assert.equal(tbl.numRows, 2);
  assert.deepEqual(tbl.col("wkb").getBytes(0), wkbPoint);
  assert.equal(tbl.col("wkb").getBytes(1), null);
  assert.deepEqual(tbl.col("payload").getBytes(0), rawBadUtf8);
  assert.deepEqual(tbl.col("payload").getBytes(1), new Uint8Array([0x01, 0x81, 0x02]));
  assert.equal(tbl.col("label").get(0), "sf");

  // Re-write directly from Table (detects non-UTF8 via getBytes) + binaryColumns override
  const rewritten = writeParquet(tbl, { binaryColumns: ["wkb"] });
  const tbl2 = await readParquet(rewritten);
  assert.deepEqual(tbl2.col("wkb").getBytes(0), wkbPoint);
  assert.deepEqual(tbl2.col("payload").getBytes(0), rawBadUtf8);
  assert.equal(tbl2.col("label").get(1), "oak");

  // Table.toArrow() emits Binary (not Utf8 replacement chars) for non-UTF8 payload columns
  const arrowBytes = tbl2.toArrow();
  assert.ok(arrowBytes.byteLength > 0);
  const decoded = await fromArrow(arrowBytes);
  assert.deepEqual(decoded.col("wkb").getBytes(0), wkbPoint);
  assert.deepEqual(decoded.col("payload").getBytes(0), rawBadUtf8);
});

test("L5 [fixture]: (#790) nested Parquet LIST, MAP, STRUCT (with nested Decimal) round-trip through readParquet, parquetToLocal, and toArrow with null composite safety", async () => {
  const bytes = writeParquet([
    {
      id: 1,
      tags: ["geo", "parquet"],
      attrs: new Map<string, bigint>([["pop", 880_000n], ["zip", 94103n]]),
      detail: { note: "sf", score: new DecimalValueImpl(12345n, 2) },
    },
    {
      id: 2,
      tags: null,
      attrs: null,
      detail: null,
    },
  ]);

  const meta = await readParquetMetadata(bytes);
  assert.match(meta.columns.find((c) => c.name === "tags")!.typeText, /^Array\(/);
  assert.match(meta.columns.find((c) => c.name === "attrs")!.typeText, /^Map\(/);
  assert.match(meta.columns.find((c) => c.name === "detail")!.typeText, /^Tuple\(/);

  const tbl = await readParquet(bytes);
  assert.equal(tbl.numRows, 2);
  assert.deepEqual(tbl.col("tags").get(0), ["geo", "parquet"]);
  assert.deepEqual(tbl.col("tags").get(1), []);
  assert.equal((tbl.col("attrs").get(0) as Map<string, bigint>).get("pop"), 880_000n);
  assert.equal((tbl.col("attrs").get(1) as Map<string, bigint>).size, 0);
  const det0 = tbl.col("detail").get(0) as readonly [string, unknown];
  assert.equal(det0[0], "sf");
  assert.ok(isDecimalValue(det0[1]) ? det0[1].unscaled === 12345n && det0[1].scale === 2 : det0[1] === 12345n);

  const det1 = tbl.col("detail").get(1) as readonly [unknown, unknown];
  assert.equal(det1[0], null);
  assert.equal(det1[1], null);

  // LocalFrame operations over nested Array / Map / Tuple columns
  const lf = await parquetToLocal(bytes);
  const projected = lf
    .select((r) => ({
      id: r.id!,
      tag_len: r.tags!.arr.len(),
      pop: r.attrs!.at("pop"),
      note: r.detail!.tupleAt(1),
    }))
    .collect();
  assert.equal(projected.col("tag_len").get(0), 2n);
  assert.equal(projected.col("tag_len").get(1), 0n);
  assert.equal(projected.col("pop").get(0), 880_000n);
  assert.equal(projected.col("note").get(0), "sf");
});

test("L5, L10 [fixture]: (#790) GeoParquet 1.1 metadata, reordered covering.bbox field resolution (Polars #31090), antimeridian wrap, and zero Range fetches for pruned row groups", async () => {
  const makePtWkb = (lon: number, lat: number): Uint8Array => {
    const buf = new ArrayBuffer(21);
    const v = new DataView(buf);
    v.setUint8(0, 1);
    v.setUint32(1, 1, true);
    v.setFloat64(5, lon, true);
    v.setFloat64(13, lat, true);
    return new Uint8Array(buf);
  };

  // Intentionally reorder bbox struct fields to (ymax, xmax, ymin, xmin) to prove name-based lookup!
  const bytes = writeParquet(
    [
      // Row group 0: San Francisco
      { id: 1, geometry: makePtWkb(-122.4, 37.8), bbox: { ymax: 37.9, xmax: -122.3, ymin: 37.7, xmin: -122.5 } },
      // Row group 1: Tokyo / Fiji (near antimeridian)
      { id: 2, geometry: makePtWkb(175.0, -17.5), bbox: { ymax: -17.0, xmax: 176.0, ymin: -18.0, xmin: 174.0 } },
      // Row group 2: New York
      { id: 3, geometry: makePtWkb(-74.0, 40.7), bbox: { ymax: 40.8, xmax: -73.9, ymin: 40.6, xmin: -74.1 } },
    ],
    {
      rowGroupSize: 1,
      binaryColumns: ["geometry"],
      geo: {
        version: "1.1.0",
        primaryColumn: "geometry",
        columns: {
          geometry: {
            encoding: "WKB",
            geometryTypes: ["Point"],
            edges: "planar",
            covering: {
              bbox: {
                xmin: ["bbox", "xmin"],
                ymin: ["bbox", "ymin"],
                xmax: ["bbox", "xmax"],
                ymax: ["bbox", "ymax"],
              },
            },
          },
        },
      },
    },
  );

  const meta = await readParquetMetadata(bytes);
  assert.equal(meta.geo?.version, "1.1.0");
  assert.equal(meta.geo?.primaryColumn, "geometry");
  assert.deepEqual(meta.geo?.columns["geometry"]?.covering?.bbox?.xmin, ["bbox", "xmin"]);
  assert.equal(meta.rowGroups.length, 3);
  assert.equal(meta.rowGroups[0]!.statistics?.["bbox.xmin"]?.minValue, -122.5);
  assert.equal(meta.rowGroups[0]!.statistics?.["bbox.xmax"]?.maxValue, -122.3);

  // Track byte ranges fetched when querying SF bbox only (row groups 1 & 2 must NOT be fetched).
  const fetchedRanges: [number, number][] = [];
  const asyncBuf = {
    byteLength: bytes.byteLength,
    slice(start: number, end?: number): ArrayBuffer {
      const hi = end ?? bytes.byteLength;
      fetchedRanges.push([start, hi]);
      return bytes.slice(start, hi).buffer;
    },
  };

  const sfTable = await readParquet(asyncBuf, {
    metadata: meta,
    columns: ["id", "geometry"],
    bbox: [-123.0, 37.0, -122.0, 38.5],
  });
  assert.deepEqual(sfTable.col("id").toArray(), [1]);
  assert.deepEqual(sfTable.col("geometry").getBytes(0), makePtWkb(-122.4, 37.8));

  // Verify row group 1 and 2 byte ranges were never touched.
  const rg1Start = Number(meta.raw.row_groups[1]!["columns"][0]["meta_data"]["data_page_offset"]);
  assert.ok(fetchedRanges.every(([, hi]) => hi <= rg1Start), `expected zero fetches in RG1/RG2, got ${JSON.stringify(fetchedRanges)} vs rg1Start=${rg1Start}`);

  // Antimeridian query [170, -20, -170, 20] must match row group 1 (lon=175.0) and prune RG0 & RG2!
  const amTable = await readParquet(bytes, {
    metadata: meta,
    columns: ["id"],
    bbox: [170, -20, -170, 20],
  });
  assert.deepEqual(amTable.col("id").toArray(), [2]);

  // Empty bbox miss returns 0 rows cleanly.
  const emptyTable = await readParquet(bytes, {
    metadata: meta,
    columns: ["id"],
    bbox: [0, 0, 10, 10],
  });
  assert.equal(emptyTable.numRows, 0);
});
