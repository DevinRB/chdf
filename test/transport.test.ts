// Direct HTTP transport capability-gating tests (spec §9.1, §9.2, §9.4 rule 7; L9).

import assert from "node:assert/strict";
import { test } from "node:test";
import { encodeArrowStream } from "../src/arrow.ts";
import { connect, t, tableRef } from "../src/index.ts";
import { decodeRowBinary } from "../src/rowbinary.ts";
import { createDirectTransport } from "../src/transport.ts";

const enc = new TextEncoder();

function encodeVarUint(n: number): number[] {
  const out: number[] = [];
  let v = n >>> 0;
  while (v >= 0x80) {
    out.push((v & 0x7f) | 0x80);
    v >>>= 7;
  }
  out.push(v);
  return out;
}

function encodeRbString(s: string): number[] {
  const bytes = enc.encode(s);
  return [...encodeVarUint(bytes.length), ...bytes];
}

function encodeProbePayload(
  settings: readonly (readonly [name: string, value: string, readonlyFlag: 0 | 1])[],
  version = "26.11.7.10",
  timezone = "UTC",
): Uint8Array {
  const out: number[] = [
    3,
    ...encodeRbString("server_version"),
    ...encodeRbString("server_timezone"),
    ...encodeRbString("settings_list"),
    ...encodeRbString("String"),
    ...encodeRbString("String"),
    ...encodeRbString("Array(Tuple(String, String, UInt8))"),
    ...encodeRbString(version),
    ...encodeRbString(timezone),
    ...encodeVarUint(settings.length),
  ];
  for (const [name, value, readonlyFlag] of settings) {
    out.push(...encodeRbString(name), ...encodeRbString(value), readonlyFlag);
  }
  return new Uint8Array(out);
}

function encodeSingleUInt32Payload(colName: string, value: number): Uint8Array {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, value, true);
  return new Uint8Array([1, ...encodeRbString(colName), ...encodeRbString("UInt32"), ...b]);
}

function encodeSingleStringPayload(colName: string, value: string): Uint8Array {
  return new Uint8Array([1, ...encodeRbString(colName), ...encodeRbString("String"), ...encodeRbString(value)]);
}

function encodeEmptyRb(cols: readonly (readonly [string, string])[]): Uint8Array {
  const out: number[] = [cols.length];
  for (const [name] of cols) out.push(...encodeRbString(name));
  for (const [, type] of cols) out.push(...encodeRbString(type));
  return new Uint8Array(out);
}

function createMockClickHouseFetch(profileSettings: readonly (readonly [string, string, 0 | 1])[]) {
  const requests: { url: string; sql: string; params: URLSearchParams }[] = [];
  const readonlyFlags = new Map(profileSettings.map(([name, , ro]) => [name, ro]));

  const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const urlStr = String(input);
    const parsed = new URL(urlStr);
    const sql = typeof init?.body === "string" ? init.body : "";
    requests.push({ url: urlStr, sql, params: parsed.searchParams });

    // Enforce ClickHouse readonly=1 Code: 164 (READONLY) for any unchangeable setting sent on the wire.
    for (const [key] of parsed.searchParams.entries()) {
      if (key === "query_id" || key.startsWith("param_")) continue;
      if (readonlyFlags.get(key) === 1) {
        return new Response(
          `Code: 164. DB::Exception: Cannot modify '${key}' setting in readonly mode. (READONLY)`,
          {
            status: 500,
            headers: {
              "x-clickhouse-exception-code": "164",
              "x-clickhouse-query-id": parsed.searchParams.get("query_id") ?? "q",
            },
          },
        );
      }
    }

    if (sql.includes("system.settings")) {
      return new Response(Buffer.from(encodeProbePayload(profileSettings)), {
        status: 200,
        headers: {
          "x-clickhouse-query-id": "probe-1",
          "x-clickhouse-summary": '{"read_rows":"1","result_rows":"1","elapsed_ns":"100000"}',
        },
      });
    }
    if (sql.includes("currentDatabase()")) {
      return new Response(Buffer.from(encodeSingleStringPayload("db", "default")), { status: 200 });
    }
    if (sql.includes("FROM system.tables")) {
      return new Response(
        Buffer.from(encodeEmptyRb([
          ["database", "String"], ["name", "String"], ["engine", "String"], ["comment", "String"],
          ["sorting_key", "String"], ["primary_key", "String"], ["partition_key", "String"], ["sampling_key", "String"],
          ["rows", "String"], ["bytes", "String"], ["create_table_query", "String"],
        ])),
        { status: 200 },
      );
    }
    if (sql.includes("FROM system.columns")) {
      return new Response(
        Buffer.from(encodeEmptyRb([
          ["database", "String"], ["table", "String"], ["name", "String"], ["position", "UInt32"], ["type", "String"],
          ["comment", "String"], ["default_kind", "String"],
          ["is_in_sorting_key", "UInt8"], ["is_in_primary_key", "UInt8"], ["is_in_partition_key", "UInt8"], ["is_in_sampling_key", "UInt8"],
        ])),
        { status: 200 },
      );
    }

    const waitSet = parsed.searchParams.get("wait_end_of_query") === "1";
    const rbPayload = encodeSingleUInt32Payload("n", 42);
    const payload = sql.includes("FORMAT ArrowStream")
      ? encodeArrowStream(
          decodeRowBinary(rbPayload, {
            queryId: "mock",
            planHash: "",
            complete: true,
            order: "arbitrary",
            approximate: [],
            cache: "none",
            advice: [],
            ledger: { laws: [], entries: [] },
          }),
        )
      : rbPayload;
    return new Response(Buffer.from(payload), {
      status: 200,
      headers: {
        "x-clickhouse-query-id": parsed.searchParams.get("query_id") ?? "exec-1",
        // Without wait_end_of_query=1, ClickHouse writes summary headers before streaming body (result_rows="0").
        "x-clickhouse-summary": waitSet
          ? '{"read_rows":"1","result_rows":"1","elapsed_ns":"100000"}'
          : '{"read_rows":"1","result_rows":"0","elapsed_ns":"100000"}',
      },
    });
  }) as typeof globalThis.fetch;

  return { mockFetch, requests };
}

test("§9.2 (L9): ClickHouse Cloud stream_reader (readonly = 1, wait_end_of_query unchangeable) succeeds for probe() and buffered execute()", async () => {
  // ClickHouse Cloud stream_reader profile: framing_output_format and enable_http_compression are
  // CHANGEABLE_IN_READONLY (readonly=0), while wait_end_of_query and log_comment are readonly=1.
  const streamReaderSettings: readonly (readonly [string, string, 0 | 1])[] = [
    ["framing_output_format", "none", 0],
    ["enable_http_compression", "0", 0],
    ["wait_end_of_query", "0", 1],
    ["log_comment", "", 1],
    ["output_format_arrow_compression_method", "lz4", 1],
    ["output_format_arrow_low_cardinality_as_dictionary", "0", 1],
  ];
  const { mockFetch, requests } = createMockClickHouseFetch(streamReaderSettings);

  const transport = createDirectTransport({ url: "https://cloud.clickhouse.invalid:8443", fetch: mockFetch });
  const probed = await transport.probe();
  assert.equal(probed.capabilities.framedResponses, true);
  assert.equal(probed.capabilities.settings.find((s) => s.name === "wait_end_of_query")?.changeable, false);
  assert.equal(requests.length, 1);
  assert.equal(requests[0]!.params.has("wait_end_of_query"), false, "probe() must not send wait_end_of_query");
  assert.match(requests[0]!.params.get("query_id") ?? "", /^chdf-probe-/, "probe() sends query_id so servers do not 302 bare POST / to /play");

  // Direct execute() with small: true (buffered tier) must omit wait_end_of_query when changeable=false.
  const tbl = tableRef("default", "nums", { n: t.UInt32 });
  const compiled = tbl.select("n").sql();
  const res = await transport.execute({ queryId: "sr-1", query: compiled, small: true });
  const chunks: Uint8Array[] = [];
  for await (const c of res.batches) chunks.push(c);
  assert.ok(chunks.length > 0);
  assert.equal(requests[1]!.params.has("wait_end_of_query"), false, "execute() must not send unchangeable wait_end_of_query");
  assert.equal(requests[1]!.params.get("enable_http_compression"), "1");
  assert.equal(requests[1]!.params.has("log_comment"), false);

  // Full connect() + collect() over stream_reader profile succeeds even when unbuffered summary header says result_rows=0.
  const { mockFetch: connFetch, requests: connReqs } = createMockClickHouseFetch(streamReaderSettings);
  const conn = await connect({
    url: "https://cloud.clickhouse.invalid:8443",
    transport: createDirectTransport({ url: "https://cloud.clickhouse.invalid:8443", fetch: connFetch }),
  });
  const out = await conn.attach(tbl.select("n")).head(1);
  assert.equal(out.numRows, 1);
  assert.equal(out.col("n").get(0), 42);
  assert.equal(connReqs.every((r) => !r.params.has("wait_end_of_query")), true);
  await conn.disconnect();
});

test("§9.2 (L9): readonly = 0 profile sends wait_end_of_query=1 on buffered execute() while probe() stays setting-free", async () => {
  const rwSettings: readonly (readonly [string, string, 0 | 1])[] = [
    ["framing_output_format", "none", 0],
    ["enable_http_compression", "0", 0],
    ["wait_end_of_query", "0", 0],
    ["log_comment", "", 0],
  ];
  const { mockFetch, requests } = createMockClickHouseFetch(rwSettings);

  const transport = createDirectTransport({ url: "https://local.clickhouse.invalid:8123", fetch: mockFetch });
  await transport.probe();
  assert.equal(requests[0]!.params.has("wait_end_of_query"), false, "probe() omits wait_end_of_query");
  assert.match(requests[0]!.params.get("query_id") ?? "", /^chdf-probe-/, "probe() sends query_id");

  const tbl = tableRef("default", "nums", { n: t.UInt32 });
  const compiled = tbl.select("n").sql();
  await transport.execute({ queryId: "rw-1", query: compiled, small: true });
  assert.equal(requests[1]!.params.get("wait_end_of_query"), "1", "buffered execute() sets wait_end_of_query=1 when changeable");
  assert.equal(requests[1]!.params.get("enable_http_compression"), "1");
  assert.match(requests[1]!.params.get("log_comment") ?? "", /^chdf:/);
});

test("§9.2 (L9): probe() includes query_id with zero settings so endpoints redirecting bare / to /play succeed", async () => {
  const { mockFetch, requests } = createMockClickHouseFetch([
    ["framing_output_format", "none", 1],
    ["enable_http_compression", "0", 1],
    ["wait_end_of_query", "0", 1],
    ["log_comment", "", 1],
  ]);
  const redirectAwareFetch: typeof globalThis.fetch = async (input, init) => {
    const parsed = new URL(String(input));
    if (parsed.pathname === "/" && parsed.search === "") {
      throw new TypeError("Failed to fetch (simulated 302 -> /play on bare /)");
    }
    return mockFetch(input, init);
  };
  const transport = createDirectTransport({ url: "https://play.clickhouse.com", fetch: redirectAwareFetch });
  const probed = await transport.probe();
  assert.equal(probed.capabilities.framedResponses, false);
  assert.equal(requests.length, 1);
  assert.deepEqual([...requests[0]!.params.keys()], ["query_id"], "probe() must send only query_id (no settings)");
});

test("§9.1, §9.2 (E4): canonical ClickHouse 26.8/26.11 http_wait_end_of_query setting controls wait_end_of_query=1 emission", async () => {
  const tbl = tableRef("default", "nums", { n: t.UInt32 });
  const compiled = tbl.select("n").sql();

  // readonly=0 / readonly=2 self-managed ClickHouse reports http_wait_end_of_query with readonly=0 (and no wait_end_of_query row).
  const { mockFetch: rwFetch, requests: rwReqs } = createMockClickHouseFetch([
    ["framing_output_format", "None", 0],
    ["enable_http_compression", "1", 0],
    ["http_wait_end_of_query", "0", 0],
    ["log_comment", "", 0],
  ]);
  const rwTransport = createDirectTransport({ url: "http://127.0.0.1:8123", fetch: rwFetch });
  await rwTransport.probe();
  await rwTransport.execute({ queryId: "e4-rw", query: compiled, small: true });
  assert.equal(rwReqs[1]!.params.get("wait_end_of_query"), "1", "buffered execute() sends wait_end_of_query=1 when http_wait_end_of_query is changeable");
  assert.equal(rwReqs[1]!.params.has("http_wait_end_of_query"), false, "wire parameter remains the HTTP alias wait_end_of_query");

  // readonly=1 reports http_wait_end_of_query with readonly=1; execute() omits wait_end_of_query so Cloud profiles enforcing Code 164 stay safe.
  const { mockFetch: roFetch, requests: roReqs } = createMockClickHouseFetch([
    ["framing_output_format", "None", 1],
    ["enable_http_compression", "1", 1],
    ["http_wait_end_of_query", "0", 1],
    ["log_comment", "", 1],
  ]);
  const roTransport = createDirectTransport({ url: "http://127.0.0.1:8123", fetch: roFetch });
  await roTransport.probe();
  await roTransport.execute({ queryId: "e4-ro1", query: compiled, small: true });
  assert.equal(roReqs[1]!.params.has("wait_end_of_query"), false, "buffered execute() omits wait_end_of_query when http_wait_end_of_query is readonly=1");

  // Unprobed direct transport does not send wait_end_of_query=1 and must not treat pre-body result_rows=0 as truncation (#129).
  const unprobed = createDirectTransport({ url: "http://127.0.0.1:8123", fetch: roFetch });
  const resp = await unprobed.execute({ queryId: "e4-unprobed", query: compiled, small: true });
  const chunks: Uint8Array[] = [];
  for await (const b of resp.batches) chunks.push(b);
  assert.ok(chunks.length > 0, "unprobed execute() must return payload without false truncation");
});

