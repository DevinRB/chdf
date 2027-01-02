// Wave H6 Issue #813: Ergonomics, validation, parity, lake/chdb polish, pack consistency,
// and Proof-Carrying BI UX bridge tests (L1, L5, L8, L10, L11, L12).

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import vm from "node:vm";
import { ByteWriter, parquetWriteBuffer } from "hyparquet-writer";
import { writeDataManifest, writeDeleteManifest } from "icebird/src/write/manifest.js";
import { writeManifestList } from "icebird/src/write/manifest-list.js";
import { serializeValue } from "icebird/src/write/serde.js";
import { defineAudienceView, defineChdfExploreElement, renderAudienceHtml, renderAudienceHtmlAsync } from "../src/audience.ts";
import { connectLocal } from "../src/chdb.ts";
import { defineTable } from "../src/ddl.ts";
import { ChdfError } from "../src/errors.ts";
import { fromCsv, fromTsv, toMarkdown } from "../src/io.ts";
import { catalog, count, createModel, fn, t, tableRef, toLocal as local } from "../src/index.ts";
import { adaptiveExecute, type AdaptiveBudget } from "../src/lake.ts";
import { createMcpServer } from "../src/mcp.ts";
import { buildMcpAppExplorerHtml } from "../src/mcp-app-ui.ts";
import { macro } from "../src/packs/macro.ts";
import { ops } from "../src/packs/ops.ts";
import { qf } from "../src/packs/qf.ts";
import { decompressGzipAsync, parquetToLocal, readParquet, readParquetMetadata, writeParquet } from "../src/parquet.ts";
import { snapshotOf } from "../src/pull.ts";
import {
  createTableReceipt,
  createTableReceiptAsync,
  GENESIS_RECEIPT_HASH,
  hashPayload,
  verifyTableReceipt,
  verifyTableReceiptAsync,
} from "../src/receipt.ts";
import {
  basin,
  basinCatalogDDL,
  catalogTable,
  deltaLake,
  file as fileSource,
  frameFromSource,
  fromStandardSchema,
  iceberg,
  icebergS3,
  mysql,
  postgres,
  r2,
  s3,
  s3Tables,
  s3TablesCatalogDDL,
  sqlite,
  url as urlSource,
} from "../src/sources.ts";

function isErrCode(code: string): (e: unknown) => boolean {
  return (e: unknown) => e instanceof ChdfError && e.code === code;
}

// ============================================================================
// 1. Strict Unknown-Option Validation via `given()` (src/io.ts, src/parquet.ts, src/sources.ts)
// ============================================================================

test("L8, L10 [fixture]: fromCsv, fromTsv, and toMarkdown reject unknown options with E-TYPE while accepting valid options", () => {
  const csv = "a,b\n1,hello\n2,world\n";
  const okCsv = fromCsv(csv, { header: true, columns: { a: t.Int64, b: t.String }, trim: true });
  assert.equal(okCsv.numRows, 2);
  const okTsv = fromTsv("a\tb\n1\tx\n", { header: true, nullValues: ["NA"] });
  assert.equal(okTsv.numRows, 1);
  assert.ok(toMarkdown(okCsv, { maxRows: 1 }).includes("| a | b |"));

  assert.throws(() => fromCsv(csv, { headers: false } as never), isErrCode("E-TYPE"));
  assert.throws(() => fromCsv(csv, { schema: { a: t.Int64 } } as never), isErrCode("E-TYPE"));
  assert.throws(() => fromTsv("a\tb\n1\t2\n", { sep: "\t" } as never), isErrCode("E-TYPE"));
  assert.throws(() => toMarkdown(okCsv, { limit: 1 } as never), isErrCode("E-TYPE"));
});

test("L8, L10 [fixture]: Parquet read/write/metadata/gzip helpers reject unknown options with E-TYPE", async () => {
  const srcTbl = local(
    [
      { id: 1, name: "alpha" },
      { id: 2, name: "beta" },
    ],
    { id: t.Int32, name: t.String },
  ).collect();
  const bytes = writeParquet(srcTbl);
  const meta = await readParquetMetadata(bytes);
  assert.equal(meta.numRows, 2);
  const tbl = await readParquet(bytes, { columns: ["id"] });
  assert.equal(tbl.numRows, 2);
  const lf = await parquetToLocal(bytes, { columns: ["name"] });
  assert.equal(lf.collect().numRows, 2);

  await assert.rejects(() => readParquet(bytes, { column: ["id"] } as never), isErrCode("E-TYPE"));
  await assert.rejects(() => readParquetMetadata(bytes, { columns: ["id"] } as never), isErrCode("E-TYPE"));
  await assert.rejects(() => parquetToLocal(bytes, { batchSize: 10 } as never), isErrCode("E-TYPE"));
  assert.throws(() => writeParquet(srcTbl, { compressionLevel: 9 } as never), isErrCode("E-TYPE"));
  await assert.rejects(
    () => decompressGzipAsync(new Uint8Array([0x1f, 0x8b]), { maxBytes: 100 } as never),
    isErrCode("E-TYPE"),
  );
});

test("L8, L10 [fixture]: source helpers reject unknown options and nested auth/timeTravel typos with E-TYPE", async () => {
  const conn = await connectLocal();
  try {
    const anyConn = conn as never;
    const cols = { id: t.UInt64 };

    await assert.rejects(() => fileSource(anyConn, "a.parquet", { columns: cols, fmt: "Parquet" } as never), isErrCode("E-TYPE"));
    await assert.rejects(() => urlSource(anyConn, "https://example.com/a.parquet", { columns: cols, headerss: {} } as never), isErrCode("E-TYPE"));
    await assert.rejects(() => s3(anyConn, "https://bucket.s3.amazonaws.com/a.parquet", { columns: cols, region: "us-east-1" } as never), isErrCode("E-TYPE"));
    await assert.rejects(() => r2(anyConn, { accountId: "acct", bucket: "b", key: "k.parquet", columns: cols, extra: 1 } as never), isErrCode("E-TYPE"));
    await assert.rejects(() => sqlite(anyConn, "/tmp/x.db", "t1", { columns: cols, mode: "ro" } as never), isErrCode("E-TYPE"));
    await assert.rejects(() => postgres(anyConn, { host: "127.0.0.1:5432", database: "db", table: "t1", user: "u", columns: cols, ssl: true } as never), isErrCode("E-TYPE"));
    await assert.rejects(() => mysql(anyConn, { host: "127.0.0.1:3306", database: "db", table: "t1", user: "u", columns: cols, ssl: true } as never), isErrCode("E-TYPE"));
    await assert.rejects(() => iceberg(anyConn, { url: "https://bucket.s3.amazonaws.com/t/", columns: cols, snapshotId: "1" } as never), isErrCode("E-TYPE"));
    await assert.rejects(() => icebergS3(anyConn, { url: "https://bucket.s3.amazonaws.com/t/", columns: cols, snapshotId: "1" } as never), isErrCode("E-TYPE"));
    await assert.rejects(() => deltaLake(anyConn, { url: "https://bucket.s3.amazonaws.com/d/", columns: cols, version: 1 } as never), isErrCode("E-TYPE"));
    await assert.rejects(
      () => s3Tables(anyConn, { database: "cat", namespace: "ns", table: "t1", columns: cols, snapshotId: "123" } as never),
      isErrCode("E-TYPE"),
    );
    await assert.rejects(
      () => catalogTable(anyConn, { database: "cat", table: "t1", columns: cols, snapshotId: "123" } as never),
      isErrCode("E-TYPE"),
    );
    await assert.rejects(
      () => basin(anyConn, { accountId: "acct1234", bucket: "my-bucket", database: "r2cat", namespace: "ns", table: "t1", columns: cols, snapshotId: "123" } as never),
      isErrCode("E-TYPE"),
    );
    // Nested auth & timeTravel typos
    await assert.rejects(
      () =>
        s3(anyConn, "https://bucket.s3.amazonaws.com/a.parquet", {
          columns: cols,
          auth: { kind: "static", accessKeyId: "k", secretKey: "s" } as never,
        }),
      isErrCode("E-TYPE"),
    );
    await assert.rejects(
      () =>
        iceberg(anyConn, {
          url: "https://bucket.s3.amazonaws.com/t/",
          columns: cols,
          timeTravel: { snapshot: "123" },
        } as never),
      isErrCode("E-TYPE"),
    );
    assert.throws(
      () =>
        s3TablesCatalogDDL({
          database: "cat",
          bucketArn: "arn:aws:s3tables:us-east-1:123456789012:bucket/my-bucket",
          badOpt: true,
        } as never),
      isErrCode("E-TYPE"),
    );
    assert.throws(
      () =>
        basinCatalogDDL({
          database: "r2cat",
          accountId: "acct1234",
          bucket: "my-bucket",
          badOpt: true,
        } as never),
      isErrCode("E-TYPE"),
    );
    assert.throws(
      () => (frameFromSource as (...args: unknown[]) => unknown)(anyConn, { kind: "file", path: "a.parquet" }, { columns: cols, unknownOpt: 1 }),
      isErrCode("E-TYPE"),
    );
    assert.throws(
      () => (fromStandardSchema as (...args: unknown[]) => unknown)({ "~standard": { vendor: "test", version: 1, validate: () => ({ value: {} }) } }, { bad: 1 }),
      isErrCode("E-TYPE"),
    );
  } finally {
    await conn.disconnect();
  }
});

// ============================================================================
// 2. defineTable() Expression Keys in orderBy / primaryKey + live chdb execution
// ============================================================================

test("L8, L10 [fixture]: defineTable() accepts safe SQL expressions in orderBy/primaryKey, rejects unsafe/unknown keys, and executes on embedded chdb", async () => {
  const eventsTbl = defineTable({
    database: "h6_ddl",
    name: "events",
    engine: "MergeTree",
    columns: {
      tenant_id: t.UInt32,
      user_id: t.UInt64,
      ts: t.DateTime("UTC"),
      lon: t.Float64,
      lat: t.Float64,
    },
    orderBy: ["tenant_id", "toDate(ts)", "user_id"],
    primaryKey: ["tenant_id", "toDate(ts)"],
  });

  const ddl1 = eventsTbl.toDDL({ ifNotExists: true });
  assert.match(ddl1, /PRIMARY KEY \(`tenant_id`, toDate\(`ts`\)\)/);
  assert.match(ddl1, /ORDER BY \(`tenant_id`, toDate\(`ts`\), `user_id`\)/);
  assert.deepEqual(eventsTbl.toTableInfo().sortingKey, ["tenant_id", "toDate(ts)", "user_id"]);
  assert.deepEqual(eventsTbl.toTableInfo().primaryKey, ["tenant_id", "toDate(ts)"]);

  const geoTbl = defineTable({
    database: "h6_ddl",
    name: "geo_points",
    engine: "MergeTree",
    columns: {
      id: t.UInt64,
      lat: t.Float64,
      lon: t.Float64,
    },
    orderBy: "geoToH3(lat, lon, 9)",
  });
  assert.match(geoTbl.toDDL(), /ORDER BY geoToH3\(`lat`, `lon`, 9\)/);

  const hashTbl = defineTable({
    database: "h6_ddl",
    name: "hashed_users",
    engine: "MergeTree",
    columns: { user_id: t.UInt64, score: t.Float64 },
    orderBy: "sipHash64(user_id)",
  });
  assert.match(hashTbl.toDDL(), /ORDER BY sipHash64\(`user_id`\)/);

  // L8 rejections: semicolons, comments, unclosed quotes, DDL keywords, top-level comma, unknown column
  const baseSpec = {
    database: "h6_ddl",
    name: "bad_tbl",
    engine: "MergeTree" as const,
    columns: { tenant_id: t.UInt32, ts: t.DateTime("UTC") },
  };
  assert.throws(() => defineTable({ ...baseSpec, orderBy: "toDate(ts); DROP TABLE x" }), isErrCode("E-NAME"));
  assert.throws(() => defineTable({ ...baseSpec, orderBy: "toDate(ts) -- comment" }), isErrCode("E-NAME"));
  assert.throws(() => defineTable({ ...baseSpec, orderBy: "toDate(ts) /* block */" }), isErrCode("E-NAME"));
  assert.throws(() => defineTable({ ...baseSpec, orderBy: "concat('unclosed, ts)" }), isErrCode("E-TYPE"));
  assert.throws(() => defineTable({ ...baseSpec, orderBy: "DROP TABLE events" }), isErrCode("E-NAME"));
  assert.throws(() => defineTable({ ...baseSpec, orderBy: "tenant_id, toDate(ts)" }), isErrCode("E-TYPE"));
  assert.throws(() => defineTable({ ...baseSpec, orderBy: "toDate(missing_col)" }), isErrCode("E-NAME"));
  assert.throws(() => defineTable({ ...baseSpec, orderBy: "missing_col" }), isErrCode("E-NAME"));
  assert.throws(() => defineTable({ ...baseSpec, orderBy: "tenant_id", primaryKey: "toDate(missing_col)" }), isErrCode("E-NAME"));

  // Verify real embedded chdb execution of both expression-keyed DDL statements
  const conn = await connectLocal({ databases: ["h6_ddl"] });
  try {
    await conn.exec("CREATE DATABASE IF NOT EXISTS h6_ddl");
    await conn.exec("DROP TABLE IF EXISTS h6_ddl.events");
    await conn.exec("DROP TABLE IF EXISTS h6_ddl.geo_points");
    await conn.exec(eventsTbl.toDDL());
    await conn.exec(geoTbl.toDDL());
    await conn.exec("INSERT INTO h6_ddl.events VALUES (1, 100, '2026-06-01 12:00:00', -122.4, 37.7)");
    await conn.exec("INSERT INTO h6_ddl.geo_points VALUES (1, 37.7749, -122.4194), (2, 40.7128, -74.006)");
    await conn.refresh();

    const evRes = await (conn.db["h6_ddl"]!["events"]! as unknown as ReturnType<typeof tableRef>).select("tenant_id", "user_id").collect();
    assert.equal(evRes.numRows, 1);
    assert.equal(evRes.toObjects()[0]!["tenant_id"], 1);

    const geoRes = await (conn.db["h6_ddl"]!["geo_points"]! as unknown as ReturnType<typeof tableRef>).select("id").sortBy("id").collect();
    assert.equal(geoRes.numRows, 2);
    assert.deepEqual(
      geoRes.toObjects().map((r) => Number(r["id"])),
      [1, 2],
    );
  } finally {
    await conn.disconnect();
  }
});

// ============================================================================
// 3. Source API Parity (LocalConnection.s3Tables/catalogTable/basin & Basin options)
// ============================================================================

test("L8, L10 [fixture]: LocalConnection exposes s3Tables/catalogTable/basin and basin() forwards partitionPruning & timeTravel", async () => {
  const conn = await connectLocal();
  try {
    const cols = { id: t.UInt64, amount: t.Float64 };
    const fS3T = await conn.s3Tables({
      database: "aws_cat",
      namespace: "finance",
      table: "trades",
      columns: cols,
      partitionPruning: true,
      timeTravel: { snapshotId: "99" },
    });
    const compiledS3T = fS3T.sql();
    assert.match(compiledS3T.sql, /`aws_cat`\.`finance\.trades`/);
    assert.deepEqual(compiledS3T.settings, [
      ["iceberg_snapshot_id", "99"],
      ["use_iceberg_partition_pruning", "1"],
    ]);

    const fCat = await conn.catalogTable({
      database: "polaris_cat",
      namespace: "core",
      table: "orders",
      columns: cols,
    });
    assert.match(fCat.sql().sql, /`polaris_cat`\.`core\.orders`/);

    const fBasinSnap = await conn.basin({
      accountId: "acct1234",
      bucket: "r2-bucket",
      database: "r2_basin",
      namespace: "analytics",
      table: "events",
      columns: cols,
      partitionPruning: true,
      timeTravel: { snapshotId: "42" },
    });
    const compiledBasinSnap = fBasinSnap.sql();
    assert.match(compiledBasinSnap.sql, /`r2_basin`\.`analytics\.events`/);
    assert.deepEqual(compiledBasinSnap.settings, [
      ["iceberg_snapshot_id", "42"],
      ["use_iceberg_partition_pruning", "1"],
    ]);

    const fBasinTs = await conn.basin({
      accountId: "acct1234",
      bucket: "r2-bucket",
      database: "r2_basin",
      namespace: "analytics",
      table: "events",
      columns: cols,
      partitionPruning: false,
      timeTravel: { timestampMs: 1700000000000 },
    });
    const compiledBasinTs = fBasinTs.sql();
    assert.deepEqual(compiledBasinTs.settings, [["iceberg_timestamp_ms", "1700000000000"]]);
  } finally {
    await conn.disconnect();
  }

  // Disconnected LocalConnection must reject with E-OFFLINE
  await assert.rejects(() => conn.s3Tables({ database: "c", namespace: "n", table: "t", columns: { id: t.UInt64 } }), isErrCode("E-OFFLINE"));
  await assert.rejects(() => conn.catalogTable({ database: "c", namespace: "n", table: "t", columns: { id: t.UInt64 } }), isErrCode("E-OFFLINE"));
  await assert.rejects(() => conn.basin({ accountId: "acct1234", bucket: "b", namespace: "n", table: "t", columns: { id: t.UInt64 } }), isErrCode("E-OFFLINE"));
});

// ============================================================================
// 4. External Tables, chdb, and Iceberg Footer Polish
// ============================================================================

test("L8, L10 [fixture]: dispatchJoinLocal rejects conflicting kind/how options and cross join with non-empty on", () => {
  const left = tableRef("db", "left", { id: t.Int64, ts: t.DateTime("UTC") });
  const rightRows = [{ id: 1, ts: new Date("2026-01-01T00:00:00Z"), label: "x" }];
  const lfLeft = local([{ id: 1, ts: new Date("2026-01-01T00:00:00Z") }], { id: t.Int64, ts: t.DateTime("UTC") });

  assert.throws(
    () => left.joinLocal(rightRows, "id", { kind: "semi", how: "inner" } as never),
    isErrCode("E-TYPE"),
  );
  assert.throws(
    () => left.joinLocal(rightRows, "id", { kind: "left", how: "right" } as never),
    isErrCode("E-TYPE"),
  );
  assert.throws(
    () => left.joinLocal(rightRows, "id", { kind: "cross" } as never),
    isErrCode("E-TYPE"),
  );
  assert.throws(
    () => left.joinLocal(rightRows, "id", { how: "cross" } as never),
    isErrCode("E-TYPE"),
  );
  assert.throws(
    () => lfLeft.joinLocal(rightRows, "id", { kind: "anti", how: "left" } as never),
    isErrCode("E-TYPE"),
  );
  assert.throws(
    () => lfLeft.joinLocal(rightRows, "id", { kind: "cross" } as never),
    isErrCode("E-TYPE"),
  );

  // Valid combinations continue to work
  assert.doesNotThrow(() => left.joinLocal(rightRows, [], { kind: "cross" } as never));
  assert.doesNotThrow(() => left.joinLocal(rightRows, "id", { kind: "inner", how: "inner" } as never));
  assert.doesNotThrow(() => left.joinLocal(rightRows, "id", { kind: "asof", how: "left", time: "ts", tieBreak: "unique" } as never));
});

test("L5, L8 [fixture]: chdb scanExtTableRefs ignores DB qualifiers matching external table names and tryBuildArrowColumns preserves Nullable(T) with 0 nulls", async () => {
  const conn = await connectLocal({ databases: ["lookup"] });
  try {
    await conn.exec("CREATE DATABASE IF NOT EXISTS lookup");
    await conn.exec("DROP TABLE IF EXISTS lookup.orders");
    await conn.exec("CREATE TABLE lookup.orders (id UInt64, amount Float64) ENGINE = MergeTree ORDER BY id");
    await conn.exec("INSERT INTO lookup.orders VALUES (1, 10.5), (2, 20.5)");
    await conn.refresh();

    // External table named `lookup` shares name with database `lookup`!
    // SQL will reference `` `lookup`.`orders` `` AND external table `` `lookup` ``.
    const extRows = local([{ id: 1n, tag: "vip" }], { id: t.UInt64, tag: t.String }).collect();
    const joined = await (conn.db["lookup"]!["orders"]! as unknown as ReturnType<typeof tableRef>)
      .joinLocal(extRows, "id", { name: "lookup", how: "inner" })
      .select("id", "amount", "tag")
      .collect();
    assert.equal(joined.numRows, 1);
    assert.equal(joined.toObjects()[0]!["tag"], "vip");

    // Nullable column with zero nulls must preserve Nullable(...) in ClickHouse Arrow registration
    const nullableTbl = local(
      [
        { id: 1n, score: 42n, note: "present" },
        { id: 2n, score: 99n, note: "also_present" },
      ],
      {
        id: t.UInt64,
        score: t.Nullable(t.Int64),
        note: t.Nullable(t.String),
      },
    ).collect();

    // Inspect ClickHouse runtime column type via joinLocal + fn.toTypeName
    const typedRes = await (conn.db["lookup"]!["orders"]! as unknown as ReturnType<typeof tableRef>)
      .joinLocal(nullableTbl, "id", { how: "inner" })
      .assign((r: any) => ({
        score_type: fn.toTypeName!(r.score).as(t.String),
        note_type: fn.toTypeName!(r.note).as(t.String),
      }))
      .select("id", "score_type", "note_type")
      .sortBy("id")
      .collect();
    assert.equal(typedRes.numRows, 2);
    const first = typedRes.toObjects()[0]!;
    assert.equal(first["score_type"], "Nullable(Int64)");
    assert.equal(first["note_type"], "Nullable(String)");

    // External Table with binary column uses RowBinary directly (skipping arrs materialization)
    const binTbl = local(
      [{ id: 1n, payload: new Uint8Array([1, 2, 3, 4]) }],
      { id: t.UInt64, payload: t.FixedString(4) },
    ).collect();
    const binJoin = await (conn.db["lookup"]!["orders"]! as unknown as ReturnType<typeof tableRef>)
      .joinLocal(binTbl, "id", { how: "inner" })
      .select("id", "amount")
      .collect();
    assert.equal(binJoin.numRows, 1);
    assert.equal(binJoin.toObjects()[0]!["amount"], 10.5);
  } finally {
    await conn.disconnect();
  }
});

test("L5, L10 [fixture]: refineEdgeBudgetFromParquetFooters skips footer fetches when deletes prevent row-group slicing and fetches footers with bounded concurrency", async () => {
  const schema = {
    type: "struct" as const,
    "schema-id": 0,
    fields: [
      { id: 1, name: "id", required: true, type: "int" as const },
      { id: 2, name: "val", required: true, type: "string" as const },
    ],
  };

  function makeStore(delayMs = 0) {
    const files = new Map<string, Uint8Array>();
    const dataRangeRequests: string[] = [];
    let inflight = 0;
    let maxInflight = 0;
    const norm = (u: string): string => {
      const s3Https = /^https:\/\/([^.]+)\.s3(?:\.[^.]+)?\.amazonaws\.com\/(.*)$/.exec(u);
      if (s3Https) return `s3://${s3Https[1]}/${s3Https[2]}`;
      return u;
    };
    const writer = (path: string) => {
      const w = new ByteWriter();
      w.finish = async () => {
        files.set(path, w.getBytes().slice());
      };
      return w;
    };
    const fetchFn: typeof globalThis.fetch = async (input, init) => {
      const urlStr = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const key = files.has(urlStr) ? urlStr : norm(urlStr);
      const bytes = files.get(key);
      if (!bytes) return new Response("not found", { status: 404 });
      const method = (init?.method ?? "GET").toUpperCase();
      const range = new Headers(init?.headers).get("range");
      const isDataParquet = key.includes("/data/") && key.endsWith(".parquet");
      if (isDataParquet && method === "GET") {
        dataRangeRequests.push(`${key}:${range ?? "full"}`);
        inflight++;
        if (inflight > maxInflight) maxInflight = inflight;
        if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
        inflight--;
      }
      if (method === "HEAD") {
        return new Response(null, { status: 200, headers: { "content-length": String(bytes.byteLength) } });
      }
      if (range) {
        const m = /^bytes=(\d+)-(\d*)$/.exec(range);
        if (m) {
          const start = Number(m[1]!);
          const end = m[2] ? Math.min(bytes.byteLength - 1, Number(m[2])) : bytes.byteLength - 1;
          const slice = bytes.subarray(start, end + 1);
          return new Response(new Uint8Array(slice), {
            status: 206,
            headers: {
              "content-range": `bytes ${start}-${end}/${bytes.byteLength}`,
              "content-length": String(slice.byteLength),
            },
          });
        }
      }
      return new Response(new Uint8Array(bytes), { status: 200, headers: { "content-length": String(bytes.byteLength) } });
    };
    return { files, writer, fetch: fetchFn, dataRangeRequests, getMaxInflight: () => maxInflight };
  }

  // Case A: Deletes present + finite rowEnd (no filter, no column projection) -> must NOT fetch Parquet footers!
  {
    const store = makeStore();
    const tableUrl = "s3://test-bucket/h6/deletes_skip";
    const dataPath = `${tableUrl}/data/d0.parquet`;
    const delPath = `${tableUrl}/data/pos0.parquet`;
    const dataBuf = new Uint8Array(
      parquetWriteBuffer({
        columnData: [
          { name: "id", data: Array.from({ length: 40 }, (_, i) => i + 1), type: "INT32" },
          { name: "val", data: Array.from({ length: 40 }, (_, i) => `v_${i}`), type: "STRING" },
        ],
        rowGroupSize: 10,
      }),
    );
    const delBuf = new Uint8Array(
      parquetWriteBuffer({
        columnData: [
          { name: "file_path", data: [dataPath], type: "STRING" },
          { name: "pos", data: [0n], type: "INT64" },
        ],
      }),
    );
    store.files.set(dataPath, dataBuf);
    store.files.set(delPath, delBuf);

    const dataManifest = `${tableUrl}/metadata/m-data.avro`;
    const delManifest = `${tableUrl}/metadata/m-del.avro`;
    const mList = `${tableUrl}/metadata/snap-1.avro`;
    const metaPath = `${tableUrl}/metadata/v1.metadata.json`;

    const dmW = store.writer(dataManifest);
    await writeDataManifest({
      writer: dmW,
      schema: schema as never,
      partitionSpec: { "spec-id": 0, fields: [] },
      snapshotId: 1n,
      dataFiles: [
        {
          content: 0,
          file_path: dataPath,
          file_format: "parquet",
          partition: {},
          record_count: 40n,
          file_size_in_bytes: BigInt(dataBuf.byteLength),
        },
      ] as never,
      formatVersion: 2,
    });
    store.files.set(dataManifest, dmW.getBytes().slice());

    const delW = store.writer(delManifest);
    await writeDeleteManifest({
      writer: delW,
      schema: schema as never,
      partitionSpec: { "spec-id": 0, fields: [] },
      snapshotId: 2n,
      deleteFiles: [
        {
          content: 1,
          file_path: delPath,
          file_format: "parquet",
          partition: {},
          record_count: 1n,
          file_size_in_bytes: BigInt(delBuf.byteLength),
        },
      ] as never,
      formatVersion: 2,
    });
    store.files.set(delManifest, delW.getBytes().slice());

    const mlW = store.writer(mList);
    await writeManifestList({
      writer: mlW,
      snapshotId: 2n,
      sequenceNumber: 2n,
      formatVersion: 2,
      manifests: [
        {
          manifest_path: dataManifest,
          manifest_length: BigInt(store.files.get(dataManifest)!.byteLength),
          partition_spec_id: 0,
          content: 0,
          sequence_number: 1n,
          min_sequence_number: 1n,
          added_snapshot_id: 1n,
          added_files_count: 1,
          existing_files_count: 0,
          deleted_files_count: 0,
          added_rows_count: 40n,
          existing_rows_count: 0n,
          deleted_rows_count: 0n,
        },
        {
          manifest_path: delManifest,
          manifest_length: BigInt(store.files.get(delManifest)!.byteLength),
          partition_spec_id: 0,
          content: 1,
          sequence_number: 2n,
          min_sequence_number: 2n,
          added_snapshot_id: 2n,
          added_files_count: 1,
          existing_files_count: 0,
          deleted_files_count: 0,
          added_rows_count: 1n,
          existing_rows_count: 0n,
          deleted_rows_count: 0n,
        },
      ] as never,
    });
    store.files.set(mList, mlW.getBytes().slice());
    store.files.set(
      metaPath,
      new TextEncoder().encode(
        JSON.stringify({
          "format-version": 2,
          "table-uuid": "00000000-0000-4000-8000-000000000813",
          location: tableUrl,
          "last-sequence-number": 2,
          "last-updated-ms": 1700000000000,
          "last-column-id": 2,
          "current-schema-id": 0,
          schemas: [schema],
          "default-spec-id": 0,
          "partition-specs": [{ "spec-id": 0, fields: [] }],
          "last-partition-id": 999,
          "current-snapshot-id": 2,
          snapshots: [
            { "snapshot-id": 2, "sequence-number": 2, "timestamp-ms": 1700000000000, "manifest-list": mList, summary: { operation: "overwrite" } },
          ],
        }),
      ),
    );

    const budget: AdaptiveBudget = { maxFiles: 10, maxRows: 10, maxBytes: 1024 * 1024 };
    await assert.rejects(
      () =>
        adaptiveExecute(metaPath, undefined, {
          fetch: store.fetch,
          rowStart: 0,
          rowEnd: 5,
          budget,
          onEscalate: "error",
        }),
      isErrCode("E-BUDGET"),
    );
    assert.equal(store.dataRangeRequests.length, 0, "Must skip Parquet footer fetches when deletes prevent row-group slicing");
  }

  // Case B: 8 data files with filter -> footer refinement runs concurrently with bounded cap <= 6 (and > 1).
  {
    const store = makeStore(15);
    const tableUrl = "s3://test-bucket/h6/concurrent_footers";
    const dataFiles: Record<string, unknown>[] = [];
    for (let f = 0; f < 8; f++) {
      const p = `${tableUrl}/data/part_${f}.parquet`;
      const buf = new Uint8Array(
        parquetWriteBuffer({
          columnData: [
            { name: "id", data: Array.from({ length: 20 }, (_, i) => i + 1), type: "INT32" },
            { name: "val", data: Array.from({ length: 20 }, (_, i) => `f${f}_r${i}`), type: "STRING" },
          ],
          rowGroupSize: 10,
        }),
      );
      store.files.set(p, buf);
      dataFiles.push({
        content: 0,
        file_path: p,
        file_format: "parquet",
        partition: {},
        record_count: 20n,
        file_size_in_bytes: BigInt(buf.byteLength),
        lower_bounds: { 1: serializeValue(1, "int")! },
        upper_bounds: { 1: serializeValue(20, "int")! },
      });
    }
    const dataManifest = `${tableUrl}/metadata/m0.avro`;
    const mList = `${tableUrl}/metadata/snap-1.avro`;
    const metaPath = `${tableUrl}/metadata/v1.metadata.json`;
    const dmW = store.writer(dataManifest);
    await writeDataManifest({
      writer: dmW,
      schema: schema as never,
      partitionSpec: { "spec-id": 0, fields: [] },
      snapshotId: 1n,
      dataFiles: dataFiles as never,
      formatVersion: 2,
    });
    store.files.set(dataManifest, dmW.getBytes().slice());
    const mlW = store.writer(mList);
    await writeManifestList({
      writer: mlW,
      snapshotId: 1n,
      sequenceNumber: 1n,
      formatVersion: 2,
      manifests: [
        {
          manifest_path: dataManifest,
          manifest_length: BigInt(store.files.get(dataManifest)!.byteLength),
          partition_spec_id: 0,
          content: 0,
          sequence_number: 1n,
          min_sequence_number: 1n,
          added_snapshot_id: 1n,
          added_files_count: 8,
          existing_files_count: 0,
          deleted_files_count: 0,
          added_rows_count: 160n,
          existing_rows_count: 0n,
          deleted_rows_count: 0n,
        },
      ] as never,
    });
    store.files.set(mList, mlW.getBytes().slice());
    store.files.set(
      metaPath,
      new TextEncoder().encode(
        JSON.stringify({
          "format-version": 2,
          "table-uuid": "00000000-0000-4000-8000-000000000814",
          location: tableUrl,
          "last-sequence-number": 1,
          "last-updated-ms": 1700000000000,
          "last-column-id": 2,
          "current-schema-id": 0,
          schemas: [schema],
          "default-spec-id": 0,
          "partition-specs": [{ "spec-id": 0, fields: [] }],
          "last-partition-id": 999,
          "current-snapshot-id": 1,
          snapshots: [
            { "snapshot-id": 1, "sequence-number": 1, "timestamp-ms": 1700000000000, "manifest-list": mList, summary: { operation: "append" } },
          ],
        }),
      ),
    );

    // Whole scan is 160 rows (> maxRows: 100), but filter id <= 10 prunes second row group of each file down to 80 rows!
    const exec = await adaptiveExecute(metaPath, undefined, {
      fetch: store.fetch,
      filter: { id: { $lte: 10 } },
      budget: { maxFiles: 10, maxRows: 100, maxBytes: 1024 * 1024 },
      onEscalate: "error",
    });
    assert.equal(exec.mode, "edge");
    assert.equal(exec.table.numRows, 80);
    assert.ok(store.getMaxInflight() > 1, `Expected concurrent footer fetches (> 1), got ${store.getMaxInflight()}`);
    assert.ok(store.getMaxInflight() <= 6, `Expected bounded footer concurrency (<= 6), got ${store.getMaxInflight()}`);
  }
});

// ============================================================================
// 5. Cross-Pack on + orderBy Conflict Validation & ops.replicaHealth Zero-Replica Fix
// ============================================================================

test("L10 [fixture]: qf and macro transforms reject simultaneous on and orderBy with E-TYPE", () => {
  const f = tableRef("mkt", "bars", {
    ts: t.DateTime("UTC"),
    sym: t.String,
    price: t.Float64,
    high: t.Float64,
    low: t.Float64,
    ret: t.Float64,
    mkt_ret: t.Float64,
    weight: t.Float64,
    actual: t.Float64,
    expected: t.Float64,
  });

  const checks: readonly (() => unknown)[] = [
    () => qf.drawdown({ value: "price", on: "ts", orderBy: "ts" } as never),
    () => qf.drawdown(f, { value: "price", on: "ts", orderBy: "ts" }),
    () => qf.realizedVol({ price: "price", on: "ts", orderBy: "ts" } as never),
    () => qf.realizedVol(f, { price: "price", on: "ts", orderBy: "ts" }),
    () => qf.volRegime({ price: "price", on: "ts", orderBy: "ts" } as never),
    () => qf.volRegime(f, { price: "price", on: "ts", orderBy: "ts" }),
    () => qf.parkinsonVol({ high: "high", low: "low", on: "ts", orderBy: "ts" } as never),
    () => qf.parkinsonVol(f, { high: "high", low: "low", on: "ts", orderBy: "ts" }),
    () => qf.volTargetWeights({ price: "price", by: "sym", on: "ts", orderBy: "ts" } as never),
    () => qf.volTargetWeights(f, { price: "price", by: "sym", on: "ts", orderBy: "ts" }),
    () => qf.rollingBeta({ assetReturn: "ret", factorReturn: "mkt_ret", on: "ts", orderBy: "ts" } as never),
    () => qf.rollingBeta(f, { assetReturn: "ret", factorReturn: "mkt_ret", on: "ts", orderBy: "ts" }),
    () => qf.rollingSharpe({ returns: "ret", on: "ts", orderBy: "ts" } as never),
    () => qf.rollingSharpe(f, { returns: "ret", on: "ts", orderBy: "ts" }),
    () => qf.rollingSortino({ returns: "ret", on: "ts", orderBy: "ts" } as never),
    () => qf.rollingSortino(f, { returns: "ret", on: "ts", orderBy: "ts" }),
    () => qf.maxDrawdownDuration({ value: "price", on: "ts", orderBy: "ts" } as never),
    () => qf.maxDrawdownDuration(f, { value: "price", on: "ts", orderBy: "ts" }),
    () => qf.portfolioReturns({ returns: "ret", weight: "weight", asset: "sym", on: "ts", orderBy: "ts" } as never),
    () => qf.portfolioReturns(f, { returns: "ret", weight: "weight", asset: "sym", on: "ts", orderBy: "ts" }),
    () => macro.macroSurprise({ actual: "actual", expected: "expected", on: "ts", orderBy: "ts" } as never),
    () => macro.macroSurprise(f, { actual: "actual", expected: "expected", on: "ts", orderBy: "ts" }),
  ];
  for (const fn of checks) {
    assert.throws(fn, isErrCode("E-TYPE"));
  }
});

test("L10 [fixture]: ops.replicaHealth marks total_replicas === 0 && active_replicas === 0 as degraded and unhealthy", async () => {
  const conn = await connectLocal({ databases: ["ops_h6"] });
  try {
    await conn.exec("CREATE DATABASE IF NOT EXISTS ops_h6");
    await conn.exec("DROP TABLE IF EXISTS ops_h6.replicas");
    await conn.exec(`
      CREATE TABLE ops_h6.replicas (
        database String,
        table String,
        is_readonly UInt8,
        is_session_expired UInt8,
        future_parts UInt32,
        queue_size UInt32,
        absolute_delay UInt64,
        total_replicas UInt8,
        active_replicas UInt8
      ) ENGINE = MergeTree ORDER BY (database, table)
    `);
    await conn.exec(`
      INSERT INTO ops_h6.replicas VALUES
        ('app', 'healthy_tbl', 0, 0, 0, 0, 0, 2, 2),
        ('app', 'zero_rep_tbl', 0, 0, 0, 0, 0, 0, 0),
        ('app', 'partial_tbl', 0, 0, 0, 0, 0, 3, 2)
    `);
    await conn.refresh();

    const frame = conn.db["ops_h6"]!["replicas"]! as unknown as ReturnType<typeof tableRef>;
    const res = await ops
      .replicaHealth(frame, {})
      .select("table", "replica_ratio", "is_degraded", "is_unhealthy")
      .sortBy("table")
      .collect();
    const byTbl = new Map(res.toObjects().map((r) => [String(r["table"]), r]));

    assert.equal(byTbl.get("healthy_tbl")!["is_degraded"], false);
    assert.equal(byTbl.get("healthy_tbl")!["is_unhealthy"], false);
    assert.equal(byTbl.get("healthy_tbl")!["replica_ratio"], 1);

    assert.equal(byTbl.get("zero_rep_tbl")!["is_degraded"], true);
    assert.equal(byTbl.get("zero_rep_tbl")!["is_unhealthy"], true);
    assert.equal(byTbl.get("zero_rep_tbl")!["replica_ratio"], 0);

    assert.equal(byTbl.get("partial_tbl")!["is_degraded"], true);
    assert.equal(byTbl.get("partial_tbl")!["is_unhealthy"], true);
  } finally {
    await conn.disconnect();
  }
});

// ============================================================================
// 6. Proof-Carrying BI UX Bridge (receipt.ts, mcp.ts, mcp-app-ui.ts, audience.ts)
// ============================================================================

test("L10 [fixture]: receipt.ts, mcp-app-ui.ts, and audience.ts have zero node:*, compiler, or Arrow static imports", () => {
  for (const relPath of ["src/receipt.ts", "src/mcp-app-ui.ts", "src/audience.ts"]) {
    const src = readFileSync(relPath, "utf8");
    assert.doesNotMatch(src, /from\s+["']node:/, `${relPath} must not import node:*`);
    assert.doesNotMatch(src, /from\s+["']\.\/compile\.ts["']/, `${relPath} must not import compile.ts`);
    assert.doesNotMatch(src, /from\s+["']\.\/arrow\.ts["']|from\s+["']@uwdata\/flechette["']/, `${relPath} must not import Arrow/Flechette`);
  }
});

test("L8, L10 [fixture]: createTableReceipt/verifyTableReceipt (sync + async Ed25519) mint and verify chdf Table receipts and catch tampering", async () => {
  const tbl = local(
    [
      { region: "US", rev: 1200.5, count: 10n },
      { region: "EU", rev: 850.25, count: 7n },
    ],
    { region: t.String, rev: t.Float64, count: t.UInt64 },
  ).collect();

  // 1. Unsigned table receipt
  const rNone = createTableReceipt(tbl, {
    issuedAt: "2027-01-02T10:00:00Z",
    metadata: { author: "analyst" },
  });
  assert.equal(rNone.receiptVersion, "1.1");
  assert.equal(rNone.algorithm, "none");
  assert.equal(rNone.prevHash, GENESIS_RECEIPT_HASH);
  assert.equal(rNone.payload.kind, "table");
  assert.equal(rNone.payload.numRows, 2);
  assert.equal(rNone.payload.planHash, tbl.meta.planHash);
  assert.equal(rNone.payload.queryId, tbl.meta.queryId);
  assert.equal(rNone.payload.rowsHash, hashPayload(tbl.toObjects()));
  assert.deepEqual(rNone.payload.columns, [
    { name: "region", type: "String" },
    { name: "rev", type: "Float64" },
    { name: "count", type: "UInt64" },
  ]);
  assert.equal(verifyTableReceipt(rNone, tbl).ok, true);

  // 2. HMAC-SHA256 signed table receipt + chain link
  const rHmac = createTableReceipt(tbl, {
    issuedAt: "2027-01-02T10:01:00Z",
    prevHash: rNone.receiptHash,
    algorithm: "hmac-sha256",
    key: "secret-hmac-key",
    keyId: "k-2027",
    decision: "ALLOW",
    tool: "query_table",
  });
  assert.equal(rHmac.algorithm, "hmac-sha256");
  assert.equal(
    verifyTableReceipt(rHmac, tbl, {
      key: "secret-hmac-key",
      keyId: "k-2027",
      expectedPrevHash: rNone.receiptHash,
      requireSignature: true,
    }).ok,
    true,
  );
  // Wrong key fails
  assert.equal(verifyTableReceipt(rHmac, tbl, { key: "wrong-key" }).ok, false);

  // Mutated table rows fail rowsHash verification!
  const tamperedTbl = local(
    [
      { region: "US", rev: 9999.9, count: 10n },
      { region: "EU", rev: 850.25, count: 7n },
    ],
    { region: t.String, rev: t.Float64, count: t.UInt64 },
  ).collect();
  const rowMismatch = verifyTableReceipt(rHmac, tamperedTbl, { key: "secret-hmac-key" });
  assert.equal(rowMismatch.ok, false);
  assert.ok(rowMismatch.errors.some((e) => e.includes("rowsHash mismatch")));

  // Unknown option throws E-TYPE
  assert.throws(
    () => createTableReceipt(tbl, { issuedAt: "2027-01-02T10:00:00Z", unknownOpt: 1 } as never),
    isErrCode("E-TYPE"),
  );
  assert.throws(() => verifyTableReceipt(rNone, tbl, { badKey: true } as never), isErrCode("E-TYPE"));

  // 3. Async WebCrypto Ed25519 signing + verification
  const kp = (await globalThis.crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const kpOther = (await globalThis.crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const rEd = await createTableReceiptAsync(tbl, {
    issuedAt: "2027-01-02T10:02:00Z",
    algorithm: "ed25519",
    privateKey: kp.privateKey,
    keyId: "ed-2027",
  });
  assert.equal(rEd.algorithm, "ed25519");
  const edOk = await verifyTableReceiptAsync(rEd, tbl, {
    publicKey: kp.publicKey,
    keyId: "ed-2027",
    requireSignature: true,
  });
  assert.equal(edOk.ok, true);
  assert.equal(edOk.signatureValid, true);
  const edWrongKey = await verifyTableReceiptAsync(rEd, tbl, { publicKey: kpOther.publicKey });
  assert.equal(edWrongKey.ok, false);
  const edWrongRows = await verifyTableReceiptAsync(rEd, tamperedTbl, { publicKey: kp.publicKey });
  assert.equal(edWrongRows.ok, false);
});

test("L10, L11 [fixture]: MCP server receipt summary includes signed flag and MCP App UI governance ribbon renders receipt badge", async () => {
  const snap = snapshotOf({
    tables: [{ database: "bi", name: "sales", engine: "MergeTree", sorting_key: "region", primary_key: "region", partition_key: "", total_rows: "2" }],
    columns: [
      { database: "bi", table: "sales", name: "region", type: "String", is_in_sorting_key: "1", is_in_primary_key: "1", comment: "" },
      { database: "bi", table: "sales", name: "rev", type: "Float64", is_in_sorting_key: "0", is_in_primary_key: "0", comment: "" },
    ],
    pulledAt: "2027-01-01T00:00:00Z",
    serverVersion: "26.11.1.1",
  });
  const cat = catalog(snap);
  const model = createModel(cat as never, {
    bi: {
      sales: {
        dimensions: { region: (r: any) => r.region },
        measures: { total_rev: (r: any) => r.rev.sum(), rows: () => count() },
      },
    },
  });

  const conn = await connectLocal({ databases: ["bi"] });
  try {
    await conn.exec("CREATE DATABASE IF NOT EXISTS bi");
    await conn.exec("DROP TABLE IF EXISTS bi.sales");
    await conn.exec("CREATE TABLE bi.sales (region String, rev Float64) ENGINE = MergeTree ORDER BY region");
    await conn.exec("INSERT INTO bi.sales VALUES ('US', 100), ('EU', 200)");
    await conn.refresh();

    const server = createMcpServer({
      conn,
      catalog: cat,
      model,
      receipts: {
        algorithm: "hmac-sha256",
        key: "mcp-receipt-secret",
        keyId: "mcp-k1",
        clock: () => "2027-01-02T11:00:00Z",
      },
    });
    const res = await server.callTool("query_semantic_model", {
      request: { from: "bi.sales", by: ["region"], measures: ["total_rev"] },
    });
    assert.equal(res.isError, undefined, JSON.stringify(res.structuredContent));
    const rcpt = res.structuredContent?.["receipt"] as Record<string, unknown>;
    assert.ok(rcpt && typeof rcpt["receiptHash"] === "string");
    assert.equal(rcpt["algorithm"], "hmac-sha256");
    assert.equal(rcpt["signed"], true);
    assert.equal(rcpt["keyId"], "mcp-k1");

    // Feed real MCP tool result into the explorer inline script inside vm and verify governance ribbon receipt chip!
    const html = buildMcpAppExplorerHtml({ title: "Receipt Ribbon Check" });
    const scriptMatch = /<script>([\s\S]*)<\/script>/.exec(html);
    assert.ok(scriptMatch);

    class FakeNode {
      tagName: string;
      className = "";
      textContent = "";
      title = "";
      hidden = false;
      value = "";
      type = "";
      selected = false;
      children: FakeNode[] = [];
      attrs = new Map<string, string>();
      listeners = new Map<string, ((ev: any) => void)[]>();
      constructor(tag: string) {
        this.tagName = tag;
      }
      get firstChild(): FakeNode | null {
        return this.children[0] ?? null;
      }
      appendChild(c: FakeNode) {
        this.children.push(c);
        return c;
      }
      removeChild(c: FakeNode) {
        const i = this.children.indexOf(c);
        if (i >= 0) this.children.splice(i, 1);
        return c;
      }
      setAttribute(k: string, v: string) {
        this.attrs.set(k, v);
      }
      getAttribute(k: string) {
        return this.attrs.get(k);
      }
      addEventListener(type: string, fn: (ev: any) => void) {
        const list = this.listeners.get(type) ?? [];
        list.push(fn);
        this.listeners.set(type, list);
      }
      allText(): string {
        return this.textContent + this.children.map((c) => c.allText()).join(" ");
      }
    }

    const byId = new Map<string, FakeNode>();
    for (const id of ["bridge-status", "governance-ribbon", "error-banner", "kpi-strip", "measure-select", "chart-kind", "chart-wrap", "table-wrap"]) {
      byId.set(id, new FakeNode("div"));
    }
    const docListeners = new Map<string, ((ev?: any) => void)[]>();
    const winListeners = new Map<string, ((ev: any) => void)[]>();
    const posted: { msg: any }[] = [];
    const fakeParent = { postMessage: (msg: any) => posted.push({ msg }) };
    const fakeWindow = {
      parent: fakeParent,
      addEventListener: (tName: string, fn: (ev: any) => void) => {
        const list = winListeners.get(tName) ?? [];
        list.push(fn);
        winListeners.set(tName, list);
      },
      removeEventListener: () => {},
    };
    const fakeDocument = {
      documentElement: new FakeNode("html"),
      getElementById: (id: string) => byId.get(id) ?? null,
      createElement: (tag: string) => new FakeNode(tag),
      createElementNS: (_ns: string, tag: string) => new FakeNode(tag),
      addEventListener: (tName: string, fn: (ev?: any) => void) => {
        const list = docListeners.get(tName) ?? [];
        list.push(fn);
        docListeners.set(tName, list);
      },
    };
    vm.runInNewContext(scriptMatch[1]!, { window: fakeWindow, document: fakeDocument, console });
    for (const fn of docListeners.get("DOMContentLoaded") ?? []) fn();
    const initId = posted[0]!.msg.id;
    const sendHost = (data: any) => {
      for (const fn of winListeners.get("message") ?? []) fn({ source: fakeParent, origin: "https://host.example", data });
    };
    sendHost({ jsonrpc: "2.0", id: initId, result: {} });
    sendHost({
      jsonrpc: "2.0",
      method: "ui/notifications/tool-result",
      params: { structuredContent: res.structuredContent },
    });

    const ribbonText = byId.get("governance-ribbon")!.allText();
    const shortHash = String(rcpt["receiptHash"]).slice(0, 12);
    assert.ok(ribbonText.includes("receipt"), `Expected receipt chip in ribbon: ${ribbonText}`);
    assert.ok(ribbonText.includes(shortHash), `Expected truncated receiptHash in ribbon: ${ribbonText}`);
    assert.ok(ribbonText.includes("hmac-sha256"), `Expected algorithm in ribbon: ${ribbonText}`);
    assert.ok(ribbonText.includes("signed"), `Expected signed badge in ribbon: ${ribbonText}`);
    const receiptChip = byId
      .get("governance-ribbon")!
      .children.find((c) => c.allText().includes(shortHash));
    assert.ok(receiptChip, "Expected receipt chip DOM node");
    assert.ok(receiptChip.className.includes("chip-ok"));
    assert.ok(receiptChip.title.includes(String(rcpt["receiptHash"])));
    assert.ok(receiptChip.title.includes("mcp-k1"));
  } finally {
    await conn.disconnect();
  }
});

test("L10 [fixture]: renderAudienceHtml, renderAudienceHtmlAsync, and <chdf-explore> display receipt summary (receiptHash, algorithm, badge) in provenance drawer", async () => {
  const tbl = local(
    [
      { region: "US", rev: 1500 },
      { region: "EU", rev: 900 },
    ],
    { region: t.String, rev: t.Float64 },
  ).collect();
  const hmacReceipt = createTableReceipt(tbl, {
    issuedAt: "2027-01-02T12:00:00Z",
    algorithm: "hmac-sha256",
    key: "aud-hmac-key",
    keyId: "aud-k1",
  });
  const kp = (await globalThis.crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const edReceipt = await createTableReceiptAsync(tbl, {
    issuedAt: "2027-01-02T12:05:00Z",
    algorithm: "ed25519",
    privateKey: kp.privateKey,
    keyId: "aud-ed1",
  });

  const view = defineAudienceView({
    title: "Proof-Carrying Report",
    sections: [{ heading: "Totals", body: "Top region {{metric:sales.rev | format=currency:USD}}" }],
  });

  // 1. Sync renderAudienceHtml with verified HMAC receipt
  const htmlSync = renderAudienceHtml(
    view,
    { sales: { rows: tbl.toObjects(), receipt: hmacReceipt } },
    { receiptHmacKey: "aud-hmac-key", requireReceiptSignature: true },
  );
  assert.ok(htmlSync.includes("receipt verified:"));
  assert.ok(htmlSync.includes(hmacReceipt.receiptHash));
  assert.ok(htmlSync.includes("hmac-sha256"));
  assert.ok(htmlSync.includes("aud-k1"));
  const provMatch = /<script type="application\/json" id="chdf-provenance">([\s\S]*?)<\/script>/.exec(htmlSync);
  assert.ok(provMatch);
  const provSync = JSON.parse(provMatch[1]!);
  assert.equal(provSync.queries.sales.receiptVerified, true);
  assert.equal(provSync.queries.sales.receipt.receiptHash, hmacReceipt.receiptHash);
  assert.equal(provSync.queries.sales.receipt.algorithm, "hmac-sha256");
  assert.equal(provSync.queries.sales.receipt.verified, true);
  assert.equal(provSync.queries.sales.receipt.signed, true);

  // 2. Async renderAudienceHtmlAsync with verified Ed25519 receipt
  const htmlAsync = await renderAudienceHtmlAsync(
    view,
    { sales: { rows: tbl.toObjects(), receipt: edReceipt } },
    { receiptPublicKey: kp.publicKey, requireReceiptSignature: true },
  );
  assert.ok(htmlAsync.includes(edReceipt.receiptHash));
  assert.ok(htmlAsync.includes("ed25519"));
  assert.ok(htmlAsync.includes("aud-ed1"));
  const provAsyncMatch = /<script type="application\/json" id="chdf-provenance">([\s\S]*?)<\/script>/.exec(htmlAsync);
  assert.ok(provAsyncMatch);
  const provAsync = JSON.parse(provAsyncMatch[1]!);
  assert.equal(provAsync.queries.sales.receiptVerified, true);
  assert.equal(provAsync.queries.sales.receipt.algorithm, "ed25519");
  assert.equal(provAsync.queries.sales.receipt.verified, true);

  // 3. <chdf-explore> displays attached receipt summary in Shadow-DOM provenance drawer
  const g = globalThis as unknown as Record<string, unknown>;
  const prevCE = g["customElements"];
  const prevEl = g["HTMLElement"];
  const prevDoc = g["document"];
  try {
    let innerHtmlWrites = 0;
    class MockEl {
      tag: string;
      className = "";
      textContent = "";
      children: MockEl[] = [];
      constructor(tag: string) {
        this.tag = tag;
      }
      set innerHTML(_v: string) {
        innerHtmlWrites++;
      }
      get firstChild(): MockEl | null {
        return this.children[0] ?? null;
      }
      appendChild(c: MockEl) {
        this.children.push(c);
        return c;
      }
      removeChild(c: MockEl) {
        const i = this.children.indexOf(c);
        if (i >= 0) this.children.splice(i, 1);
        return c;
      }
      setAttribute() {}
      addEventListener() {}
    }
    const flatten = (n: MockEl): string => `${n.textContent} ${n.children.map(flatten).join(" ")}`;
    const registry = new Map<string, new () => Record<string, unknown>>();
    class FakeHTMLElement {
      shadow: MockEl | null = null;
      attachShadow() {
        this.shadow = new MockEl("#shadow");
        return this.shadow;
      }
      getAttribute() {
        return null;
      }
      hasAttribute() {
        return false;
      }
      querySelector() {
        return null;
      }
    }
    g["HTMLElement"] = FakeHTMLElement;
    g["document"] = {
      createElement: (tag: string) => new MockEl(tag),
      createElementNS: (_ns: string, tag: string) => new MockEl(tag),
    };
    g["customElements"] = {
      get: (n: string) => registry.get(n),
      define: (n: string, ctor: new () => Record<string, unknown>) => registry.set(n, ctor),
    };

    const tagName = "chdf-explore-h6-receipt";
    defineChdfExploreElement(tagName);
    const Ctor = registry.get(tagName)!;
    const el = new Ctor() as unknown as FakeHTMLElement & { data: unknown; connectedCallback(): void };
    el.data = { rows: tbl.toObjects(), receipt: hmacReceipt };
    el.connectedCallback();

    assert.equal(innerHtmlWrites, 0);
    const txt = flatten(el.shadow!);
    assert.ok(txt.includes(hmacReceipt.receiptHash), `Expected full receiptHash in <chdf-explore> drawer: ${txt}`);
    assert.ok(txt.includes("hmac-sha256"), `Expected algorithm in <chdf-explore> drawer: ${txt}`);
    assert.ok(txt.includes("aud-k1"), `Expected keyId in <chdf-explore> drawer: ${txt}`);
  } finally {
    if (prevCE === undefined) delete g["customElements"];
    else g["customElements"] = prevCE;
    if (prevEl === undefined) delete g["HTMLElement"];
    else g["HTMLElement"] = prevEl;
    if (prevDoc === undefined) delete g["document"];
    else g["document"] = prevDoc;
  }
});
