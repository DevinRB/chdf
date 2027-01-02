// W4: Terminals, §9.4 failure injection, L6/S22 truncation probe, runtime law/join checks,
// and every computable fixture executed through chdf's own transport (spec §8.3, §8.4, §9.4–§9.6, §11.1).

import assert from "node:assert/strict";
import { createServer, type Socket } from "node:net";
import { test } from "node:test";
import { Session } from "chdb";
import type {
  Capabilities,
  CatalogSnapshot,
  Codec,
  CompiledQuery,
  FixtureRow,
  QueryProgress,
  Table,
  Transport,
  TransportRequest,
} from "../spec/contracts.ts";
import "../src/arrow.ts";
import { checkArrowFraming, encodeArrowStream } from "../src/arrow.ts";
import { versionOf } from "../src/catalog.ts";
import { buildConnection } from "../src/connect.ts";
import { fromRows } from "../src/io.ts";
import { decodeRowBinary } from "../src/rowbinary.ts";
import {
  ChdfError,
  catalog,
  connect,
  count,
  decodeCursor,
  desc,
  encodeCursor,
  law,
  param,
  sql,
  t,
  tableRef,
  toLocal,
  wireParams,
} from "../src/index.ts";
import { seal } from "../src/seal.ts";
import { PROBE_SQL, buildCapabilities, defaultCapabilities } from "../src/probe.ts";
import { SLICE, type TableImpl } from "../src/result.ts";
import { createDirectTransport, createMockTransport } from "../src/transport.ts";
import { paramText } from "../src/wire.ts";
import { asked, built, fixtures } from "../fixtures/index.ts";
import { ddl } from "../fixtures/shape.ts";
import { toEngine } from "./fixtures.ts";

// ---- Shared single chdb Session (chdb allows one Session per process) -------

const session = new Session();
const LIVE_URL = process.env["CHDF_ENGINE_URL"];
const tick = (name: string): string => "`" + name.replace(/\\/g, "\\\\").replace(/`/g, "\\`") + "`";
const enc = new TextEncoder();

async function chdbBytes(
  sql: string,
  format: "RowBinaryWithNamesAndTypes" | "ArrowStream",
  params: Record<string, unknown> = {},
  settings: Record<string, string> = {},
): Promise<Uint8Array> {
  const cleanSql = sql.replace(/\s+FORMAT\s+\w+\s*$/i, "");
  const entries = Object.entries(settings).filter(([k]) => !["wait_end_of_query", "enable_http_compression", "log_comment"].includes(k));
  const tail = entries.length
    ? ` SETTINGS ${entries.map(([k, v]) => `${k} = ${/^-?\d+$/.test(v) ? v : `'${v}'`}`).join(", ")}`
    : "";
  const full = `${cleanSql}${tail}`;
  const res = Object.keys(params).length
    ? await session.queryBindAsync(full, params, { format })
    : await session.queryAsync(full, { format });
  return res.bytes();
}

/** Build an embedded chdb Transport that executes every chdf query through chdf's own codecs. */
function createChdbTransport(codec: Codec = "row_binary", capOverrides: Partial<Capabilities> = {}): {
  readonly transport: Transport;
  readonly calls: TransportRequest[];
} {
  const calls: TransportRequest[] = [];
  const caps = defaultCapabilities({ codec, ...capOverrides });
  const transport: Transport = Object.freeze({
    kind: "mock" as const,
    async probe() {
      return { capabilities: caps };
    },
    async execute(request: TransportRequest) {
      calls.push(request);
      const q = request.query as CompiledQuery;
      const effCodec: Codec = q.codec === "json_compact" ? "row_binary" : q.codec;
      const format = effCodec === "row_binary" ? "RowBinaryWithNamesAndTypes" : "ArrowStream";
      const settings: Record<string, string> = {};
      for (const [k, v] of q.settings) settings[k] = v;
      if (format === "ArrowStream") settings["output_format_arrow_compression_method"] = "none";
      const rawParams = wireParams({ params: q.params, unbound: q.unbound });
      const params: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(rawParams)) {
        params[k] = typeof v === "object" && v !== null && !Array.isArray(v) ? paramText(v) : v;
      }
      const bytes = await chdbBytes(q.wireSql, format, params, settings);
      async function* one() {
        yield bytes;
      }
      return Object.freeze({ codec: effCodec, batches: one() });
    },
  });
  return { transport, calls };
}

/** Convert a chdf Table cell into canonical fixture text (mirrors test/fixtures.ts). */
function cellToCanonical(value: unknown, typeText: string): string | null {
  if (value === null || value === undefined) return null;
  let inner = typeText;
  for (let m; (m = /^(?:Nullable|LowCardinality)\((.*)\)$/.exec(inner)); ) inner = m[1]!;
  if (typeof value === "object") {
    if ("unscaled" in value && "scale" in value) return String(value);
    if ("ticks" in value && "precision" in value) return String((value as { ticks: bigint }).ticks);
    if ("days" in value && typeof (value as { days: number }).days === "number") return (value as unknown as { toISOString(): string }).toISOString();
  }
  if (typeof value === "number") {
    if (Number.isNaN(value)) return "NaN";
    if (!Number.isFinite(value)) return value > 0 ? "Infinity" : "-Infinity";
    return Object.is(value, -0) ? "-0" : String(value);
  }
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "bigint") return value.toString();
  if (inner.startsWith("Decimal(")) return String(value);
  return String(value);
}

function tableToFixtureRows(table: Table): FixtureRow[] {
  const cols = table.columns.map((c) => ({ info: c, col: table.col(c.name as never) }));
  const out: FixtureRow[] = [];
  for (let r = 0; r < table.numRows; r++) {
    const row: Record<string, string | null> = {};
    for (const c of cols) row[c.info.name] = cellToCanonical(c.col.get(r), c.info.typeText);
    out.push(row);
  }
  return out;
}

function emptySnapshot(): CatalogSnapshot {
  return {
    snapshotVersion: "0.5",
    serverVersion: "26.11.0.0",
    pulledAt: "2026-11-30T00:00:00Z",
    catalogVersion: versionOf([]),
    tables: [],
    dictionaries: [],
  };
}

// ---- Test data setup on embedded chdb ---------------------------------------

session.query("CREATE DATABASE IF NOT EXISTS w4_test", "Null");
session.query("DROP TABLE IF EXISTS w4_test.items", "Null");
session.query(
  "CREATE TABLE w4_test.items (id UInt32, grp String, val Int64, note Nullable(String)) ENGINE = MergeTree ORDER BY id",
  "Null",
);
session.query(
  "INSERT INTO w4_test.items VALUES " +
    "(1, 'a', 10, 'one'), (2, 'a', 20, NULL), (3, 'b', 30, 'three'), " +
    "(4, 'b', 40, 'four'), (5, 'c', 50, NULL), (6, 'c', 60, 'six')",
  "Null",
);

session.query("DROP TABLE IF EXISTS w4_test.dim_unique", "Null");
session.query("CREATE TABLE w4_test.dim_unique (k Nullable(String), label String) ENGINE = Memory", "Null");
session.query(
  "INSERT INTO w4_test.dim_unique VALUES ('a', 'Alpha'), ('b', 'Beta'), ('c', 'Gamma'), (NULL, 'NullOne'), (NULL, 'NullTwo')",
  "Null",
);

session.query("DROP TABLE IF EXISTS w4_test.dim_dup", "Null");
session.query("CREATE TABLE w4_test.dim_dup (k Nullable(String), label String) ENGINE = Memory", "Null");
session.query(
  "INSERT INTO w4_test.dim_dup VALUES ('a', 'Alpha1'), ('a', 'Alpha2'), ('b', 'Beta')",
  "Null",
);

const itemsRef = tableRef("w4_test", "items", {
  id: t.UInt32,
  grp: t.String,
  val: t.Int64,
  note: t.Nullable(t.String),
});
const dimUniqueRef = tableRef("w4_test", "dim_unique", { k: t.Nullable(t.String), label: t.String });
const dimDupRef = tableRef("w4_test", "dim_dup", { k: t.Nullable(t.String), label: t.String });

// ---- 1. L6, S22 [fixture]: Truncation probe, overflow modes, show() ---------

test("L6, S22 [fixture]: truncation probe sets meta.complete on head() and collect({ maxRows }), never mutates sql(), handles overflow modes, and show() warns prominently", async () => {
  const { transport } = createChdbTransport("row_binary");
  const conn = buildConnection(emptySnapshot(), defaultCapabilities({ codec: "row_binary" }), transport);
  const sorted = conn.attach(itemsRef.sortBy("id"));

  // Base SQL never contains sentinel LIMIT.
  const baseSql = sorted.sql().sql;
  assert.ok(!/\bLIMIT\b/.test(baseSql), `sql() must not carry sentinel LIMIT: ${baseSql}`);

  // Truncated: n < total (6 rows in table).
  const h3 = await sorted.head(3);
  assert.equal(h3.numRows, 3);
  assert.equal(h3.meta.complete, false);
  assert.deepEqual(h3.meta.incomplete, { reason: "limit" });
  assert.equal(h3.col("id").length, 3);
  assert.equal(h3.col("note").nullCount, 1); // row 1 (id=2) is NULL
  assert.deepEqual([...h3.rows()].map((r) => r["id"]), [1, 2, 3]);
  assert.equal(sorted.sql().sql, baseSql, "head() never mutates frame.sql()");

  // Exact match: n === total (6) -> complete: true!
  const h6 = await sorted.head(6);
  assert.equal(h6.numRows, 6);
  assert.equal(h6.meta.complete, true);
  assert.equal(h6.meta.incomplete, undefined);
  assert.equal(h6.col("note").nullCount, 2);

  // Larger than total: n > total -> complete: true!
  const h20 = await sorted.head(20);
  assert.equal(h20.numRows, 6);
  assert.equal(h20.meta.complete, true);
  assert.equal(h20.meta.incomplete, undefined);

  // Zero limit on non-empty table -> 0 rows, complete: false!
  const h0 = await sorted.head(0);
  assert.equal(h0.numRows, 0);
  assert.equal(h0.meta.complete, false);
  assert.deepEqual(h0.meta.incomplete, { reason: "limit" });

  // Zero limit on empty frame -> 0 rows, complete: true!
  const empty = conn.attach(itemsRef.filter((r) => r.id.gt(999)));
  const e0 = await empty.head(0);
  assert.equal(e0.numRows, 0);
  assert.equal(e0.meta.complete, true);
  assert.equal(e0.meta.incomplete, undefined);

  // collect({ maxRows }) behaves identically to head().
  const c2 = await sorted.collect({ maxRows: 2 });
  assert.equal(c2.numRows, 2);
  assert.equal(c2.meta.complete, false);
  assert.deepEqual(c2.meta.incomplete, { reason: "limit" });
  const c10 = await sorted.collect({ maxRows: 10 });
  assert.equal(c10.numRows, 6);
  assert.equal(c10.meta.complete, true);

  // Frame that already has .limit(3): head(5) is complete, head(2) is truncated.
  const lim3 = conn.attach(itemsRef.sortBy("id").limit(3));
  const l3h5 = await lim3.head(5);
  assert.equal(l3h5.numRows, 3);
  assert.equal(l3h5.meta.complete, true);
  const l3h2 = await lim3.head(2);
  assert.equal(l3h2.numRows, 2);
  assert.equal(l3h2.meta.complete, false);
  assert.deepEqual(l3h2.meta.incomplete, { reason: "limit" });

  // Invalid maxRows / head n rejected with E-TYPE.
  await assert.rejects(() => sorted.collect({ maxRows: -1 }), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
  await assert.rejects(() => sorted.head(1.5), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");

  // Unoverridable truncating overflow mode -> meta.complete = "unknown", incomplete = { reason: "overflow", modes }.
  const ovCaps = defaultCapabilities({
    codec: "row_binary",
    overflow: defaultCapabilities().overflow.map((o) =>
      o.mode === "read" || o.mode === "result"
        ? Object.freeze({ mode: o.mode, value: "break", limit: "1000", changeable: false, canTruncate: true })
        : o,
    ),
  });
  const ovConn = buildConnection(emptySnapshot(), ovCaps, transport);
  const ovSorted = ovConn.attach(itemsRef.sortBy("id"));
  const ovFull = await ovSorted.collect();
  assert.equal(ovFull.meta.complete, "unknown");
  assert.deepEqual(ovFull.meta.incomplete, { reason: "overflow", modes: ["result", "read"] });
  // When sentinel row ALSO arrived, limit truncation takes precedence (complete: false, §9.5).
  const ovTrunc = await ovSorted.head(2);
  assert.equal(ovTrunc.meta.complete, false);
  assert.deepEqual(ovTrunc.meta.incomplete, { reason: "limit" });

  // show() prints a prominent WARNING banner when complete !== true, and none when complete === true (§9.5).
  const logged: string[] = [];
  const origLog = console.log;
  console.log = (...args: unknown[]) => logged.push(args.map(String).join(" "));
  try {
    await sorted.show(2);
    await sorted.show(10);
    await ovSorted.show(10);
  } finally {
    console.log = origLog;
  }
  assert.match(logged[0]!, /WARNING: INCOMPLETE RESULT/);
  assert.ok(!/WARNING:/.test(logged[1]!), `complete show() should not warn: ${logged[1]}`);
  assert.match(logged[2]!, /WARNING: COMPLETENESS UNKNOWN.*result, read/);

  // Zero-copy slice shares DetachState with source table.
  const full = await sorted.collect();
  const prefix = (full as unknown as TableImpl)[SLICE](2);
  assert.equal(prefix.numRows, 2);
  prefix.detach();
  assert.throws(() => full.numRows, (e: unknown) => e instanceof ChdfError && e.code === "E-DETACHED");
});

// ---- 2. §9.4 Fault-injection HTTP server (rules 1–7) ------------------------

interface FaultPlan {
  readonly status?: number;
  readonly headers?: Record<string, string>;
  readonly chunks: readonly Uint8Array[];
  readonly kind: "ok" | "fin" | "rst" | "stall" | "fin-in-terminator" | "fin-in-size-line" | "trickle";
  readonly delayMs?: number;
}

async function startFaultServer(plans: ReadonlyMap<string, FaultPlan>): Promise<{ readonly url: string; close(): Promise<void> }> {
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    let buf: Buffer = Buffer.alloc(0);
    let handled = false;
    socket.on("data", (d) => {
      if (handled) return;
      buf = Buffer.concat([buf, Buffer.isBuffer(d) ? d : Buffer.from(d)]);
      const headEnd = buf.indexOf("\r\n\r\n");
      if (headEnd < 0) return;
      const headLines = buf.subarray(0, headEnd).toString("latin1").split("\r\n");
      const reqLine = headLines[0] ?? "";
      const headers = Object.fromEntries(
        headLines.slice(1).map((l) => [l.slice(0, l.indexOf(":")).toLowerCase(), l.slice(l.indexOf(":") + 1).trim()]),
      );
      const cl = Number(headers["content-length"] ?? 0);
      if (buf.length < headEnd + 4 + cl) return;
      handled = true;

      const path = (reqLine.split(" ")[1] ?? "/").split("?")[0]!;
      const plan = plans.get(path);
      if (!plan) {
        socket.end("HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n");
        return;
      }
      const status = plan.status ?? 200;
      const extraHdrs = Object.entries(plan.headers ?? {}).map(([k, v]) => `${k}: ${v}\r\n`).join("");
      socket.write(`HTTP/1.1 ${status} OK\r\nTransfer-Encoding: chunked\r\n${extraHdrs}\r\n`);

      const frame = (c: Uint8Array) => Buffer.concat([Buffer.from(`${c.length.toString(16)}\r\n`), Buffer.from(c), Buffer.from("\r\n")]);

      if (plan.kind === "ok") {
        for (const c of plan.chunks) if (c.length) socket.write(frame(c));
        socket.end("0\r\n\r\n");
      } else if (plan.kind === "fin") {
        // Send first chunk with a larger declared size, then clean FIN mid-chunk.
        const first = plan.chunks[0] ?? new Uint8Array([1, 2, 3]);
        socket.write(Buffer.from(`${(first.length + 100).toString(16)}\r\n`));
        socket.write(Buffer.from(first));
        socket.end();
      } else if (plan.kind === "rst") {
        const first = plan.chunks[0] ?? new Uint8Array([1, 2, 3]);
        socket.write(Buffer.from(`${(first.length + 100).toString(16)}\r\n`));
        socket.write(Buffer.from(first));
        socket.resetAndDestroy();
      } else if (plan.kind === "fin-in-terminator") {
        for (const c of plan.chunks) if (c.length) socket.write(frame(c));
        socket.end("0\r\n"); // missing final \r\n
      } else if (plan.kind === "fin-in-size-line") {
        if (plan.chunks[0]?.length) socket.write(frame(plan.chunks[0]!));
        socket.end("a"); // truncated hex chunk-size line
      } else if (plan.kind === "stall") {
        if (plan.chunks[0]?.length) socket.write(frame(plan.chunks[0]!));
        // Hold socket open without sending anything else so idleTimeout fires.
      } else if (plan.kind === "trickle") {
        const delay = plan.delayMs ?? 30;
        let idx = 0;
        const sendNext = () => {
          if (socket.destroyed) return;
          if (idx >= plan.chunks.length) {
            socket.end("0\r\n\r\n");
            return;
          }
          const c = plan.chunks[idx++]!;
          if (c.length) socket.write(frame(c));
          setTimeout(sendNext, delay);
        };
        sendNext();
      }
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("unexpected server address");
  return {
    url: `http://127.0.0.1:${addr.port}`,
    async close() {
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

test("W4 §9.4 failure injection: every injected failure across rules 1–7 is detected over real HTTP", async () => {
  const rb5 = await chdbBytes("SELECT toUInt32(number) AS id FROM numbers(5)", "RowBinaryWithNamesAndTypes");
  const rb2 = await chdbBytes("SELECT toUInt32(number) AS id FROM numbers(2)", "RowBinaryWithNamesAndTypes");
  const arrow5 = await chdbBytes(
    "SELECT toUInt32(number) AS id FROM numbers(5)",
    "ArrowStream",
    {},
    { output_format_arrow_compression_method: "none" },
  );
  assert.equal(checkArrowFraming(arrow5), null);
  const rb0 = await chdbBytes("SELECT toUInt32(number) AS id FROM numbers(0)", "RowBinaryWithNamesAndTypes");

  const b64_5 = Buffer.from(rb5).toString("base64");
  const b64_0 = Buffer.from(rb0).toString("base64");
  const tag = "deadbeefcafebabe";
  const excText = "Code: 241. DB::Exception: Memory limit exceeded\n";
  const tagBlock = enc.encode(`\r\n__exception__\r\n${tag}\r\n${excText}${excText.length} ${tag}\r\n__exception__\r\n`);

  const plans = new Map<string, FaultPlan>([
    // Rule 1: TCP FIN, RST, truncated terminator, truncated size line
    ["/fin-rb/", { kind: "fin", chunks: [rb5.subarray(0, 12)] }],
    ["/rst-rb/", { kind: "rst", chunks: [rb5.subarray(0, 12)] }],
    ["/fin-term/", { kind: "fin-in-terminator", chunks: [rb5] }],
    ["/fin-size/", { kind: "fin-in-size-line", chunks: [rb5.subarray(0, 12)] }],
    ["/fin-arrow/", { kind: "fin", chunks: [arrow5.subarray(0, 40)] }],
    // Rule 1 -> Rule 5: rejected read carrying exception tag block -> E-SERVER!
    ["/fin-tagged/", { kind: "fin", headers: { "X-ClickHouse-Exception-Tag": tag }, chunks: [Buffer.concat([rb5.subarray(0, 12), tagBlock])] }],
    // Rule 1 -> Rule 4: rejected read carrying framed exception -> E-SERVER!
    ["/fin-framed-exc/", { kind: "fin", chunks: [enc.encode(`{"packet":"data","data":"${b64_5}"}\n{"packet":"exception","exception":"Code: 395. DB::Exception: midstream"}\n`)] }],
    // Rule 2: idle timeout fires on stall; trickle resets timer and succeeds
    ["/stall-rb/", { kind: "stall", chunks: [rb5.subarray(0, 10)] }],
    ["/stall-arrow/", { kind: "stall", chunks: [arrow5.subarray(0, 32)] }],
    ["/trickle-arrow/", { kind: "trickle", delayMs: 35, chunks: [arrow5.subarray(0, 32), arrow5.subarray(32, 80), arrow5.subarray(80, 140), arrow5.subarray(140)] }],
    // Rule 3: HTTP 500, HTTP 400, HTTP 200 with exception header
    ["/http500/", { kind: "ok", status: 500, headers: { "X-ClickHouse-Exception-Code": "62" }, chunks: [enc.encode("Code: 62. DB::Exception: Syntax error")] }],
    ["/http200-exc/", { kind: "ok", status: 200, headers: { "X-ClickHouse-Exception-Code": "241" }, chunks: [enc.encode("Code: 241. DB::Exception: OOM")] }],
    // Rule 4: framed happy (5 rows + 0 rows), exception, missing terminal progress, wrong result_rows, bad base64, no newline
    ["/framed-ok/", { kind: "trickle", delayMs: 10, chunks: [
      enc.encode(`{"packet":"data","data":"${b64_5}"}\n`),
      enc.encode('{"packet":"progress","progress":{"read_rows":"5","read_bytes":"40","result_rows":"5","elapsed_ns":"2000000"}}\n'),
    ] }],
    ["/framed-zero/", { kind: "ok", chunks: [
      enc.encode(`{"packet":"data","data":"${b64_0}"}\n{"packet":"progress","progress":{"elapsed_ns":"1000000"}}\n`),
    ] }],
    ["/framed-exc/", { kind: "ok", chunks: [
      enc.encode(`{"packet":"data","data":"${b64_5}"}\n{"packet":"exception","exception":"Code: 395. DB::Exception: boom"}\n`),
    ] }],
    ["/framed-no-prog/", { kind: "ok", chunks: [enc.encode(`{"packet":"data","data":"${b64_5}"}\n`)] }],
    ["/framed-bad-count/", { kind: "ok", chunks: [
      enc.encode(`{"packet":"data","data":"${b64_5}"}\n{"packet":"progress","progress":{"result_rows":"99","elapsed_ns":"1000000"}}\n`),
    ] }],
    ["/framed-bad-b64/", { kind: "ok", chunks: [
      enc.encode('{"packet":"data","data":"not!valid!base64"}\n{"packet":"progress","progress":{"result_rows":"0"}}\n'),
    ] }],
    ["/framed-no-nl/", { kind: "ok", chunks: [
      enc.encode(`{"packet":"data","data":"${b64_5}"}\n{"packet":"progress","progress":{"result_rows":"5"}}`),
    ] }],
    // Rule 5: tag block at clean EOF with header tag and without header tag
    ["/tag-with-hdr/", { kind: "ok", headers: { "X-ClickHouse-Exception-Tag": tag }, chunks: [Buffer.concat([rb5, tagBlock])] }],
    ["/tag-no-hdr/", { kind: "ok", chunks: [Buffer.concat([rb5, tagBlock])] }],
    ["/tag-arrow/", { kind: "ok", headers: { "X-ClickHouse-Exception-Tag": tag }, chunks: [arrow5.subarray(0, arrow5.length - 8), tagBlock] }],
    // Rule 6: Arrow missing EOS (cut at message boundary), Arrow partial message, RowBinary mid-row cut
    ["/arrow-no-eos/", { kind: "ok", chunks: [arrow5.subarray(0, arrow5.length - 8)] }],
    ["/arrow-partial/", { kind: "ok", chunks: [arrow5.subarray(0, arrow5.length - 20)] }],
    ["/rb-mid-row/", { kind: "ok", chunks: [rb5.subarray(0, rb5.length - 2)] }],
    // Rule 7: RowBinary cleanly cut at row boundary (2 rows vs summary 5)
    ["/rb-summary-mismatch/", { kind: "ok", headers: { "X-ClickHouse-Summary": '{"result_rows":"5","read_rows":"5","elapsed_ns":"1000000"}' }, chunks: [rb2] }],
  ]);

  const srv = await startFaultServer(plans);
  const qRef = tableRef("w4_test", "items", { id: t.UInt32 }).select("id");

  const runAt = async (
    path: string,
    codec: Codec,
    opts?: { framed?: boolean; stream?: boolean; onProgress?: (p: QueryProgress) => void },
  ) => {
    const tr = createDirectTransport({ url: `${srv.url}${path}`, idleTimeout: "120ms" });
    const caps = defaultCapabilities({ codec, framedResponses: opts?.framed === true });
    const conn = buildConnection(emptySnapshot(), caps, tr);
    const frame = conn.attach(qRef);
    if (opts?.stream) {
      const batches: Table[] = [];
      for await (const b of frame.stream()) batches.push(b);
      return batches;
    }
    return frame.collect(opts?.onProgress ? { onProgress: opts.onProgress } : undefined);
  };

  try {
    // Rule 1
    for (const p of ["/fin-rb/", "/rst-rb/", "/fin-term/", "/fin-size/"]) {
      await assert.rejects(() => runAt(p, "row_binary"), (e: unknown) => e instanceof ChdfError && e.code === "E-STREAM-TRUNCATED", p);
    }
    await assert.rejects(() => runAt("/fin-arrow/", "arrow_uncompressed"), (e: unknown) => e instanceof ChdfError && e.code === "E-STREAM-TRUNCATED", "/fin-arrow/");
    await assert.rejects(() => runAt("/fin-tagged/", "row_binary"), (e: unknown) => e instanceof ChdfError && e.code === "E-SERVER" && e.server?.code === 241, "/fin-tagged/");
    await assert.rejects(
      () => runAt("/fin-framed-exc/", "row_binary", { framed: true, onProgress: () => {} }),
      (e: unknown) => e instanceof ChdfError && e.code === "E-SERVER" && e.server?.code === 395,
      "/fin-framed-exc/",
    );

    // Rule 2
    await assert.rejects(() => runAt("/stall-rb/", "row_binary"), (e: unknown) => e instanceof ChdfError && e.code === "E-STREAM-TRUNCATED", "/stall-rb/");
    await assert.rejects(() => runAt("/stall-arrow/", "arrow_uncompressed"), (e: unknown) => e instanceof ChdfError && e.code === "E-STREAM-TRUNCATED", "/stall-arrow/");
    const trickled = (await runAt("/trickle-arrow/", "arrow_uncompressed")) as Table;
    assert.equal(trickled.numRows, 5);

    // Rule 3
    await assert.rejects(() => runAt("/http500/", "row_binary"), (e: unknown) => e instanceof ChdfError && e.code === "E-SERVER" && e.server?.code === 62);
    await assert.rejects(() => runAt("/http200-exc/", "row_binary"), (e: unknown) => e instanceof ChdfError && e.code === "E-SERVER" && e.server?.code === 241);

    // Rule 4
    const seenProgress: QueryProgress[] = [];
    const framedOk = (await runAt("/framed-ok/", "row_binary", { framed: true, onProgress: (p) => seenProgress.push(p) })) as Table;
    assert.equal(framedOk.numRows, 5);
    assert.equal(seenProgress.length, 1);
    assert.equal(seenProgress[0]!.source, "server");
    assert.equal(seenProgress[0]!.rowsReceived, 5);

    const framedZero = (await runAt("/framed-zero/", "row_binary", { framed: true, onProgress: () => {} })) as Table;
    assert.equal(framedZero.numRows, 0);

    await assert.rejects(
      () => runAt("/framed-exc/", "row_binary", { framed: true, onProgress: () => {} }),
      (e: unknown) => e instanceof ChdfError && e.code === "E-SERVER" && e.server?.code === 395,
    );
    for (const p of ["/framed-no-prog/", "/framed-bad-count/", "/framed-bad-b64/", "/framed-no-nl/"]) {
      await assert.rejects(
        () => runAt(p, "row_binary", { framed: true, onProgress: () => {} }),
        (e: unknown) => e instanceof ChdfError && e.code === "E-STREAM-TRUNCATED",
        p,
      );
    }

    // Rule 5
    for (const [p, codec] of [["/tag-with-hdr/", "row_binary"], ["/tag-no-hdr/", "row_binary"], ["/tag-arrow/", "arrow_uncompressed"]] as const) {
      await assert.rejects(() => runAt(p, codec), (e: unknown) => e instanceof ChdfError && e.code === "E-SERVER" && e.server?.code === 241, p);
    }

    // Rule 6
    await assert.rejects(() => runAt("/arrow-no-eos/", "arrow_uncompressed"), (e: unknown) => e instanceof ChdfError && e.code === "E-STREAM-TRUNCATED", "/arrow-no-eos/ collect");
    await assert.rejects(() => runAt("/arrow-no-eos/", "arrow_uncompressed", { stream: true }), (e: unknown) => e instanceof ChdfError && e.code === "E-STREAM-TRUNCATED", "/arrow-no-eos/ stream");
    await assert.rejects(() => runAt("/arrow-partial/", "arrow_uncompressed"), (e: unknown) => e instanceof ChdfError && e.code === "E-STREAM-TRUNCATED", "/arrow-partial/");
    await assert.rejects(() => runAt("/rb-mid-row/", "row_binary"), (e: unknown) => e instanceof ChdfError && e.code === "E-STREAM-TRUNCATED", "/rb-mid-row/");

    // Rule 7
    await assert.rejects(() => runAt("/rb-summary-mismatch/", "row_binary"), (e: unknown) => e instanceof ChdfError && e.code === "E-STREAM-TRUNCATED", "/rb-summary-mismatch/");
  } finally {
    await srv.close();
  }
});

// ---- 3. Runtime law checks & join validation (§8.3, §8.4, decision 0049) ----

test("W4 §8.3, §8.4: runtime law checks and join({ validate: true }) throw E-LAW on violation and clear pending in meta.ledger on pass", async () => {
  const { transport, calls } = createChdbTransport("row_binary");
  const conn = buildConnection(emptySnapshot(), defaultCapabilities({ codec: "row_binary" }), transport);

  // Passing law.unique({ check: true }) clears pending in meta.ledger across terminals.
  const uniqOk = conn.attach(itemsRef.expect(law.unique("id"), { check: true }).sortBy("id"));
  assert.equal(uniqOk.sql().checks.length, 1);
  assert.equal(uniqOk.ledger().laws[0]!.pending, true);
  const resOk = await uniqOk.collect();
  assert.equal(resOk.numRows, 6);
  assert.deepEqual(resOk.meta.ledger.laws, [{ law: { kind: "unique", keys: ["id"] }, verdict: "checked" }]);
  assert.equal("pending" in resOk.meta.ledger.laws[0]!, false);

  // Failing law.unique({ check: true }) throws E-LAW on collect, head, scalar, stream, toArrow.
  const uniqBad = conn.attach(itemsRef.expect(law.unique("grp"), { check: true }).select("grp"));
  const isELaw = (e: unknown) => e instanceof ChdfError && e.code === "E-LAW" && /unique\("grp"\)/.test(e.message);
  await assert.rejects(() => uniqBad.collect(), isELaw);
  await assert.rejects(() => uniqBad.head(2), isELaw);
  await assert.rejects(() => uniqBad.scalar("grp"), isELaw);
  await assert.rejects(async () => { for await (const _ of uniqBad.stream()) { /* drain */ } }, isELaw);
  await assert.rejects(() => uniqBad.toArrow(), isELaw);

  // law.notNull({ check: true }): statically proved when filtered with notNull() (#539), runtime-checked when non-null via value filter, fails when NULL present.
  const notNullProved = conn.attach(itemsRef.filter((r) => r.note.notNull()).expect(law.notNull("note"), { check: true }).sortBy("id"));
  const nnProvedTbl = await notNullProved.collect();
  assert.equal(nnProvedTbl.numRows, 4);
  assert.deepEqual(nnProvedTbl.meta.ledger.laws, [{ law: { kind: "notNull", columns: ["note"] }, verdict: "proved" }]);

  const notNullChecked = conn.attach(itemsRef.filter((r) => r.id.eq(1)).expect(law.notNull("note"), { check: true }).sortBy("id"));
  assert.equal(notNullChecked.sql().checks.length, 1);
  const nnCheckedTbl = await notNullChecked.collect();
  assert.equal(nnCheckedTbl.numRows, 1);
  assert.deepEqual(nnCheckedTbl.meta.ledger.laws, [{ law: { kind: "notNull", columns: ["note"] }, verdict: "checked" }]);

  const notNullBad = conn.attach(itemsRef.expect(law.notNull("note"), { check: true }));
  await assert.rejects(() => notNullBad.collect(), (e: unknown) => e instanceof ChdfError && e.code === "E-LAW" && /notNull\("note"\)/.test(e.message));

  // Already-proved law emits 0 checks -> only 1 transport query.
  const beforeCalls = calls.length;
  const proved = conn.attach(itemsRef.expect(law.notNull("id"), { check: true }));
  assert.equal(proved.sql().checks.length, 0);
  await proved.collect();
  assert.equal(calls.length - beforeCalls, 1);

  // join({ validate: true }): right side unique (ignoring NULLs when nullsEqual is false) passes!
  const left = conn.attach(itemsRef.select((r) => ({ k: r.grp, val: r.val })));
  const joinOk = left.join(conn.attach(dimUniqueRef), { on: "k", validate: true }).sortBy("val");
  assert.equal(joinOk.sql().checks.length, 1);
  const joinOkTbl = await joinOk.collect();
  assert.equal(joinOkTbl.numRows, 6);

  // join({ validate: true, nullsEqual: true }): duplicate NULL keys on dim_unique MUST fail with E-LAW!
  const joinNullDup = left.join(conn.attach(dimUniqueRef), { on: "k", validate: true, nullsEqual: true });
  await assert.rejects(() => joinNullDup.collect(), (e: unknown) => e instanceof ChdfError && e.code === "E-LAW" && /unique\("k"\)/.test(e.message));

  // join({ validate: true }): duplicate non-NULL key on dim_dup throws E-LAW!
  const joinBad = left.join(conn.attach(dimDupRef), { on: "k", validate: true });
  await assert.rejects(() => joinBad.collect(), (e: unknown) => e instanceof ChdfError && e.code === "E-LAW" && /unique\("k"\)/.test(e.message));

  // Checked subplan with bound parameters + extra outer parameter + omitted optional parameter compiles & runs cleanly.
  const parameterized = conn.attach(
    itemsRef
      .filter((r) => r.id.gt(param("minId")).and(r.grp.eq(param.optional("onlyGrp"))))
      .expect(law.unique("id"), { check: true })
      .filter((r) => r.val.lt(param("maxVal")))
      .bind({ minId: 1, maxVal: 50 }),
  );
  const paramTbl = await parameterized.collect();
  assert.equal(paramTbl.numRows, 3);
  assert.deepEqual(paramTbl.meta.ledger.laws, [{ law: { kind: "unique", keys: ["id"] }, verdict: "checked" }]);
});

test("S7 [fixture]: (decision 0200, #601, §8.3, §8.4) failed runtime checks never suggest { check: true } / { assume: true } and join validate: true names the join, keys, and side", async () => {
  const { transport } = createChdbTransport("row_binary");
  const conn = buildConnection(emptySnapshot(), defaultCapabilities({ codec: "row_binary" }), transport);
  const trackedEvents: unknown[] = [];
  const trackedConn = buildConnection(emptySnapshot(), defaultCapabilities({ codec: "row_binary" }), transport, {
    onEvent: (ev) => { trackedEvents.push(ev); },
  });

  const assertNoCheckOrAssume = (err: unknown, label: string): ChdfError => {
    assert.ok(err instanceof ChdfError, label);
    assert.equal(err.code, "E-LAW", label);
    assert.doesNotMatch(err.message, /\{\s*check:\s*true\s*\}/, label);
    assert.doesNotMatch(err.message, /\{\s*assume:\s*true\s*\}/, label);
    assert.doesNotMatch(err.suggestion, /\{\s*check:\s*true\s*\}/, label);
    assert.doesNotMatch(err.suggestion, /\{\s*assume:\s*true\s*\}/, label);
    return err;
  };

  // All 5 law kinds via expect(..., { check: true }) on a connection (untracked and tracked runChecks paths).
  const cases: readonly [string, () => Promise<unknown>, RegExp][] = [
    ["unique", () => conn.attach(itemsRef.expect(law.unique("grp"), { check: true })).collect(), /unique\("grp"\)/],
    ["notNull", () => conn.attach(itemsRef.expect(law.notNull("note"), { check: true })).collect(), /notNull\("note"\)/],
    ["between", () => conn.attach(itemsRef.expect(law.between("val", 1, 20), { check: true })).collect(), /between\("val"/],
    ["in", () => conn.attach(itemsRef.expect(law.in("grp", ["a", "b"]), { check: true })).collect(), /in\("grp"/],
    ["matches", () => conn.attach(itemsRef.expect(law.matches("grp", "^a$"), { check: true })).collect(), /matches\("grp"/],
    ["unique (tracked)", () => trackedConn.attach(itemsRef.expect(law.unique("grp"), { check: true })).collect(), /unique\("grp"\)/],
  ];
  for (const [label, run, lawRe] of cases) {
    let caught: unknown;
    try { await run(); } catch (err) { caught = err; }
    const err = assertNoCheckOrAssume(caught, label);
    assert.match(err.message, /Runtime check failed: data violates /, label);
    assert.match(err.message, lawRe, label);
    assert.equal(err.suggestion, "Correct or filter the rows that violate the law, or remove the claim if it does not hold on this data.", label);
  }
  assert.ok(trackedEvents.length > 0, "expected tracked check event");

  // Join validate: true names the join, keys, and offending side for both left and right failures.
  const leftDup = conn.attach(itemsRef.select((r) => ({ k: r.grp, val: r.val })));
  const rightUniq = conn.attach(dimUniqueRef);
  const rightDup = conn.attach(dimDupRef);
  const joinCases: readonly [string, () => Promise<unknown>, "left" | "right"][] = [
    ["false m:1 (right)", () => leftDup.join(rightDup, { on: "k", expect: "m:1", validate: true }).collect(), "right"],
    ["false-right 1:1", () => conn.attach(rightUniq).join(rightDup, { on: "k", expect: "1:1", validate: true }).collect(), "right"],
    ["false 1:m (left)", () => leftDup.join(rightUniq, { on: "k", expect: "1:m", validate: true }).collect(), "left"],
    ["false-left 1:1", () => leftDup.join(rightUniq, { on: "k", expect: "1:1", validate: true }).collect(), "left"],
    ["false m:1 (tracked)", () => trackedConn.attach(itemsRef.select((r) => ({ k: r.grp, val: r.val }))).join(trackedConn.attach(dimDupRef), { on: "k", expect: "m:1", validate: true }).collect(), "right"],
  ];
  for (const [label, run, side] of joinCases) {
    let caught: unknown;
    try { await run(); } catch (err) { caught = err; }
    const err = assertNoCheckOrAssume(caught, label);
    assert.match(err.message, new RegExp(`the ${side} side of the join on "k" has duplicate keys \\(violates unique\\("k"\\)\\)\\.`), label);
    assert.equal(err.suggestion, "Deduplicate or filter the violating side before joining, or relax the join expect/validate claim.", label);
  }

  // Compile-time unproved expect(law.unique(...)) keeps the standard suggestion mentioning { check: true } and { assume: true }.
  let unproved: unknown;
  try { conn.attach(itemsRef.expect(law.unique("grp"))).sql(); } catch (err) { unproved = err; }
  assert.ok(unproved instanceof ChdfError && unproved.code === "E-LAW");
  assert.match(unproved.suggestion, /\{\s*check:\s*true\s*\}/);
  assert.match(unproved.suggestion, /\{\s*assume:\s*true\s*\}/);
});

// ---- 4. Every computable fixture through chdf's own transport ---------------

test("W4: every computable fixture runs through chdf's own transport (RowBinary and ArrowStream) and matches pinned rows", async () => {
  // Load all fixtures into the embedded chdb session.
  for (const fixture of fixtures) {
    session.query(`CREATE DATABASE IF NOT EXISTS ${tick(fixture.inputs.database)}`, "Null");
    for (const stmt of ddl(fixture.inputs)) {
      const m = /^CREATE (TABLE|DICTIONARY) ([^ (]+)/.exec(stmt);
      if (m) session.query(`DROP ${m[1]} IF EXISTS ${m[2]}`, "Null");
      session.query(stmt, "Null");
    }
    for (const [tableName, decl] of Object.entries(fixture.inputs.tables)) {
      if (!decl.rows.length) continue;
      const lines = decl.rows.map((row) =>
        JSON.stringify(Object.fromEntries(Object.entries(decl.columns).map(([col, ty]) => [col, toEngine(row[col] ?? null, ty.text)]))),
      );
      session.query(`INSERT INTO ${tick(fixture.inputs.database)}.${tick(tableName)} FORMAT JSONEachRow\n${lines.join("\n")}`, "Null");
    }
  }

  for (const codec of ["row_binary", "arrow_uncompressed"] as const) {
    const { transport } = createChdbTransport(codec);
    const conn = buildConnection(emptySnapshot(), defaultCapabilities({ codec }), transport);
    let checked = 0;

    for (const fixture of fixtures) {
      for (const one of fixture.cases) {
        if (!asked(one) || one.params.as !== undefined) continue;
        const made = built(one.params);
        assert.ok("frame" in made, `${fixture.name} / ${one.name} did not build`);
        const attached = conn.attach(made.frame as never);
        const table = await attached.collect();
        const actual = tableToFixtureRows(table);
        assert.deepEqual(actual, one.expected, `[${codec}] ${fixture.name} / ${one.name}`);
        checked++;
      }
    }
    assert.ok(checked >= 25, `${codec}: expected at least 25 computable fixtures, ran ${checked}`);
  }
});

// ---- 5. All terminals: scalar, stream, schema, estimate, explain, order, verify ----

test("W4: scalar(), stream(), schema() cache, estimate(), explain({ indexes }), meta.order, and verify: 'differential'", async () => {
  const { transport: rbTr, calls: rbCalls } = createChdbTransport("row_binary");
  const rbConn = buildConnection(emptySnapshot(), defaultCapabilities({ codec: "row_binary" }), rbTr);

  // scalar(): implicit 1-col, explicit col, empty -> null, NULL cell -> null, errors.
  const oneCol = rbConn.attach(itemsRef.sortBy("id").select("val"));
  assert.equal(await oneCol.scalar(), 10n);
  assert.equal(await rbConn.attach(itemsRef.sortBy("id")).scalar("grp"), "a");
  assert.equal(await rbConn.attach(itemsRef.filter((r) => r.id.eq(2))).scalar("note"), null);
  assert.equal(await rbConn.attach(itemsRef.filter((r) => r.id.gt(999))).scalar("val"), null);
  await assert.rejects(() => rbConn.attach(itemsRef).scalar(), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
  await assert.rejects(() => rbConn.attach(itemsRef).scalar("missing" as never), (e: unknown) => e instanceof ChdfError && e.code === "E-NAME");

  // schema(): DESCRIBE + planHash cache hit (0 extra requests on second call).
  const target = rbConn.attach(itemsRef.select("id", "note"));
  const beforeSchema = rbCalls.length;
  const cols1 = await target.schema();
  const cols2 = await target.schema();
  assert.equal(rbCalls.length - beforeSchema, 1, "second schema() call must hit planHash cache");
  assert.equal(cols2, cols1);
  assert.deepEqual(cols1.map((c) => [c.name, c.typeText]), [["id", "UInt32"], ["note", "Nullable(String)"]]);

  // estimate(): MergeTree table gives real rows/marks/parts; Memory table appears in unknown.
  const estMt = await rbConn.attach(itemsRef).estimate();
  assert.equal(estMt.rows, 6n);
  assert.ok(estMt.marks >= 1n);
  assert.ok(estMt.parts >= 1);
  assert.deepEqual(estMt.unknown, []);

  const estMem = await rbConn.attach(dimUniqueRef).estimate();
  assert.equal(estMem.rows, 0n);
  assert.deepEqual(estMem.unknown, ["w4_test.dim_unique"]);

  // explain() and explain({ indexes: true }) with locked setting note (§11.1).
  const planText = await rbConn.attach(itemsRef.filter((r) => r.id.gt(2))).explain();
  assert.match(planText, /ReadFromMergeTree/);
  const lockedCaps = defaultCapabilities({
    codec: "row_binary",
    settings: [
      { name: "use_query_condition_cache", value: "1", changeable: false },
      { name: "use_skip_indexes_on_data_read", value: "1", changeable: true },
    ],
  });
  const lockedConn = buildConnection(emptySnapshot(), lockedCaps, rbTr);
  const idxText = await lockedConn.attach(itemsRef.filter((r) => r.id.gt(2))).explain({ indexes: true });
  assert.match(idxText, /Note: could not disable use_query_condition_cache/);
  assert.match(idxText, /Indexes:/);

  // meta.order (S2): total iff sort keys cover a unique key set; arbitrary otherwise.
  const totalSorted = rbConn.attach(itemsRef.groupBy("grp").agg((r) => ({ n: count(), s: r.val.sum() })).sortBy("grp"));
  assert.equal((await totalSorted.collect()).meta.order, "total");
  const partialSorted = rbConn.attach(itemsRef.sortBy("grp"));
  assert.equal((await partialSorted.collect()).meta.order, "arbitrary");
  const checkedTotal = rbConn.attach(itemsRef.expect(law.unique("id"), { check: true }).sortBy("id").limit(3));
  assert.equal((await checkedTotal.collect()).meta.order, "total");

  // stream() on ArrowStream yields multiple batches incrementally!
  const { transport: arrowTr } = createChdbTransport("arrow_uncompressed");
  const arrowConn = buildConnection(emptySnapshot(), defaultCapabilities({ codec: "arrow_uncompressed" }), arrowTr);
  const bigArrow = await chdbBytes(
    "SELECT toUInt32(number) AS id FROM numbers(100)",
    "ArrowStream",
    {},
    { output_format_arrow_compression_method: "none", max_block_size: "25" },
  );
  // Split ArrowStream into tiny 37-byte chunks to prove createBatchDecoder handles arbitrary chunk boundaries.
  const chunkedTr = createMockTransport({
    capabilities: { codec: "arrow_uncompressed" },
    execute: () => {
      async function* tinyChunks() {
        for (let off = 0; off < bigArrow.length; off += 37) {
          yield bigArrow.subarray(off, Math.min(off + 37, bigArrow.length));
        }
      }
      return Object.freeze({ codec: "arrow_uncompressed" as const, batches: tinyChunks() });
    },
  });
  const streamConn = buildConnection(emptySnapshot(), defaultCapabilities({ codec: "arrow_uncompressed" }), chunkedTr);
  const streamProg: QueryProgress[] = [];
  const batches: Table[] = [];
  for await (const b of streamConn.attach(itemsRef.select("id")).stream({ onProgress: (p) => streamProg.push(p) })) {
    batches.push(b);
  }
  assert.ok(batches.length >= 2, `expected multiple streamed Arrow batches, got ${batches.length}`);
  assert.equal(batches.reduce((acc, b) => acc + b.numRows, 0), 100);
  assert.ok(streamProg.length >= 2 && streamProg.at(-1)!.rowsReceived === 100);
  assert.equal((await arrowConn.attach(itemsRef.sortBy("id")).head(4)).numRows, 4);

  // collect({ verify: "differential" }): passes when rewritten == unrewritten, throws E-INTERNAL when divergent.
  const pushed = rbConn.attach(
    itemsRef.select((r) => ({ k: r.grp, v: r.val })).join(rbConn.attach(dimUniqueRef), { on: "k" }).filter((r) => r.v.gt(20)),
  );
  const diffTbl = await pushed.collect({ verify: "differential" });
  assert.equal(diffTbl.numRows, 4);

  let diffCall = 0;
  const rbA = await chdbBytes("SELECT toUInt32(1) AS id", "RowBinaryWithNamesAndTypes");
  const rbB = await chdbBytes("SELECT toUInt32(2) AS id", "RowBinaryWithNamesAndTypes");
  const badDiffTr = createMockTransport({
    capabilities: { codec: "row_binary" },
    execute: () => (diffCall++ === 0 ? rbA : rbB),
  });
  const badDiffConn = buildConnection(emptySnapshot(), defaultCapabilities({ codec: "row_binary" }), badDiffTr);
  await assert.rejects(
    () => badDiffConn.attach(itemsRef.select("id")).collect({ verify: "differential" }),
    (e: unknown) => e instanceof ChdfError && e.code === "E-INTERNAL",
  );
});

// ---- 6. Live ClickHouse HTTP server end-to-end test (26.8 & 26.11) ----------

async function resolveLiveUrl(): Promise<string | null> {
  const candidates = LIVE_URL ? [LIVE_URL] : ["http://127.0.0.1:28123", "http://127.0.0.1:28141"];
  for (const url of candidates) {
    try {
      const res = await fetch(`${url}/ping`, { signal: AbortSignal.timeout(500) });
      if (res.ok) return url;
    } catch { /* unreachable */ }
  }
  return null;
}

test("W4 live HTTP: framed progress, Arrow stream(), head(), scalar(), schema(), estimate(), explain(), runtime checks, and fixtures on ClickHouse server", async (tCtx) => {
  const url = await resolveLiveUrl();
  if (!url) {
    tCtx.skip("no live ClickHouse HTTP server reachable");
    return;
  }

  const execHttp = async (sql: string) => {
    const res = await fetch(url, { method: "POST", body: sql });
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${await res.text()}`);
  };

  await execHttp("DROP DATABASE IF EXISTS w4_live SYNC");
  await execHttp("CREATE DATABASE w4_live");
  await execHttp("CREATE TABLE w4_live.orders (id UInt32, sym String, qty Int64, note Nullable(String)) ENGINE = MergeTree ORDER BY id");
  await execHttp(
    "INSERT INTO w4_live.orders VALUES " +
      "(1, 'AAPL', 10, 'ok'), (2, 'AAPL', 20, NULL), (3, 'MSFT', 30, 'ok'), (4, 'GOOG', 40, 'ok'), (5, 'GOOG', 50, 'ok')",
  );

  const conn = await connect({ url, databases: ["w4_live"] });
  try {
    const orders = conn.attach(
      tableRef("w4_live", "orders", { id: t.UInt32, sym: t.String, qty: t.Int64, note: t.Nullable(t.String) }),
    );
    // Also verify conn.table() opens eager table handle cleanly.
    assert.equal(conn.table("w4_live", "orders").opened, true);

    // Framed progress on non-empty AND 0-row queries.
    const progNonEmpty: QueryProgress[] = [];
    const tAll = await orders.sortBy("id").collect({ onProgress: (p) => progNonEmpty.push(p) });
    assert.equal(tAll.numRows, 5);
    assert.equal(tAll.meta.complete, true);
    assert.ok(progNonEmpty.some((p) => p.source === "server" && p.rowsReceived === 5), "expected live server progress");

    const progEmpty: QueryProgress[] = [];
    const tZero = await orders.filter((r) => r.id.gt(999)).collect({ onProgress: (p) => progEmpty.push(p) });
    assert.equal(tZero.numRows, 0);
    assert.ok(progEmpty.some((p) => p.source === "server" && p.rowsReceived === 0));

    // Truncation probe over live HTTP (ArrowStream).
    const h2 = await orders.sortBy("id").head(2);
    assert.equal(h2.numRows, 2);
    assert.equal(h2.meta.complete, false);
    assert.deepEqual(h2.meta.incomplete, { reason: "limit" });

    // scalar(), schema() (cached), estimate(), explain({ indexes: true }).
    assert.equal(await orders.sortBy("id").scalar("sym"), "AAPL");
    const sc = await orders.select("id", "sym").schema();
    assert.deepEqual(sc.map((c) => [c.name, c.typeText]), [["id", "UInt32"], ["sym", "String"]]);
    const est = await orders.estimate();
    assert.equal(est.rows, 5n);
    assert.ok(est.parts >= 1);
    assert.deepEqual(est.unknown, []);
    const exp = await orders.filter((r) => r.id.gt(2)).explain({ indexes: true });
    assert.match(exp, /Indexes:/);

    // Multi-batch streaming ArrowStream over live HTTP (200k rows -> multiple Arrow RecordBatches).
    let streamedRows = 0;
    let batchCount = 0;
    for await (const b of conn.query(sql`SELECT number AS n FROM numbers(200000)`).stream()) {
      batchCount++;
      streamedRows += b.numRows;
    }
    assert.ok(batchCount >= 2, `expected >= 2 live Arrow batches for 200k rows, got ${batchCount}`);
    assert.equal(streamedRows, 200_000);

    // Runtime law checks over live HTTP.
    const okLaw = await orders.expect(law.unique("id"), { check: true }).collect();
    assert.deepEqual(okLaw.meta.ledger.laws, [{ law: { kind: "unique", keys: ["id"] }, verdict: "checked" }]);
    await assert.rejects(
      () => orders.expect(law.unique("sym"), { check: true }).collect(),
      (e: unknown) => e instanceof ChdfError && e.code === "E-LAW",
    );
    await assert.rejects(
      () => orders.expect(law.notNull("note"), { check: true }).collect(),
      (e: unknown) => e instanceof ChdfError && e.code === "E-LAW",
    );

    // Probe capabilities include the two new §11.1 explain settings.
    const probedRes = await fetch(url, { method: "POST", body: PROBE_SQL });
    const caps = buildCapabilities(new Uint8Array(await probedRes.arrayBuffer()), {
      headersReadable: true,
      exceptionTag: true,
      summaryReadable: true,
    });
    assert.ok(caps.settings.some((s) => s.name === "use_query_condition_cache"));
    assert.ok(caps.settings.some((s) => s.name === "use_skip_indexes_on_data_read"));
  } finally {
    await conn.disconnect();
    await execHttp("DROP DATABASE IF EXISTS w4_live SYNC");
  }
});

test("§11.1, L6, L11 [fixture]: client-side maxResultRows enforces limits across collect(), stream(), head(), toArrow(), scalar(), and cache hits for ArrowStream and RowBinary", async () => {
  // Build 5 ArrowStream batches of 4 rows each (20 rows total) over a single schema + EOS.
  const arrowBatchChunks = Array.from({ length: 5 }, (_, b) => {
    const buf = new Uint8Array(4 * 4);
    const dv = new DataView(buf.buffer);
    for (let i = 0; i < 4; i++) dv.setUint32(i * 4, b * 4 + i + 1, true);
    const rb = new Uint8Array([
      1,
      2, 0x69, 0x64, // "id"
      6, 0x55, 0x49, 0x6e, 0x74, 0x33, 0x32, // "UInt32"
      ...buf,
    ]);
    const fullIpc = encodeArrowStream(
      decodeRowBinary(rb, {
        queryId: "b",
        planHash: "",
        complete: true,
        order: "arbitrary",
        approximate: [],
        cache: "none",
        advice: [],
        ledger: { laws: [], entries: [] },
      }),
    );
    // Strip trailing 8-byte EOS from each intermediate IPC stream, and keep only Schema from batch 0.
    // Find second message (RecordBatch) offset using a quick walk:
    let p = 0;
    const view = new DataView(fullIpc.buffer, fullIpc.byteOffset, fullIpc.byteLength);
    const msgs: { start: number; end: number; isEos: boolean }[] = [];
    while (p + 8 <= fullIpc.byteLength) {
      const metaLen = view.getInt32(p + 4, true);
      if (metaLen === 0) {
        msgs.push({ start: p, end: p + 8, isEos: true });
        break;
      }
      const meta = p + 8;
      const tbl = meta + view.getUint32(meta, true);
      const vtbl = tbl - view.getInt32(tbl, true);
      const vtLen = view.getUint16(vtbl, true);
      const f3 = 10 < vtLen ? view.getUint16(vtbl + 10, true) : 0;
      const bodyLen = f3 ? Number(view.getBigInt64(tbl + f3, true)) : 0;
      const end = meta + metaLen + bodyLen;
      msgs.push({ start: p, end, isEos: false });
      p = end;
    }
    if (b === 0) return fullIpc.subarray(0, msgs[msgs.length - 1]!.start); // Schema + Batch 0 (no EOS)
    const batchMsg = msgs.find((m, idx) => idx > 0 && !m.isEos)!;
    if (b === 4) return fullIpc.subarray(batchMsg.start); // Batch 4 + EOS
    return fullIpc.subarray(batchMsg.start, batchMsg.end);
  });

  // RowBinary 20-row payload.
  const rb20 = (() => {
    const buf = new Uint8Array(20 * 4);
    const dv = new DataView(buf.buffer);
    for (let i = 0; i < 20; i++) dv.setUint32(i * 4, i + 1, true);
    return new Uint8Array([
      1,
      2, 0x69, 0x64,
      6, 0x55, 0x49, 0x6e, 0x74, 0x33, 0x32,
      ...buf,
    ]);
  })();

  const lockedSettings = [
    { name: "max_result_rows", value: "0", changeable: false },
    { name: "max_result_bytes", value: "0", changeable: false },
    { name: "result_overflow_mode", value: "throw", changeable: false },
  ];

  // 1. Multi-batch ArrowStream with unchangeable settings: collect() and stream() abort on chunk 3 (12 > 10) without consuming chunks 4..5.
  let chunksPulled = 0;
  let streamClosed = false;
  const arrowTr: Transport = {
    kind: "mock",
    probe: async () => ({ capabilities: defaultCapabilities({ codec: "arrow_uncompressed", settings: lockedSettings }) }),
    execute: async () => ({
      codec: "arrow_uncompressed",
      batches: (async function* () {
        try {
          for (const c of arrowBatchChunks) {
            chunksPulled++;
            yield c;
          }
        } finally {
          streamClosed = true;
        }
      })(),
    }),
  };
  const arrowConn = buildConnection(emptySnapshot(), defaultCapabilities({ codec: "arrow_uncompressed", settings: lockedSettings }), arrowTr);
  const arrowFrame = arrowConn.attach(tableRef("w4_test", "items", { id: t.UInt32 }).select("id"));

  // doctor() reports client-enforced fallback on locked profile.
  const doc = arrowConn.doctor();
  assert.match(doc.fallbacks.find((f) => f.capability === "Result budget")?.using ?? "", /client-enforced/);

  // collect() aborts at batch 3 (12 rows > 10) without consuming chunks 4 or 5.
  chunksPulled = 0;
  streamClosed = false;
  await assert.rejects(
    () => arrowFrame.collect({ budget: { maxResultRows: 10 } }),
    (e: unknown) => e instanceof ChdfError && e.code === "E-BUDGET" && /maxResultRows/.test(e.message),
  );
  assert.equal(chunksPulled, 3, `collect() must abort on batch 3 (12 > 10), pulled ${chunksPulled}`);
  assert.equal(streamClosed, true);

  // stream() yields batch 1 (4 rows) and batch 2 (4 rows -> total 8), then throws E-BUDGET on batch 3 (12 > 10) without pulling chunks 4..5!
  chunksPulled = 0;
  streamClosed = false;
  const yieldedBatches: number[] = [];
  await assert.rejects(
    async () => {
      for await (const b of arrowFrame.stream({ budget: { maxResultRows: 10 } })) {
        yieldedBatches.push(b.numRows);
      }
    },
    (e: unknown) => e instanceof ChdfError && e.code === "E-BUDGET" && /maxResultRows/.test(e.message),
  );
  assert.deepEqual(yieldedBatches, [4, 4]);
  assert.equal(chunksPulled, 3, `stream() must abort on batch 3 without reading chunks 4..5, pulled ${chunksPulled}`);
  assert.equal(streamClosed, true);

  // Exact boundary (maxResultRows: 20) succeeds for both collect() and stream().
  const okCollect = await arrowFrame.collect({ budget: { maxResultRows: 20 } });
  assert.equal(okCollect.numRows, 20);
  let okStreamRows = 0;
  for await (const b of arrowFrame.stream({ budget: { maxResultRows: 20 } })) okStreamRows += b.numRows;
  assert.equal(okStreamRows, 20);

  // toArrow() also enforces maxResultRows client-side.
  await assert.rejects(
    () => arrowFrame.toArrow({ budget: { maxResultRows: 10 } }),
    (e: unknown) => e instanceof ChdfError && e.code === "E-BUDGET",
  );

  // 2. RowBinary codec with unchangeable settings enforces maxResultRows in collect(), stream(), toArrow(), and scalar() + cache hits!
  const rbTr: Transport = {
    kind: "mock",
    probe: async () => ({ capabilities: defaultCapabilities({ codec: "row_binary", settings: lockedSettings }) }),
    execute: async () => ({
      codec: "row_binary",
      batches: (async function* () { yield rb20; })(),
    }),
  };
  const rbConn = buildConnection(emptySnapshot(), defaultCapabilities({ codec: "row_binary", settings: lockedSettings }), rbTr);
  const rbFrame = rbConn.attach(tableRef("w4_test", "items", { id: t.UInt32 }).select("id"));

  await assert.rejects(
    () => rbFrame.collect({ budget: { maxResultRows: 10 } }),
    (e: unknown) => e instanceof ChdfError && e.code === "E-BUDGET" && /maxResultRows/.test(e.message),
  );
  const rbStreamYielded: number[] = [];
  await assert.rejects(
    async () => {
      for await (const b of rbFrame.stream({ budget: { maxResultRows: 10 } })) rbStreamYielded.push(b.numRows);
    },
    (e: unknown) => e instanceof ChdfError && e.code === "E-BUDGET" && /maxResultRows/.test(e.message),
  );
  assert.deepEqual(rbStreamYielded, []);
  await assert.rejects(
    () => rbFrame.toArrow({ budget: { maxResultRows: 10 } }),
    (e: unknown) => e instanceof ChdfError && e.code === "E-BUDGET",
  );
  await assert.rejects(
    () => rbFrame.scalar("id", { budget: { maxResultBytes: 12 } }),
    (e: unknown) => e instanceof ChdfError && e.code === "E-BUDGET",
  );

  // Cached frame populated without budget still enforces maxResultRows and maxResultBytes on cache hits!
  const cachedRb = rbFrame.cached("60s");
  const unbudgeted = await cachedRb.collect();
  assert.equal(unbudgeted.numRows, 20);
  assert.equal(unbudgeted.meta.cache, "none");
  const okCached = await cachedRb.collect({ budget: { maxResultRows: 20, maxResultBytes: rb20.byteLength } });
  assert.equal(okCached.meta.cache, "memory");
  await assert.rejects(
    () => cachedRb.collect({ budget: { maxResultRows: 10 } }),
    (e: unknown) => e instanceof ChdfError && e.code === "E-BUDGET" && /maxResultRows/.test(e.message),
  );
  await assert.rejects(
    () => cachedRb.collect({ budget: { maxResultBytes: rb20.byteLength - 1 } }),
    (e: unknown) => e instanceof ChdfError && e.code === "E-BUDGET" && /maxResultBytes/.test(e.message),
  );

  // 3. Probe terminals (head(n), collect({ maxRows: n }), one(), maybeOne(), scalar({ strict: true })) succeed at budget.maxResultRows = n
  //    while never relaxing maxResultRows when maxRows > maxResultRows (#615).
  for (const probeCodec of ["row_binary", "arrow_uncompressed"] as const) {
    const { transport: chdbTr } = createChdbTransport(probeCodec, { settings: lockedSettings });
    const chdbConn = buildConnection(emptySnapshot(), defaultCapabilities({ codec: probeCodec, settings: lockedSettings }), chdbTr);
    const chdbItems = chdbConn.attach(itemsRef.sortBy("id"));

    // head(5) with maxResultRows = 5 succeeds (permits 6th sentinel row internally, slices to 5, marks truncated).
    const h5 = await chdbItems.head(5, { budget: { maxResultRows: 5 } });
    assert.equal(h5.numRows, 5);
    assert.equal(h5.meta.complete, false);
    assert.deepEqual(h5.meta.incomplete, { reason: "limit" });

    // collect({ maxRows: 5 }) with maxResultRows = 5 also succeeds.
    const c5 = await chdbItems.collect({ maxRows: 5, budget: { maxResultRows: 5 } });
    assert.equal(c5.numRows, 5);
    assert.equal(c5.meta.complete, false);

    // maxRows > maxResultRows MUST NOT relax the cap -> E-BUDGET!
    await assert.rejects(
      () => chdbItems.head(5, { budget: { maxResultRows: 4 } }),
      (e: unknown) => e instanceof ChdfError && e.code === "E-BUDGET",
    );
    await assert.rejects(
      () => chdbItems.collect({ maxRows: 5, budget: { maxResultRows: 4 } }),
      (e: unknown) => e instanceof ChdfError && e.code === "E-BUDGET",
    );

    // one(), maybeOne(), scalar({ strict: true }) succeed with budget.maxResultRows = 1 on 1-row/0-row frames,
    // and report E-LAW (not E-BUDGET) on multi-row frames!
    const oneRow = chdbItems.filter((r) => r.id.eq(1));
    const zeroRow = chdbItems.filter((r) => r.id.eq(999));
    assert.equal((await oneRow.one({ budget: { maxResultRows: 1 } }))["id"], 1);
    assert.equal((await oneRow.maybeOne({ budget: { maxResultRows: 1 } }))?.["id"], 1);
    assert.equal(await zeroRow.maybeOne({ budget: { maxResultRows: 1 } }), undefined);
    assert.equal(await oneRow.select("val").scalar("val", { strict: true, budget: { maxResultRows: 1 } }), 10n);

    await assert.rejects(
      () => chdbItems.one({ budget: { maxResultRows: 1 } }),
      (e: unknown) => e instanceof ChdfError && e.code === "E-LAW",
    );
    await assert.rejects(
      () => chdbItems.maybeOne({ budget: { maxResultRows: 1 } }),
      (e: unknown) => e instanceof ChdfError && e.code === "E-LAW",
    );
    await assert.rejects(
      () => chdbItems.select("val").scalar("val", { strict: true, budget: { maxResultRows: 1 } }),
      (e: unknown) => e instanceof ChdfError && e.code === "E-LAW",
    );

    // Cached truncated head(5) (rawRows = 6, sliced numRows = 5) succeeds on cache hit with maxResultRows = 5,
    // and still rejects on cache hit with maxResultRows = 4!
    const cachedHead = chdbItems.cached("60s");
    const h5First = await cachedHead.head(5, { budget: { maxResultRows: 5 } });
    assert.equal(h5First.meta.cache, "none");
    assert.equal(h5First.numRows, 5);
    assert.equal(h5First.meta.complete, false);
    const h5Hit = await cachedHead.head(5, { budget: { maxResultRows: 5 } });
    assert.equal(h5Hit.meta.cache, "memory");
    assert.equal(h5Hit.numRows, 5);
    assert.equal(h5Hit.meta.complete, false);
    await assert.rejects(
      () => cachedHead.head(5, { budget: { maxResultRows: 4 } }),
      (e: unknown) => e instanceof ChdfError && e.code === "E-BUDGET",
    );

    await chdbConn.disconnect();
  }

  // 4. Server-changeable max_result_rows receives maxRows + 1 on internal probe when maxRows === budget.maxResultRows,
  //    and leaves max_result_rows untouched when maxRows > budget.maxResultRows or when no probe is used.
  const rwSettings = [
    { name: "max_result_rows", value: "0", changeable: true },
    { name: "result_overflow_mode", value: "throw", changeable: true },
  ];
  const { transport: rwChdbTr, calls: rwCalls } = createChdbTransport("row_binary", { settings: rwSettings });
  const rwConn = buildConnection(emptySnapshot(), defaultCapabilities({ codec: "row_binary", settings: rwSettings }), rwChdbTr);
  const rwItems = rwConn.attach(itemsRef.sortBy("id"));
  const rwH5 = await rwItems.head(5, { budget: { maxResultRows: 5 } });
  assert.equal(rwH5.numRows, 5);
  assert.equal(rwH5.meta.complete, false);
  const lastSettings = (rwCalls.at(-1)!.query as CompiledQuery).settings;
  assert.ok(lastSettings.some(([k, v]) => k === "max_result_rows" && v === "6"), "head(5) with maxResultRows=5 must send max_result_rows=6 for sentinel probe");

  await rwItems.filter((r) => r.id.eq(1)).one({ budget: { maxResultRows: 1 } });
  assert.ok(
    (rwCalls.at(-1)!.query as CompiledQuery).settings.some(([k, v]) => k === "max_result_rows" && v === "2"),
    "one() with maxResultRows=1 must send max_result_rows=2 for uniqueness probe",
  );
  await rwItems.filter((r) => r.id.eq(1)).select("val").scalar("val", { strict: true, budget: { maxResultRows: 1 } });
  assert.ok(
    (rwCalls.at(-1)!.query as CompiledQuery).settings.some(([k, v]) => k === "max_result_rows" && v === "2"),
    "scalar({ strict: true }) with maxResultRows=1 must send max_result_rows=2 for uniqueness probe",
  );
  await rwItems.head(2, { budget: { maxResultRows: 5 } });
  assert.ok(
    (rwCalls.at(-1)!.query as CompiledQuery).settings.some(([k, v]) => k === "max_result_rows" && v === "5"),
    "head(2) with maxResultRows=5 already fits 3 probe rows and must keep max_result_rows=5",
  );
  await rwConn.disconnect();
});

test("L1, L12 [fixture]: Frame.one(), maybeOne(), scalar({ strict }), UnopenedTable.open() caching & live introspectSnapshot parity (#534)", async () => {
  const mkTable = (cols: readonly { name: string; type: string }[], rows: readonly unknown[][]): Uint8Array => {
    const typeTag = (type: string): string => type;
    const rowData = rows.map((row) =>
      row.map((val, cIdx) => {
        const dt = typeTag(cols[cIdx]!.type);
        if (dt.startsWith("Nullable(")) {
          if (val === null) return [1];
          const inner = dt.slice("Nullable(".length, -1);
          if (inner === "String") {
            const bytes = Buffer.from(String(val), "utf8");
            return [0, bytes.length, ...bytes];
          }
          const buf = Buffer.alloc(4);
          buf.writeUInt32LE(Number(val), 0);
          return [0, ...buf];
        }
        if (dt === "String") {
          const bytes = Buffer.from(String(val), "utf8");
          return [bytes.length, ...bytes];
        }
        const buf = Buffer.alloc(4);
        buf.writeUInt32LE(Number(val), 0);
        return [...buf];
      }).flat(),
    ).flat();
    const header = [
      cols.length,
      ...cols.flatMap((c) => {
        const b = Buffer.from(c.name, "utf8");
        return [b.length, ...b];
      }),
      ...cols.flatMap((c) => {
        const b = Buffer.from(c.type, "utf8");
        return [b.length, ...b];
      }),
    ];
    return new Uint8Array([...header, ...rowData]);
  };

  let nextPayload: () => Uint8Array = () => mkTable([{ name: "v", type: "Nullable(UInt32)" }], []);
  const tr = createMockTransport({ capabilities: defaultCapabilities({ codec: "row_binary" }), execute: async () => nextPayload() });
  const conn = buildConnection(emptySnapshot(), defaultCapabilities({ codec: "row_binary" }), tr);
  const tbl = conn.attach(tableRef("app", "events", { v: t.Nullable(t.UInt32), s: t.String }));
  const f1 = tbl.select("v");
  const f2 = tbl.select("v", "s");
  const anyF1 = f1 as unknown as import("../spec/contracts.ts").AnyFrame;

  // 1. 0 rows: one() throws E-LAW, maybeOne() returns undefined, scalar({ strict: true }) throws E-LAW, default scalar() returns null.
  await assert.rejects(() => f1.one(), (e: unknown) => e instanceof ChdfError && e.code === "E-LAW");
  assert.equal(await f1.maybeOne(), undefined);
  await assert.rejects(() => f1.scalar("v", { strict: true }), (e: unknown) => e instanceof ChdfError && e.code === "E-LAW");
  await assert.rejects(() => f1.scalar(undefined, { strict: true }), (e: unknown) => e instanceof ChdfError && e.code === "E-LAW");
  assert.equal(await f1.scalar(), null);

  // 2. 1 row with NULL cell: scalar({ strict: true }) distinguishes row-0 NULL from 0 rows!
  nextPayload = () => mkTable([{ name: "v", type: "Nullable(UInt32)" }], [[null]]);
  assert.deepEqual(await f1.one(), { v: null });
  assert.deepEqual(await anyF1.one(), { v: null });
  assert.deepEqual(await f1.maybeOne(), { v: null });
  assert.deepEqual(await anyF1.maybeOne(), { v: null });
  assert.equal(await f1.scalar("v", { strict: true }), null);
  assert.equal(await f1.scalar(undefined, { strict: true }), null);
  assert.equal(await anyF1.scalar("v", { strict: true }), null);

  // 3. >1 rows: one(), maybeOne(), and scalar({ strict: true }) throw E-LAW.
  nextPayload = () => mkTable([{ name: "v", type: "Nullable(UInt32)" }], [[7], [8]]);
  await assert.rejects(() => f1.one(), (e: unknown) => e instanceof ChdfError && e.code === "E-LAW");
  await assert.rejects(() => f1.maybeOne(), (e: unknown) => e instanceof ChdfError && e.code === "E-LAW");
  await assert.rejects(() => f1.scalar("v", { strict: true }), (e: unknown) => e instanceof ChdfError && e.code === "E-LAW");

  // 4. Multi-column frame requires explicit column name in scalar().
  nextPayload = () =>
    mkTable(
      [
        { name: "v", type: "Nullable(UInt32)" },
        { name: "s", type: "String" },
      ],
      [[42, "ok"]],
    );
  assert.equal(await f2.scalar("v", { strict: true }), 42);
  await assert.rejects(() => f2.scalar(undefined, { strict: true }), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
  await assert.rejects(() => f2.scalar({ strict: true }), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");

  // 5. Options-first scalar({ strict: true }) without undefined first argument (decision 0219, #629).
  nextPayload = () => mkTable([{ name: "v", type: "Nullable(UInt32)" }], [[99]]);
  assert.equal(await f1.scalar({ strict: true }), 99);
  assert.equal(await f1.scalar({ strict: true, timeout: "5s" }), 99);
  assert.equal(await f1.scalar({}), 99);
  assert.equal(await anyF1.scalar({ strict: true }), 99);

  // 0 rows & >1 rows with options-first scalar({ strict: true }) -> E-LAW, strict: false -> null / row 0
  nextPayload = () => mkTable([{ name: "v", type: "Nullable(UInt32)" }], [[]]);
  await assert.rejects(() => f1.scalar({ strict: true }), (e: unknown) => e instanceof ChdfError && e.code === "E-LAW");
  assert.equal(await f1.scalar({ strict: false }), null);

  nextPayload = () => mkTable([{ name: "v", type: "Nullable(UInt32)" }], [[7], [8]]);
  await assert.rejects(() => f1.scalar({ strict: true }), (e: unknown) => e instanceof ChdfError && e.code === "E-LAW");
  assert.equal(await f1.scalar({ strict: false }), 7);

  // Parameterized single-column frame with options-first scalar({ strict: true, params })
  nextPayload = () => mkTable([{ name: "v", type: "Nullable(UInt32)" }], [[55]]);
  const paramF1 = tbl.filter((r) => r.s.eq(param("tag"))).select("v");
  assert.equal(await paramF1.scalar({ strict: true, params: { tag: "hit" } }), 55);

  // Invalid options-first calls: two options objects, unknown option key, non-string/non-plain-object arg 0
  assert.throws(
    () => (f1 as unknown as { scalar(...args: unknown[]): unknown }).scalar({ strict: true }, { strict: false }),
    (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE",
  );
  assert.throws(
    () => (f1 as unknown as { scalar(...args: unknown[]): unknown }).scalar({ bogus: 1 }),
    (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE",
  );
  await assert.rejects(
    () => (f1 as unknown as { scalar(...args: unknown[]): Promise<unknown> }).scalar(null),
    (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE",
  );
  await assert.rejects(
    () => (f1 as unknown as { scalar(...args: unknown[]): Promise<unknown> }).scalar(["v"]),
    (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE",
  );
  // Offline frame: unknown option fails E-TYPE eagerly, valid options fail E-OFFLINE
  const offlineF1 = tableRef("app", "events", { v: t.UInt32 }).select("v");
  assert.throws(
    () => (offlineF1 as unknown as { scalar(...args: unknown[]): unknown }).scalar({ bogus: 1 }),
    (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE",
  );
  assert.throws(
    () => offlineF1.scalar({ strict: true }),
    (e: unknown) => e instanceof ChdfError && e.code === "E-OFFLINE",
  );

  // 6. UnopenedTable.one() / maybeOne() throw E-UNOPENED.
  const unopened = conn.table("app", "events") as unknown as import("../spec/contracts.ts").CatalogTable;
  assert.throws(() => unopened.one(), (e: unknown) => e instanceof ChdfError && e.code === "E-UNOPENED");
  assert.throws(() => unopened.maybeOne(), (e: unknown) => e instanceof ChdfError && e.code === "E-UNOPENED");
});

test("L1 [fixture]: (decision 0181, #568) UnopenedTable traps every Frame method in spec/contracts.ts with E-UNOPENED", async () => {
  const { readFileSync } = await import("node:fs");
  const { default: ts } = await import("ts-floor");
  const { UnopenedTable } = await import("../src/frame.ts");

  const contractsText = readFileSync(new URL("../spec/contracts.ts", import.meta.url), "utf8");
  const sf = ts.createSourceFile("spec/contracts.ts", contractsText, ts.ScriptTarget.ES2022, true);
  const frameMethods = new Set<string>();
  for (const stmt of sf.statements) {
    if (ts.isInterfaceDeclaration(stmt) && stmt.name.text === "Frame") {
      for (const member of stmt.members) {
        if (ts.isMethodSignature(member) && member.name && (ts.isIdentifier(member.name) || ts.isStringLiteral(member.name))) {
          frameMethods.add(member.name.text);
        }
      }
    }
  }
  assert.ok(frameMethods.size >= 60, `expected at least 60 Frame methods in spec/contracts.ts, got ${frameMethods.size}`);
  for (const verb of ["qualify", "unionByName", "dedup", "dropMatching", "renameWith"]) {
    assert.ok(frameMethods.has(verb), `Frame interface should declare ${verb}`);
  }

  const unopened = new UnopenedTable("shop", "orders", async () => {
    throw new Error("should never open");
  }) as unknown as Record<string, (...args: unknown[]) => unknown>;

  for (const name of frameMethods) {
    assert.equal(typeof unopened[name], "function", `UnopenedTable is missing trap for Frame.${name}()`);
    assert.throws(
      () => unopened[name]!(),
      (err: unknown) =>
        err instanceof ChdfError &&
        err.code === "E-UNOPENED" &&
        err.message.includes(`before ${name}()`),
      `UnopenedTable.${name}() must throw ChdfError("E-UNOPENED")`,
    );
  }

  const protoTraps = Object.getOwnPropertyNames(UnopenedTable.prototype).filter((n) => n !== "constructor" && n !== "open");
  assert.deepEqual(protoTraps.sort(), [...frameMethods].sort(), "UnopenedTable.prototype traps must match Frame methods exactly");
});

test("L1, L8, L10 [fixture]: Frame.exists()/count(), inline params on sql() and terminals, Table accessors & toLocal(), Connection[Symbol.asyncDispose](), 1-arg inline(), and CatalogSnapshotInput (#575, decision 0186)", async () => {
  session.query("DROP TABLE IF EXISTS default.dx575_trades", "Null");
  session.query(
    "CREATE TABLE default.dx575_trades (id Int32, sym String, px Float64, note Nullable(String)) ENGINE = Memory",
    "Null",
  );
  session.query(
    "INSERT INTO default.dx575_trades VALUES (1, 'AAPL', 180.5, 'open'), (2, 'MSFT', 410.0, NULL), (3, 'AAPL', 192.25, 'close')",
    "Null",
  );

  try {
    const { transport } = createChdbTransport("row_binary");
    const conn = await connect("http://127.0.0.1:8123", { transport, database: "default" });
    const trades = conn.attach(
      tableRef("default", "dx575_trades", {
        id: t.Int32,
        sym: t.String,
        px: t.Float64,
        note: t.Nullable(t.String),
      }),
    );

    // 1. Frame.exists() & Frame.count()
    assert.equal(await trades.exists(), true);
    assert.equal(await trades.filter((r) => r.sym.eq("AAPL")).exists(), true);
    assert.equal(await trades.filter((r) => r.sym.eq("NVDA")).exists(), false);
    assert.equal(await trades.limit(0).exists(), false);

    assert.equal(await trades.count(), 3n);
    assert.equal(await trades.filter((r) => r.sym.eq("AAPL")).count(), 2n);
    assert.equal(await trades.filter((r) => r.sym.eq("NVDA")).count(), 0n);
    assert.equal(await trades.limit(2).count(), 2n);
    assert.equal(await trades.groupBy("sym").agg((r) => ({ n: count(), avgPx: r.px.mean() })).count(), 2n);

    // 2. Inline params on sql() (pure, non-mutating, L10) & all Frame terminals
    const bySym = trades
      .filter((r) => [r.sym.eq(param("sym")), r.px.ge(param.optional("minPx"))])
      .sortBy("id");
    assert.deepEqual(
      bySym.sql().unbound.map((p) => p.name),
      ["sym", "minPx"],
    );
    const compiledInline = bySym.sql({ params: { sym: "AAPL", minPx: 185 } });
    assert.equal(compiledInline.unbound.length, 0);
    // Original frame must remain completely unmodified (L10).
    assert.deepEqual(
      bySym.sql().unbound.map((p) => p.name),
      ["sym", "minPx"],
    );
    // Merging over prior .bind() lets inline params override cleanly.
    const prebound = bySym.bind({ sym: "MSFT" });
    assert.equal(prebound.sql({ params: { sym: "AAPL" } }).params.find((p) => p.name === "sym")?.value, "AAPL");
    assert.equal(prebound.sql().params.find((p) => p.name === "sym")?.value, "MSFT");

    assert.equal((await bySym.collect({ params: { sym: "AAPL" } })).numRows, 2);
    assert.equal((await bySym.head(1, { params: { sym: "AAPL" } })).numRows, 1);
    assert.equal((await bySym.one({ params: { sym: "MSFT" } })).id, 2);
    assert.equal((await bySym.maybeOne({ params: { sym: "NVDA" } })), undefined);
    assert.equal(await bySym.select("id").scalar("id", { params: { sym: "MSFT" } }), 2);
    assert.equal(await bySym.exists({ params: { sym: "AAPL", minPx: 190 } }), true);
    assert.equal(await bySym.exists({ params: { sym: "AAPL", minPx: 500 } }), false);
    assert.equal(await bySym.count({ params: { sym: "AAPL", minPx: 185 } }), 1n);
    const streamedRows: number[] = [];
    for await (const batch of bySym.stream({ params: { sym: "AAPL" } })) {
      for (const row of batch) streamedRows.push(row.id);
    }
    assert.deepEqual(streamedRows, [1, 3]);
    assert.equal((await bySym.schema({ params: { sym: "AAPL" } })).length, 4);
    assert.equal(typeof (await bySym.explain({ params: { sym: "AAPL" } })), "string");
    assert.equal((await bySym.describe({ params: { sym: "AAPL" } })).rows, 2n);
    assert.equal((await bySym.values("sym", { params: { sym: "AAPL" } })).values.length, 1);
    const arrowBytes = await bySym.toArrow({ params: { sym: "AAPL" } });
    assert.ok(arrowBytes.byteLength > 0);
    // values() with parameterized search + inline params
    const valSearch = await trades.values("sym", { search: param("q"), params: { q: "MS" } });
    assert.deepEqual(valSearch.values.map((v) => v.value), ["MSFT"]);
    // Invalid / missing params throw expected codes
    await assert.rejects(() => bySym.exists(), (e: unknown) => e instanceof ChdfError && e.code === "E-UNBOUND");
    await assert.rejects(() => bySym.exists({ params: { sym: "AAPL", bogus: 1 } }), (e: unknown) => e instanceof ChdfError && e.code === "E-PARAM");
    await assert.rejects(() => bySym.count({ params: "bad" as never }), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");

    // 3. Table accessors (isEmpty, at, first, last, one, maybeOne, map, filter) & toLocal()
    const tbl = await trades.sortBy("id").collect();
    const emptyTbl = await trades.filter((r) => r.id.lt(0)).collect();
    const oneTbl = await trades.filter((r) => r.id.eq(2)).collect();

    assert.equal(tbl.isEmpty, false);
    assert.equal(emptyTbl.isEmpty, true);
    assert.deepEqual(tbl.first(), { id: 1, sym: "AAPL", px: 180.5, note: "open" });
    assert.deepEqual(tbl.last(), { id: 3, sym: "AAPL", px: 192.25, note: "close" });
    assert.deepEqual(tbl.at(0), { id: 1, sym: "AAPL", px: 180.5, note: "open" });
    assert.deepEqual(tbl.at(1), { id: 2, sym: "MSFT", px: 410.0, note: null });
    assert.deepEqual(tbl.at(-1), { id: 3, sym: "AAPL", px: 192.25, note: "close" });
    assert.deepEqual(tbl.at(-3), { id: 1, sym: "AAPL", px: 180.5, note: "open" });
    assert.equal(tbl.at(3), undefined);
    assert.equal(tbl.at(-4), undefined);
    assert.throws(() => tbl.at(1.5), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
    assert.throws(() => tbl.at(Number.NaN), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
    assert.equal(emptyTbl.first(), undefined);
    assert.equal(emptyTbl.last(), undefined);
    assert.equal(emptyTbl.maybeOne(), undefined);
    assert.deepEqual(oneTbl.one(), { id: 2, sym: "MSFT", px: 410.0, note: null });
    assert.deepEqual(oneTbl.maybeOne(), { id: 2, sym: "MSFT", px: 410.0, note: null });
    assert.throws(() => emptyTbl.one(), (e: unknown) => e instanceof ChdfError && e.code === "E-LAW");
    assert.throws(() => tbl.one(), (e: unknown) => e instanceof ChdfError && e.code === "E-LAW");
    assert.throws(() => tbl.maybeOne(), (e: unknown) => e instanceof ChdfError && e.code === "E-LAW");
    assert.deepEqual(
      tbl.map((r, i) => `${i}:${r.sym}`),
      ["0:AAPL", "1:MSFT", "2:AAPL"],
    );
    assert.deepEqual(
      tbl.filter((r) => r.sym === "AAPL").map((r) => r.id),
      [1, 3],
    );
    assert.throws(() => tbl.map(123 as never), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
    assert.throws(() => tbl.filter(null as never), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");

    // Table.toLocal() works directly and returns a LocalFrame<S>
    const localFromTbl = tbl.toLocal();
    assert.equal(localFromTbl.count(), 3n);
    assert.equal(localFromTbl.filter((r) => r.sym.eq("AAPL")).exists(), true);
    assert.equal(localFromTbl.filter((r) => r.sym.eq("AAPL")).count(), 2n);

    // Detached table refuses every new accessor and toLocal() with E-DETACHED
    tbl.detach();
    assert.throws(() => tbl.isEmpty, (e: unknown) => e instanceof ChdfError && e.code === "E-DETACHED");
    assert.throws(() => tbl.at(0), (e: unknown) => e instanceof ChdfError && e.code === "E-DETACHED");
    assert.throws(() => tbl.first(), (e: unknown) => e instanceof ChdfError && e.code === "E-DETACHED");
    assert.throws(() => tbl.last(), (e: unknown) => e instanceof ChdfError && e.code === "E-DETACHED");
    assert.throws(() => tbl.one(), (e: unknown) => e instanceof ChdfError && e.code === "E-DETACHED");
    assert.throws(() => tbl.maybeOne(), (e: unknown) => e instanceof ChdfError && e.code === "E-DETACHED");
    assert.throws(() => tbl.map((r) => r), (e: unknown) => e instanceof ChdfError && e.code === "E-DETACHED");
    assert.throws(() => tbl.filter(() => true), (e: unknown) => e instanceof ChdfError && e.code === "E-DETACHED");
    assert.throws(() => tbl.toLocal(), (e: unknown) => e instanceof ChdfError && e.code === "E-DETACHED");

    // 4. Connection.inline(rows) 1-arg schema inference & typed 2-arg inline()
    const inferredInline = conn.inline([
      { id: 1, sym: "AAPL", px: 180.5, active: true, tag: null, big: 10n },
      { id: 2, sym: "MSFT", px: 410.0, active: false, tag: "core", big: 20n },
    ]);
    const inlineTbl = await inferredInline.sortBy("id").collect();
    assert.equal(inlineTbl.numRows, 2);
    assert.deepEqual(inlineTbl.first(), { id: 1, sym: "AAPL", px: 180.5, active: true, tag: null, big: 10n });
    assert.deepEqual(inlineTbl.last(), { id: 2, sym: "MSFT", px: 410.0, active: false, tag: "core", big: 20n });
    assert.throws(() => conn.inline([]), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
    assert.throws(() => conn.inline([{ a: 1 }, { a: "two" }]), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");

    // 5. CatalogSnapshotInput accepts raw JSON import without casts & rejects malformed snapshots with E-IR
    const { default: dogfoodJson } = await import("../dogfood/catalog.json", { with: { type: "json" } });
    const offlineCat = catalog(dogfoodJson);
    assert.ok(offlineCat.info().tables.length > 0);
    const snapConn = await connect("http://127.0.0.1:8123", { transport, snapshot: dogfoodJson });
    assert.equal(snapConn.info().tables.length, offlineCat.info().tables.length);
    await snapConn[Symbol.asyncDispose]();
    assert.throws(() => catalog({ snapshotVersion: "0.5", serverVersion: "26.8", pulledAt: "bad", catalogVersion: "x", tables: [], dictionaries: [] }), (e: unknown) => e instanceof ChdfError && e.code === "E-IR");

    // 6. Connection[Symbol.asyncDispose]() disconnects cleanly
    await conn[Symbol.asyncDispose]();
    await assert.rejects(() => trades.exists(), (e: unknown) => e instanceof ChdfError && e.code === "E-OFFLINE");
  } finally {
    session.query("DROP TABLE IF EXISTS default.dx575_trades", "Null");
  }
});

test("L5, L8/wire [fixture]: M-03 conn.inline() formats unnamed, named, nested, and composite Tuple columns and reads sparse prototype-named keys with Object.hasOwn (#656)", async () => {
  const { transport } = createChdbTransport("row_binary");
  const conn = buildConnection(emptySnapshot(), defaultCapabilities({ codec: "row_binary" }), transport);

  // 1. Unnamed, named (object, sparse nullable object, positional array), 1-elem, nested, Array(Tuple), Map(String, Tuple), Date/DateTime64/Decimal/Bool/Float64/Int64 & prototype-named tuple fields
  const tupFrame = conn.inline(
    [
      {
        id: 1,
        u: [10, "hello tuple"] as const,
        n: { x: 100, y: "named" },
        one: [7] as const,
        nested: [1, ["inner", 1.5] as const] as const,
        arr: [[1, "p"] as const, [2, "q"] as const],
        mp: new Map<string, readonly [number, string | null]>([["k1", [5, "v1"]], ["k2", [6, null]]]),
        rich: ["2026-01-02", "2026-01-02T03:04:05.678Z", "12.34", true, 9007199254740993n] as const,
        protoTup: { constructor: 11, toString: "own" },
      },
      {
        id: 2,
        u: [20, "ok"] as const,
        n: { x: 200 } as unknown as { readonly x: number; readonly y: string | null },
        one: [8] as const,
        nested: [2, ["nan", Number.NaN] as const] as const,
        arr: [],
        mp: {},
        rich: ["2026-01-03", "2026-01-03T00:00:00.000Z", "-0.50", false, -9007199254740993n] as const,
        protoTup: { constructor: 22 } as unknown as { readonly constructor: number; readonly toString: string | null },
      },
      {
        id: 3,
        u: [30, "third"] as const,
        n: [300, null] as const,
        one: [9] as const,
        nested: [3, ["inf", Number.POSITIVE_INFINITY] as const] as const,
        arr: [[3, "r"] as const],
        mp: { k3: [7, "v3"] as const },
        rich: ["2026-01-04", "2026-01-04T12:00:00.000Z", "99.99", true, 0n] as const,
        protoTup: [33, null] as const,
      },
    ],
    {
      id: t.Int32,
      u: t.Tuple(t.Int32, t.String),
      n: t.Tuple({ x: t.Int32, y: t.Nullable(t.String) }),
      one: t.Tuple(t.Int32),
      nested: t.Tuple(t.Int32, t.Tuple(t.String, t.Nullable(t.Float64))),
      arr: t.Array(t.Tuple(t.Int32, t.String)),
      mp: t.Map(t.String, t.Tuple(t.Int32, t.Nullable(t.String))),
      rich: t.Tuple(t.Date32, t.DateTime64(3, "UTC"), t.Decimal(10, 2), t.Bool, t.Int64),
      protoTup: t.Tuple({ constructor: t.Int32, toString: t.Nullable(t.String) }),
    },
  );
  const res = await tupFrame.sortBy("id").collect();
  assert.equal(res.numRows, 3);
  assert.deepEqual(res.col("u").get(0), [10, "hello tuple"]);
  assert.deepEqual(res.col("n").get(0), [100, "named"]);
  assert.deepEqual(res.col("n").get(1), [200, null]);
  assert.deepEqual(res.col("n").get(2), [300, null]);
  assert.deepEqual(res.col("one").toArray(), [[7], [8], [9]]);
  assert.deepEqual(res.col("nested").get(0), [1, ["inner", 1.5]]);
  assert.equal(Number.isNaN((res.col("nested").get(1) as readonly [number, readonly [string, number | null]])[1][1]), true);
  assert.equal((res.col("nested").get(2) as readonly [number, readonly [string, number | null]])[1][1], Number.POSITIVE_INFINITY);
  assert.deepEqual(res.col("arr").toArray(), [[[1, "p"], [2, "q"]], [], [[3, "r"]]]);
  assert.equal((res.col("rich").get(0) as readonly unknown[])[4], 9007199254740993n);
  assert.equal((res.col("rich").get(1) as readonly unknown[])[4], -9007199254740993n);
  assert.deepEqual(res.col("protoTup").toArray(), [[11, "own"], [22, null], [33, null]]);

  // Hostile strings inside Tuple format with ClickHouse tuple parentheses and SQL escapes (never array brackets).
  const hostileTup = conn.inline([{ u: [10, "a'b\\c\nd\te\0f"] as const }], { u: t.Tuple(t.Int32, t.String) });
  assert.deepEqual(hostileTup.sql().params[0]!.value, [[["10", "a'b\\c\nd\te\0f"]]]);
  assert.equal(paramText(wireParams(hostileTup.sql())[hostileTup.sql().params[0]!.name]), "[((10,'a''b\\\\c\\nd\\te\\0f'))]");
  const liveUrl = LIVE_URL ?? "http://127.0.0.1:28123";
  let liveOk = false;
  try {
    liveOk = (await fetch(`${liveUrl}/?query=SELECT+1`)).ok;
  } catch {
    liveOk = false;
  }
  if (liveOk) {
    const httpConn = await connect({ url: liveUrl, databases: ["default"] });
    try {
      const liveTup = await httpConn
        .inline(
          [{ id: 1, u: [10, "a'b\\c\nd\te\0f"] as const, n: { x: 7 } as unknown as { readonly x: number; readonly y: string | null } }],
          {
            id: t.Int32,
            u: t.Tuple(t.Int32, t.String),
            n: t.Tuple({ x: t.Int32, y: t.Nullable(t.String) }),
          },
        )
        .collect();
      assert.deepEqual(liveTup.col("u").get(0), [10, "a'b\\c\nd\te\0f"]);
      assert.deepEqual(liveTup.col("n").get(0), [7, null]);
    } finally {
      await httpConn.disconnect();
    }
  }

  // 2. Tuple validation rejections (wrong arity, unexpected/missing fields including prototype-named field, non-plain object).
  assert.throws(
    () => conn.inline([{ u: [1] as never }], { u: t.Tuple(t.Int32, t.String) }),
    (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE",
  );
  assert.throws(
    () => conn.inline([{ n: { x: 1, extra: 2 } as never }], { n: t.Tuple({ x: t.Int32 }) }),
    (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE",
  );
  assert.throws(
    () => conn.inline([{ n: { toString: "ok" } as never }], { n: t.Tuple({ constructor: t.Int32, toString: t.Nullable(t.String) }) }),
    (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE",
  );
  assert.throws(
    () => conn.inline([{ n: new Date() as never }], { n: t.Tuple({ x: t.Int32 }) }),
    (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE",
  );

  // 3. Sparse rows with prototype keys ("toString", "constructor", "valueOf", "hasOwnProperty") in BOTH 1-arg inferred & 2-arg explicit conn.inline().
  type SparseProtoRow = {
    readonly id: number;
    readonly toString?: string;
    readonly constructor?: number;
    readonly valueOf?: boolean;
    readonly hasOwnProperty?: string;
  };
  const protoInferred = await conn
    .inline<SparseProtoRow>([
      { id: 1, toString: "hello", constructor: 42, valueOf: true, hasOwnProperty: "yes" },
      { id: 2 } as SparseProtoRow,
    ])
    .sortBy("id")
    .collect();
  assert.deepEqual(protoInferred.col("toString").toArray(), ["hello", null]);
  assert.deepEqual(protoInferred.col("constructor").toArray(), [42, null]);
  assert.deepEqual(protoInferred.col("valueOf").toArray(), [true, null]);
  assert.deepEqual(protoInferred.col("hasOwnProperty").toArray(), ["yes", null]);

  const protoExplicit = await conn
    .inline(
      [{ id: 1 } as never, { id: 2, toString: "s", constructor: 9 }],
      { id: t.Int32, toString: t.Nullable(t.String), constructor: t.Nullable(t.Int32) },
    )
    .sortBy("id")
    .collect();
  assert.deepEqual(protoExplicit.col("toString").toArray(), [null, "s"]);
  assert.deepEqual(protoExplicit.col("constructor").toArray(), [null, 9]);

  // Missing non-nullable prototype-named column fails with E-TYPE ("is not Nullable") rather than reading Object.prototype.toString.
  assert.throws(
    () => conn.inline([{ id: 1 } as never], { id: t.Int32, toString: t.String }),
    (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE" && /not Nullable/.test(e.message),
  );

  await conn.disconnect();
});

test("§4.5, §13, L10 [fixture]: (decision 0225, #673) Frame.scalar({ strict: true }) suggests actionable fixes and values()/describe() suppress internal A-NONUNIQUE-ORDER noise while preserving user limit() advisories", async () => {
  const { transport } = createChdbTransport("row_binary");
  const conn = buildConnection(emptySnapshot(), defaultCapabilities({ codec: "row_binary" }), transport);
  const f = conn.attach(itemsRef);

  // 1. Frame.scalar({ strict: true }) suggestions for >1 rows and 0 rows.
  await assert.rejects(
    () => f.select("val").scalar({ strict: true }),
    (e: unknown) =>
      e instanceof ChdfError &&
      e.code === "E-LAW" &&
      /\.limit\(1\)/.test(e.suggestion) &&
      /agg\(\.\.\.\)/.test(e.suggestion) &&
      /strict: true/.test(e.suggestion),
  );
  await assert.rejects(
    () => f.filter((r) => r.id.gt(999)).select("val").scalar({ strict: true }),
    (e: unknown) =>
      e instanceof ChdfError &&
      e.code === "E-LAW" &&
      /strict: true/.test(e.suggestion),
  );

  // 2. values() (default bounded, counts: false, order: "value", scan: "full", window) and describe() emit zero A-NONUNIQUE-ORDER noise.
  const vDefault = await f.values("grp");
  assert.deepEqual(vDefault.meta.advice.filter((a) => a.code === "A-NONUNIQUE-ORDER"), []);
  const vNoCounts = await f.values("grp", { counts: false });
  assert.deepEqual(vNoCounts.meta.advice.filter((a) => a.code === "A-NONUNIQUE-ORDER"), []);
  const vByVal = await f.values("grp", { order: "value" });
  assert.deepEqual(vByVal.meta.advice.filter((a) => a.code === "A-NONUNIQUE-ORDER"), []);
  const vFull = await f.values("grp", { scan: "full" });
  assert.deepEqual(vFull.meta.advice.filter((a) => a.code === "A-NONUNIQUE-ORDER"), []);
  const prof = await f.describe();
  assert.deepEqual(prof.meta.advice.filter((a) => a.code === "A-NONUNIQUE-ORDER"), []);

  // Windowed discovery on an eventTime-roled inline table also emits zero A-NONUNIQUE-ORDER.
  const timed = conn
    .inline(
      [
        { k: "a", ts: "2026-12-26T00:00:00Z" },
        { k: "b", ts: "2026-12-27T00:00:00Z" },
      ],
      { k: t.String, ts: t.DateTime64(3, "UTC") },
    )
    .withRoles({ eventTime: "ts" });
  const vWin = await timed.values("k", { window: "7d" });
  assert.deepEqual(vWin.meta.advice.filter((a) => a.code === "A-NONUNIQUE-ORDER"), []);
  const dWin = await timed.describe({ window: "7d" });
  assert.deepEqual(dWin.meta.advice.filter((a) => a.code === "A-NONUNIQUE-ORDER"), []);

  // 3. Explicit user .limit() on an unordered frame STILL surfaces A-NONUNIQUE-ORDER in values() and describe().
  const vUserLim = await f.limit(3).values("grp");
  assert.equal(vUserLim.meta.advice.some((a) => a.code === "A-NONUNIQUE-ORDER"), true);
  const dUserLim = await f.limit(3).describe();
  assert.equal(dUserLim.meta.advice.some((a) => a.code === "A-NONUNIQUE-ORDER"), true);

  await conn.disconnect();
});





test("L5, L8, L10, L11, S2, S26 [fixture]: (#717) encodeCursor/decodeCursor, Table.nextCursor, Frame.after, LocalFrame.after, and seal() compatibility", () => {
  // 1. Lossless cursor round-trip across bigint, Date, DecimalValue, InstantValue, DateValue, null, string, number, boolean.
  const tbl = fromRows(
    [
      { ts: new Date("2026-01-01T00:00:00.123Z"), id: 9007199254740995n, amt: "123.45", note: "a" },
      { ts: new Date("2026-01-01T00:00:00.456Z"), id: 9007199254740996n, amt: "99.90", note: null },
    ],
    { columns: { ts: t.DateTime64(3, "UTC"), id: t.UInt64, amt: t.Decimal(18, 2), note: t.Nullable(t.String) } },
  );
  const tok = tbl.nextCursor(["ts", "id", "amt", "note"]);
  assert.equal(typeof tok, "string");
  const dec = decodeCursor(tok!);
  assert.equal(dec["id"], 9007199254740996n);
  assert.equal(String(dec["amt"]), "99.90");
  assert.equal(dec["note"], null);
  assert.equal(encodeCursor(dec), tok);

  const empty = fromRows([], { columns: { id: t.UInt64 } });
  assert.equal(empty.nextCursor(["id"]), null);

  // 2. Reject prototype pollution and malformed tokens (L11).
  const evilJson = '{"v":1,"k":{"__proto__":{"polluted":true}}}';
  const evilToken = Buffer.from(evilJson, "utf8").toString("base64url");
  assert.throws(() => decodeCursor(evilToken), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
  assert.throws(() => decodeCursor("!!!not-base64url!!!"), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
  assert.throws(() => encodeCursor({}), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");

  // 3. Unsorted Frame / LocalFrame throws E-ORDER on .after().
  const ref = tableRef("default", "events", { ts: t.DateTime64(3, "UTC"), id: t.UInt64, note: t.Nullable(t.String) });
  assert.throws(() => ref.after({ ts: new Date(), id: 1n }), (e: unknown) => e instanceof ChdfError && e.code === "E-ORDER");
  const localData = fromRows(
    [
      { ts: 10n, id: 1n, v: "a" },
      { ts: 10n, id: 2n, v: "b" },
      { ts: 10n, id: 3n, v: "c" },
      { ts: 20n, id: 1n, v: "d" },
    ],
    { columns: { ts: t.Int64, id: t.UInt64, v: t.String } },
  );
  assert.throws(() => toLocal(localData).after({ ts: 10n, id: 1n }), (e: unknown) => e instanceof ChdfError && e.code === "E-ORDER");

  // 4. LocalFrame.after() pagination with token strings and desc/asc mixed keys.
  const page1 = toLocal(localData).sortBy("ts", "id").limit(2).collect();
  assert.deepEqual(page1.toObjects().map((r) => r["v"]), ["a", "b"]);
  const cur1 = page1.nextCursor(["ts", "id"])!;
  const page2 = toLocal(localData).sortBy("ts", "id").after(cur1).limit(2).collect();
  assert.deepEqual(page2.toObjects().map((r) => r["v"]), ["c", "d"]);
  const descPage1 = toLocal(localData).sortBy(desc("ts"), "id").limit(2).collect();
  assert.deepEqual(descPage1.toObjects().map((r) => r["v"]), ["d", "a"]);
  const descPage2 = toLocal(localData).sortBy(desc("ts"), "id").after(descPage1.nextCursor(["ts", "id"])!).limit(2).collect();
  assert.deepEqual(descPage2.toObjects().map((r) => r["v"]), ["b", "c"]);

  // 5. Parameterized .after() with param.optional() seals cleanly in chdf seal (S26)!
  const pagedQ = ref
    .sortBy("ts", "id")
    .after({
      ts: param.optional("after_ts", t.DateTime64(3, "UTC")),
      id: param.optional("after_id", t.UInt64),
    })
    .limit(25);
  const sealed = seal({ eventsPage: pagedQ }, { target: "endpoints" });
  assert.equal(sealed.manifest.queries.length, 1);
  assert.deepEqual(
    sealed.manifest.queries[0]!.parameters.map((p) => [p.name, p.required]),
    [
      ["after_ts", false],
      ["after_id", false],
    ],
  );
  // Both omitted -> no WHERE filter in compiled SQL!
  const sqlFirst = pagedQ.bind({ after_ts: undefined, after_id: undefined }).sql().sql;
  assert.doesNotMatch(sqlFirst, /\bWHERE\b/);
  assert.match(sqlFirst, /\bORDER BY\b/);
});
