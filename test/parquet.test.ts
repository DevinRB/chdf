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
import { gzipSync, zstdCompressSync } from "node:zlib";
import { ByteWriter, ParquetWriter } from "hyparquet-writer/src/index.js";
import { runCli } from "../src/cli.ts";
import { decodeLz4Block, decodeLz4Hadoop, decodeZstd } from "../src/compress.ts";
import { isDateValue, isDecimalValue, isInstantValue } from "../src/dtype.ts";
import { ChdfError } from "../src/errors.ts";
import { catalog, count, loadPlan, t, tableRef } from "../src/index.ts";
import { snapshotOf, table } from "./snapshots.ts";
import {
  PARQUET_COMPRESSORS,
  parquetToLocal,
  readParquet,
  readParquetMetadata,
  writeParquet,
} from "../src/parquet.ts";
import { DateValueImpl, DecimalValueImpl, InstantValueImpl } from "../src/result.ts";
import { fromRows } from "../src/io.ts";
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

test("L4, L10 [unit]: src/compress.ts decodeLz4Block, decodeLz4Hadoop, and decodeZstd handle valid streams and reject corruption", () => {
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

test("L5, L10 [unit]: writeParquet -> readParquetMetadata -> readParquet -> parquetToLocal round-trips types and nulls losslessly", async () => {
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

test("L4, L10 [unit]: readParquet() decodes ZSTD, LZ4_RAW, LZ4 (Hadoop), and GZIP (Web DecompressionStream) pages", async () => {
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
      rowGroupSize: 20,
      pageSize: 64,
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

  // Sync GZIP entry in PARQUET_COMPRESSORS fails loudly with E-CAPABILITY
  assert.throws(
    () => PARQUET_COMPRESSORS["GZIP"]!(new Uint8Array(0), 0),
    (e: unknown) => e instanceof ChdfError && e.code === "E-CAPABILITY",
  );
});

test("L10 [unit]: readParquet() uses HTTP Range requests with column projection, row-group pruning, and HEAD 403 fallback", async () => {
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
    return new Response(slice, {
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

test("L8, L10 [unit]: basin(), basinCatalogEndpoint(), and basinCatalogDDL() validate identifiers and emit L8-safe SQL/DDL", () => {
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

test("L8, L10 [unit]: pullIcebergRestCatalog() speaks all 4 Iceberg REST endpoints with Bearer, OAuth2, and WebCrypto AWS SigV4", async () => {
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

test("L8 [unit]: chdf pull --iceberg-rest runs serverless without ClickHouse server or chdb", async () => {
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

test("§13, L12 [unit]: advise() emits A-FEDERATED-JOIN, A-REMOTE-PUSHDOWN, and A-HIVE-PRUNING-MISSED with negative controls and loadPlan parity", () => {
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
