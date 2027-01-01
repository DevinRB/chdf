// Tests for `@chdf/chdf/lake` pure-JS edge/browser Apache Iceberg engine (ADR 0252, #755).
// Exercises HTTP Range reads (with HEAD 403 fallback), Iceberg v1–v3 metadata & deletes,
// manifest/partition/file-bound/row-group pruning, time travel (snapshotId / asOfMs / asOf),
// REST catalog + WebCrypto AWS SigV4 / Bearer / OAuth2 auth, adaptiveExecute() edge vs
// ClickHouse icebergS3()/s3Tables() escalation, and zero node:* / Wasm / hyparquet-compressors.

import assert from "node:assert/strict";
import { resolve } from "node:path";
import { test } from "node:test";
import { deflateRawSync, gzipSync } from "node:zlib";
import { build as esbuild } from "esbuild";
import {
  icebergAppend,
  icebergCreateTable,
  icebergMetadata,
} from "icebird";
import { ByteWriter, parquetWriteBuffer } from "hyparquet-writer";
import { writeDataManifest, writeDeleteManifest } from "icebird/src/write/manifest.js";
import { writeManifestList } from "icebird/src/write/manifest-list.js";
import { serializeValue } from "icebird/src/write/serde.js";
import { versionOf } from "../src/catalog.ts";
import { buildConnection } from "../src/connect.ts";
import { ChdfError } from "../src/errors.ts";
import { mapIcebergType } from "../src/iceberg-shared.ts";
import { externalTable, toLocal } from "../src/index.ts";
import { adaptiveExecute, openIcebergTable } from "../src/lake.ts";
import { defaultCapabilities } from "../src/probe.ts";
import { localFrameData } from "../src/semantics.ts";

type CreateTableOpts = Parameters<typeof icebergCreateTable>[0];
type FileCat = Extract<CreateTableOpts["catalog"], { type: "file" }>;
type Resolver = FileCat["resolver"];
type Lister = NonNullable<FileCat["lister"]>;
type IcebergSchema = NonNullable<CreateTableOpts["schema"]>;
type TableMetadata = Awaited<ReturnType<typeof icebergMetadata>>;

const ROOT = resolve(import.meta.dirname, "..");

interface RecordedRequest {
  readonly method: string;
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
}

interface MockObjectStore {
  readonly files: Map<string, Uint8Array>;
  readonly requests: RecordedRequest[];
  readonly resolver: Resolver;
  readonly lister: Lister;
  readonly fetch: typeof globalThis.fetch;
  resetRequests(): void;
}

function createMockStore(opts: {
  readonly rejectHeadStatus?: number;
  readonly ignoreRangeWith200?: boolean;
  readonly onRequest?: (method: string, url: string, headers: Headers) => Response | undefined;
} = {}): MockObjectStore {
  const files = new Map<string, Uint8Array>();
  const requests: RecordedRequest[] = [];

  const toKey = (rawUrl: string): string => {
    if (rawUrl.startsWith("https://test-bucket.s3.amazonaws.com/")) {
      return `s3://test-bucket/${rawUrl.slice("https://test-bucket.s3.amazonaws.com/".length).split("?")[0]!}`;
    }
    if (rawUrl.startsWith("https://r2.example.invalid/test-bucket/")) {
      return `s3://test-bucket/${rawUrl.slice("https://r2.example.invalid/test-bucket/".length).split("?")[0]!}`;
    }
    return rawUrl.split("?")[0]!;
  };

  const resolver: Resolver = {
    reader(path: string) {
      const bytes = files.get(path) ?? files.get(toKey(path));
      if (!bytes) throw new Error(`Missing mock object: ${path}`);
      return {
        byteLength: bytes.byteLength,
        slice(start: number, end?: number) {
          return bytes.slice(start, end ?? bytes.byteLength).buffer;
        },
      };
    },
    writer(path: string) {
      const w = new ByteWriter();
      const origFinish = w.finish?.bind(w);
      w.finish = async function () {
        if (origFinish) await origFinish();
        files.set(path, w.getBytes().slice());
      };
      return w;
    },
    async deleter(path: string) {
      files.delete(path);
    },
  };

  const lister: Lister = async (dirPath: string) => {
    const prefix = dirPath.replace(/\/+$/, "") + "/";
    const names = new Set<string>();
    for (const key of files.keys()) {
      if (key.startsWith(prefix)) {
        const rest = key.slice(prefix.length);
        const first = rest.split("/")[0];
        if (first) names.add(first);
      }
    }
    return [...names].sort();
  };

  const mockFetch: typeof globalThis.fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const method = (init?.method ?? "GET").toUpperCase();
    const hdrs = new Headers(init?.headers);
    const hdrRecord: Record<string, string> = {};
    hdrs.forEach((v, k) => {
      hdrRecord[k.toLowerCase()] = v;
    });
    requests.push({ method, url, headers: hdrRecord });

    const custom = opts.onRequest?.(method, url, hdrs);
    if (custom) return custom;

    const key = toKey(url);
    const bytes = files.get(key) ?? files.get(url);
    if (!bytes) {
      return new Response("Not Found", { status: 404 });
    }
    if (method === "HEAD") {
      if (opts.rejectHeadStatus) {
        return new Response("Forbidden", { status: opts.rejectHeadStatus });
      }
      return new Response(null, {
        status: 200,
        headers: {
          "content-length": String(bytes.byteLength),
          "accept-ranges": "bytes",
        },
      });
    }
    const range = hdrs.get("range");
    if (range && !opts.ignoreRangeWith200) {
      const m = /^bytes=(\d+)-(\d*)$/.exec(range.trim());
      if (m) {
        const lo = Number(m[1]);
        const hi = m[2] ? Math.min(bytes.byteLength - 1, Number(m[2])) : bytes.byteLength - 1;
        const slice = bytes.slice(lo, hi + 1);
        return new Response(slice, {
          status: 206,
          headers: {
            "content-range": `bytes ${lo}-${hi}/${bytes.byteLength}`,
            "content-length": String(slice.byteLength),
          },
        });
      }
    }
    return new Response(bytes.slice(), {
      status: 200,
      headers: {
        "content-length": String(bytes.byteLength),
      },
    });
  };

  return {
    files,
    requests,
    resolver,
    lister,
    fetch: mockFetch,
    resetRequests() {
      requests.length = 0;
    },
  };
}

function makeBytesWriter(store: MockObjectStore, path: string): ByteWriter {
  const w = new ByteWriter();
  w.finish = async function () {
    store.files.set(path, w.getBytes().slice());
  };
  return w;
}

function makeRowBinaryInt(colName: string, typeName: string, values: readonly number[]): Uint8Array {
  const enc = new TextEncoder();
  const nBytes = enc.encode(colName);
  const tBytes = enc.encode(typeName);
  const out = new Uint8Array(1 + 1 + nBytes.length + 1 + tBytes.length + values.length * 4);
  let p = 0;
  out[p++] = 1;
  out[p++] = nBytes.length;
  out.set(nBytes, p);
  p += nBytes.length;
  out[p++] = tBytes.length;
  out.set(tBytes, p);
  p += tBytes.length;
  const view = new DataView(out.buffer);
  for (const v of values) {
    view.setInt32(p, v, true);
    p += 4;
  }
  return out;
}

function makeMockConnection(recordedSql: string[]) {
  return buildConnection(
    {
      snapshotVersion: "0.5",
      catalogVersion: versionOf([]),
      pulledAt: "2027-01-01T00:00:00Z",
      serverVersion: "26.12.3.7",
      tables: [],
      dictionaries: [],
    },
    defaultCapabilities({ serverVersion: "26.12.3.7" }),
    {
      kind: "mock",
      probe: async () => ({
        capabilities: defaultCapabilities({ serverVersion: "26.12.3.7" }),
        catalog: {
          snapshotVersion: "0.5",
          catalogVersion: versionOf([]),
          pulledAt: "2027-01-01T00:00:00Z",
          serverVersion: "26.12.3.7",
          tables: [],
          dictionaries: [],
        },
      }),
      execute: async (req) => {
        recordedSql.push("sql" in req.query ? req.query.sql : req.query.hash);
        const bytes = makeRowBinaryInt("id", "Int32", [9001, 9002]);
        return {
          codec: "row_binary",
          batches: (async function* () {
            yield bytes;
          })(),
        };
      },
    },
  );
}

async function seedPartitionedV2Table(store: MockObjectStore, tableUrl: string) {
  const schema: IcebergSchema = {
    type: "struct",
    "schema-id": 0,
    fields: [
      { id: 1, name: "id", required: true, type: "int" },
      { id: 2, name: "region", required: true, type: "string" },
      { id: 3, name: "amount", required: true, type: "double" },
    ],
  };
  const partitionSpec = {
    "spec-id": 0,
    fields: [{ "source-id": 2, "field-id": 1000, name: "region", transform: "identity" }],
  };

  await icebergCreateTable({
    catalog: { type: "file", resolver: store.resolver, lister: store.lister },
    tableUrl,
    schema,
    partitionSpec,
  });

  // Snapshot 1: US manifest (2 rows)
  await icebergAppend({
    catalog: { type: "file", resolver: store.resolver, lister: store.lister },
    tableUrl,
    records: [
      { id: 1, region: "US", amount: 10.5 },
      { id: 2, region: "US", amount: 20.5 },
    ],
  });
  const meta1 = await icebergMetadata({ tableUrl, resolver: store.resolver, lister: store.lister });
  const snap1Id = BigInt(meta1["current-snapshot-id"]!);

  // Wait 2ms so snapshot 2 has a strictly larger timestamp-ms.
  await new Promise((r) => setTimeout(r, 5));

  // Snapshot 2: EU manifest (2 rows)
  await icebergAppend({
    catalog: { type: "file", resolver: store.resolver, lister: store.lister },
    tableUrl,
    records: [
      { id: 3, region: "EU", amount: 30.0 },
      { id: 4, region: "EU", amount: 40.0 },
    ],
  });
  const meta2 = await icebergMetadata({ tableUrl, resolver: store.resolver, lister: store.lister });
  const snap2Id = BigInt(meta2["current-snapshot-id"]!);
  const snap1Ts = meta2.snapshots!.find((s) => BigInt(s["snapshot-id"]) === snap1Id)!["timestamp-ms"];
  const snap2Ts = meta2.snapshots!.find((s) => BigInt(s["snapshot-id"]) === snap2Id)!["timestamp-ms"];

  return { meta1, meta2, snap1Id, snap2Id, snap1Ts, snap2Ts };
}

test("L1, L10 [fixture]: openIcebergTable() reads partitioned v2 table over HTTP Range, returns non-thenable LocalFrame, and prunes manifests/files", async () => {
  const store = createMockStore();
  const tableUrl = "s3://test-bucket/warehouse/sales";
  await seedPartitionedV2Table(store, tableUrl);

  store.resetRequests();
  const lf = await openIcebergTable(tableUrl, {
    fetch: store.fetch,
    filter: { region: "US" },
  });

  // L1: returned IcebergLocalFrame must be non-thenable.
  assert.equal((lf as unknown as { then?: unknown }).then, undefined);
  assert.equal(lf.formatVersion, 2);
  assert.equal(lf.partitionFilterApplied, true);
  assert.equal(lf.totalManifests, 2);
  assert.equal(lf.prunedManifests, 1);
  assert.equal(lf.scannedDataFiles, 1);
  assert.equal(lf.rowCount, 2);
  assert.ok(lf.scannedBytes > 0);
  assert.equal(lf.stats.prunedManifests, 1);
  assert.equal(lf.schema.length, 3);

  const rows = [...lf.filter((r: any) => r.amount.gt(15)).collect().rows()];
  assert.deepEqual(rows, [{ id: 2, region: "US", amount: 20.5 }]);

  // Verify empty match after pruning returns 0 rows cleanly with schema intact.
  const emptyLf = await openIcebergTable(tableUrl, {
    fetch: store.fetch,
    filter: { region: "APAC" },
  });
  assert.equal(emptyLf.rowCount, 0);
  assert.equal(emptyLf.scannedDataFiles, 0);
  assert.equal(emptyLf.schema.length, 3);
  assert.equal(emptyLf.collect().numRows, 0);
});

test("L8 [fixture]: openIcebergTable() handles HEAD 403 fallback via GET Range 0-0 and 200 full-buffer fallback", async () => {
  const store403 = createMockStore({ rejectHeadStatus: 403 });
  const tableUrl = "s3://test-bucket/warehouse/sales403";
  await seedPartitionedV2Table(store403, tableUrl);
  store403.resetRequests();

  const lf403 = await openIcebergTable(tableUrl, { fetch: store403.fetch, filter: { region: "EU" } });
  assert.equal(lf403.rowCount, 2);
  assert.deepEqual(
    [...lf403.sortBy("id").collect().rows()].map((r) => r["id"]),
    [3, 4],
  );

  // Also test HEAD 403 + Range ignored (server returns 200 full body once and slices in memory).
  const store200 = createMockStore({ rejectHeadStatus: 403, ignoreRangeWith200: true });
  await seedPartitionedV2Table(store200, "s3://test-bucket/warehouse/sales200");
  store200.resetRequests();
  const metaPath = [...store200.files.keys()].filter((k) => k.endsWith(".metadata.json")).sort().at(-1)!;
  const lf200 = await openIcebergTable(metaPath, { fetch: store200.fetch });
  assert.equal(lf200.rowCount, 4);
  assert.ok(store200.requests.some((r) => r.method === "GET"));
});

test("L5 [fixture]: openIcebergTable() prunes Parquet row groups and projects columns to reduce HTTP Range bytes", async () => {
  const store = createMockStore();
  const tableUrl = "s3://test-bucket/warehouse/rg_prune";
  const dataPath = `${tableUrl}/data/multi_rg.parquet`;

  // Write a single Parquet file with 20 row groups of 10 rows each (id = 0..199) and a wide payload column.
  const ids: number[] = [];
  const payloads: string[] = [];
  for (let i = 0; i < 200; i++) {
    ids.push(i);
    payloads.push(`payload_${i}_${"abcdefghij0123456789".repeat(200)}`);
  }
  const pqBuf = parquetWriteBuffer({
    columnData: [
      { name: "id", data: ids, type: "INT32" },
      { name: "payload", data: payloads, type: "STRING" },
    ],
    codec: "UNCOMPRESSED",
    rowGroupSize: 10,
    kvMetadata: [
      {
        key: "iceberg.schema",
        value: JSON.stringify({
          type: "struct",
          "schema-id": 0,
          fields: [
            { id: 1, name: "id", required: true, type: "int" },
            { id: 2, name: "payload", required: true, type: "string" },
          ],
        }),
      },
    ],
  });
  store.files.set(dataPath, new Uint8Array(pqBuf));

  const schema: IcebergSchema = {
    type: "struct",
    "schema-id": 0,
    fields: [
      { id: 1, name: "id", required: true, type: "int" },
      { id: 2, name: "payload", required: true, type: "string" },
    ],
  };
  const manifestPath = `${tableUrl}/metadata/m1.avro`;
  const mWriter = makeBytesWriter(store, manifestPath);
  await writeDataManifest({
    writer: mWriter,
    schema,
    partitionSpec: { "spec-id": 0, fields: [] },
    snapshotId: 100n,
    dataFiles: [
      {
        content: 0,
        file_path: dataPath,
        file_format: "parquet",
        partition: {},
        record_count: 200n,
        file_size_in_bytes: BigInt(pqBuf.byteLength),
        lower_bounds: { 1: serializeValue(0, "int")! },
        upper_bounds: { 1: serializeValue(199, "int")! },
      },
    ],
    formatVersion: 2,
  });

  const manifestListPath = `${tableUrl}/metadata/snap-100.avro`;
  const mlWriter = makeBytesWriter(store, manifestListPath);
  await writeManifestList({
    writer: mlWriter,
    snapshotId: 100n,
    sequenceNumber: 1n,
    manifests: [
      {
        manifest_path: manifestPath,
        manifest_length: BigInt(store.files.get(manifestPath)!.byteLength),
        partition_spec_id: 0,
        content: 0,
        sequence_number: 1n,
        min_sequence_number: 1n,
        added_snapshot_id: 100n,
        added_files_count: 1,
        existing_files_count: 0,
        deleted_files_count: 0,
        added_rows_count: 200n,
        existing_rows_count: 0n,
        deleted_rows_count: 0n,
      },
    ],
    formatVersion: 2,
  });

  const meta: TableMetadata = {
    "format-version": 2,
    "table-uuid": "11111111-1111-1111-1111-111111111111",
    location: tableUrl,
    "last-sequence-number": 1,
    "last-updated-ms": 1700000000000,
    "last-column-id": 2,
    "current-schema-id": 0,
    schemas: [schema],
    "default-spec-id": 0,
    "partition-specs": [{ "spec-id": 0, fields: [] }],
    "last-partition-id": 999,
    "default-sort-order-id": 0,
    "sort-orders": [{ "order-id": 0, fields: [] }],
    "current-snapshot-id": 100n,
    snapshots: [
      {
        "snapshot-id": 100n,
        "sequence-number": 1,
        "timestamp-ms": 1700000000000,
        "manifest-list": manifestListPath,
        summary: { operation: "append" },
      },
    ],
  };
  const metaPath = `${tableUrl}/metadata/v1.metadata.json`;
  store.files.set(
    metaPath,
    new TextEncoder().encode(
      JSON.stringify(meta, (_k, v) => (typeof v === "bigint" ? Number(v) : v)),
    ),
  );

  const fullScan = await openIcebergTable(metaPath, { fetch: store.fetch });
  assert.equal(fullScan.rowCount, 200);

  const prunedScan = await openIcebergTable(metaPath, {
    fetch: store.fetch,
    filter: { id: { $gte: 195 } },
    columns: ["id"],
  });
  assert.equal(prunedScan.rowCount, 5);
  assert.deepEqual(
    [...prunedScan.collect().rows()].map((r) => r["id"]),
    [195, 196, 197, 198, 199],
  );
  assert.deepEqual(prunedScan.collect().columns.map((c) => c.name), ["id"]);
  assert.ok(
    prunedScan.scannedBytes < fullScan.scannedBytes,
    `Expected row-group/projection pruning bytes (${prunedScan.scannedBytes}) < full scan bytes (${fullScan.scannedBytes})`,
  );
});

test("L5 [fixture]: openIcebergTable() supports Iceberg v1 inline manifests and Iceberg v3 row lineage + initial defaults", async () => {
  // 1. Iceberg v1 (inline `schema`, `partition-spec`, and `snapshot.manifests`).
  const storeV1 = createMockStore();
  const tableV1 = "s3://test-bucket/warehouse/v1_table";
  const pqV1 = parquetWriteBuffer({
    columnData: [{ name: "k", data: ["a", "b"], type: "STRING" }],
  });
  storeV1.files.set(`${tableV1}/data/f1.parquet`, new Uint8Array(pqV1));
  const mV1Path = `${tableV1}/metadata/m1.avro`;
  await writeDataManifest({
    writer: makeBytesWriter(storeV1, mV1Path),
    schema: { type: "struct", "schema-id": 0, fields: [{ id: 1, name: "k", required: true, type: "string" }] },
    partitionSpec: { "spec-id": 0, fields: [] },
    snapshotId: 1n,
    dataFiles: [
      {
        content: 0,
        file_path: `${tableV1}/data/f1.parquet`,
        file_format: "parquet",
        partition: {},
        record_count: 2n,
        file_size_in_bytes: BigInt(pqV1.byteLength),
      },
    ],
    formatVersion: 2,
  });
  const v1Meta = {
    "format-version": 1,
    "table-uuid": "22222222-2222-2222-2222-222222222222",
    location: tableV1,
    "last-updated-ms": 1700000000000,
    "last-column-id": 1,
    schema: { type: "struct", fields: [{ id: 1, name: "k", required: true, type: "string" }] },
    "partition-spec": [],
    "current-snapshot-id": 1,
    snapshots: [
      {
        "snapshot-id": 1,
        "timestamp-ms": 1700000000000,
        manifests: [mV1Path],
        summary: { operation: "append" },
      },
    ],
  };
  const v1MetaPath = `${tableV1}/metadata/v1.metadata.json`;
  storeV1.files.set(v1MetaPath, new TextEncoder().encode(JSON.stringify(v1Meta)));
  const lfV1 = await openIcebergTable(v1MetaPath, { fetch: storeV1.fetch });
  assert.equal(lfV1.formatVersion, 1);
  assert.equal(lfV1.rowCount, 2);
  assert.deepEqual([...lfV1.collect().rows()], [{ k: "a" }, { k: "b" }]);

  // 2. Iceberg v3 (with format-version 3, next-row-id, and initial-default column evolution).
  const storeV3 = createMockStore();
  const tableV3 = "s3://test-bucket/warehouse/v3_table";
  await icebergCreateTable({
    catalog: { type: "file", resolver: storeV3.resolver, lister: storeV3.lister },
    tableUrl: tableV3,
    formatVersion: 3,
    schema: {
      type: "struct",
      "schema-id": 0,
      fields: [
        { id: 1, name: "id", required: true, type: "int" },
        { id: 2, name: "label", required: false, type: "string", "initial-default": "legacy" },
      ],
    },
  });
  await icebergAppend({
    catalog: { type: "file", resolver: storeV3.resolver, lister: storeV3.lister },
    tableUrl: tableV3,
    records: [{ id: 10, label: "v3-row" }, { id: 11, label: "v3-two" }],
  });
  const lfV3 = await openIcebergTable(tableV3, { fetch: storeV3.fetch });
  assert.equal(lfV3.formatVersion, 3);
  assert.equal(lfV3.rowCount, 2);
  assert.deepEqual([...lfV3.sortBy("id").collect().rows()], [
    { id: 10, label: "v3-row" },
    { id: 11, label: "v3-two" },
  ]);
});

test("L5 [fixture]: openIcebergTable() time travel works by snapshotId, asOfMs, and asOf ISO and rejects ambiguous options", async () => {
  const store = createMockStore();
  const tableUrl = "s3://test-bucket/warehouse/time_travel";
  const { snap1Id, snap2Id, snap1Ts, snap2Ts } = await seedPartitionedV2Table(store, tableUrl);

  const bySnap1 = await openIcebergTable(tableUrl, { fetch: store.fetch, snapshotId: snap1Id });
  assert.equal(bySnap1.snapshotId, snap1Id.toString());
  assert.equal(bySnap1.rowCount, 2);

  const bySnap2 = await openIcebergTable(tableUrl, { fetch: store.fetch, snapshotId: snap2Id.toString() });
  assert.equal(bySnap2.rowCount, 4);

  const byAsOfMs = await openIcebergTable(tableUrl, { fetch: store.fetch, asOfMs: snap1Ts });
  assert.equal(byAsOfMs.snapshotId, snap1Id.toString());
  assert.equal(byAsOfMs.rowCount, 2);

  const byAsOfIso = await openIcebergTable(tableUrl, { fetch: store.fetch, asOf: new Date(snap2Ts).toISOString() });
  assert.equal(byAsOfIso.snapshotId, snap2Id.toString());
  assert.equal(byAsOfIso.rowCount, 4);

  await assert.rejects(
    () => openIcebergTable(tableUrl, { fetch: store.fetch, snapshotId: snap1Id, asOfMs: snap1Ts }),
    (err: unknown) => err instanceof ChdfError && err.code === "E-TYPE",
  );
  await assert.rejects(
    () => openIcebergTable(tableUrl, { fetch: store.fetch, asOfMs: snap1Ts - 10_000 }),
    (err: unknown) => err instanceof ChdfError && err.code === "E-VALUE",
  );
});

test("L8 [fixture]: openIcebergTable() speaks Iceberg REST catalog with Bearer, OAuth2, vended S3 config, and WebCrypto AWS SigV4 signing", async () => {
  const store = createMockStore();
  const tableUrl = "s3://test-bucket/warehouse/rest_tbl";
  await seedPartitionedV2Table(store, tableUrl);
  const metaPath = [...store.files.keys()].filter((k) => k.endsWith(".metadata.json")).sort().at(-1)!;
  const metaText = new TextDecoder().decode(store.files.get(metaPath)!);

  const seenRestAuth: string[] = [];
  const seenStorageSigV4: string[] = [];

  const restFetch: typeof globalThis.fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const hdrs = new Headers(init?.headers);

    if (url === "https://catalog.example.invalid/v1/oauth/tokens") {
      return new Response(JSON.stringify({ access_token: "oauth-tok-123" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (url.startsWith("https://catalog.example.invalid/v1/config")) {
      const authHdr = hdrs.get("authorization") ?? "";
      seenRestAuth.push(authHdr);
      return new Response(JSON.stringify({ overrides: { prefix: "wh" } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (url === "https://catalog.example.invalid/v1/wh/namespaces/prod%1Ffinance/tables/sales") {
      seenRestAuth.push(hdrs.get("authorization") ?? "");
      return new Response(
        JSON.stringify({
          "metadata-location": metaPath,
          metadata: JSON.parse(metaText),
          config: {
            "s3.endpoint": "https://r2.example.invalid",
            "s3.access-key-id": "VENDED_AK",
            "s3.secret-access-key": "VENDED_SK",
            "s3.session-token": "VENDED_TOK",
            "s3.region": "auto",
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (url.startsWith("https://r2.example.invalid/")) {
      seenStorageSigV4.push(hdrs.get("authorization") ?? "");
      assert.equal(hdrs.get("x-amz-security-token"), "VENDED_TOK");
      assert.ok(hdrs.get("x-amz-date"));
      assert.ok(hdrs.get("x-amz-content-sha256"));
    }
    return store.fetch(input, init);
  };

  // 1. OAuth2 REST + vended S3 SigV4 storage credentials.
  const lfOAuth = await openIcebergTable(
    {
      catalogUrl: "https://catalog.example.invalid",
      warehouse: "main",
      namespace: ["prod", "finance"],
      table: "sales",
    },
    {
      auth: { kind: "oauth2", clientId: "cid", clientSecret: "csec" },
      fetch: restFetch,
      now: new Date("2027-01-01T12:00:00Z"),
      filter: { region: "US" },
    },
  );
  assert.equal(lfOAuth.rowCount, 2);
  assert.ok(seenRestAuth.every((a) => a === "Bearer oauth-tok-123"));
  assert.ok(seenStorageSigV4.length > 0 && seenStorageSigV4.every((a) => a.startsWith("AWS4-HMAC-SHA256 Credential=VENDED_AK/20270101/auto/s3/aws4_request")));

  // 2. Direct SigV4 against AWS S3 Tables REST endpoint (deterministic signature check).
  const sigSeen: string[] = [];
  const s3TablesFetch: typeof globalThis.fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const hdrs = new Headers(init?.headers);
    if (url.startsWith("https://s3tables.us-east-1.amazonaws.com/")) {
      sigSeen.push(hdrs.get("authorization") ?? "");
      if (url.includes("/v1/config")) {
        return new Response(JSON.stringify({ defaults: {} }), { status: 200 });
      }
      return new Response(JSON.stringify({ metadata: JSON.parse(metaText) }), { status: 200 });
    }
    return store.fetch(input, init);
  };
  await openIcebergTable(
    {
      catalogUrl: "https://s3tables.us-east-1.amazonaws.com/iceberg",
      namespace: "prod",
      table: "sales",
    },
    {
      auth: { kind: "sigv4", region: "us-east-1", accessKeyId: "AKIA_TEST", secretAccessKey: "SECRET_TEST" },
      storageAuth: { kind: "none" },
      fetch: s3TablesFetch,
      now: new Date("2027-01-01T12:00:00Z"),
    },
  );
  assert.equal(sigSeen.length, 2);
  assert.ok(sigSeen.every((s) => s.startsWith("AWS4-HMAC-SHA256 Credential=AKIA_TEST/20270101/us-east-1/s3tables/aws4_request")));
});

test("L8, L10 [fixture]: adaptiveExecute() runs on edge within budget, escalates transparently to icebergS3()/s3Tables(), and throws E-BUDGET/E-CAPABILITY on error policy", async () => {
  const store = createMockStore();
  const tableUrl = "s3://test-bucket/warehouse/adaptive";
  const { meta2, snap1Id } = await seedPartitionedV2Table(store, tableUrl);
  const metaPath = [...store.files.keys()].filter((k) => k.endsWith(".metadata.json")).sort().at(-1)!;

  // 1. Within budget -> executes locally on edge.
  const edgeRes = await adaptiveExecute(
    tableUrl,
    (f) => f.filter((r: any) => r.region.eq("US")).groupBy("region").agg((r: any) => ({ total: r.amount.sum() })),
    {
      fetch: store.fetch,
      budget: { maxFiles: 10, maxBytes: 1024 * 1024, maxRows: 100 },
    },
  );
  assert.equal(edgeRes.mode, "edge");
  assert.equal(edgeRes.table.numRows, 1);
  assert.deepEqual([...edgeRes.table.rows()], [{ region: "US", total: 31 }]);

  // 2. Exceeds maxFiles budget with connection -> escalates to ClickHouse icebergS3().
  const executedSql: string[] = [];
  const conn = makeMockConnection(executedSql);
  const escRes = await adaptiveExecute(
    tableUrl,
    (f) => f.select("id"),
    {
      fetch: store.fetch,
      connection: conn,
      budget: { maxFiles: 0, maxBytes: 1024 * 1024, maxRows: 100 },
      namedCollection: "lake_creds",
      snapshotId: snap1Id,
    },
  );
  assert.equal(escRes.mode, "clickhouse");
  assert.equal(escRes.stats.escalated, true);
  assert.match(escRes.escalationSql ?? "", /icebergS3\(lake_creds/);
  assert.deepEqual(escRes.escalationSettings, [
    ["iceberg_snapshot_id", snap1Id.toString()],
    ["use_iceberg_partition_pruning", "1"],
  ]);
  assert.equal(executedSql.length, 1);

  // 3. Exceeds budget with onEscalate: "error" -> throws actionable E-BUDGET.
  await assert.rejects(
    () =>
      adaptiveExecute(tableUrl, (f) => f.select("id"), {
        fetch: store.fetch,
        connection: conn,
        onEscalate: "error",
        budget: { maxFiles: 1 },
      }),
    (err: unknown) => err instanceof ChdfError && err.code === "E-BUDGET" && err.estimate?.parts === 2,
  );

  // 4. REST catalog escalation with clickhouseDatabase -> uses s3Tables() identifier quoting.
  const restSql: string[] = [];
  const restConn = makeMockConnection(restSql);
  const restEsc = await adaptiveExecute(
    {
      catalogUrl: "https://catalog.example.invalid",
      namespace: "analytics",
      table: "sales",
    },
    (f) => f.select("id"),
    {
      fetch: async (input) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.includes("/v1/config")) return new Response(JSON.stringify({}), { status: 200 });
        if (url.includes("/tables/sales")) {
          return new Response(
            JSON.stringify({
              "metadata-location": metaPath,
              metadata: JSON.parse(JSON.stringify(meta2, (_k, v) => (typeof v === "bigint" ? Number(v) : v))),
            }),
            { status: 200 },
          );
        }
        return store.fetch(input);
      },
      connection: restConn,
      clickhouseDatabase: "iceberg_db",
      preferEdge: false,
    },
  );
  assert.equal(restEsc.mode, "clickhouse");
  assert.match(restEsc.escalationSql ?? "", /`iceberg_db`\.`analytics\.sales`/);

  // 5. Unsupported format-version 4 without connection -> throws E-CAPABILITY.
  const v4MetaPath = "s3://test-bucket/warehouse/v4/metadata/v1.metadata.json";
  store.files.set(
    v4MetaPath,
    new TextEncoder().encode(
      JSON.stringify({
        "format-version": 4,
        "table-uuid": "33333333-3333-3333-3333-333333333333",
        location: "s3://test-bucket/warehouse/v4",
        "last-sequence-number": 0,
        "last-updated-ms": 1700000000000,
        "last-column-id": 1,
        "current-schema-id": 0,
        schemas: [{ type: "struct", "schema-id": 0, fields: [{ id: 1, name: "id", required: true, type: "int" }] }],
        "default-spec-id": 0,
        "partition-specs": [{ "spec-id": 0, fields: [] }],
        "last-partition-id": 999,
        "default-sort-order-id": 0,
        "sort-orders": [{ "order-id": 0, fields: [] }],
      }),
    ),
  );
  await assert.rejects(
    () => adaptiveExecute(v4MetaPath, undefined, { fetch: store.fetch }),
    (err: unknown) => err instanceof ChdfError && err.code === "E-CAPABILITY",
  );
});

test("L10 [fixture]: bundled @chdf/chdf/lake contains zero node:*, Wasm, hyparquet-compressors, @aws-sdk, or Arrow modules", async () => {
  const res = await esbuild({
    entryPoints: [resolve(ROOT, "src/lake.ts")],
    bundle: true,
    write: false,
    metafile: true,
    format: "esm",
    target: "es2022",
    platform: "neutral",
    mainFields: ["module", "main"],
    external: ["node:*", "chdb"],
    plugins: [
      {
        name: "hyparquet-browser-entry",
        setup(b) {
          b.onResolve({ filter: /^hyparquet$/ }, () => ({
            path: resolve(ROOT, "node_modules/hyparquet/src/index.js"),
          }));
          b.onResolve({ filter: /^hyparquet-writer$/ }, () => ({
            path: resolve(ROOT, "node_modules/hyparquet-writer/src/index.js"),
          }));
        },
      },
      {
        name: "hyparquet-compressors-alias",
        setup(b) {
          const compressPath = resolve(ROOT, "src/compress.ts");
          const errorsPath = resolve(ROOT, "src/errors.ts");
          b.onResolve({ filter: /^hyparquet-compressors$/ }, () => ({
            path: "pure-ts",
            namespace: "chdf-edge-codecs",
          }));
          b.onLoad({ filter: /.*/, namespace: "chdf-edge-codecs" }, () => ({
            resolveDir: resolve(ROOT, "src"),
            loader: "js",
            contents: [
              `import { decodeLz4Block, decodeLz4Hadoop, decodeZstd, gunzipSync, inflateAvroDeflate } from ${JSON.stringify(compressPath)};`,
              `import { fail } from ${JSON.stringify(errorsPath)};`,
              `export const decompressZstd = (i, n) => decodeZstd(i, n);`,
              `export const decompressLz4 = (i, n) => decodeLz4Hadoop(i, n);`,
              `export const decompressLz4Raw = (i, n) => decodeLz4Block(i, n);`,
              `export const decompressGzip = (i, n) => gunzipSync(i, n !== undefined ? { maxOutputBytes: n } : undefined);`,
              `export const decompressBrotli = () => fail("E-CAPABILITY", "brotli");`,
              `export const decompressSnappy = () => fail("E-CAPABILITY", "snappy");`,
              `export const gunzip = (i) => inflateAvroDeflate(i);`,
              `export const compressors = Object.freeze({ ZSTD: decompressZstd, LZ4_RAW: decompressLz4Raw, LZ4: decompressLz4, GZIP: decompressGzip, BROTLI: decompressBrotli });`,
            ].join("\n"),
          }));
        },
      },
    ],
  });
  const inputs = Object.keys(res.metafile.inputs);
  assert.ok(!inputs.some((p) => /hyparquet-compressors|hysnappy|fzstd|@aws-sdk|flechette|wasm/i.test(p)), `Unexpected bundled inputs: ${inputs.join(", ")}`);
  const code = res.outputFiles[0]!.text;
  assert.ok(!/from\s*["']node:/.test(code), "lake bundle must not import node:* built-ins");
  assert.ok(!/hyparquet-compressors|hysnappy|fzstd|@aws-sdk/i.test(code), "lake bundle must not contain hyparquet-compressors, hysnappy, fzstd, or @aws-sdk");
  assert.ok(!/WebAssembly\.|application\/wasm/i.test(code), "lake bundle must not contain Wasm");
  assert.ok(!/flechette/i.test(code), "lake bundle must not pull Arrow/Flechette");
});

/** Re-encode an uncompressed Avro container written by icebird with a chosen codec and block compressor. */
function reencodeAvroContainer(
  raw: Uint8Array,
  codec: "deflate" | "snappy",
  compressBlock: (block: Uint8Array) => Uint8Array,
): Uint8Array {
  let pos = 0;
  const readZigZag = (): number => {
    let result = 0;
    let shift = 0;
    for (;;) {
      const byte = raw[pos++]!;
      result |= (byte & 0x7f) << shift;
      if ((byte & 0x80) === 0) return (result >>> 1) ^ -(result & 1);
      shift += 7;
    }
  };
  const writeZigZag = (out: number[], n: number): void => {
    let zz = (n << 1) ^ (n >> 31);
    while ((zz & ~0x7f) !== 0) {
      out.push((zz & 0x7f) | 0x80);
      zz >>>= 7;
    }
    out.push(zz & 0x7f);
  };
  const dec = new TextDecoder();
  const enc = new TextEncoder();
  assert.deepEqual(raw.subarray(0, 4), new Uint8Array([0x4f, 0x62, 0x6a, 0x01]), "expected Avro Obj\\x01 magic");
  pos = 4;
  const metaEntries: [string, Uint8Array][] = [];
  for (;;) {
    const count = readZigZag();
    if (count === 0) break;
    const absCount = Math.abs(count);
    if (count < 0) readZigZag(); // optional byte size
    for (let i = 0; i < absCount; i++) {
      const kLen = readZigZag();
      const key = dec.decode(raw.subarray(pos, pos + kLen));
      pos += kLen;
      const vLen = readZigZag();
      const val = raw.subarray(pos, pos + vLen);
      pos += vLen;
      metaEntries.push([key, key === "avro.codec" ? enc.encode(codec) : val]);
    }
  }
  if (!metaEntries.some(([k]) => k === "avro.codec")) {
    metaEntries.push(["avro.codec", enc.encode(codec)]);
  }
  const sync = raw.subarray(pos, pos + 16);
  pos += 16;

  const out: number[] = [0x4f, 0x62, 0x6a, 0x01];
  writeZigZag(out, metaEntries.length);
  for (const [k, v] of metaEntries) {
    const kb = enc.encode(k);
    writeZigZag(out, kb.byteLength);
    for (const b of kb) out.push(b);
    writeZigZag(out, v.byteLength);
    for (const b of v) out.push(b);
  }
  out.push(0);
  for (const b of sync) out.push(b);

  while (pos < raw.byteLength) {
    const recordCount = readZigZag();
    if (recordCount === 0) break;
    const blockSize = readZigZag();
    const block = raw.subarray(pos, pos + blockSize);
    pos += blockSize;
    const blockSync = raw.subarray(pos, pos + 16);
    pos += 16;
    const comp = compressBlock(block);
    writeZigZag(out, recordCount);
    writeZigZag(out, comp.byteLength);
    for (const b of comp) out.push(b);
    for (const b of blockSync) out.push(b);
  }
  return new Uint8Array(out);
}

test("L4, L10 [fixture]: openIcebergTable() reads deflate-compressed Avro manifest lists and manifests (raw RFC 1951 & GZIP-wrapped), falls back without DecompressionStream, and keeps snappy E-CAPABILITY", async () => {
  // Note: Node's built-in `hyparquet-compressors` is used when running source TS directly in Node;
  // bundle via esbuild with the production `chdf-edge-codecs` alias so we exercise our pure-TS `inflateAvroDeflate` and `gunzipSync` end-to-end!
  const bundled = await esbuild({
    entryPoints: [resolve(ROOT, "src/lake.ts")],
    bundle: true,
    write: false,
    format: "esm",
    target: "es2022",
    platform: "neutral",
    mainFields: ["module", "main"],
    external: ["node:*", "chdb"],
    plugins: [
      {
        name: "hyparquet-browser-entry",
        setup(b) {
          b.onResolve({ filter: /^hyparquet$/ }, () => ({
            path: resolve(ROOT, "node_modules/hyparquet/src/index.js"),
          }));
          b.onResolve({ filter: /^hyparquet-writer$/ }, () => ({
            path: resolve(ROOT, "node_modules/hyparquet-writer/src/index.js"),
          }));
        },
      },
      {
        name: "hyparquet-compressors-alias",
        setup(b) {
          const compressPath = resolve(ROOT, "src/compress.ts");
          const errorsPath = resolve(ROOT, "src/errors.ts");
          b.onResolve({ filter: /^hyparquet-compressors$/ }, () => ({
            path: "pure-ts",
            namespace: "chdf-edge-codecs",
          }));
          b.onLoad({ filter: /.*/, namespace: "chdf-edge-codecs" }, () => ({
            resolveDir: resolve(ROOT, "src"),
            loader: "js",
            contents: [
              `import { decodeLz4Block, decodeLz4Hadoop, decodeZstd, gunzipSync, inflateAvroDeflate } from ${JSON.stringify(compressPath)};`,
              `import { fail } from ${JSON.stringify(errorsPath)};`,
              `export const decompressZstd = (i, n) => decodeZstd(i, n);`,
              `export const decompressLz4 = (i, n) => decodeLz4Hadoop(i, n);`,
              `export const decompressLz4Raw = (i, n) => decodeLz4Block(i, n);`,
              `export const decompressGzip = (i, n) => gunzipSync(i, n !== undefined ? { maxOutputBytes: n } : undefined);`,
              `export const decompressBrotli = () => fail("E-CAPABILITY", "brotli");`,
              `export const decompressSnappy = () => fail("E-CAPABILITY", "snappy");`,
              `export const gunzip = (i) => inflateAvroDeflate(i);`,
              `export const compressors = Object.freeze({ ZSTD: decompressZstd, LZ4_RAW: decompressLz4Raw, LZ4: decompressLz4, GZIP: decompressGzip, BROTLI: decompressBrotli });`,
            ].join("\n"),
          }));
        },
      },
    ],
  });
  const lakeMod = (await import(
    `data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0]!.text, "utf8").toString("base64")}`
  )) as { openIcebergTable: typeof openIcebergTable };

  const buildDeflateTable = async (
    tableUrl: string,
    codec: "deflate" | "snappy",
    compressBlock: (block: Uint8Array) => Uint8Array,
    gzipMeta = false,
  ): Promise<{ store: MockObjectStore; metaUrl: string }> => {
    const store = createMockStore();
    const schema: IcebergSchema = {
      type: "struct",
      "schema-id": 0,
      fields: [
        { id: 1, name: "id", required: true, type: "int" },
        { id: 2, name: "tag", required: true, type: "string" },
      ],
    };
    const pqBuf = parquetWriteBuffer({
      columnData: [
        { name: "id", data: [10, 20, 30], type: "INT32" },
        { name: "tag", data: ["alpha", "beta", "gamma"], type: "STRING" },
      ],
      codec: "UNCOMPRESSED",
      kvMetadata: [{ key: "iceberg.schema", value: JSON.stringify(schema) }],
    });
    const dataPath = `${tableUrl}/data/part-0.parquet`;
    store.files.set(dataPath, new Uint8Array(pqBuf));

    const manifestPath = `${tableUrl}/metadata/m1.avro`;
    const mWriter = new ByteWriter();
    await writeDataManifest({
      writer: mWriter,
      schema,
      partitionSpec: { "spec-id": 0, fields: [] },
      snapshotId: 77n,
      dataFiles: [
        {
          content: 0,
          file_path: dataPath,
          file_format: "parquet",
          partition: {},
          record_count: 3n,
          file_size_in_bytes: BigInt(pqBuf.byteLength),
          lower_bounds: { 1: serializeValue(10, "int")! },
          upper_bounds: { 1: serializeValue(30, "int")! },
        },
      ],
      formatVersion: 2,
    });
    const compressedManifest = reencodeAvroContainer(mWriter.getBytes(), codec, compressBlock);
    store.files.set(manifestPath, compressedManifest);

    const manifestListPath = `${tableUrl}/metadata/snap-77.avro`;
    const mlWriter = new ByteWriter();
    await writeManifestList({
      writer: mlWriter,
      snapshotId: 77n,
      sequenceNumber: 1n,
      manifests: [
        {
          manifest_path: manifestPath,
          manifest_length: BigInt(compressedManifest.byteLength),
          partition_spec_id: 0,
          content: 0,
          sequence_number: 1n,
          min_sequence_number: 1n,
          added_snapshot_id: 77n,
          added_files_count: 1,
          existing_files_count: 0,
          deleted_files_count: 0,
          added_rows_count: 3n,
          existing_rows_count: 0n,
          deleted_rows_count: 0n,
        },
      ],
      formatVersion: 2,
    });
    store.files.set(manifestListPath, reencodeAvroContainer(mlWriter.getBytes(), codec, compressBlock));

    const metaUrl = `${tableUrl}/metadata/v1.metadata.json${gzipMeta ? ".gz" : ""}`;
    const metaJson = JSON.stringify({
      "format-version": 2,
      "table-uuid": "44444444-4444-4444-4444-444444444444",
      location: tableUrl,
      "last-sequence-number": 1,
      "last-updated-ms": 1700000000000,
      "last-column-id": 2,
      "current-schema-id": 0,
      schemas: [schema],
      "default-spec-id": 0,
      "partition-specs": [{ "spec-id": 0, fields: [] }],
      "last-partition-id": 999,
      "default-sort-order-id": 0,
      "sort-orders": [{ "order-id": 0, fields: [] }],
      "current-snapshot-id": "77",
      snapshots: [
        {
          "snapshot-id": "77",
          "sequence-number": 1,
          "timestamp-ms": 1700000000000,
          "manifest-list": manifestListPath,
          summary: { operation: "append" },
        },
      ],
    });
    const metaBytes = new TextEncoder().encode(metaJson);
    store.files.set(metaUrl, gzipMeta ? new Uint8Array(gzipSync(metaBytes)) : metaBytes);
    return { store, metaUrl };
  };

  // 1. Raw RFC 1951 deflate manifest list + manifest + gzipped metadata without DecompressionStream
  const rawTbl = await buildDeflateTable("s3://test-bucket/warehouse/deflate_raw", "deflate", (b) => new Uint8Array(deflateRawSync(b, { level: 6 })), true);
  const prevDS = (globalThis as { DecompressionStream?: unknown }).DecompressionStream;
  Object.defineProperty(globalThis, "DecompressionStream", { value: undefined, configurable: true, writable: true });
  try {
    const lf = await lakeMod.openIcebergTable(rawTbl.metaUrl, { fetch: rawTbl.store.fetch });
    assert.equal(lf.rowCount, 3);
    assert.equal(lf.totalManifests, 1);
    assert.equal(lf.scannedDataFiles, 1);
    assert.deepEqual([...lf.sortBy("id").collect().rows()], [
      { id: 10, tag: "alpha" },
      { id: 20, tag: "beta" },
      { id: 30, tag: "gamma" },
    ]);
  } finally {
    Object.defineProperty(globalThis, "DecompressionStream", { value: prevDS, configurable: true, writable: true });
  }

  // 2. GZIP-wrapped Avro deflate manifest list + manifest
  const gzTbl = await buildDeflateTable("s3://test-bucket/warehouse/deflate_gz", "deflate", (b) => new Uint8Array(gzipSync(b)));
  const gzLf = await lakeMod.openIcebergTable(gzTbl.metaUrl, { fetch: gzTbl.store.fetch });
  assert.equal(gzLf.rowCount, 3);
  assert.deepEqual([...gzLf.sortBy("id").collect().rows()].map((r) => r["tag"]), ["alpha", "beta", "gamma"]);

  // 3. Unsupported Avro codec ("snappy") still fails loudly with E-CAPABILITY
  const snappyTbl = await buildDeflateTable("s3://test-bucket/warehouse/snappy_avro", "snappy", (b) => b);
  await assert.rejects(
    () => lakeMod.openIcebergTable(snappyTbl.metaUrl, { fetch: snappyTbl.store.fetch }),
    (err: unknown) => err instanceof ChdfError && err.code === "E-CAPABILITY",
  );
});

test("L8, L10 [fixture]: #785 adaptiveExecute() forwards timeTravel, partitionPruning, filter, columns, and row slice on s3Tables() & icebergS3() escalation and maps Iceberg structs to Tuple", async () => {
  const store = createMockStore();
  const tableUrl = "s3://test-bucket/warehouse/escalate_pin";
  const { meta2, snap1Id } = await seedPartitionedV2Table(store, tableUrl);
  const metaPath = [...store.files.keys()].filter((k) => k.endsWith(".metadata.json")).sort().at(-1)!;

  const restFetch: typeof globalThis.fetch = async (input) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.includes("/v1/config")) return new Response(JSON.stringify({}), { status: 200 });
    if (url.includes("/tables/sales")) {
      return new Response(
        JSON.stringify({
          "metadata-location": metaPath,
          metadata: JSON.parse(JSON.stringify(meta2, (_k, v) => (typeof v === "bigint" ? Number(v) : v))),
        }),
        { status: 200 },
      );
    }
    return store.fetch(input);
  };

  // 1. s3Tables() escalation with explicit snapshotId forwards iceberg_snapshot_id & use_iceberg_partition_pruning.
  const snapSql: string[] = [];
  const snapRes = await adaptiveExecute(
    { catalogUrl: "https://catalog.example.invalid", namespace: "analytics", table: "sales" },
    (f) => f.select("id"),
    {
      fetch: restFetch,
      connection: makeMockConnection(snapSql),
      clickhouseDatabase: "iceberg_db",
      preferEdge: false,
      snapshotId: snap1Id,
    },
  );
  assert.equal(snapRes.mode, "clickhouse");
  assert.match(snapRes.escalationSql ?? "", /`iceberg_db`\.`analytics\.sales`/);
  assert.deepEqual(snapRes.escalationSettings, [
    ["iceberg_snapshot_id", snap1Id.toString()],
    ["use_iceberg_partition_pruning", "1"],
  ]);

  // 2. s3Tables() escalation with asOfMs forwards iceberg_timestamp_ms & transfers edge filter + columns + row slice.
  const snap1Ts = Number(meta2.snapshots![0]!["timestamp-ms"]);
  const asOfSql: string[] = [];
  const asOfRes = await adaptiveExecute(
    { catalogUrl: "https://catalog.example.invalid", namespace: "analytics", table: "sales" },
    undefined,
    {
      fetch: restFetch,
      connection: makeMockConnection(asOfSql),
      clickhouseDatabase: "iceberg_db",
      preferEdge: false,
      asOfMs: snap1Ts,
      filter: { region: "US", amount: { $gte: 15, $lte: 30 } },
      columns: ["id", "amount"],
      rowStart: 1,
      rowEnd: 5,
    },
  );
  assert.equal(asOfRes.mode, "clickhouse");
  assert.deepEqual(asOfRes.escalationSettings, [
    ["iceberg_timestamp_ms", String(snap1Ts)],
    ["use_iceberg_partition_pruning", "1"],
  ]);
  assert.match(asOfRes.escalationSql ?? "", /WHERE/i);
  assert.match(asOfRes.escalationSql ?? "", /`region`/);
  assert.match(asOfRes.escalationSql ?? "", /`amount`/);
  assert.match(asOfRes.escalationSql ?? "", /LIMIT 4 OFFSET 1/i);
  assert.doesNotMatch(asOfRes.escalationSql ?? "", /'US'/); // L8 parameterized, never interpolated

  // 3. Unsupported filter operator fails loudly with E-CAPABILITY on escalation rather than silently dropping filter.
  await assert.rejects(
    () =>
      adaptiveExecute(
        { catalogUrl: "https://catalog.example.invalid", namespace: "analytics", table: "sales" },
        undefined,
        {
          fetch: restFetch,
          connection: makeMockConnection([]),
          clickhouseDatabase: "iceberg_db",
          preferEdge: false,
          filter: { region: { $regex: "^US" } },
        },
      ),
    (err: unknown) => err instanceof ChdfError && err.code === "E-CAPABILITY",
  );

  // 4. Iceberg struct column (e.g. GeoParquet bbox) maps to Tuple in escalated frame schema and supports dotted filter pushdown.
  const structStore = createMockStore();
  const structUrl = "s3://test-bucket/warehouse/bbox_tbl";
  const structSchema = {
    type: "struct",
    "schema-id": 0,
    fields: [
      { id: 1, name: "id", required: true, type: "int" },
      {
        id: 2,
        name: "bbox",
        required: true,
        type: {
          type: "struct",
          fields: [
            { id: 3, name: "xmin", required: true, type: "double" },
            { id: 4, name: "ymin", required: true, type: "double" },
            { id: 5, name: "xmax", required: true, type: "double" },
            { id: 6, name: "ymax", required: true, type: "double" },
          ],
        },
      },
    ],
  };
  const structMetaUrl = `${structUrl}/metadata/v1.metadata.json`;
  structStore.files.set(
    structMetaUrl,
    new TextEncoder().encode(
      JSON.stringify({
        "format-version": 2,
        "table-uuid": "55555555-5555-5555-5555-555555555555",
        location: structUrl,
        "last-sequence-number": 0,
        "last-updated-ms": 1700000000000,
        "last-column-id": 6,
        "current-schema-id": 0,
        schemas: [structSchema],
        "default-spec-id": 0,
        "partition-specs": [{ "spec-id": 0, fields: [] }],
        "last-partition-id": 999,
        "default-sort-order-id": 0,
        "sort-orders": [{ "order-id": 0, fields: [] }],
      }),
    ),
  );
  const structSql: string[] = [];
  const structRes = await adaptiveExecute(
    structMetaUrl,
    (f) => f.select("id"),
    {
      fetch: structStore.fetch,
      connection: makeMockConnection(structSql),
      preferEdge: false,
      filter: { "bbox.xmax": { $gte: -122.5 }, "bbox.xmin": { $lte: -122.3 } },
    },
  );
  assert.equal(structRes.mode, "clickhouse");
  assert.match(structRes.escalationSql ?? "", /tupleElement\([^,]+`bbox`, 'xmax'\)/);
  assert.match(structRes.escalationSql ?? "", /tupleElement\([^,]+`bbox`, 'xmin'\)/);
  assert.match(structRes.escalationSql ?? "", /NOSIGN/);
});

test("L10 [fixture]: #785 compacted Iceberg edge budget uses manifest column_sizes and Parquet footer row-group pruning before escalating", async () => {
  // Build a multi-row-group Parquet file (2 row groups of 20 rows each) with distinct id ranges [1..20] and [101..120].
  const ids = [...Array.from({ length: 20 }, (_, i) => i + 1), ...Array.from({ length: 20 }, (_, i) => i + 101)];
  const payloads = ids.map((i) => `payload-${i}-${"x".repeat(60)}`);
  const schema: IcebergSchema = {
    type: "struct",
    "schema-id": 0,
    fields: [
      { id: 1, name: "id", required: true, type: "int" },
      { id: 2, name: "payload", required: true, type: "string" },
    ],
  };
  const pqBuf = parquetWriteBuffer({
    columnData: [
      { name: "id", data: Int32Array.from(ids), type: "INT32", nullable: false },
      { name: "payload", data: payloads, type: "STRING", nullable: false },
    ],
    codec: "UNCOMPRESSED",
    rowGroupSize: 20,
    kvMetadata: [{ key: "iceberg.schema", value: JSON.stringify(schema) }],
  });
  const pqBytes = new Uint8Array(pqBuf);

  // Case A: Manifest reports compacted whole-file size exceeding maxBytes,
  // while column_sizes for projected `id` is tiny -> runs on edge with budgetBasis = "column-sizes".
  {
    const store = createMockStore();
    const tableUrl = "s3://test-bucket/warehouse/compacted_cols";
    const dataPath = `${tableUrl}/data/part-000.parquet`;
    const manifestPath = `${tableUrl}/metadata/m1.avro`;
    const mlPath = `${tableUrl}/metadata/snap-1.avro`;
    store.files.set(dataPath, pqBytes);

    const idColBytes = 200n;
    const payloadColBytes = BigInt(Math.max(1, pqBytes.byteLength - 200));
    const tightMaxBytes = Math.floor(pqBytes.byteLength * 0.5);

    const mWriter = new ByteWriter();
    await writeDataManifest({
      writer: mWriter,
      schema,
      partitionSpec: { "spec-id": 0, fields: [] },
      snapshotId: 99n,
      dataFiles: [
        {
          content: 0,
          file_path: dataPath,
          file_format: "parquet",
          partition: {},
          record_count: 40n,
          file_size_in_bytes: BigInt(pqBytes.byteLength),
          column_sizes: { 1: idColBytes, 2: payloadColBytes },
        },
      ],
      formatVersion: 2,
    });
    const mBytes = mWriter.getBytes();
    store.files.set(manifestPath, mBytes);
    const mlWriter = new ByteWriter();
    await writeManifestList({
      writer: mlWriter,
      snapshotId: 99n,
      sequenceNumber: 1n,
      manifests: [
        {
          manifest_path: manifestPath,
          manifest_length: BigInt(mBytes.byteLength),
          partition_spec_id: 0,
          content: 0,
          sequence_number: 1n,
          min_sequence_number: 1n,
          added_snapshot_id: 99n,
          added_files_count: 1,
          existing_files_count: 0,
          deleted_files_count: 0,
          added_rows_count: 40n,
          existing_rows_count: 0n,
          deleted_rows_count: 0n,
        },
      ],
      formatVersion: 2,
    });
    store.files.set(mlPath, mlWriter.getBytes());
    const metaUrl = `${tableUrl}/metadata/v1.metadata.json`;
    store.files.set(
      metaUrl,
      new TextEncoder().encode(
        JSON.stringify({
          "format-version": 2,
          "table-uuid": "66666666-6666-6666-6666-666666666666",
          location: tableUrl,
          "last-sequence-number": 1,
          "last-updated-ms": 1700000000000,
          "last-column-id": 2,
          "current-schema-id": 0,
          schemas: [schema],
          "default-spec-id": 0,
          "partition-specs": [{ "spec-id": 0, fields: [] }],
          "last-partition-id": 999,
          "default-sort-order-id": 0,
          "sort-orders": [{ "order-id": 0, fields: [] }],
          "current-snapshot-id": "99",
          snapshots: [
            { "snapshot-id": "99", "sequence-number": 1, "timestamp-ms": 1700000000000, "manifest-list": mlPath, summary: { operation: "append" } },
          ],
        }),
      ),
    );

    // Without projection, whole-file size exceeds tightMaxBytes -> actionable E-BUDGET mentioning whole-file size.
    await assert.rejects(
      () => adaptiveExecute(metaUrl, undefined, { fetch: store.fetch, onEscalate: "error", budget: { maxBytes: tightMaxBytes } }),
      (err: unknown) => err instanceof ChdfError && err.code === "E-BUDGET" && /whole-file/i.test(err.message),
    );

    // Projecting only `id` uses manifest column_sizes (~200 B + 5% footer << tightMaxBytes) -> executes on edge!
    const res = await adaptiveExecute(
      metaUrl,
      (f) => f.filter((r: any) => r.id.le(5)),
      { fetch: store.fetch, columns: ["id"], budget: { maxBytes: tightMaxBytes } },
    );
    assert.equal(res.mode, "edge");
    assert.equal(res.stats.budgetBasis, "column-sizes");
    assert.equal(res.stats.wholeFileBytes, pqBytes.byteLength);
    assert.ok((res.stats.estimatedScanBytes ?? Infinity) <= tightMaxBytes);
    assert.equal(res.table.numRows, 5);
  }

  // Case B: No column_sizes in manifest, whole file exceeds tight maxBytes & maxRows,
  // but Parquet footer row-group pruning skips row group 1 (`id <= 20`) and fits within budget!
  {
    const store = createMockStore();
    const tableUrl = "s3://test-bucket/warehouse/footer_prune";
    const dataPath = `${tableUrl}/data/part-000.parquet`;
    const manifestPath = `${tableUrl}/metadata/m1.avro`;
    const mlPath = `${tableUrl}/metadata/snap-1.avro`;
    store.files.set(dataPath, pqBytes);

    const mWriter = new ByteWriter();
    await writeDataManifest({
      writer: mWriter,
      schema,
      partitionSpec: { "spec-id": 0, fields: [] },
      snapshotId: 100n,
      dataFiles: [
        {
          content: 0,
          file_path: dataPath,
          file_format: "parquet",
          partition: {},
          record_count: 40n,
          file_size_in_bytes: BigInt(pqBytes.byteLength),
        },
      ],
      formatVersion: 2,
    });
    const mBytes = mWriter.getBytes();
    store.files.set(manifestPath, mBytes);
    const mlWriter = new ByteWriter();
    await writeManifestList({
      writer: mlWriter,
      snapshotId: 100n,
      sequenceNumber: 1n,
      manifests: [
        {
          manifest_path: manifestPath,
          manifest_length: BigInt(mBytes.byteLength),
          partition_spec_id: 0,
          content: 0,
          sequence_number: 1n,
          min_sequence_number: 1n,
          added_snapshot_id: 100n,
          added_files_count: 1,
          existing_files_count: 0,
          deleted_files_count: 0,
          added_rows_count: 40n,
          existing_rows_count: 0n,
          deleted_rows_count: 0n,
        },
      ],
      formatVersion: 2,
    });
    store.files.set(mlPath, mlWriter.getBytes());
    const metaUrl = `${tableUrl}/metadata/v1.metadata.json`;
    store.files.set(
      metaUrl,
      new TextEncoder().encode(
        JSON.stringify({
          "format-version": 2,
          "table-uuid": "77777777-7777-7777-7777-777777777777",
          location: tableUrl,
          "last-sequence-number": 1,
          "last-updated-ms": 1700000000000,
          "last-column-id": 2,
          "current-schema-id": 0,
          schemas: [schema],
          "default-spec-id": 0,
          "partition-specs": [{ "spec-id": 0, fields: [] }],
          "last-partition-id": 999,
          "default-sort-order-id": 0,
          "sort-orders": [{ "order-id": 0, fields: [] }],
          "current-snapshot-id": "100",
          snapshots: [
            { "snapshot-id": "100", "sequence-number": 1, "timestamp-ms": 1700000000000, "manifest-list": mlPath, summary: { operation: "append" } },
          ],
        }),
      ),
    );

    // Whole file has 40 rows (> maxRows: 25), but filtering id <= 20 prunes the second row group via Parquet footer!
    const res = await adaptiveExecute(
      metaUrl,
      undefined,
      {
        fetch: store.fetch,
        filter: { id: { $lte: 20 } },
        budget: { maxRows: 25, maxBytes: pqBytes.byteLength - 10 },
        initialFetchSize: 4096,
      },
    );
    assert.equal(res.mode, "edge");
    assert.equal(res.stats.budgetBasis, "parquet-footer");
    assert.equal(res.table.numRows, 20);
  }
});

function encodeBigIntBe16(n: bigint): Uint8Array {
  const bytes = new Uint8Array(16);
  let v = BigInt.asUintN(128, n);
  for (let i = 15; i >= 0; i--) {
    bytes[i] = Number(v & 0xffn);
    v >>= 8n;
  }
  return bytes;
}

async function seedSingleFileTable(
  store: MockObjectStore,
  tableUrl: string,
  schema: IcebergSchema,
  pqBytes: Uint8Array,
  rowCount: number,
  extra?: {
    readonly currentSchemaId?: number;
    readonly schemas?: readonly IcebergSchema[];
    readonly snapshotSchemaId?: number;
    readonly snapshotId?: bigint;
    readonly partitionSpec?: { readonly "spec-id": number; readonly fields: readonly Record<string, unknown>[] };
    readonly partition?: Record<string, unknown>;
    readonly deleteFiles?: readonly Record<string, unknown>[];
    readonly extraDeleteManifests?: readonly {
      readonly deleteFiles: readonly Record<string, unknown>[];
      readonly sequenceNumber: bigint;
      readonly partitionSpec?: { readonly "spec-id": number; readonly fields: readonly Record<string, unknown>[] };
    }[];
  },
): Promise<{ readonly metaUrl: string; readonly dataPath: string; readonly snapshotId: bigint }> {
  const snapId = extra?.snapshotId ?? 501n;
  const dataPath = `${tableUrl}/data/part-000.parquet`;
  const manifestPath = `${tableUrl}/metadata/m-data.avro`;
  const mlPath = `${tableUrl}/metadata/snap-${snapId}.avro`;
  const partSpec = (extra?.partitionSpec ?? { "spec-id": 0, fields: [] }) as any;
  store.files.set(dataPath, pqBytes);

  const mWriter = new ByteWriter();
  await writeDataManifest({
    writer: mWriter,
    schema,
    partitionSpec: partSpec,
    snapshotId: snapId,
    dataFiles: [
      {
        content: 0,
        file_path: dataPath,
        file_format: "parquet",
        partition: extra?.partition ?? {},
        record_count: BigInt(rowCount),
        file_size_in_bytes: BigInt(pqBytes.byteLength),
      },
    ],
    formatVersion: 2,
  });
  const mBytes = mWriter.getBytes();
  store.files.set(manifestPath, mBytes);

  const manifestEntries: Record<string, unknown>[] = [
    {
      manifest_path: manifestPath,
      manifest_length: BigInt(mBytes.byteLength),
      partition_spec_id: partSpec["spec-id"],
      content: 0,
      sequence_number: 1n,
      min_sequence_number: 1n,
      added_snapshot_id: snapId,
      added_files_count: 1,
      existing_files_count: 0,
      deleted_files_count: 0,
      added_rows_count: BigInt(rowCount),
      existing_rows_count: 0n,
      deleted_rows_count: 0n,
    },
  ];

  const deleteGroups = [
    ...(extra?.deleteFiles?.length
      ? [{ deleteFiles: extra.deleteFiles, sequenceNumber: 2n, partitionSpec: partSpec }]
      : []),
    ...(extra?.extraDeleteManifests ?? []),
  ];
  for (let i = 0; i < deleteGroups.length; i++) {
    const grp = deleteGroups[i]!;
    const delSpec = (grp.partitionSpec ?? partSpec) as any;
    const dmPath = `${tableUrl}/metadata/m-del-${i}.avro`;
    const dmWriter = new ByteWriter();
    await writeDeleteManifest({
      writer: dmWriter,
      schema,
      partitionSpec: delSpec,
      snapshotId: snapId,
      deleteFiles: grp.deleteFiles as any,
      formatVersion: 2,
    });
    const dmBytes = dmWriter.getBytes();
    store.files.set(dmPath, dmBytes);
    manifestEntries.push({
      manifest_path: dmPath,
      manifest_length: BigInt(dmBytes.byteLength),
      partition_spec_id: delSpec["spec-id"],
      content: 1,
      sequence_number: grp.sequenceNumber,
      min_sequence_number: grp.sequenceNumber,
      added_snapshot_id: snapId,
      added_files_count: grp.deleteFiles.length,
      existing_files_count: 0,
      deleted_files_count: 0,
      added_rows_count: grp.deleteFiles.reduce((s, d) => s + BigInt((d["record_count"] as bigint | number) ?? 0), 0n),
      existing_rows_count: 0n,
      deleted_rows_count: 0n,
    });
  }

  const mlWriter = new ByteWriter();
  await writeManifestList({
    writer: mlWriter,
    snapshotId: snapId,
    sequenceNumber: 2n,
    manifests: manifestEntries as any,
    formatVersion: 2,
  });
  store.files.set(mlPath, mlWriter.getBytes());

  const schemas = extra?.schemas ?? [schema];
  const metaUrl = `${tableUrl}/metadata/v1.metadata.json`;
  const maxId = schemas.flatMap((s) => s.fields.map((f) => f.id)).reduce((a, b) => Math.max(a, b), 1);
  store.files.set(
    metaUrl,
    new TextEncoder().encode(
      JSON.stringify({
        "format-version": 2,
        "table-uuid": "88888888-8888-8888-8888-888888888888",
        location: tableUrl,
        "last-sequence-number": 2,
        "last-updated-ms": 1700000000000,
        "last-column-id": maxId,
        "current-schema-id": extra?.currentSchemaId ?? schema["schema-id"],
        schemas,
        "default-spec-id": partSpec["spec-id"],
        "partition-specs": [partSpec],
        "last-partition-id": 1000,
        "default-sort-order-id": 0,
        "sort-orders": [{ "order-id": 0, fields: [] }],
        "current-snapshot-id": snapId.toString(),
        snapshots: [
          {
            "snapshot-id": snapId.toString(),
            "sequence-number": 2,
            "timestamp-ms": 1700000000000,
            "schema-id": extra?.snapshotSchemaId ?? schema["schema-id"],
            "manifest-list": mlPath,
            summary: { operation: "append" },
          },
        ],
      }),
    ),
  );
  return { metaUrl, dataPath, snapshotId: snapId };
}

test("L5 [fixture]: #787 preserves sub-ms DateTime64(6)/(9), >53-bit & scientific-notation Decimals, INT32 Decimals, and forbids Nullable(Array/Map/Tuple)", async () => {
  // 1. mapIcebergType must never emit ClickHouse-illegal Nullable(Array/Map/Tuple).
  const nestedOptList = mapIcebergType({
    type: "list",
    "element-id": 2,
    "element-required": false,
    element: { type: "list", "element-id": 3, "element-required": true, element: "string" },
  });
  assert.equal(nestedOptList.typeText, "Array(Array(String))");
  const nestedOptMap = mapIcebergType({
    type: "map",
    "key-id": 4,
    "value-id": 5,
    "value-required": false,
    key: "string",
    value: { type: "struct", fields: [{ id: 6, name: "k", required: false, type: "int" }] },
  });
  assert.equal(nestedOptMap.typeText, "Map(String, Tuple(`k` Nullable(Int32)))");

  // 2. Exact L5 Parquet decode for TIMESTAMP(MICROS), TIMESTAMP(NANOS), >53-bit DECIMAL(38,10), and INT32 DECIMAL(9,2).
  const store = createMockStore();
  const tableUrl = "s3://test-bucket/warehouse/l5_exact";
  const schema: IcebergSchema = {
    type: "struct",
    "schema-id": 0,
    fields: [
      { id: 1, name: "ts_us", required: true, type: "timestamptz" },
      { id: 2, name: "ts_ns", required: true, type: "timestamptz_ns" },
      { id: 3, name: "dec_big", required: true, type: "decimal(38, 10)" },
      { id: 4, name: "dec_i32", required: true, type: "decimal(9, 2)" },
      {
        id: 5,
        name: "tags",
        required: false,
        type: { type: "list", "element-id": 6, "element-required": false, element: "string" },
      },
    ],
  };
  const bigVal = 1234567890123456789012345678n; // 28 digits (> IEEE-754 float64 53-bit precision)
  const tinyVal = 1000n; // 0.0000001000 === 1e-7
  const pqBuf = parquetWriteBuffer({
    columnData: [
      { name: "ts_us", data: [1700000000123456n, 1700000000123457n] },
      { name: "ts_ns", data: [1700000000123456789n, 1700000000123456790n] },
      { name: "dec_big", data: [encodeBigIntBe16(bigVal), encodeBigIntBe16(tinyVal)] },
      { name: "dec_i32", data: Int32Array.from([12345, -50]) },
    ],
    schema: [
      { name: "root", num_children: 4 },
      {
        name: "ts_us",
        type: "INT64",
        repetition_type: "REQUIRED",
        logical_type: { type: "TIMESTAMP", isAdjustedToUTC: true, unit: "MICROS" as any },
        field_id: 1,
      },
      {
        name: "ts_ns",
        type: "INT64",
        repetition_type: "REQUIRED",
        logical_type: { type: "TIMESTAMP", isAdjustedToUTC: true, unit: "NANOS" as any },
        field_id: 2,
      },
      {
        name: "dec_big",
        type: "FIXED_LEN_BYTE_ARRAY",
        type_length: 16,
        repetition_type: "REQUIRED",
        logical_type: { type: "DECIMAL", precision: 38, scale: 10 },
        scale: 10,
        precision: 38,
        field_id: 3,
      },
      {
        name: "dec_i32",
        type: "INT32",
        repetition_type: "REQUIRED",
        logical_type: { type: "DECIMAL", precision: 9, scale: 2 },
        scale: 2,
        precision: 9,
        field_id: 4,
      },
    ],
    codec: "UNCOMPRESSED",
  });
  const { metaUrl } = await seedSingleFileTable(store, tableUrl, schema, new Uint8Array(pqBuf), 2);

  const lf = await openIcebergTable(metaUrl, { fetch: store.fetch });
  assert.equal(lf.schema.find((f) => f.name === "tags")?.typeText, "Array(Nullable(String))");
  const rows = [...lf.collect().rows()] as any[];
  assert.equal(rows.length, 2);
  assert.equal(rows[0].ts_us.ticks, 1700000000123456n);
  assert.equal(rows[1].ts_us.ticks, 1700000000123457n);
  assert.equal(rows[0].ts_ns.ticks, 1700000000123456789n);
  assert.equal(rows[1].ts_ns.ticks, 1700000000123456790n);
  assert.equal(rows[0].dec_big.unscaled, bigVal);
  assert.equal(rows[1].dec_big.unscaled, tinyVal);
  assert.equal(rows[0].dec_i32.unscaled, 12345n);
  assert.equal(rows[0].dec_i32.toFixed(), "123.45");
  assert.equal(rows[1].dec_i32.unscaled, -50n);

  // Filter using scientific notation 1e-7 and sub-ms timestamp distinguishes 1us apart without crashing.
  const sciMatch = await openIcebergTable(metaUrl, { fetch: store.fetch, filter: { dec_big: 1e-7 } });
  assert.equal(sciMatch.rowCount, 1);
  assert.equal(([...sciMatch.collect().rows()][0] as any).dec_big.unscaled, tinyVal);

  const subMsMatch = await openIcebergTable(metaUrl, {
    fetch: store.fetch,
    filter: { ts_us: { $gt: "2023-11-14T22:13:20.123456Z" } },
  });
  assert.equal(subMsMatch.rowCount, 1);
  assert.equal(([...subMsMatch.collect().rows()][0] as any).ts_us.ticks, 1700000000123457n);
});

test("L5, L10 [fixture]: #787 prunes and budgets delete files, supports exact equality deletes, and escalates non-Parquet or binary equality deletes", async () => {
  const store = createMockStore();
  const tableUrl = "s3://test-bucket/warehouse/deletes_budget";
  const schema: IcebergSchema = {
    type: "struct",
    "schema-id": 0,
    fields: [
      { id: 1, name: "id", required: true, type: "int" },
      { id: 2, name: "ts", required: true, type: "timestamptz" },
      { id: 3, name: "bin", required: false, type: "binary" },
    ],
  };
  const dataPq = new Uint8Array(
    parquetWriteBuffer({
      columnData: [
        { name: "id", data: Int32Array.from([1, 2, 3]) },
        { name: "ts", data: [1700000000123456n, 1700000000123457n, 1700000000123458n] },
      ],
      schema: [
        { name: "root", num_children: 2 },
        { name: "id", type: "INT32", repetition_type: "REQUIRED", field_id: 1 },
        {
          name: "ts",
          type: "INT64",
          repetition_type: "REQUIRED",
          logical_type: { type: "TIMESTAMP", isAdjustedToUTC: true, unit: "MICROS" as any },
          field_id: 2,
        },
      ],
      codec: "UNCOMPRESSED",
    }),
  );

  // Equality delete targeting exact sub-ms timestamp 1700000000123457n (row id=2 only, NOT id=1 or id=3!).
  const eqDelPath = `${tableUrl}/data/eq-del-1.parquet`;
  const eqDelPq = new Uint8Array(
    parquetWriteBuffer({
      columnData: [{ name: "ts", data: [1700000000123457n] }],
      schema: [
        { name: "root", num_children: 1 },
        {
          name: "ts",
          type: "INT64",
          repetition_type: "REQUIRED",
          logical_type: { type: "TIMESTAMP", isAdjustedToUTC: true, unit: "MICROS" as any },
          field_id: 2,
        },
      ],
      codec: "UNCOMPRESSED",
    }),
  );
  store.files.set(eqDelPath, eqDelPq);

  // Case A: Applicable equality delete + irrelevant older equality delete (seq=1 <= data seq=1 -> pruned!).
  const { metaUrl } = await seedSingleFileTable(store, tableUrl, schema, dataPq, 3, {
    extraDeleteManifests: [
      {
        sequenceNumber: 2n,
        deleteFiles: [
          {
            content: 2,
            file_path: eqDelPath,
            file_format: "parquet",
            partition: {},
            record_count: 1n,
            file_size_in_bytes: BigInt(eqDelPq.byteLength),
            equality_ids: [2],
          },
        ],
      },
      {
        sequenceNumber: 1n, // Same seq as data file -> equality delete must NOT apply and gets pruned!
        deleteFiles: [
          {
            content: 2,
            file_path: `${tableUrl}/data/stale-del.parquet`,
            file_format: "parquet",
            partition: {},
            record_count: 100n,
            file_size_in_bytes: 999999n,
            equality_ids: [2],
          },
        ],
      },
    ],
  });

  // maxFiles: 1 must fail E-BUDGET because 1 data + 1 applicable delete = 2 (stale seq=1 delete was pruned).
  await assert.rejects(
    () => adaptiveExecute(metaUrl, undefined, { fetch: store.fetch, onEscalate: "error", budget: { maxFiles: 1 } }),
    (err: unknown) => err instanceof ChdfError && err.code === "E-BUDGET" && err.estimate?.parts === 2,
  );

  // With maxFiles: 2, edge reads exact rows [1, 3] (sub-ms equality delete removed ONLY id=2!).
  const exactRes = await adaptiveExecute(metaUrl, undefined, {
    fetch: store.fetch,
    budget: { maxFiles: 2, maxBytes: 1024 * 1024, maxRows: 100 },
  });
  assert.equal(exactRes.mode, "edge");
  assert.deepEqual([...exactRes.table.rows()].map((r) => r["id"]), [1, 3]);

  // Case B: Non-Parquet (AVRO) delete file escalates cleanly to ClickHouse instead of crashing.
  const storeAvro = createMockStore();
  const avroUrl = "s3://test-bucket/warehouse/avro_del";
  const { metaUrl: avroMeta } = await seedSingleFileTable(storeAvro, avroUrl, schema, dataPq, 3, {
    deleteFiles: [
      {
        content: 1,
        file_path: `${avroUrl}/data/pos-del.avro`,
        file_format: "AVRO",
        partition: {},
        record_count: 1n,
        file_size_in_bytes: 128n,
      },
    ],
  });
  const avroSql: string[] = [];
  const avroRes = await adaptiveExecute(avroMeta, (f) => f.select("id"), {
    fetch: storeAvro.fetch,
    connection: makeMockConnection(avroSql),
  });
  assert.equal(avroRes.mode, "clickhouse");
  assert.match(avroRes.escalatedReason ?? "", /delete file format/i);

  // Case C: Binary equality delete escalates cleanly to ClickHouse instead of silently failing to match.
  const storeBin = createMockStore();
  const binUrl = "s3://test-bucket/warehouse/bin_del";
  const { metaUrl: binMeta } = await seedSingleFileTable(storeBin, binUrl, schema, dataPq, 3, {
    deleteFiles: [
      {
        content: 2,
        file_path: `${binUrl}/data/bin-eq.parquet`,
        file_format: "parquet",
        partition: {},
        record_count: 1n,
        file_size_in_bytes: 128n,
        equality_ids: [3],
      },
    ],
  });
  const binSql: string[] = [];
  const binRes = await adaptiveExecute(binMeta, (f) => f.select("id"), {
    fetch: storeBin.fetch,
    connection: makeMockConnection(binSql),
  });
  assert.equal(binRes.mode, "clickhouse");
  assert.match(binRes.escalatedReason ?? "", /binary\/fixed/i);
});

test("L5, L10 [fixture]: #787 uses current-schema-id on schema-only commits, prunes renamed columns by field_id, and caches Parquet footers", async () => {
  const store = createMockStore();
  const tableUrl = "s3://test-bucket/warehouse/evolved_schema";
  const schemaV0: IcebergSchema = {
    type: "struct",
    "schema-id": 0,
    fields: [
      { id: 1, name: "old_id", required: true, type: "int" },
      { id: 2, name: "payload", required: true, type: "string" },
    ],
  };
  const schemaV1: IcebergSchema = {
    type: "struct",
    "schema-id": 1,
    fields: [
      { id: 1, name: "event_id", required: true, type: "int" },
      { id: 2, name: "payload", required: true, type: "string" },
    ],
  };
  const ids = [...Array.from({ length: 20 }, (_, i) => i + 1), ...Array.from({ length: 20 }, (_, i) => i + 101)];
  const payloads = ids.map((i) => `val-${i}-${"p".repeat(50)}`);
  const pqBytes = new Uint8Array(
    parquetWriteBuffer({
      columnData: [
        { name: "old_id", data: Int32Array.from(ids) },
        { name: "payload", data: payloads },
      ],
      schema: [
        { name: "root", num_children: 2 },
        { name: "old_id", type: "INT32", repetition_type: "REQUIRED", field_id: 1 },
        { name: "payload", type: "BYTE_ARRAY", converted_type: "UTF8", repetition_type: "REQUIRED", field_id: 2 },
      ],
      codec: "UNCOMPRESSED",
      rowGroupSize: 20,
    }),
  );

  // Snapshot records schema-id: 0, while table's current-schema-id evolved to 1 (`old_id` -> `event_id`).
  const { metaUrl, dataPath, snapshotId } = await seedSingleFileTable(store, tableUrl, schemaV0, pqBytes, 40, {
    schemas: [schemaV0, schemaV1],
    currentSchemaId: 1,
    snapshotSchemaId: 0,
  });

  // 1. Default open uses `current-schema-id: 1` (`event_id`), NOT stale snapshot schema (`old_id`).
  store.resetRequests();
  const res = await adaptiveExecute(metaUrl, undefined, {
    fetch: store.fetch,
    columns: ["event_id"],
    filter: { event_id: { $lte: 20 } },
    budget: { maxRows: 25, maxBytes: pqBytes.byteLength - 10 },
    initialFetchSize: 4096,
  });
  assert.equal(res.mode, "edge");
  assert.equal(res.stats.budgetBasis, "parquet-footer");
  assert.equal(res.table.numRows, 20);
  assert.equal(res.table.columns[0]?.name, "event_id");

  // Parquet file footer must be cached between refineEdgeBudgetFromParquetFooters and readExactIcebergDataFile.
  const dataGets = store.requests.filter((r) => r.method === "GET" && r.url.endsWith("/part-000.parquet"));
  const rangeHeaders = dataGets.map((r) => r.headers["range"] ?? "");
  const uniqueRanges = new Set(rangeHeaders);
  assert.equal(rangeHeaders.length, uniqueRanges.size, `Expected cached Range requests without duplicate footer fetch, got: ${JSON.stringify(rangeHeaders)}`);

  // 2. Explicit time-travel (`snapshotId`) uses that snapshot's historical schema (`old_id`).
  const hist = await openIcebergTable(metaUrl, { fetch: store.fetch, snapshotId });
  assert.equal(hist.schema[0]?.name, "old_id");
  assert.equal(hist.rowCount, 40);
  assert.ok(dataPath.endsWith("/part-000.parquet"));
});

test("L4, L5 [fixture]: #787 aligns edge and ClickHouse filter semantics (SQL 3VL NULLs, sibling $or keys, and Date/DateValue/DecimalValue literals)", async () => {
  const store = createMockStore();
  const tableUrl = "s3://test-bucket/warehouse/filter_3vl";
  const schema: IcebergSchema = {
    type: "struct",
    "schema-id": 0,
    fields: [
      { id: 1, name: "id", required: true, type: "int" },
      { id: 2, name: "score", required: false, type: "int" },
      { id: 3, name: "tag", required: false, type: "string" },
      { id: 4, name: "dt", required: true, type: "date" },
      { id: 5, name: "amt", required: true, type: "decimal(10, 2)" },
    ],
  };
  const d1 = Math.floor(Date.UTC(2025, 2, 1) / 86_400_000); // 2025-03-01
  const d2 = Math.floor(Date.UTC(2025, 2, 2) / 86_400_000); // 2025-03-02
  const pqBytes = new Uint8Array(
    parquetWriteBuffer({
      columnData: [
        { name: "id", data: Int32Array.from([1, 2, 3, 4]) },
        { name: "score", data: [10, 20, null, 30] },
        { name: "tag", data: ["a", "a", "a", "b"] },
        { name: "dt", data: Int32Array.from([d1, d2, d1, d2]) },
        { name: "amt", data: Int32Array.from([1250, 2500, 1250, 3000]) },
      ],
      schema: [
        { name: "root", num_children: 5 },
        { name: "id", type: "INT32", repetition_type: "REQUIRED", field_id: 1 },
        { name: "score", type: "INT32", repetition_type: "OPTIONAL", field_id: 2 },
        { name: "tag", type: "BYTE_ARRAY", converted_type: "UTF8", repetition_type: "OPTIONAL", field_id: 3 },
        { name: "dt", type: "INT32", converted_type: "DATE", repetition_type: "REQUIRED", field_id: 4 },
        {
          name: "amt",
          type: "INT32",
          repetition_type: "REQUIRED",
          logical_type: { type: "DECIMAL", precision: 10, scale: 2 },
          scale: 2,
          precision: 10,
          field_id: 5,
        },
      ],
      codec: "UNCOMPRESSED",
    }),
  );
  const { metaUrl } = await seedSingleFileTable(store, tableUrl, schema, pqBytes, 4);

  // SQL 3VL: $ne, $nin, $not, $nor all exclude NULL rows (id=3 has score=null).
  const neIds = [...(await openIcebergTable(metaUrl, { fetch: store.fetch, filter: { score: { $ne: 10 } } })).collect().rows()].map((r) => r["id"]);
  assert.deepEqual(neIds, [2, 4]);

  const ninIds = [...(await openIcebergTable(metaUrl, { fetch: store.fetch, filter: { score: { $nin: [10, 20] } } })).collect().rows()].map((r) => r["id"]);
  assert.deepEqual(ninIds, [4]);

  const notIds = [...(await openIcebergTable(metaUrl, { fetch: store.fetch, filter: { score: { $not: { $eq: 10 } } } })).collect().rows()].map((r) => r["id"]);
  assert.deepEqual(notIds, [2, 4]);

  const norIds = [...(await openIcebergTable(metaUrl, { fetch: store.fetch, filter: { $nor: [{ score: 10 }] } })).collect().rows()].map((r) => r["id"]);
  assert.deepEqual(norIds, [2, 4]);

  // Explicit null checks still match / exclude NULL rows.
  const isNullIds = [...(await openIcebergTable(metaUrl, { fetch: store.fetch, filter: { score: null } })).collect().rows()].map((r) => r["id"]);
  assert.deepEqual(isNullIds, [3]);
  const isNotNullIds = [...(await openIcebergTable(metaUrl, { fetch: store.fetch, filter: { score: { $ne: null } } })).collect().rows()].map((r) => r["id"]);
  assert.deepEqual(isNotNullIds, [1, 2, 4]);

  // Sibling key alongside $or must NOT be dropped.
  const sibIds = [
    ...(
      await openIcebergTable(metaUrl, {
        fetch: store.fetch,
        filter: { tag: "a", $or: [{ score: 20 }, { score: 30 }] },
      })
    ).collect().rows(),
  ].map((r) => r["id"]);
  assert.deepEqual(sibIds, [2]);

  // Date, DateValue, and DecimalValue literals work identically on edge AND ClickHouse escalation.
  const full = await openIcebergTable(metaUrl, { fetch: store.fetch });
  const row0 = [...full.collect().rows()][0] as any;
  const dateObjIds = [...(await openIcebergTable(metaUrl, { fetch: store.fetch, filter: { dt: new Date("2025-03-01T00:00:00Z") } })).collect().rows()].map((r) => r["id"]);
  assert.deepEqual(dateObjIds, [1, 3]);
  const dateValIds = [...(await openIcebergTable(metaUrl, { fetch: store.fetch, filter: { dt: row0.dt, amt: row0.amt } })).collect().rows()].map((r) => r["id"]);
  assert.deepEqual(dateValIds, [1, 3]);

  const escSql: string[] = [];
  const escRes = await adaptiveExecute(metaUrl, (f) => f.select("id"), {
    fetch: store.fetch,
    connection: makeMockConnection(escSql),
    preferEdge: false,
    filter: { dt: new Date("2025-03-01T00:00:00Z"), amt: 12.5 },
  });
  assert.equal(escRes.mode, "clickhouse");
  assert.match(escRes.escalationSql ?? "", /WHERE/i);
});

test("L8, L10 [fixture]: #787 unifies escalation auth/endpoint/region/snapshot-pinning, escalates raw parser errors, fixes partitionFilterApplied, and registers IcebergLocalFrame in localFrameData", async () => {
  const store = createMockStore();
  const tableUrl = "s3://test-bucket/warehouse/esc_unified";
  const schema: IcebergSchema = {
    type: "struct",
    "schema-id": 0,
    fields: [
      { id: 1, name: "id", required: true, type: "int" },
      { id: 2, name: "label", required: true, type: "string" },
    ],
  };
  const pqBytes = new Uint8Array(
    parquetWriteBuffer({
      columnData: [
        { name: "id", data: Int32Array.from([1, 2]) },
        { name: "label", data: ["x", "y"] },
      ],
      schema: [
        { name: "root", num_children: 2 },
        { name: "id", type: "INT32", repetition_type: "REQUIRED", field_id: 1 },
        { name: "label", type: "BYTE_ARRAY", converted_type: "UTF8", repetition_type: "REQUIRED", field_id: 2 },
      ],
      codec: "UNCOMPRESSED",
    }),
  );
  const { metaUrl, snapshotId } = await seedSingleFileTable(store, tableUrl, schema, pqBytes, 2);

  // 1. Non-partitioned filter does NOT falsely report partitionFilterApplied = true.
  const nonPart = await openIcebergTable(metaUrl, { fetch: store.fetch, filter: { id: { $gte: 1 } } });
  assert.equal(nonPart.partitionFilterApplied, false);

  // 2. IcebergLocalFrame proxy is registered in localFrameData (usable in externalTable & local join/subquery).
  assert.ok(localFrameData(nonPart) !== undefined, "Expected IcebergLocalFrame proxy to be registered in localFrameData");
  const right = toLocal([{ id: 1, bonus: 99 }]);
  const joined = right.join(nonPart as any, { on: "id" }).collect();
  assert.equal(joined.numRows, 1);
  assert.equal(([...joined.rows()][0] as any).label, "x");
  const ext = externalTable("ice_ext", nonPart as any);
  assert.match(ext.sql().sql, /`ice_ext`/);
  const inFiltered = right.filter((r: any) => r.id.isIn((nonPart as any).select("id"))).collect();
  assert.equal(inFiltered.numRows, 1);
  assert.equal(toLocal(nonPart as any).collect().numRows, 2);

  // 3. Escalation with s3Endpoint translates URL, defaults anonymous auth to NOSIGN, and auto-pins snapshotId!
  const epUrls: string[] = [];
  const epSql: string[] = [];
  const epRes = await adaptiveExecute(metaUrl, (f) => f.select("id"), {
    fetch: async (input, init) => {
      const u = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      epUrls.push(u);
      return store.fetch(u.replace("https://minio.local:9000/test-bucket/", "https://test-bucket.s3.amazonaws.com/"), init);
    },
    s3Endpoint: "https://minio.local:9000",
    connection: makeMockConnection(epSql),
    preferEdge: false,
  });
  assert.equal(epRes.mode, "clickhouse");
  assert.ok(epUrls.some((u) => u.startsWith("https://minio.local:9000/test-bucket/")));
  assert.match(epRes.escalationSql ?? "", /icebergS3\('https:\/\/minio\.local:9000\/test-bucket\/warehouse\/esc_unified', NOSIGN\)/);
  assert.deepEqual(epRes.escalationSettings, [
    ["iceberg_snapshot_id", snapshotId.toString()],
    ["use_iceberg_partition_pruning", "1"],
  ]);

  // 4. SigV4 without s3Endpoint uses regional S3 endpoint and staticKeys on escalation.
  const regUrls: string[] = [];
  const regSql: string[] = [];
  const regRes = await adaptiveExecute(metaUrl, (f) => f.select("id"), {
    fetch: async (input, init) => {
      const u = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      regUrls.push(u);
      return store.fetch(u.replace("https://test-bucket.s3.eu-west-1.amazonaws.com/", "https://test-bucket.s3.amazonaws.com/"), init);
    },
    auth: { kind: "sigv4", region: "eu-west-1", accessKeyId: "AKIA_KEY", secretAccessKey: "SEC_KEY" },
    connection: makeMockConnection(regSql),
    preferEdge: false,
  });
  assert.equal(regRes.mode, "clickhouse");
  assert.ok(regUrls.some((u) => u.startsWith("https://test-bucket.s3.eu-west-1.amazonaws.com/")));
  assert.match(regRes.escalationSql ?? "", /'AKIA_KEY', 'SEC_KEY'/);

  // 5. Raw hyparquet parser Error during edge read escalates cleanly via adaptiveExecute instead of crashing.
  const badStore = createMockStore();
  const badUrl = "s3://test-bucket/warehouse/corrupt_pq";
  const { metaUrl: badMeta } = await seedSingleFileTable(
    badStore,
    badUrl,
    schema,
    new TextEncoder().encode("NOT_A_VALID_PARQUET_FILE_HEADER_AND_FOOTER_BYTES"),
    2,
  );
  const badSql: string[] = [];
  const badRes = await adaptiveExecute(badMeta, (f) => f.select("id"), {
    fetch: badStore.fetch,
    connection: makeMockConnection(badSql),
  });
  assert.equal(badRes.mode, "clickhouse");
  assert.match(badRes.escalatedReason ?? "", /could not decode/i);
});

test("L5, L10 [fixture]: (#790) Iceberg v3 geometry/geography and binary preserve raw WKB Uint8Array via Column.getBytes() and prune via geoBboxFilter()", async () => {
  assert.deepEqual(mapIcebergType("geometry"), { dtype: { kind: "string" }, typeText: "String" });
  assert.deepEqual(mapIcebergType("geometry(OGC:CRS84)"), { dtype: { kind: "string" }, typeText: "String" });
  assert.deepEqual(mapIcebergType("geography"), { dtype: { kind: "string" }, typeText: "String" });
  assert.deepEqual(mapIcebergType("geography('spherical')"), { dtype: { kind: "string" }, typeText: "String" });

  const wkbSf = new Uint8Array(21);
  const v = new DataView(wkbSf.buffer);
  v.setUint8(0, 1);
  v.setUint32(1, 1, true);
  v.setFloat64(5, -122.4194, true);
  v.setFloat64(13, 37.7749, true);
  const rawBin = new Uint8Array([0xff, 0xfe, 0x80, 0x00, 0xc0]);

  const store = createMockStore();
  const tableUrl = "s3://test-bucket/warehouse/geo_v3";
  const schema: IcebergSchema = {
    type: "struct",
    "schema-id": 0,
    fields: [
      { id: 1, name: "id", required: true, type: "int" },
      { id: 2, name: "lon", required: true, type: "double" },
      { id: 3, name: "lat", required: true, type: "double" },
      { id: 4, name: "geom", required: true, type: "binary" },
      { id: 5, name: "raw_blob", required: true, type: "binary" },
    ],
  };
  const pqBytes = new Uint8Array(
    parquetWriteBuffer({
      columnData: [
        { name: "id", data: Int32Array.from([1, 2]) },
        { name: "lon", data: Float64Array.from([-122.4194, 175.0]) },
        { name: "lat", data: Float64Array.from([37.7749, -17.5]) },
        { name: "geom", data: [wkbSf, rawBin] },
        { name: "raw_blob", data: [rawBin, wkbSf] },
      ],
      schema: [
        { name: "root", num_children: 5 },
        { name: "id", type: "INT32", repetition_type: "REQUIRED", field_id: 1 },
        { name: "lon", type: "DOUBLE", repetition_type: "REQUIRED", field_id: 2 },
        { name: "lat", type: "DOUBLE", repetition_type: "REQUIRED", field_id: 3 },
        { name: "geom", type: "BYTE_ARRAY", repetition_type: "REQUIRED", field_id: 4 },
        { name: "raw_blob", type: "BYTE_ARRAY", repetition_type: "REQUIRED", field_id: 5 },
      ],
      codec: "UNCOMPRESSED",
    }),
  );
  const { metaUrl } = await seedSingleFileTable(store, tableUrl, schema, pqBytes, 2);
  const { geoBboxFilter } = await import("../src/geo.ts");

  const full = await openIcebergTable(metaUrl, { fetch: store.fetch });
  assert.deepEqual(full.table.col("geom").getBytes(0), wkbSf);
  assert.deepEqual(full.table.col("raw_blob").getBytes(0), rawBin);

  // Filter using geoBboxFilter (points mode) for SF only
  const sfOnly = await openIcebergTable(metaUrl, {
    fetch: store.fetch,
    filter: geoBboxFilter([-123, 37, -122, 38], { mode: "points", lonColumn: "lon", latColumn: "lat" }) as never,
  });
  assert.equal(sfOnly.table.numRows, 1);
  assert.equal(sfOnly.table.col("id").get(0), 1);
  assert.deepEqual(sfOnly.table.col("geom").getBytes(0), wkbSf);

  // Antimeridian wrap matches lon=175.0
  const amOnly = await openIcebergTable(metaUrl, {
    fetch: store.fetch,
    filter: geoBboxFilter([170, -20, -170, 20], { mode: "points", lonColumn: "lon", latColumn: "lat" }) as never,
  });
  assert.equal(amOnly.table.numRows, 1);
  assert.equal(amOnly.table.col("id").get(0), 2);
});
