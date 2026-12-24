// Direct HTTP transport capability-gating tests (spec §9.1, §9.2, §9.4 rule 7; L9).

import assert from "node:assert/strict";
import { test } from "node:test";
import type { CatalogSnapshot, Codec, QueryEvent, QueryProgress, Transport } from "../spec/contracts.ts";
import { Engine } from "../dogfood/engine.ts";
import { checkArrowFraming, encodeArrowStream } from "../src/arrow.ts";
import { versionOf } from "../src/catalog.ts";
import { buildConnection } from "../src/connect.ts";
import { ChdfError, connect, connectFromEnv, fn, law, param, t, tableRef } from "../src/index.ts";
import { readChunkWithIdleTimeout, randomQueryId } from "../src/http-wire.ts";
import { PROBE_SQL, buildCapabilities, buildDoctorReport, defaultCapabilities } from "../src/probe.ts";
import { decodeRowBinary } from "../src/rowbinary.ts";
import {
  createDirectTransport,
  findExceptionBlock,
  parseRetryAfterMs,
  validateUserSettings,
  verifyResponsePayload,
} from "../src/transport.ts";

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
    if (sql.includes("FROM system.functions")) {
      return new Response(
        Buffer.from(encodeEmptyRb([["name", "String"], ["aggregate", "String"]])),
        { status: 200 },
      );
    }
    if (sql.includes("FROM system.aggregate_function_combinators")) {
      return new Response(
        Buffer.from(encodeEmptyRb([["name", "String"]])),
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

// ---- Wave B1 (decision 0134): Retries, timeouts, ChdfError wrapping, stream cancel, KILL QUERY, custom metadata ----

function makeArrowBytes(values: readonly number[]): Uint8Array {
  const buf = new Uint8Array(values.length * 4);
  const view = new DataView(buf.buffer);
  for (let i = 0; i < values.length; i++) view.setUint32(i * 4, values[i]!, true);
  const rb = new Uint8Array([1, ...encodeRbString("n"), ...encodeRbString("UInt32"), ...buf]);
  return encodeArrowStream(
    decodeRowBinary(rb, {
      queryId: "mock",
      planHash: "",
      complete: true,
      order: "arbitrary",
      approximate: [],
      cache: "none",
      advice: [],
      ledger: { laws: [], entries: [] },
    }),
  );
}

test("L9 [fixture]: bounded retry recovers from transient network errors and HTTP 429/502/503/504, respects Retry-After & AbortSignal, and never retries 4xx/500/mid-stream (§9.2, decision 0134)", async () => {
  const tbl = tableRef("default", "nums", { n: t.UInt32 });
  const compiled = tbl.select("n").sql();

  // 1. parseRetryAfterMs supports delta-seconds, HTTP-date, and clamps to maxDelayMs.
  assert.equal(parseRetryAfterMs("0.2", 500), 200);
  assert.equal(parseRetryAfterMs("120", 2_000), 2_000);
  const futureDate = new Date(Date.now() + 5_000).toUTCString();
  assert.equal(parseRetryAfterMs(futureDate, 500), 500);
  assert.equal(parseRetryAfterMs("not-a-date", 500), undefined);

  // 2. Transient network reset -> 503 -> 200 succeeds on attempt 3 with suffixed query_ids.
  const seenQueryIds: string[] = [];
  let calls = 0;
  const flakyFetch: typeof globalThis.fetch = async (input) => {
    const parsed = new URL(String(input));
    seenQueryIds.push(parsed.searchParams.get("query_id") ?? "");
    calls++;
    if (calls === 1) throw new TypeError("fetch failed: ECONNRESET");
    if (calls === 2) return new Response("overloaded", { status: 503, headers: { "retry-after": "0" } });
    return new Response(Buffer.from(encodeSingleUInt32Payload("n", 99)), {
      status: 200,
      headers: { "x-clickhouse-summary": '{"result_rows":"1"}' },
    });
  };
  const tr = createDirectTransport({
    url: "http://127.0.0.1:8123",
    fetch: flakyFetch,
    retry: { maxAttempts: 3, baseDelayMs: 5, maxDelayMs: 20 },
  });
  const res = await tr.execute({ queryId: "q-retry", query: compiled, small: true });
  const chunks: Uint8Array[] = [];
  for await (const c of res.batches) chunks.push(c);
  assert.equal(calls, 3);
  assert.deepEqual(seenQueryIds, ["q-retry", "q-retry-r1", "q-retry-r2"]);
  assert.ok(chunks.length > 0);

  // 3. HTTP 429 respects numeric Retry-After (clamped to maxDelayMs) and succeeds on retry.
  let rateCalls = 0;
  const start429 = Date.now();
  const tr429 = createDirectTransport({
    url: "http://127.0.0.1:8123",
    retry: { maxAttempts: 2, baseDelayMs: 0, maxDelayMs: 40 },
    fetch: async () => {
      rateCalls++;
      if (rateCalls === 1) return new Response("rate limited", { status: 429, headers: { "retry-after": "10" } });
      return new Response(Buffer.from(encodeSingleUInt32Payload("n", 7)), { status: 200 });
    },
  });
  await tr429.execute({ queryId: "q-429", query: compiled, small: true });
  assert.equal(rateCalls, 2);
  assert.ok(Date.now() - start429 >= 25, "Retry-After should delay retry up to clamped maxDelayMs");

  // 4. Exhausted HTTP 502/504 throws structured E-SERVER with httpStatus and retryable: true.
  let calls502 = 0;
  const tr502 = createDirectTransport({
    url: "http://127.0.0.1:8123",
    retry: { maxAttempts: 2, baseDelayMs: 1, maxDelayMs: 5 },
    fetch: async () => {
      calls502++;
      return new Response("Bad Gateway", { status: 502 });
    },
  });
  await assert.rejects(
    () => tr502.execute({ queryId: "q-502", query: compiled, small: true }),
    (e: unknown) => e instanceof ChdfError && e.code === "E-SERVER" && e.httpStatus === 502 && e.retryable === true,
  );
  assert.equal(calls502, 2);

  // 5. Non-retryable HTTP statuses (400, 401, 403, 404, 500) NEVER retry and carry retryable: false + httpStatus.
  for (const status of [400, 401, 403, 404, 500] as const) {
    let attempts = 0;
    const trFail = createDirectTransport({
      url: "http://127.0.0.1:8123",
      retry: { maxAttempts: 3, baseDelayMs: 1, maxDelayMs: 5 },
      fetch: async () => {
        attempts++;
        const body = status === 403 ? "Code: 497. DB::Exception: Access denied" : status === 500 ? "Code: 241. DB::Exception: Memory limit exceeded" : `HTTP ${status}`;
        return new Response(body, { status });
      },
    });
    await assert.rejects(
      () => trFail.execute({ queryId: `q-${status}`, query: compiled, small: true }),
      (e: unknown) => {
        if (!(e instanceof ChdfError)) return false;
        assert.equal(e.code, "E-SERVER");
        assert.equal(e.httpStatus, status);
        assert.equal(e.retryable, false);
        if (status === 401 || status === 403) assert.match(e.suggestion, /credentials|permissions/i);
        if (status === 500) assert.match(e.suggestion, /memory/i);
        return true;
      },
    );
    assert.equal(attempts, 1, `HTTP ${status} must not be retried`);
  }

  // 6. retry: false disables retries completely on network errors and wraps in E-NETWORK (retryable: true).
  let noRetryCalls = 0;
  const trNoRetry = createDirectTransport({
    url: "http://127.0.0.1:8123",
    retry: false,
    fetch: async () => {
      noRetryCalls++;
      throw new TypeError("DNS lookup failed");
    },
  });
  await assert.rejects(
    () => trNoRetry.execute({ queryId: "q-net", query: compiled, small: true }),
    (e: unknown) => e instanceof ChdfError && e.code === "E-NETWORK" && e.retryable === true && e.cause instanceof TypeError,
  );
  assert.equal(noRetryCalls, 1);

  // 7. AbortSignal firing during backoff sleep aborts immediately with E-ABORTED (retryable: false) without a second attempt.
  let sleepCalls = 0;
  const ac = new AbortController();
  const trSleep = createDirectTransport({
    url: "http://127.0.0.1:8123",
    retry: { maxAttempts: 3, baseDelayMs: 5_000, maxDelayMs: 5_000 },
    fetch: async () => {
      sleepCalls++;
      setTimeout(() => ac.abort(), 15);
      return new Response("busy", { status: 503, headers: { "retry-after": "5" } });
    },
  });
  const t0 = Date.now();
  await assert.rejects(
    () => trSleep.execute({ queryId: "q-abort-sleep", query: compiled, small: true, signal: ac.signal }),
    (e: unknown) => e instanceof ChdfError && e.code === "E-ABORTED" && e.retryable === false,
  );
  assert.equal(sleepCalls, 1);
  assert.ok(Date.now() - t0 < 500, "AbortSignal during backoff sleep must wake immediately");

  // 8. Invalid retry options fail synchronously with E-TYPE.
  assert.throws(
    () => createDirectTransport({ url: "http://127.0.0.1:8123", retry: { maxAttempts: 0 } }),
    (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE",
  );
});

test("§9.4 [fixture]: headerTimeout caps pre-header stalls and timeout caps total wall-clock duration with E-NETWORK (decision 0134)", async () => {
  const tbl = tableRef("default", "nums", { n: t.UInt32 });
  const compiled = tbl.select("n").sql();

  // 1. Pre-header stall triggers headerTimeout (retried once -> succeeds on attempt 2).
  let hdrAttempts = 0;
  const slowFirstHeaderFetch: typeof globalThis.fetch = async (_input, init) => {
    hdrAttempts++;
    if (hdrAttempts === 1) {
      return await new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason ?? new DOMException("Aborted", "AbortError")), { once: true });
      });
    }
    return new Response(Buffer.from(encodeSingleUInt32Payload("n", 11)), { status: 200 });
  };
  const trHdrRetry = createDirectTransport({
    url: "http://127.0.0.1:8123",
    headerTimeout: "30ms",
    retry: { maxAttempts: 2, baseDelayMs: 1, maxDelayMs: 5 },
    fetch: slowFirstHeaderFetch,
  });
  await trHdrRetry.execute({ queryId: "q-hdr-ok", query: compiled, small: true });
  assert.equal(hdrAttempts, 2);

  // 2. Persistent pre-header stall exhausts retries and fails with E-NETWORK (retryable: true).
  const hangingFetch: typeof globalThis.fetch = async (_input, init) =>
    await new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal?.reason ?? new DOMException("Aborted", "AbortError")), { once: true });
    });
  const trHdrFail = createDirectTransport({
    url: "http://127.0.0.1:8123",
    retry: false,
    fetch: hangingFetch,
  });
  await assert.rejects(
    () => trHdrFail.execute({ queryId: "q-hdr-fail", query: compiled, small: true, headerTimeout: "25ms" }),
    (e: unknown) => e instanceof ChdfError && e.code === "E-NETWORK" && e.retryable === true && /response headers/i.test(e.message),
  );

  // 3. Total request timeout stops retries and fails with E-NETWORK even if maxAttempts > 1.
  let totalCalls = 0;
  const trTotal = createDirectTransport({
    url: "http://127.0.0.1:8123",
    timeout: "40ms",
    retry: { maxAttempts: 5, baseDelayMs: 200, maxDelayMs: 200 },
    fetch: async (_input, init) => {
      totalCalls++;
      return await new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason ?? new DOMException("Aborted", "AbortError")), { once: true });
      });
    },
  });
  await assert.rejects(
    () => trTotal.execute({ queryId: "q-total", query: compiled, small: true }),
    (e: unknown) => e instanceof ChdfError && e.code === "E-NETWORK" && e.retryable === true && /total timeout/i.test(e.message),
  );
  assert.equal(totalCalls, 1, "total timeout must not trigger further retries");
});

test("§9.4, §9.6 [fixture]: streamBatches() cancels reader and aborts controller on early break, and executeStream() verifies row count & delivers progress (decision 0134)", async () => {
  const tbl = tableRef("default", "nums", { n: t.UInt32 });
  const arrow1 = makeArrowBytes([1, 2, 3]);
  const arrowFull = makeArrowBytes([1, 2, 3, 4, 5]);
  const probeSettings: readonly (readonly [string, string, 0 | 1])[] = [
    ["framing_output_format", "none", 0],
    ["enable_http_compression", "0", 0],
    ["wait_end_of_query", "0", 0],
    ["cancel_http_readonly_queries_on_client_close", "1", 1],
    ["output_format_arrow_compression_method", "none", 0],
  ];

  // 1. Early break on frame.stream() cancels the underlying ReadableStream reader and aborts the fetch signal!
  let readerCancelled = false;
  let fetchAborted = false;
  const streamingFetch: typeof globalThis.fetch = async (input, init) => {
    const sql = typeof init?.body === "string" ? init.body : "";
    if (sql.includes("system.settings")) {
      return new Response(Buffer.from(encodeProbePayload(probeSettings)), { status: 200 });
    }
    if (
      sql.includes("currentDatabase()") ||
      sql.includes("FROM system.tables") ||
      sql.includes("FROM system.columns") ||
      sql.includes("FROM system.functions") ||
      sql.includes("FROM system.aggregate_function_combinators")
    ) {
      return createMockClickHouseFetch(probeSettings).mockFetch(input, init);
    }
    init?.signal?.addEventListener("abort", () => { fetchAborted = true; }, { once: true });
    // Yield a valid batch chunk, then hang waiting to yield more until cancelled.
    let pulled = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(ctrl) {
        if (pulled === 0) {
          pulled++;
          // Strip trailing 8-byte EOS so decoder yields the batch while stream stays open.
          ctrl.enqueue(arrow1.subarray(0, arrow1.length - 8));
        }
      },
      cancel() {
        readerCancelled = true;
      },
    });
    return new Response(body, {
      status: 200,
      headers: { "x-clickhouse-summary": '{"result_rows":"100"}' },
    });
  };

  const conn = await connect({
    url: "http://127.0.0.1:8123",
    transport: createDirectTransport({ url: "http://127.0.0.1:8123", fetch: streamingFetch }),
  });
  let receivedBatches = 0;
  for await (const batch of conn.attach(tbl.select("n")).stream()) {
    receivedBatches++;
    assert.equal(batch.numRows, 3);
    break; // Early break!
  }
  assert.equal(receivedBatches, 1);
  assert.equal(readerCancelled, true, "early break must call reader.cancel() so HTTP stream does not leak");
  assert.equal(fetchAborted, true, "early break must abort request AbortController");
  await conn.disconnect();

  // 2. executeStream() calls verifyRowCount when stream finishes naturally -> E-STREAM-TRUNCATED on summary mismatch!
  const mismatchFetch: typeof globalThis.fetch = async (input, init) => {
    const sql = typeof init?.body === "string" ? init.body : "";
    if (sql.includes("system.settings") || sql.includes("currentDatabase()") || sql.includes("FROM system.tables") || sql.includes("FROM system.columns") || sql.includes("FROM system.functions") || sql.includes("FROM system.aggregate_function_combinators")) {
      return createMockClickHouseFetch(probeSettings).mockFetch(input, init);
    }
    return new Response(Buffer.from(arrowFull), {
      status: 200,
      headers: { "x-clickhouse-summary": '{"result_rows":"99"}' },
    });
  };
  const mismatchConn = await connect({
    url: "http://127.0.0.1:8123",
    transport: createDirectTransport({ url: "http://127.0.0.1:8123", fetch: mismatchFetch }),
  });
  await assert.rejects(
    async () => {
      for await (const _ of mismatchConn.attach(tbl.select("n")).stream()) {
        // drain to completion
      }
    },
    (e: unknown) => e instanceof ChdfError && e.code === "E-STREAM-TRUNCATED" && /Row count mismatch/i.test(e.message),
  );
  await mismatchConn.disconnect();

  // 3. executeStream({ onProgress }) forwards server progress packets (framed) AND X-ClickHouse-Progress (unframed).
  const b64Arrow = Buffer.from(arrowFull).toString("base64");
  const framedBody =
    `{"packet":"data","data":"${b64Arrow}"}\n` +
    `{"packet":"progress","progress":{"read_rows":"5","result_rows":"5","elapsed_ns":"2000000"}}\n`;
  const framedFetch: typeof globalThis.fetch = async (input, init) => {
    const sql = typeof init?.body === "string" ? init.body : "";
    if (sql.includes("system.settings") || sql.includes("currentDatabase()") || sql.includes("FROM system.tables") || sql.includes("FROM system.columns") || sql.includes("FROM system.functions") || sql.includes("FROM system.aggregate_function_combinators")) {
      return createMockClickHouseFetch(probeSettings).mockFetch(input, init);
    }
    return new Response(framedBody, { status: 200 });
  };
  const framedConn = await connect({
    url: "http://127.0.0.1:8123",
    transport: createDirectTransport({ url: "http://127.0.0.1:8123", fetch: framedFetch }),
  });
  const framedProg: QueryProgress[] = [];
  let framedRows = 0;
  for await (const b of framedConn.attach(tbl.select("n")).stream({ onProgress: (p) => framedProg.push(p) })) {
    framedRows += b.numRows;
  }
  assert.equal(framedRows, 5);
  assert.ok(framedProg.some((p) => p.source === "server" && p.rowsReceived === 5 && p.rowsRead === 5n));
  await framedConn.disconnect();

  // Unframed X-ClickHouse-Progress header forwarding when framedResponses is false.
  const noFrameSettings: readonly (readonly [string, string, 0 | 1])[] = [
    ["framing_output_format", "none", 1],
    ["output_format_arrow_compression_method", "none", 1],
  ];
  const hdrProgFetch: typeof globalThis.fetch = async (input, init) => {
    const sql = typeof init?.body === "string" ? init.body : "";
    if (sql.includes("system.settings") || sql.includes("currentDatabase()") || sql.includes("FROM system.tables") || sql.includes("FROM system.columns") || sql.includes("FROM system.functions") || sql.includes("FROM system.aggregate_function_combinators")) {
      return createMockClickHouseFetch(noFrameSettings).mockFetch(input, init);
    }
    return new Response(Buffer.from(arrowFull), {
      status: 200,
      headers: {
        "x-clickhouse-progress": '{"read_rows":"50","result_rows":"5","elapsed_ns":"3000000"}',
        "x-clickhouse-summary": '{"result_rows":"5"}',
      },
    });
  };
  const hdrProgConn = await connect({
    url: "http://127.0.0.1:8123",
    transport: createDirectTransport({ url: "http://127.0.0.1:8123", fetch: hdrProgFetch }),
  });
  const hdrProg: QueryProgress[] = [];
  for await (const _ of hdrProgConn.attach(tbl.select("n")).stream({ onProgress: (p) => hdrProg.push(p) })) {
    // drain
  }
  assert.ok(hdrProg.some((p) => p.source === "server" && p.rowsRead === 50n));
  await hdrProgConn.disconnect();
});

test("L8 [fixture]: parameterized KILL QUERY fallback fires on abort when cancel === 'kill-query' and NOT when cancel === 'on-disconnect' (§9.6, decision 0134)", async () => {
  const tbl = tableRef("default", "nums", { n: t.UInt32 });
  const compiled = tbl.select("n").sql();

  const runCancelCase = async (cancelSetting: readonly [string, string, 0 | 1]) => {
    const killRequests: { sql: string; params: URLSearchParams }[] = [];
    const execParams: URLSearchParams[] = [];
    const mockFetch: typeof globalThis.fetch = async (input, init) => {
      const parsed = new URL(String(input));
      const sql = typeof init?.body === "string" ? init.body : "";
      if (sql.includes("system.settings")) {
        return new Response(Buffer.from(encodeProbePayload([cancelSetting])), { status: 200 });
      }
      if (sql.startsWith("KILL QUERY")) {
        killRequests.push({ sql, params: parsed.searchParams });
        return new Response("", { status: 200 });
      }
      execParams.push(parsed.searchParams);
      return await new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason ?? new DOMException("Aborted", "AbortError")), { once: true });
      });
    };
    const tr = createDirectTransport({ url: "http://127.0.0.1:8123", fetch: mockFetch, retry: false });
    const probed = await tr.probe();
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 15);
    await assert.rejects(
      () => tr.execute({ queryId: "qid-abort-1", query: compiled, small: true, signal: ac.signal }),
      (e: unknown) => e instanceof ChdfError && e.code === "E-ABORTED",
    );
    // Allow best-effort microtask/fetch to dispatch.
    await new Promise((r) => setTimeout(r, 20));
    return { cancel: probed.capabilities.cancel, killRequests, execParams };
  };

  // 1. cancel_http_readonly_queries_on_client_close=0 (readonly=1) -> cancel: "kill-query" -> sends parameterized KILL QUERY!
  const killed = await runCancelCase(["cancel_http_readonly_queries_on_client_close", "0", 1]);
  assert.equal(killed.cancel, "kill-query");
  assert.equal(killed.killRequests.length, 1);
  assert.equal(killed.killRequests[0]!.sql, "KILL QUERY WHERE query_id = {qid:String} ASYNC");
  assert.equal(killed.killRequests[0]!.params.get("param_qid"), "qid-abort-1");

  // 2. cancel_http_readonly_queries_on_client_close=1 (readonly=1) -> cancel: "on-disconnect" -> NO KILL QUERY!
  const disconnect = await runCancelCase(["cancel_http_readonly_queries_on_client_close", "1", 1]);
  assert.equal(disconnect.cancel, "on-disconnect");
  assert.equal(disconnect.killRequests.length, 0);

  // 3. cancel_http_readonly_queries_on_client_close=0 (changeable: readonly=0) -> cancel: "on-disconnect", emits setting=1, NO KILL QUERY!
  const changeable = await runCancelCase(["cancel_http_readonly_queries_on_client_close", "0", 0]);
  assert.equal(changeable.cancel, "on-disconnect");
  assert.equal(changeable.execParams[0]!.get("cancel_http_readonly_queries_on_client_close"), "1");
  assert.equal(changeable.killRequests.length, 0);
});

test("L8, L9 [fixture]: custom logComment, HTTP headers (with CRLF/auth guards), and probed changeable ClickHouse settings (§9.2, decision 0134)", async () => {
  const tbl = tableRef("default", "nums", { n: t.UInt32 });
  const rwSettings: readonly (readonly [string, string, 0 | 1])[] = [
    ["log_comment", "", 0],
    ["max_threads", "8", 0],
    ["max_memory_usage", "1000000000", 0],
    ["custom_tuning_knob", "0", 0],
    ["locked_setting", "1", 1],
    ["wait_end_of_query", "0", 0],
    ["enable_http_compression", "0", 0],
  ];

  const seenHeaders: Record<string, string>[] = [];
  const seenParams: URLSearchParams[] = [];
  const seenSql: string[] = [];
  const baseMock = createMockClickHouseFetch(rwSettings);
  const captureFetch: typeof globalThis.fetch = async (input, init) => {
    const parsed = new URL(String(input));
    seenParams.push(parsed.searchParams);
    seenSql.push(typeof init?.body === "string" ? init.body : "");
    seenHeaders.push({ ...(init?.headers as Record<string, string>) });
    return baseMock.mockFetch(input, init);
  };

  // 1. Connect with custom logComment, headers, and settings (including a custom setting name & a locked setting).
  const conn = await connect({
    url: "http://127.0.0.1:8123",
    auth: { headers: { user: "alice", key: "secret" } },
    logComment: "tenant=acme",
    headers: { "X-Tenant-Id": "acme", traceparent: "00-abc-def-01" },
    settings: { max_threads: 4, custom_tuning_knob: true, locked_setting: 99 },
    transport: createDirectTransport({
      url: "http://127.0.0.1:8123",
      auth: { headers: { user: "alice", key: "secret" } },
      logComment: "tenant=acme",
      headers: { "X-Tenant-Id": "acme", traceparent: "00-abc-def-01" },
      settings: { max_threads: 4, custom_tuning_knob: true, locked_setting: 99 },
      fetch: captureFetch,
    }),
  });

  // Probe SQL included custom_tuning_knob and probe received custom headers!
  assert.match(seenSql[0]!, /'custom_tuning_knob'/);
  assert.equal(seenHeaders[0]!["x-tenant-id"], "acme");
  assert.equal(seenHeaders[0]!["x-clickhouse-user"], "alice");

  const query = conn.attach(tbl.select("n")).cached("60s");
  await query.collect();
  const q1Idx = seenParams.length - 1;
  assert.match(seenParams[q1Idx]!.get("log_comment") ?? "", /^chdf:[0-9a-f]+ tenant=acme$/);
  assert.equal(seenParams[q1Idx]!.get("max_threads"), "4");
  assert.equal(seenParams[q1Idx]!.get("custom_tuning_knob"), "1");
  assert.equal(seenParams[q1Idx]!.has("locked_setting"), false, "unchangeable settings must be skipped cleanly (L9)");
  assert.equal(seenHeaders[q1Idx]!["traceparent"], "00-abc-def-01");

  // Per-query overrides merge headers, override logComment & settings, and partition cache keys!
  const res2 = await query.collect({
    logComment: "trace=req-42",
    headers: { "X-Request-Id": "req-42" },
    settings: { max_threads: 2 },
  });
  assert.equal(res2.meta.cache, "none", "different gated settings must partition CacheKey.settings");
  const q2Idx = seenParams.length - 1;
  assert.match(seenParams[q2Idx]!.get("log_comment") ?? "", /^chdf:[0-9a-f]+ trace=req-42$/);
  assert.equal(seenParams[q2Idx]!.get("max_threads"), "2");
  assert.equal(seenParams[q2Idx]!.get("custom_tuning_knob"), "1");
  assert.equal(seenHeaders[q2Idx]!["x-tenant-id"], "acme");
  assert.equal(seenHeaders[q2Idx]!["x-request-id"], "req-42");

  // 2. Reject CRLF injection, auth/content-type header overrides, and reserved/invalid settings synchronously (E-TYPE).
  assert.throws(
    () => connect({ url: "http://127.0.0.1:8123", headers: { "X-Evil": "ok\r\nAuthorization: Basic pwn" } }),
    (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE",
  );
  assert.throws(
    () => connect({ url: "http://127.0.0.1:8123", headers: { Authorization: "Bearer spoof" } }),
    (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE",
  );
  assert.throws(
    () => connect({ url: "http://127.0.0.1:8123", headers: { "Content-Type": "application/json" } }),
    (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE",
  );
  assert.throws(
    () => connect({ url: "http://127.0.0.1:8123", logComment: "bad\nline" }),
    (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE",
  );
  assert.throws(
    () => connect({ url: "http://127.0.0.1:8123", settings: { readonly: 0 } }),
    (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE",
  );
  assert.throws(
    () => connect({ url: "http://127.0.0.1:8123", settings: { "bad-name": 1 } }),
    (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE",
  );

  await conn.disconnect();
});

// ---- Hardening Package H1 (#436, decision 0141) tests ----------------------

test("L8, L9 [fixture]: H1 P0-2/P1/P2 header cache/dedup partitioning, unbuffered multi-block row-count, progressTask error capture, readonly probe & compiler precedence, KILL headers, and wire guards (decision 0141)", async () => {
  const tbl = tableRef("default", "nums", { n: t.UInt32 });
  const arrow5 = makeArrowBytes([1, 2, 3, 4, 5]);

  // 1. P1: PROBE_SQL includes 'readonly'; unprobed per-query settings allowed when readonly=0, skipped when readonly=1;
  //    compiler-required settings always win over user settings!
  assert.match(PROBE_SQL, /'readonly'/);
  const rwProbe: readonly (readonly [string, string, 0 | 1])[] = [
    ["readonly", "0", 1],
    ["locked_knob", "1", 1],
    ["wait_end_of_query", "0", 0],
    ["output_format_arrow_compression_method", "none", 0],
    ["join_use_nulls", "0", 0],
  ];
  const capturedParams: URLSearchParams[] = [];
  const capturedHeaders: Record<string, string>[] = [];
  const rwMock = createMockClickHouseFetch(rwProbe);
  const rwFetch: typeof globalThis.fetch = async (input, init) => {
    const u = new URL(String(input));
    capturedParams.push(u.searchParams);
    capturedHeaders.push({ ...(init?.headers as Record<string, string>) });
    return rwMock.mockFetch(input, init);
  };
  const rwConn = await connect({
    url: "http://127.0.0.1:8123",
    transport: createDirectTransport({ url: "http://127.0.0.1:8123", fetch: rwFetch }),
  });
  await rwConn.attach(tbl.select("n")).collect({
    settings: { unprobed_custom_knob: 42, locked_knob: 99 },
  });
  const lastP = capturedParams[capturedParams.length - 1]!;
  assert.equal(lastP.get("unprobed_custom_knob"), "42", "unprobed per-query setting must pass when readonly=0");
  assert.equal(lastP.has("locked_knob"), false, "explicitly locked setting must stay skipped even when readonly=0");

  // P0-2: Per-request headers partition memory cache AND concurrent in-flight dedup!
  const cachedQ = rwConn.attach(tbl.select("n")).cached("60s");
  const beforeHdrCalls = capturedHeaders.length;
  const r1 = await cachedQ.collect({ headers: { "X-Tenant": "t1" } });
  const r2 = await cachedQ.collect({ headers: { "X-Tenant": "t2" } });
  const r3 = await cachedQ.collect({ headers: { "x-tenant": "t1" } });
  assert.equal(r1.meta.cache, "none");
  assert.equal(r2.meta.cache, "none", "different per-request headers must not hit another tenant's cache");
  assert.equal(r3.meta.cache, "memory");
  assert.equal(capturedHeaders.length - beforeHdrCalls, 2);

  // Concurrent in-flight dedup must NOT coalesce different per-request headers!
  let concurrentExecs = 0;
  const slowDedupConn = await connect({
    url: "http://127.0.0.1:8123",
    transport: createDirectTransport({
      url: "http://127.0.0.1:8123",
      fetch: async (input, init) => {
        const sql = typeof init?.body === "string" ? init.body : "";
        if (sql.includes("system.settings") || sql.includes("currentDatabase()") || sql.includes("FROM system.tables") || sql.includes("FROM system.columns") || sql.includes("FROM system.functions") || sql.includes("FROM system.aggregate_function_combinators")) {
          return rwMock.mockFetch(input, init);
        }
        concurrentExecs++;
        await new Promise((r) => setTimeout(r, 20));
        return new Response(Buffer.from(arrow5), { status: 200 });
      },
    }),
  });
  const dq = slowDedupConn.attach(tbl.select("n")).cached("60s");
  const [da, db] = await Promise.all([
    dq.collect({ headers: { "X-Tenant": "A" } }),
    dq.collect({ headers: { "X-Tenant": "B" } }),
  ]);
  assert.equal(concurrentExecs, 2, "concurrent requests with different headers must not deduplicate together");
  assert.equal(da.meta.cache, "none");
  assert.equal(db.meta.cache, "none");
  await slowDedupConn.disconnect();
  await rwConn.disconnect();

  // readonly=1 skips unprobed per-query settings cleanly!
  const roProbe: readonly (readonly [string, string, 0 | 1])[] = [
    ["readonly", "1", 1],
    ["wait_end_of_query", "0", 1],
    ["output_format_arrow_compression_method", "none", 1],
  ];
  const roParams: URLSearchParams[] = [];
  const roMock = createMockClickHouseFetch(roProbe);
  const roConn = await connect({
    url: "http://127.0.0.1:8123",
    transport: createDirectTransport({
      url: "http://127.0.0.1:8123",
      fetch: async (input, init) => {
        roParams.push(new URL(String(input)).searchParams);
        return roMock.mockFetch(input, init);
      },
    }),
  });
  await roConn.attach(tbl.select("n")).collect({ settings: { unprobed_custom_knob: 42 } });
  assert.equal(roParams[roParams.length - 1]!.has("unprobed_custom_knob"), false, "readonly=1 must skip unprobed per-query settings");
  await roConn.disconnect();

  // Compiler-required settings and budget/overflow guards always beat user settings!
  const precProbe: readonly (readonly [string, string, 0 | 1])[] = [
    ...rwProbe,
    ["max_threads", "8", 0],
    ["max_rows_to_read", "0", 0],
    ["read_overflow_mode", "break", 0],
  ];
  const precMock = createMockClickHouseFetch(precProbe);
  const precParams: URLSearchParams[] = [];
  const precTr = createDirectTransport({
    url: "http://127.0.0.1:8123",
    settings: { max_threads: 16, read_overflow_mode: "break", max_rows_to_read: 999999 },
    fetch: async (input, init) => {
      precParams.push(new URL(String(input)).searchParams);
      return precMock.mockFetch(input, init);
    },
  });
  const precConn = await connect({
    url: "http://127.0.0.1:8123",
    settings: { max_threads: 16, read_overflow_mode: "break", max_rows_to_read: 999999 },
    transport: precTr,
  });
  await precConn.attach(tbl.select("n")).collect({
    budget: { maxScanRows: 100 },
    settings: { max_rows_to_read: 999999, read_overflow_mode: "break" },
  });
  assert.equal(precParams[precParams.length - 1]!.get("max_rows_to_read"), "100", "budget guard must beat user settings");
  assert.equal(precParams[precParams.length - 1]!.get("read_overflow_mode"), "throw", "overflow throw guard must beat user settings");
  // Direct compiled.settings also wins over connect({ settings }) on the transport!
  const compiledWithSetting = { ...tbl.select("n").sql(), settings: [["max_threads", "1"]] as const };
  await precTr.execute({ queryId: "qid-comp-prec", query: compiledWithSetting, small: true });
  assert.equal(precParams[precParams.length - 1]!.get("max_threads"), "1", "compiled.settings must win over user settings");
  await precConn.disconnect();

  // 2. P1: Unbuffered multi-block stream (5 rows received, initial summary result_rows=2) succeeds cleanly (no false-positive E-STREAM-TRUNCATED)!
  const verifiedUnbuf = verifyResponsePayload({
    status: 200,
    exceptionCodeHeader: null,
    exceptionTagHeader: null,
    summaryHeader: '{"result_rows":"2"}',
    body: arrow5,
    codec: "arrow_uncompressed",
    framed: false,
    buffered: false,
    queryId: "q-unbuf",
  });
  assert.equal(verifiedUnbuf.expectedRows, 2);
  assert.equal(verifiedUnbuf.expectedRowsExact, false);

  const multiConn = await connect({
    url: "http://127.0.0.1:8123",
    transport: createDirectTransport({
      url: "http://127.0.0.1:8123",
      fetch: async (input, init) => {
        const sql = typeof init?.body === "string" ? init.body : "";
        if (sql.includes("system.settings") || sql.includes("currentDatabase()") || sql.includes("FROM system.tables") || sql.includes("FROM system.columns") || sql.includes("FROM system.functions") || sql.includes("FROM system.aggregate_function_combinators")) {
          return rwMock.mockFetch(input, init);
        }
        return new Response(Buffer.from(arrow5), {
          status: 200,
          headers: { "x-clickhouse-summary": '{"result_rows":"2"}' },
        });
      },
    }),
  });
  let streamedTotal = 0;
  for await (const b of multiConn.attach(tbl.select("n")).stream()) streamedTotal += b.numRows;
  assert.equal(streamedTotal, 5, "unbuffered multi-block stream with more rows than initial result_rows must not false-positive");
  await multiConn.disconnect();

  // 3. P1: Throwing onProgress inside progressTask NEVER produces unhandledRejection (collect, stream completion, and stream early-break)!
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  try {
    const b64Arrow = Buffer.from(arrow5).toString("base64");
    const framedProgProbe: readonly (readonly [string, string, 0 | 1])[] = [
      ["framing_output_format", "none", 0],
      ["output_format_arrow_compression_method", "none", 0],
    ];
    const progConn = await connect({
      url: "http://127.0.0.1:8123",
      transport: createDirectTransport({
        url: "http://127.0.0.1:8123",
        fetch: async (input, init) => {
          const sql = typeof init?.body === "string" ? init.body : "";
          if (sql.includes("system.settings") || sql.includes("currentDatabase()") || sql.includes("FROM system.tables") || sql.includes("FROM system.columns") || sql.includes("FROM system.functions") || sql.includes("FROM system.aggregate_function_combinators")) {
            return createMockClickHouseFetch(framedProgProbe).mockFetch(input, init);
          }
          const stream = new ReadableStream<Uint8Array>({
            async start(ctrl) {
              ctrl.enqueue(enc.encode(`{"packet":"progress","progress":{"read_rows":"1","result_rows":"0","elapsed_ns":"1000"}}\n`));
              await new Promise((r) => setTimeout(r, 15));
              ctrl.enqueue(enc.encode(`{"packet":"data","data":"${b64Arrow}"}\n`));
              ctrl.enqueue(enc.encode(`{"packet":"progress","progress":{"read_rows":"5","result_rows":"5","elapsed_ns":"2000"}}\n`));
              ctrl.close();
            },
          });
          return new Response(stream, { status: 200 });
        },
      }),
    });

    // collect() rethrows callback error cleanly without unhandledRejection.
    await assert.rejects(
      () => progConn.attach(tbl.select("n")).collect({
        onProgress: () => { throw new Error("boom-collect"); },
      }),
      /boom-collect/,
    );
    // stream() normal completion rethrows callback error cleanly.
    await assert.rejects(async () => {
      for await (const _ of progConn.attach(tbl.select("n")).stream({
        onProgress: () => { throw new Error("boom-stream"); },
      })) { /* drain */ }
    }, /boom-stream/);
    // stream() early break swallows progress error without unhandledRejection.
    for await (const _ of progConn.attach(tbl.select("n")).stream({
      onProgress: () => { throw new Error("boom-break"); },
    })) {
      break;
    }
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(unhandled.length, 0, `unexpected unhandledRejection: ${String(unhandled[0])}`);
    await progConn.disconnect();
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }

  // 4. P2: validateUserSettings null-proto + FORBIDDEN_KEYS; KILL QUERY forwards safe per-request headers & caps query_id <= 128;
  //    readChunkWithIdleTimeout aborts immediately; findExceptionBlock tail slice & strict tagless lengthOk!
  const cleanSettings = validateUserSettings({ max_threads: 4 });
  assert.equal(Object.getPrototypeOf(cleanSettings), null);
  assert.throws(() => validateUserSettings(JSON.parse('{"__proto__":"1"}')), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
  assert.throws(() => validateUserSettings({ constructor: "1" }), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
  assert.throws(() => validateUserSettings({ prototype: "1" }), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");

  // KILL QUERY forwards safe per-request headers and ignores >128 char query IDs.
  const killHdrs: Record<string, string>[] = [];
  const killTr = createDirectTransport({
    url: "http://127.0.0.1:8123",
    retry: false,
    fetch: async (_input, init) => {
      const sql = typeof init?.body === "string" ? init.body : "";
      if (sql.includes("system.settings")) {
        return new Response(Buffer.from(encodeProbePayload([["cancel_http_readonly_queries_on_client_close", "0", 1]])), { status: 200 });
      }
      if (sql.startsWith("KILL QUERY")) {
        killHdrs.push({ ...(init?.headers as Record<string, string>) });
        return new Response("", { status: 200 });
      }
      return await new Promise<Response>((_res, rej) => {
        init?.signal?.addEventListener("abort", () => rej(init.signal?.reason ?? new DOMException("Aborted", "AbortError")), { once: true });
      });
    },
  });
  await killTr.probe();
  const ac1 = new AbortController();
  setTimeout(() => ac1.abort(), 10);
  await assert.rejects(() => killTr.execute({ queryId: "qid-hdr", query: tbl.select("n").sql(), small: true, signal: ac1.signal, headers: { "X-Routing": "shard-7" } }));
  const ac2 = new AbortController();
  setTimeout(() => ac2.abort(), 10);
  await assert.rejects(() => killTr.execute({ queryId: "x".repeat(200), query: tbl.select("n").sql(), small: true, signal: ac2.signal }));
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(killHdrs.length, 1, "query IDs > 128 chars must not fire KILL QUERY");
  assert.equal(killHdrs[0]!["x-routing"], "shard-7", "KILL QUERY must forward safe per-request headers");

  // readChunkWithIdleTimeout rejects immediately on AbortController abort even when reader.read() hangs.
  const hangReader = new ReadableStream<Uint8Array>({ start() {} }).getReader();
  const readAc = new AbortController();
  const t0 = Date.now();
  setTimeout(() => readAc.abort(new Error("fast-abort")), 15);
  await assert.rejects(
    () => readChunkWithIdleTimeout(hangReader, 10_000, readAc),
    (e: unknown) => e instanceof ChdfError && e.code === "E-ABORTED",
  );
  assert.ok(Date.now() - t0 < 2000, "readChunkWithIdleTimeout must reject promptly on abort");
  try { await hangReader.cancel(); } catch { /* ignore */ }

  // findExceptionBlock: tagless fallback rejects wrong lengthOk (prevents data false positives), accepts exact lengthOk on >128 KiB tail.
  const fakeTagless = enc.encode(`\r\n__exception__\r\nabcdefgh12345678\r\nCode: 1. fake\n999 abcdefgh12345678\r\n__exception__\r\n`);
  assert.equal(findExceptionBlock(fakeTagless, null), null, "tagless fallback must require exact lengthOk");
  const realMsg = "Code: 241. DB::Exception: OOM\n";
  const realBlock = enc.encode(`\r\n__exception__\r\nabcdefgh12345678\r\n${realMsg}${realMsg.length} abcdefgh12345678\r\n__exception__\r\n`);
  const huge = new Uint8Array(200_000 + realBlock.length);
  huge.set(realBlock, 200_000);
  assert.equal(findExceptionBlock(huge, null)?.lengthOk, true, "findExceptionBlock must detect exception in 128 KiB tail of large buffer");
});

test("L8 [property]: #452 generated query_id values carry >=96 bits of crypto.getRandomValues entropy and never collide across simulated processes or same-ms calls", async () => {
  const realDateNow = Date.now;
  const realRandom = Math.random;
  const cryptoObj = globalThis.crypto;
  const uuidDesc = Object.getOwnPropertyDescriptor(cryptoObj, "randomUUID");
  const getRandomValuesDesc = Object.getOwnPropertyDescriptor(cryptoObj, "getRandomValues");

  try {
    // Freeze clock and disable Math.random + crypto.randomUUID (non-secure browser context).
    Date.now = () => 1_700_000_000_000;
    Math.random = () => { throw new Error("query_id must not use Math.random"); };
    Object.defineProperty(cryptoObj, "randomUUID", { value: undefined, configurable: true });

    // 1. Direct randomQueryId entropy & uniqueness across 2,000 same-millisecond calls.
    const seenDirect = new Set<string>();
    for (let i = 0; i < 2000; i++) {
      const qid = randomQueryId("chdf");
      assert.match(qid, /^chdf-[0-9a-f]{32}$/, "query_id must carry 128 (>= 96) bits of hex randomness");
      assert.ok(qid.length <= 128, "query_id fits KILL QUERY limit");
      assert.equal(seenDirect.has(qid), false, `duplicate query_id generated: ${qid}`);
      seenDirect.add(qid);
    }

    // 2. Simulated separate processes (fresh createDirectTransport + connect instances in the exact same millisecond)
    //    produce distinct query_ids for probe(), collect(), head(), scalar(), stream(), and toArrow().
    const tbl = tableRef("default", "nums", { n: t.UInt32 });
    const rwProbe: readonly (readonly [string, string, 0 | 1])[] = [
      ["readonly", "0", 1],
      ["wait_end_of_query", "0", 0],
      ["output_format_arrow_compression_method", "none", 0],
      ["cancel_http_readonly_queries_on_client_close", "0", 1],
    ];
    const allWireQueryIds: string[] = [];
    const probeQueryIds: string[] = [];
    const execQueryIds: string[] = [];

    for (let proc = 0; proc < 3; proc++) {
      const mock = createMockClickHouseFetch(rwProbe);
      const tr = createDirectTransport({
        url: "http://127.0.0.1:8123",
        fetch: async (input, init) => {
          const parsed = new URL(String(input));
          const qid = parsed.searchParams.get("query_id") ?? "";
          const sqlText = typeof init?.body === "string" ? init.body : "";
          allWireQueryIds.push(qid);
          if (sqlText.includes("system.settings")) probeQueryIds.push(qid);
          else if (!sqlText.includes("currentDatabase()") && !sqlText.includes("FROM system.") && !sqlText.startsWith("KILL QUERY")) {
            execQueryIds.push(qid);
          }
          return mock.mockFetch(input, init);
        },
      });
      const conn = await connect({ url: "http://127.0.0.1:8123", transport: tr });
      const f = conn.attach(tbl.select("n"));
      await f.collect();
      await f.head(1);
      await f.scalar("n");
      for await (const _ of f.stream()) { /* drain */ }
      await f.toArrow();
      await conn.disconnect();
    }

    assert.equal(probeQueryIds.length, 3);
    for (const pid of probeQueryIds) assert.match(pid, /^chdf-probe-[0-9a-f]{32}$/);
    assert.equal(new Set(probeQueryIds).size, probeQueryIds.length, "probe() query_ids must not collide across processes");

    assert.equal(execQueryIds.length, 15);
    for (const qid of execQueryIds) assert.match(qid, /^chdf-[0-9a-f]{32}$/);
    assert.equal(new Set(allWireQueryIds).size, allWireQueryIds.length, "every wire query_id across processes must be unique");

    // 3. Retry suffix (-r1) preserves the >=96-bit random base without colliding, and abort KILL QUERY targets only that unique id.
    const killMock = createMockClickHouseFetch(rwProbe);
    const retryKilled: string[] = [];
    const retrySeen: string[] = [];
    let attempt = 0;
    const retryKillTr = createDirectTransport({
      url: "http://127.0.0.1:8123",
      retry: { maxAttempts: 2, baseDelayMs: 0, maxDelayMs: 0 },
      fetch: async (input, init) => {
        const parsed = new URL(String(input));
        const sqlText = typeof init?.body === "string" ? init.body : "";
        if (sqlText.includes("system.") || sqlText.includes("currentDatabase()") || sqlText.includes("version()")) {
          return killMock.mockFetch(input, init);
        }
        if (sqlText.startsWith("KILL QUERY")) {
          retryKilled.push(parsed.searchParams.get("param_qid") ?? "");
          return new Response("", { status: 200 });
        }
        retrySeen.push(parsed.searchParams.get("query_id") ?? "");
        attempt++;
        if (attempt === 1) throw new TypeError("transient reset");
        return await new Promise<Response>((_res, rej) => {
          init?.signal?.addEventListener("abort", () => rej(init.signal?.reason ?? new DOMException("Aborted", "AbortError")), { once: true });
        });
      },
    });
    const { versionOf } = await import("../src/catalog.ts");
    const killConn = await connect({
      url: "http://127.0.0.1:8123",
      snapshot: { snapshotVersion: "0.5", serverVersion: "26.11.0.0", pulledAt: "2026-12-12T00:00:00Z", catalogVersion: versionOf([]), tables: [], dictionaries: [] },
      transport: retryKillTr,
    });
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 15);
    await assert.rejects(
      () => killConn.attach(tbl.select("n")).collect({ signal: ac.signal }),
      (e: unknown) => e instanceof ChdfError && e.code === "E-ABORTED",
    );
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(retrySeen.length, 2);
    assert.match(retrySeen[0]!, /^chdf-[0-9a-f]{32}$/);
    assert.equal(retrySeen[1], `${retrySeen[0]}-r1`);
    assert.deepEqual(retryKilled, [retrySeen[1]!]);
    await killConn.disconnect();

    // 4. Missing crypto.getRandomValues fails cleanly with E-CAPABILITY.
    Object.defineProperty(cryptoObj, "getRandomValues", { value: undefined, configurable: true });
    assert.throws(
      () => randomQueryId("chdf"),
      (e: unknown) => e instanceof ChdfError && e.code === "E-CAPABILITY",
    );
  } finally {
    Date.now = realDateNow;
    Math.random = realRandom;
    if (uuidDesc) Object.defineProperty(cryptoObj, "randomUUID", uuidDesc);
    else delete (cryptoObj as unknown as Record<string, unknown>)["randomUUID"];
    if (getRandomValuesDesc) Object.defineProperty(cryptoObj, "getRandomValues", getRandomValuesDesc);
    else delete (cryptoObj as unknown as Record<string, unknown>)["getRandomValues"];
  }
});

test("§11.1, L11 [fixture]: client-side maxResultBytes aborts mock and HTTP streams immediately without consuming remaining chunks, enforces budgets under readonly profiles, and reports client-enforced in doctor()", async () => {
  const emptySnap: CatalogSnapshot = {
    snapshotVersion: "0.5",
    serverVersion: "26.11.7.10",
    pulledAt: "2026-12-13T00:00:00Z",
    catalogVersion: versionOf([]),
    tables: [],
    dictionaries: [],
  };
  const tbl = tableRef("default", "nums", { n: t.UInt32 });
  const arrowPayload = makeArrowBytes([1, 2, 3, 4, 5, 6, 7, 8]);
  const rbPayload = new Uint8Array([
    1,
    ...encodeRbString("n"),
    ...encodeRbString("UInt32"),
    ...Array.from({ length: 32 }, (_, i) => (i % 4 === 0 ? (i >> 2) + 1 : 0)),
  ]);

  // 1. Mock streaming transport emitting 20 chunks: exceeds maxResultBytes on chunk 2 -> aborts immediately without consuming chunks 3..20.
  for (const codec of ["arrow_uncompressed", "row_binary"] as const) {
    let chunksPulled = 0;
    let generatorClosed = false;
    const mockTr: Transport = {
      kind: "mock",
      probe: async () => ({ capabilities: defaultCapabilities({ codec }) }),
      execute: async () => ({
        codec,
        batches: (async function* () {
          try {
            for (let i = 0; i < 20; i++) {
              chunksPulled++;
              yield new Uint8Array(600).fill(i + 1);
            }
          } finally {
            generatorClosed = true;
          }
        })(),
      }),
    };
    const mockConn = buildConnection(emptySnap, defaultCapabilities({ codec }), mockTr);
    const f = mockConn.attach(tbl.select("n"));

    await assert.rejects(
      () => f.collect({ budget: { maxResultBytes: 1000 } }),
      (e: unknown) => e instanceof ChdfError && e.code === "E-BUDGET" && /maxResultBytes/.test(e.message),
    );
    assert.equal(chunksPulled, 2, `collect(${codec}) must abort after chunk 2 (1200 > 1000), pulled ${chunksPulled}`);
    assert.equal(generatorClosed, true, `collect(${codec}) must close batch async iterator on E-BUDGET`);

    chunksPulled = 0;
    generatorClosed = false;
    await assert.rejects(
      async () => {
        for await (const _batch of f.stream({ budget: { maxResultBytes: 1000 } })) {
          /* drain */
        }
      },
      (e: unknown) => e instanceof ChdfError && e.code === "E-BUDGET" && /maxResultBytes/.test(e.message),
    );
    assert.equal(chunksPulled, 2, `stream(${codec}) must abort after chunk 2, pulled ${chunksPulled}`);
    assert.equal(generatorClosed, true, `stream(${codec}) must close batch async iterator on E-BUDGET`);
  }

  // 2. Direct HTTP transport (ReadableStream) aborts & cancels reader immediately across Tier A (buffered), Tier B (framed), and Tier C (raw ArrowStream).
  const readonlySettings: readonly (readonly [string, string, 0 | 1])[] = [
    ["framing_output_format", "none", 0],
    ["enable_http_compression", "0", 0],
    ["wait_end_of_query", "0", 1],
    ["max_result_rows", "0", 1],
    ["max_result_bytes", "0", 1],
    ["result_overflow_mode", "throw", 1],
    ["cancel_http_readonly_queries_on_client_close", "0", 1],
    ["readonly", "1", 1],
  ];
  const baseMock = createMockClickHouseFetch(readonlySettings);

  for (const mode of ["buffered", "streaming", "framed"] as const) {
    let pulled = 0;
    let cancelled = false;
    let killQueries = 0;
    const seenParams: URLSearchParams[] = [];

    const streamFetch: typeof globalThis.fetch = async (input, init) => {
      const parsed = new URL(String(input));
      const sqlText = typeof init?.body === "string" ? init.body : "";
      if (sqlText.includes("system.settings")) return baseMock.mockFetch(input, init);
      if (sqlText.startsWith("KILL QUERY")) {
        killQueries++;
        return new Response("", { status: 200 });
      }
      seenParams.push(parsed.searchParams);

      // Enforce readonly=1: server rejects any unchangeable setting with Code 164.
      for (const [k] of parsed.searchParams.entries()) {
        if (k === "max_result_rows" || k === "max_result_bytes" || k === "result_overflow_mode") {
          return new Response(`Code: 164. DB::Exception: Cannot modify '${k}' setting in readonly mode.`, {
            status: 500,
            headers: { "x-clickhouse-exception-code": "164" },
          });
        }
      }

      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (pulled >= 50) {
            controller.close();
            return;
          }
          pulled++;
          if (mode === "framed") {
            const rawChunk = new Uint8Array(600).fill(pulled);
            const line = JSON.stringify({ packet: "data", data: Buffer.from(rawChunk).toString("base64") }) + "\n";
            controller.enqueue(enc.encode(line));
          } else {
            controller.enqueue(new Uint8Array(600).fill(pulled));
          }
        },
        cancel() {
          cancelled = true;
        },
      }, { highWaterMark: 0 });
      return new Response(body, { status: 200, headers: { "x-clickhouse-query-id": parsed.searchParams.get("query_id") ?? "q" } });
    };

    const tr = createDirectTransport({ url: "https://readonly.clickhouse.invalid", retry: false, fetch: streamFetch });
    const probed = await tr.probe();
    const conn = buildConnection(emptySnap, probed.capabilities, tr);
    const f = conn.attach(tbl.select("n"));
    const opts =
      mode === "framed"
        ? { budget: { maxResultBytes: 1000 }, onProgress: () => {} }
        : { budget: { maxResultBytes: 1000 } };

    await assert.rejects(
      () => (mode === "streaming" ? (async () => { for await (const _ of f.stream(opts)) {} })() : f.collect(opts)),
      (e: unknown) => e instanceof ChdfError && e.code === "E-BUDGET",
    );
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(cancelled, true, `${mode}: ReadableStream must be cancelled when maxResultBytes is exceeded`);
    assert.equal(pulled, 2, `${mode}: must stop after chunk 2 (1200 > 1000), pulled ${pulled}`);
    assert.equal(seenParams.every((p) => !p.has("max_result_bytes") && !p.has("max_result_rows")), true, `${mode}: must not send readonly settings`);
    assert.ok(killQueries >= 1, `${mode}: aborting on E-BUDGET triggers KILL QUERY under kill-query cancel mode`);
  }

  // 3. Framed JSONEachPacketBase64 counts decoded payload bytes (900-byte payload passes maxResultBytes: 1000 even though base64 wire is ~1250 B).
  const framedFitFetch: typeof globalThis.fetch = async (input, init) => {
    const sqlText = typeof init?.body === "string" ? init.body : "";
    if (sqlText.includes("system.settings")) return baseMock.mockFetch(input, init);
    const part1 = arrowPayload.subarray(0, Math.min(400, arrowPayload.length));
    const part2 = arrowPayload.subarray(part1.length);
    const framedLines = [
      ...(part1.length ? [JSON.stringify({ packet: "data", data: Buffer.from(part1).toString("base64") })] : []),
      ...(part2.length ? [JSON.stringify({ packet: "data", data: Buffer.from(part2).toString("base64") })] : []),
      JSON.stringify({ packet: "progress", progress: { read_rows: "8", read_bytes: "32", result_rows: "8", elapsed_ns: "1000" } }),
    ].join("\n") + "\n";
    return new Response(enc.encode(framedLines), { status: 200 });
  };
  const fitTr = createDirectTransport({ url: "https://readonly.clickhouse.invalid", retry: false, fetch: framedFitFetch });
  const fitProbe = await fitTr.probe();
  const fitConn = buildConnection(emptySnap, fitProbe.capabilities, fitTr);
  const fitTbl = await fitConn.attach(tbl.select("n")).collect({
    budget: { maxResultBytes: arrowPayload.byteLength + 10 },
    onProgress: () => {},
  });
  assert.equal(fitTbl.numRows, 8);

  // 4. Server error responses (HTTP >= 400) are NOT masked as E-BUDGET even under tiny maxResultBytes.
  const errFetch: typeof globalThis.fetch = async (input, init) => {
    const sqlText = typeof init?.body === "string" ? init.body : "";
    if (sqlText.includes("system.settings")) return baseMock.mockFetch(input, init);
    return new Response("Code: 62. DB::Exception: Syntax error in query: " + "x".repeat(200), {
      status: 400,
      headers: { "x-clickhouse-exception-code": "62", "x-clickhouse-query-id": "err-q" },
    });
  };
  const errTr = createDirectTransport({ url: "https://readonly.clickhouse.invalid", retry: false, fetch: errFetch });
  const errConn = buildConnection(emptySnap, (await errTr.probe()).capabilities, errTr);
  await assert.rejects(
    () => errConn.attach(tbl.select("n")).collect({ budget: { maxResultBytes: 16 } }),
    (e: unknown) => e instanceof ChdfError && e.code === "E-SERVER" && e.server?.code === 62,
  );

  // 5. Profile with changeable max_result_rows but unchangeable result_overflow_mode='break' omits max_result_rows (no silent break) and enforces E-BUDGET client-side.
  const breakProbeBytes = encodeProbePayload([
    ["max_result_rows", "0", 0],
    ["max_result_bytes", "0", 0],
    ["result_overflow_mode", "break", 1],
  ]);
  const breakCaps = buildCapabilities(breakProbeBytes, { headersReadable: true, exceptionTag: true, summaryReadable: true });
  const breakSeenParams: URLSearchParams[] = [];
  const breakTr = createDirectTransport({
    url: "https://break.clickhouse.invalid",
    retry: false,
    fetch: async (input) => {
      breakSeenParams.push(new URL(String(input)).searchParams);
      return new Response(Buffer.from(rbPayload), { status: 200 });
    },
  });
  const breakConn = buildConnection(emptySnap, { ...breakCaps, codec: "row_binary" }, breakTr);
  await assert.rejects(
    () => breakConn.attach(tbl.select("n")).collect({ budget: { maxResultRows: 4 } }),
    (e: unknown) => e instanceof ChdfError && e.code === "E-BUDGET" && /maxResultRows/.test(e.message),
  );
  assert.equal(breakSeenParams[0]!.has("max_result_rows"), false, "must omit max_result_rows when result_overflow_mode='break' is unchangeable");

  // 6. doctor() fallback diagnostics report client-enforced when max_result_rows / max_result_bytes are not changeable, and report none when changeable.
  const roDoc = buildDoctorReport(buildCapabilities(encodeProbePayload(readonlySettings), { headersReadable: true, exceptionTag: true, summaryReadable: true }));
  const roFallback = roDoc.fallbacks.find((f) => f.capability === "Result budget");
  assert.ok(roFallback, "readonly profile must report Result budget fallback");
  assert.match(roFallback.using, /client-enforced/);
  assert.match(roFallback.using, /max_result_rows/);
  assert.match(roFallback.using, /max_result_bytes/);
  assert.match(roFallback.fix ?? "", /CHANGEABLE_IN_READONLY/);
  assert.match(roDoc.text, /Result budget: using client-enforced/);

  const breakDoc = buildDoctorReport(breakCaps);
  const breakFallback = breakDoc.fallbacks.find((f) => f.capability === "Result budget");
  assert.ok(breakFallback, "unchangeable result_overflow_mode='break' must report Result budget client-enforced fallback");
  assert.match(breakFallback.using, /client-enforced/);
  assert.match(breakFallback.fix ?? "", /result_overflow_mode = 'throw'/);

  const rwCaps = buildCapabilities(
    encodeProbePayload([
      ["max_result_rows", "0", 0],
      ["max_result_bytes", "0", 0],
      ["result_overflow_mode", "throw", 0],
    ]),
    { headersReadable: true, exceptionTag: true, summaryReadable: true },
  );
  assert.equal(buildDoctorReport(rwCaps).fallbacks.some((f) => f.capability === "Result budget"), false, "changeable profile has no Result budget fallback");
});

// ---- Wave G1 (decision 0146): ConnectOptions.fetch, ConnectOptions.onEvent, ExecOptions.queryId/traceparent, Cloud JWT 401 refresh ----

test("L10 [fixture]: connect({ fetch }) forwards custom fetch, validates fetch/onEvent types, and preserves lazy stream purity", async () => {
  const settings: readonly (readonly [string, string, 0 | 1])[] = [
    ["framing_output_format", "none", 1],
    ["enable_http_compression", "0", 0],
    ["wait_end_of_query", "0", 0],
    ["log_comment", "", 0],
  ];
  const { mockFetch, requests } = createMockClickHouseFetch(settings);
  let customCalls = 0;
  const wrappedFetch: typeof globalThis.fetch = async (input, init) => {
    customCalls++;
    return mockFetch(input, init);
  };

  assert.throws(
    () => connect({ url: "http://127.0.0.1:8123", fetch: "not-a-fn" as never }),
    (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE",
  );
  assert.throws(
    () => connect({ url: "http://127.0.0.1:8123", onEvent: 123 as never }),
    (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE",
  );

  const conn = await connect({ url: "http://127.0.0.1:8123", fetch: wrappedFetch });
  const tbl = tableRef("default", "nums", { n: t.UInt32 });
  const beforeCalls = customCalls;
  const res = await conn.attach(tbl.select("n")).collect();
  assert.equal(res.numRows, 1);
  assert.ok(beforeCalls >= 2, "custom fetch handled probe and introspection");
  assert.equal(customCalls, beforeCalls + 1, "custom fetch handled collect execution");
  assert.equal(requests.length, customCalls);

  // L10: stream() with queryId and traceparent does zero I/O or event dispatch until iterated.
  const validTp = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";
  const events: QueryEvent[] = [];
  const evtConn = await connect({
    url: "http://127.0.0.1:8123",
    fetch: wrappedFetch,
    onEvent: (ev) => events.push(ev),
  });
  const countAtConnect = customCalls;
  const iter = evtConn.attach(tbl.select("n")).stream({ queryId: "lazy-stream-1", traceparent: validTp });
  assert.equal(customCalls, countAtConnect, "creating stream() iterator must not call fetch synchronously (L10)");
  assert.equal(events.length, 0, "creating stream() iterator must not emit onEvent synchronously (L10)");
  for await (const batch of iter) {
    assert.equal(batch.numRows, 1);
  }
  assert.equal(customCalls, countAtConnect + 1);
  assert.deepEqual(events.map((e) => e.type), ["start", "attempt", "headers", "end"]);

  await conn.disconnect();
  await evtConn.disconnect();
});

test("L10 [fixture]: ConnectOptions.onEvent emits start/attempt/retry/headers/end/error events across terminals and isolates observer exceptions (§9.2)", async () => {
  const tbl = tableRef("default", "nums", { n: t.UInt32 });
  const rwSettings: readonly (readonly [string, string, 0 | 1])[] = [
    ["framing_output_format", "none", 1],
    ["enable_http_compression", "0", 0],
    ["wait_end_of_query", "0", 0],
    ["log_comment", "", 0],
    ["output_format_arrow_compression_method", "none", 1],
  ];
  const baseMock = createMockClickHouseFetch(rwSettings);

  let mode: "ok" | "retry503" | "err500" | "network" = "ok";
  let execCalls = 0;
  const mockFetch: typeof globalThis.fetch = async (input, init) => {
    const sql = typeof init?.body === "string" ? init.body : "";
    if (sql.includes("system.settings") || sql.includes("currentDatabase()") || sql.includes("FROM system.tables") || sql.includes("FROM system.columns") || sql.includes("FROM system.functions") || sql.includes("FROM system.aggregate_function_combinators")) {
      return baseMock.mockFetch(input, init);
    }
    execCalls++;
    if (mode === "network") {
      throw new TypeError("socket hang up");
    }
    if (mode === "retry503" && execCalls === 1) {
      return new Response("busy", { status: 503, headers: { "retry-after": "0" } });
    }
    if (mode === "err500") {
      return new Response("Code: 62. DB::Exception: Syntax error", {
        status: 500,
        headers: { "x-clickhouse-exception-code": "62" },
      });
    }
    if (sql.includes("DESCRIBE (")) {
      const schemaRb = new Uint8Array([
        2,
        ...encodeRbString("name"),
        ...encodeRbString("type"),
        ...encodeRbString("String"),
        ...encodeRbString("String"),
        ...encodeRbString("n"),
        ...encodeRbString("UInt32"),
      ]);
      return new Response(Buffer.from(schemaRb), {
        status: 200,
        headers: { "x-clickhouse-summary": '{"read_rows":"1","read_bytes":"4","result_rows":"1","elapsed_ns":"1000000"}' },
      });
    }
    if (sql.includes("EXPLAIN ")) {
      const expRb = encodeSingleStringPayload("explain", "Expression");
      return new Response(Buffer.from(expRb), {
        status: 200,
        headers: { "x-clickhouse-summary": '{"read_rows":"0","read_bytes":"0","result_rows":"1","elapsed_ns":"500000"}' },
      });
    }
    const rbPayload = encodeSingleUInt32Payload("n", 42);
    const body = sql.includes("FORMAT ArrowStream")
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
    return new Response(Buffer.from(body), {
      status: 200,
      headers: {
        "x-clickhouse-summary": '{"read_rows":"10","read_bytes":"40","result_rows":"1","elapsed_ns":"2500000"}',
      },
    });
  };

  const events: QueryEvent[] = [];
  const conn = await connect({
    url: "http://127.0.0.1:8123",
    fetch: mockFetch,
    retry: { maxAttempts: 3, baseDelayMs: 1, maxDelayMs: 5 },
    onEvent: (ev) => events.push(ev),
  });

  // 0. Zero connect() probing/introspection events leaked into onEvent.
  assert.equal(events.length, 0, "connect() probing and introspection must not emit query events");

  // 1. Normal execution: start -> attempt -> headers -> end with planHash, summary, bytes, rows, elapsedMs.
  const frame = conn.attach(tbl.select("n"));
  const expectedHash = frame.sql().planHash;
  const res = await frame.collect({ queryId: "obs-ok-1" });
  assert.equal(res.numRows, 1);
  assert.deepEqual(events.map((e) => e.type), ["start", "attempt", "headers", "end"]);
  assert.equal(events[0]!.queryId, "obs-ok-1");
  assert.equal(events[0]!.planHash, expectedHash);
  assert.equal(events[0]!.elapsedMs, 0);
  assert.equal(events[1]!.attempt, 1);
  assert.equal(events[2]!.httpStatus, 200);
  assert.deepEqual(events[2]!.summary, { elapsedMs: 2.5, rowsRead: 10n, bytesRead: 40n });
  assert.equal(events[3]!.httpStatus, 200);
  assert.equal(events[3]!.rows, 1);
  assert.ok((events[3]!.bytes ?? 0) > 0);
  assert.deepEqual(events[3]!.summary, { elapsedMs: 2.5, rowsRead: 10n, bytesRead: 40n });
  assert.ok(events[3]!.elapsedMs >= 0);

  // 2. Retry on HTTP 503: start -> attempt -> retry (503) -> attempt (-r1) -> headers -> end.
  events.length = 0;
  execCalls = 0;
  mode = "retry503";
  await frame.collect({ queryId: "obs-retry-1" });
  assert.deepEqual(events.map((e) => e.type), ["start", "attempt", "retry", "attempt", "headers", "end"]);
  assert.equal(events[1]!.queryId, "obs-retry-1");
  assert.equal(events[1]!.attempt, 1);
  assert.equal(events[2]!.httpStatus, 503);
  assert.equal(events[2]!.delayMs, 0);
  assert.equal(events[3]!.queryId, "obs-retry-1-r1");
  assert.equal(events[3]!.attempt, 2);
  assert.equal(events[5]!.queryId, "obs-retry-1-r1");
  assert.equal(events[5]!.attempt, 2);

  // 3. HTTP 500 server exception: start -> attempt -> headers (500) -> error (ChdfError, httpStatus: 500).
  events.length = 0;
  execCalls = 0;
  mode = "err500";
  await assert.rejects(() => frame.collect({ queryId: "obs-err-1" }), (e: unknown) => e instanceof ChdfError && e.code === "E-SERVER");
  assert.deepEqual(events.map((e) => e.type), ["start", "attempt", "headers", "error"]);
  assert.equal(events[3]!.httpStatus, 500);
  assert.ok(events[3]!.error instanceof ChdfError && events[3]!.error.code === "E-SERVER");

  // 4. Network error (retry disabled): start -> attempt -> error (E-NETWORK).
  events.length = 0;
  execCalls = 0;
  mode = "network";
  const noRetryConn = await connect({
    url: "http://127.0.0.1:8123",
    fetch: mockFetch,
    retry: false,
    onEvent: (ev) => events.push(ev),
  });
  await assert.rejects(
    () => noRetryConn.attach(tbl.select("n")).collect({ queryId: "obs-net-1" }),
    (e: unknown) => e instanceof ChdfError && e.code === "E-NETWORK",
  );
  assert.deepEqual(events.map((e) => e.type), ["start", "attempt", "error"]);
  assert.ok(events[2]!.error instanceof ChdfError && events[2]!.error.code === "E-NETWORK");
  await noRetryConn.disconnect();

  // 5. Other terminals (scalar, schema, explain, toArrow) emit clean lifecycle events + early stream close emits error.
  mode = "ok";
  events.length = 0;
  assert.equal(await frame.scalar("n", { queryId: "obs-scalar-1" }), 42);
  assert.deepEqual(events.map((e) => e.type), ["start", "attempt", "headers", "end"]);
  assert.equal(events[0]!.queryId, "obs-scalar-1");

  events.length = 0;
  const cols = await conn.attach(tbl.select("n")).schema({ queryId: "obs-schema-1" });
  assert.equal(cols.length, 1);
  assert.deepEqual(events.map((e) => e.type), ["start", "attempt", "headers", "end"]);
  assert.equal(events[0]!.queryId, "obs-schema-1");

  events.length = 0;
  const plan = await frame.explain({ queryId: "obs-explain-1" });
  assert.match(plan, /Expression/);
  assert.deepEqual(events.map((e) => e.type), ["start", "attempt", "headers", "end"]);
  assert.equal(events[0]!.queryId, "obs-explain-1");

  events.length = 0;
  const arrowBytes = await frame.toArrow({ queryId: "obs-arrow-1" });
  assert.ok(arrowBytes.byteLength > 0);
  assert.deepEqual(events.map((e) => e.type), ["start", "attempt", "headers", "end"]);

  // Early stream break closes with E-ABORTED error event rather than dangling start.
  events.length = 0;
  for await (const _batch of frame.stream({ queryId: "obs-break-1" })) {
    break;
  }
  assert.deepEqual(events.map((e) => e.type), ["start", "attempt", "headers", "error"]);
  const breakEv = events.at(-1);
  assert.ok(breakEv?.error instanceof ChdfError && breakEv.error.code === "E-ABORTED");

  // 6. Observer exceptions are caught and isolated without failing execution.
  const throwingConn = await connect({
    url: "http://127.0.0.1:8123",
    fetch: mockFetch,
    onEvent: () => {
      throw new Error("boom inside telemetry hook");
    },
  });
  const okAfterThrow = await throwingConn.attach(tbl.select("n")).collect();
  assert.equal(okAfterThrow.numRows, 1);
  await throwingConn.disconnect();
  await conn.disconnect();
});

test("L8 [fixture]: ExecOptions.queryId and W3C traceparent validation, retry suffixes, cache non-fragmentation, and L8 injection safety (§9.2)", async () => {
  const tbl = tableRef("default", "nums", { n: t.UInt32 });
  const settings: readonly (readonly [string, string, 0 | 1])[] = [
    ["framing_output_format", "none", 1],
    ["enable_http_compression", "0", 0],
    ["wait_end_of_query", "0", 0],
    ["log_comment", "", 0],
  ];
  const baseMock = createMockClickHouseFetch(settings);
  const seenHeaders: Record<string, string>[] = [];
  const seenQueryIds: string[] = [];
  let failOnce503 = false;

  const captureFetch: typeof globalThis.fetch = async (input, init) => {
    const parsed = new URL(String(input));
    const sql = typeof init?.body === "string" ? init.body : "";
    const isMeta = sql.includes("system.settings") || sql.includes("currentDatabase()") || sql.includes("FROM system.tables") || sql.includes("FROM system.columns") || sql.includes("FROM system.functions") || sql.includes("FROM system.aggregate_function_combinators");
    if (!isMeta) {
      seenQueryIds.push(parsed.searchParams.get("query_id") ?? "");
      seenHeaders.push({ ...(init?.headers as Record<string, string>) });
      if (failOnce503) {
        failOnce503 = false;
        return new Response("try again", { status: 503, headers: { "retry-after": "0" } });
      }
    }
    return baseMock.mockFetch(input, init);
  };

  const conn = await connect({
    url: "http://127.0.0.1:8123",
    fetch: captureFetch,
    retry: { maxAttempts: 3, baseDelayMs: 1, maxDelayMs: 5 },
  });

  const validTp1 = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";
  const validTp2 = "00-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-bbbbbbbbbbbbbbbb-00";
  const cachedFrame = conn.attach(tbl.select("n")).cached("60s");

  // Retry still appends -r1 to caller queryId and preserves traceparent header.
  failOnce503 = true;
  const t1 = await cachedFrame.collect({ queryId: "Trace_Req-1.0", traceparent: validTp1 });
  assert.deepEqual(seenQueryIds, ["Trace_Req-1.0", "Trace_Req-1.0-r1"]);
  assert.equal(seenHeaders[0]!["traceparent"], validTp1);
  assert.equal(seenHeaders[1]!["traceparent"], validTp1);
  assert.equal(t1.meta.queryId, "Trace_Req-1.0");
  assert.equal(t1.meta.cache, "none");

  // Varying queryId or traceparent does NOT fragment memory cache.
  const t2 = await cachedFrame.collect({ queryId: "Trace_Req-2.0", traceparent: validTp2 });
  assert.equal(t2.meta.cache, "memory");
  assert.equal(seenQueryIds.length, 2, "second cached call must hit memory cache without extra HTTP call");

  // Uncached scalar forwards both queryId and traceparent.
  const scalarVal = await conn.attach(tbl.select("n")).scalar("n", { queryId: "scalar-qid-9", traceparent: validTp2 });
  assert.equal(scalarVal, 42);
  assert.equal(seenQueryIds[2], "scalar-qid-9");
  assert.equal(seenHeaders[2]!["traceparent"], validTp2);

  // L8: invalid/CRLF/malformed queryId and traceparent values are rejected cleanly with E-TYPE without echoing unsafe payloads.
  const badQueryIds = ["", "has space", "id\r\nX-Evil: 1", "id?x=1", "a/b", "q".repeat(121)];
  for (const badQid of badQueryIds) {
    await assert.rejects(
      () => conn.attach(tbl.select("n")).collect({ queryId: badQid }),
      (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE" && !e.message.includes("X-Evil"),
    );
  }
  const badTraceparents = [
    "",
    "00-abc-def-01",
    "01-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
    "00-4BF92F3577B34DA6A3CE929D0E0E4736-00f067aa0ba902b7-01",
    "00-00000000000000000000000000000000-00f067aa0ba902b7-01",
    "00-4bf92f3577b34da6a3ce929d0e0e4736-0000000000000000-01",
    `${validTp1}\r\nX-Inject: 1`,
    `${validTp1}\0`,
  ];
  for (const badTp of badTraceparents) {
    await assert.rejects(
      () => conn.attach(tbl.select("n")).collect({ traceparent: badTp }),
      (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE" && !e.message.includes("X-Inject"),
    );
  }
  await conn.disconnect();
});

test("L8 [fixture]: Cloud JWT 401 refresh invokes token({ forceRefresh: true }) at most once and never retries static credentials (§9.2)", async () => {
  const tbl = tableRef("default", "nums", { n: t.UInt32 });
  const rwSettings: readonly (readonly [string, string, 0 | 1])[] = [
    ["framing_output_format", "none", 1],
    ["enable_http_compression", "0", 0],
    ["wait_end_of_query", "0", 0],
    ["log_comment", "", 0],
  ];
  const baseMock = createMockClickHouseFetch(rwSettings);

  // 1. Token auth returning stale JWT on first call -> 401 triggers single token({ forceRefresh: true }) retry (even with retry: false).
  const tokenCalls: (boolean | undefined)[] = [];
  const authHeadersSeen: string[] = [];
  const queryIdsSeen: string[] = [];
  let rejectWith401 = false;
  const jwtFetch: typeof globalThis.fetch = async (input, init) => {
    const parsed = new URL(String(input));
    const sql = typeof init?.body === "string" ? init.body : "";
    const hdrs = init?.headers as Record<string, string>;
    const authHdr = hdrs["authorization"] ?? "";
    const isMeta = sql.includes("system.settings") || sql.includes("currentDatabase()") || sql.includes("FROM system.tables") || sql.includes("FROM system.columns") || sql.includes("FROM system.functions") || sql.includes("FROM system.aggregate_function_combinators");
    if (!isMeta) {
      authHeadersSeen.push(authHdr);
      queryIdsSeen.push(parsed.searchParams.get("query_id") ?? "");
      if (rejectWith401 && authHdr === "Bearer stale-jwt") {
        return new Response("Authentication failed: JWT expired", { status: 401 });
      }
    }
    return baseMock.mockFetch(input, init);
  };

  let currentToken = "stale-jwt";
  const events: QueryEvent[] = [];
  const jwtConn = await connect({
    url: "https://cloud.clickhouse.invalid:8443",
    retry: false,
    auth: {
      token: (opts) => {
        tokenCalls.push(opts?.forceRefresh);
        if (opts?.forceRefresh) currentToken = "fresh-jwt";
        return currentToken;
      },
    },
    fetch: jwtFetch,
    onEvent: (ev) => events.push(ev),
  });

  // Initial connect probe called token() with no forceRefresh flag (undefined).
  assert.ok(tokenCalls.every((v) => v === undefined));
  tokenCalls.length = 0;

  rejectWith401 = true;
  const tblRes = await jwtConn.attach(tbl.select("n")).collect({ queryId: "jwt-q1" });
  assert.equal(tblRes.numRows, 1);
  assert.deepEqual(tokenCalls, [undefined, true], "initial attempt omits forceRefresh, 401 refresh passes { forceRefresh: true }");
  assert.deepEqual(authHeadersSeen, ["Bearer stale-jwt", "Bearer fresh-jwt"]);
  assert.deepEqual(queryIdsSeen, ["jwt-q1", "jwt-q1-r1"]);
  assert.deepEqual(events.map((e) => e.type), ["start", "attempt", "retry", "attempt", "headers", "end"]);
  assert.equal(events[2]!.httpStatus, 401);
  assert.equal(events[2]!.delayMs, 0);
  await jwtConn.disconnect();

  // 2. Persistent 401 even after forced refresh fails after ONE retry (zero infinite loops!).
  const permCalls: (boolean | undefined)[] = [];
  let permHttpCount = 0;
  const always401Fetch: typeof globalThis.fetch = async (input, init) => {
    const sql = typeof init?.body === "string" ? init.body : "";
    if (sql.includes("system.settings") || sql.includes("currentDatabase()") || sql.includes("FROM system.tables") || sql.includes("FROM system.columns") || sql.includes("FROM system.functions") || sql.includes("FROM system.aggregate_function_combinators")) {
      return baseMock.mockFetch(input, init);
    }
    permHttpCount++;
    return new Response("Code: 516. DB::Exception: Invalid JWT token", {
      status: 401,
      headers: { "x-clickhouse-exception-code": "516" },
    });
  };
  const permConn = await connect({
    url: "https://cloud.clickhouse.invalid:8443",
    auth: {
      token: (opts) => {
        permCalls.push(opts?.forceRefresh);
        return opts?.forceRefresh ? "still-bad" : "initial-bad";
      },
    },
    fetch: always401Fetch,
  });
  permCalls.length = 0;
  permHttpCount = 0;
  await assert.rejects(
    () => permConn.attach(tbl.select("n")).collect({ queryId: "jwt-perm-401" }),
    (e: unknown) => e instanceof ChdfError && e.code === "E-SERVER" && e.httpStatus === 401 && e.retryable === false,
  );
  assert.equal(permHttpCount, 2, "must perform at most one 401 refresh retry before failing");
  assert.deepEqual(permCalls, [undefined, true]);
  await permConn.disconnect();

  // 3. Static basic and headers auth NEVER retry on 401.
  for (const staticAuth of [
    { basic: { user: "alice", password: "wrong" } },
    { headers: { user: "alice", key: "wrong" } },
  ] as const) {
    let staticHttpCalls = 0;
    const static401Fetch: typeof globalThis.fetch = async (input, init) => {
      const sql = typeof init?.body === "string" ? init.body : "";
      if (sql.includes("system.settings") || sql.includes("currentDatabase()") || sql.includes("FROM system.tables") || sql.includes("FROM system.columns") || sql.includes("FROM system.functions") || sql.includes("FROM system.aggregate_function_combinators")) {
        return baseMock.mockFetch(input, init);
      }
      staticHttpCalls++;
      return new Response("Code: 516. DB::Exception: Authentication failed", {
        status: 401,
        headers: { "x-clickhouse-exception-code": "516" },
      });
    };
    const staticConn = await connect({
      url: "https://cloud.clickhouse.invalid:8443",
      auth: staticAuth,
      retry: { maxAttempts: 3, baseDelayMs: 1, maxDelayMs: 5 },
      fetch: static401Fetch,
    });
    await assert.rejects(
      () => staticConn.attach(tbl.select("n")).collect(),
      (e: unknown) => e instanceof ChdfError && e.code === "E-SERVER" && e.httpStatus === 401,
    );
    assert.equal(staticHttpCalls, 1, "static auth credentials must never retry on 401");
    await staticConn.disconnect();
  }
});

test("L8 [fixture]: live ClickHouse executes ExecOptions.queryId and W3C traceparent and records system.opentelemetry_span_log (§9.2)", async () => {
  const liveUrl = process.env["CHDF_ENGINE_URL"] ?? "http://127.0.0.1:28123";
  let reachable = false;
  try {
    const ping = await fetch(`${liveUrl}/ping`);
    reachable = ping.ok;
  } catch {
    reachable = false;
  }
  if (!reachable) return;

  const events: QueryEvent[] = [];
  let seenTraceparent: string | undefined;
  const liveFetch: typeof globalThis.fetch = async (input, init) => {
    const hdrs = init?.headers as Record<string, string> | undefined;
    if (hdrs?.["traceparent"]) seenTraceparent = hdrs["traceparent"];
    return globalThis.fetch(input, init);
  };

  const conn = await connect({
    url: liveUrl,
    fetch: liveFetch,
    onEvent: (ev) => events.push(ev),
  });
  try {
    const numTbl = conn.attach(tableRef("system", "numbers", { number: t.UInt64 }));
    assert.equal(events.length, 0, "connect() must not emit events");
    const customQid = `chdf-g1-live-${Date.now()}`;
    const traceHex = "4bf92f3577b34da6a3ce929d0e0e4736";
    const traceparent = `00-${traceHex}-00f067aa0ba902b7-01`;

    const res = await numTbl
      .filter((r) => r.number.lt(5))
      .select("number")
      .sortBy("number")
      .collect({ queryId: customQid, traceparent });

    assert.equal(res.numRows, 5);
    assert.equal(res.meta.queryId, customQid);
    assert.equal(seenTraceparent, traceparent);
    assert.deepEqual(events.map((e) => e.type), ["start", "attempt", "headers", "end"]);
    assert.equal(events[3]!.queryId, customQid);
    assert.equal(events[3]!.rows, 5);
    assert.ok((events[3]!.bytes ?? 0) > 0);
    assert.equal(events[3]!.httpStatus, 200);

    // Flush system logs and confirm ClickHouse recorded both query_id and W3C trace_id span.
    const flushRes = await fetch(`${liveUrl}/`, { method: "POST", body: "SYSTEM FLUSH LOGS" });
    assert.equal(flushRes.ok, true);
    const spanRes = await fetch(
      `${liveUrl}/?query=${encodeURIComponent(
        `SELECT count() FROM system.opentelemetry_span_log WHERE attribute['clickhouse.query_id'] = '${customQid}'`,
      )}`,
    );
    assert.equal(spanRes.ok, true);
    const spanCount = Number((await spanRes.text()).trim());
    assert.ok(spanCount >= 1, `expected ClickHouse system.opentelemetry_span_log entry for ${customQid}`);
    const qlogRes = await fetch(
      `${liveUrl}/?query=${encodeURIComponent(
        `SELECT count() FROM system.query_log WHERE query_id = '${customQid}' AND type = 'QueryFinish'`,
      )}`,
    );
    assert.equal(qlogRes.ok, true);
    assert.ok(Number((await qlogRes.text()).trim()) >= 1, `expected ClickHouse system.query_log entry for ${customQid}`);
  } finally {
    await conn.disconnect();
  }
});

test("L8 [fixture]: Wave G2 ConnectOptions.paramsInBody keeps param_* out of URLs and Workers redirect fallback blocks 302 (§9.2, §12.6)", async () => {
  const tbl = tableRef("default", "nums", { n: t.UInt32 });
  const settings: readonly (readonly [string, string, 0 | 1])[] = [
    ["framing_output_format", "none", 1],
    ["enable_http_compression", "0", 0],
    ["http_wait_end_of_query", "1", 0],
  ];

  // 1. paramsInBody: true transmits bound parameters inside multipart/form-data body with zero param_* in URL.
  const baseMock = createMockClickHouseFetch(settings);
  const seenUrls: string[] = [];
  const seenBodies: (string | FormData | null | undefined)[] = [];
  let queryCount = 0;
  const conn = await connect({
    url: "https://ch.example.invalid:8443",
    retry: false,
    paramsInBody: true,
    fetch: (async (input, init) => {
      const urlStr = String(input);
      const bodyText =
        typeof init?.body === "string"
          ? init.body
          : init?.body instanceof FormData
            ? String(init.body.get("query") ?? "")
            : "";
      if (
        bodyText.includes("system.settings") ||
        bodyText.includes("currentDatabase()") ||
        bodyText.includes("FROM system.tables") ||
        bodyText.includes("FROM system.columns") ||
        bodyText.includes("FROM system.dictionaries") ||
        bodyText.includes("FROM system.functions") ||
        bodyText.includes("FROM system.aggregate_function_combinators")
      ) {
        return baseMock.mockFetch(input, { ...init, body: bodyText });
      }
      queryCount++;
      seenUrls.push(urlStr);
      seenBodies.push(init?.body as string | FormData | undefined);
      return baseMock.mockFetch(input, { ...init, body: bodyText });
    }) as typeof globalThis.fetch,
  });
  try {
    const p = param("minN", t.UInt32);
    const rows = await conn.attach(tbl).filter((r) => r.n.ge(p)).bind({ minN: 70 }).collect();
    assert.equal(rows.numRows, 1);
    assert.equal(rows.col("n").get(0), 42);
    assert.equal(queryCount, 1);
    assert.ok(!seenUrls[0]!.includes("param_minN"), "paramsInBody must keep param_minN out of URL query string");
    assert.ok(seenBodies[0] instanceof FormData, "paramsInBody must transmit parameters via FormData body");
    assert.equal(seenBodies[0].get("param_minN"), "70");
  } finally {
    await conn.disconnect();
  }

  // 2. Non-boolean paramsInBody fails synchronously with E-TYPE (L10).
  assert.throws(
    () => connect({ url: "https://ch.example.invalid:8443", paramsInBody: "yes" as never }),
    (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE",
  );

  // 3. Workers / Edge Runtime fallback: TypeError on redirect: "error" falls back to redirect: "manual" and rejects 302 with E-NETWORK (retryable: false).
  const modes: (RequestRedirect | undefined)[] = [];
  await assert.rejects(
    () =>
      connect({
        url: "https://ch.example.invalid:8443",
        retry: false,
        fetch: (async (_input, init) => {
          modes.push(init?.redirect);
          if (init?.redirect === "error") {
            throw new TypeError("redirect error mode unsupported on runtime");
          }
          return new Response("", { status: 302, headers: { location: "https://evil.invalid/" } });
        }) as typeof globalThis.fetch,
      }),
    (e: unknown) => e instanceof ChdfError && e.code === "E-NETWORK" && e.retryable === false && /redirect/i.test(e.message),
  );
  assert.deepEqual(modes, ["error", "manual"]);
});

test("L5, L8, L10, L12 [fixture]: ConnectOptions.database, HTTP session params, live introspectSnapshot parity, 497 fallback & UnopenedTable.open() caching (#534)", async () => {
  const encodeRbRows = (cols: readonly (readonly [string, string])[], rows: readonly (readonly string[])[]): Uint8Array => {
    const out: number[] = [...encodeEmptyRb(cols)];
    for (const row of rows) {
      for (const cell of row) out.push(...encodeRbString(cell));
    }
    return new Uint8Array(out);
  };

  const readonlySettings: readonly (readonly [string, string, 0 | 1])[] = [
    ["readonly", "1", 0],
    ["date_time_output_format", "iso", 1],
    ["allow_experimental_analyzer", "1", 1],
    ["output_format_arrow_compression_method", "lz4", 1],
    ["output_format_arrow_low_cardinality_as_dictionary", "0", 1],
  ];

  const seenUrls: URL[] = [];
  const seenHeaders: Record<string, string>[] = [];
  let force497Functions = false;
  let openTableCalls = 0;
  let failOpenTable = false;

  const { mockFetch: baseFetch } = createMockClickHouseFetch(readonlySettings);
  const recordingFetch: typeof globalThis.fetch = async (input, init) => {
    const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const parsed = new URL(rawUrl);
    seenUrls.push(parsed);
    const hdrs: Record<string, string> = {};
    if (init?.headers && !(init.headers instanceof Headers) && !Array.isArray(init.headers)) {
      for (const [k, v] of Object.entries(init.headers)) hdrs[k.toLowerCase()] = String(v);
    } else if (init?.headers instanceof Headers) {
      init.headers.forEach((v, k) => {
        hdrs[k.toLowerCase()] = v;
      });
    }
    seenHeaders.push(hdrs);

    const rawSql = parsed.searchParams.get("query") ?? (typeof init?.body === "string" ? init.body : "");
    const dbsParam = parsed.searchParams.get("param_databases") ?? "";

    if (force497Functions && rawSql.includes("FROM system.functions")) {
      return new Response("Code: 497. DB::Exception: Not enough privileges (ACCESS_DENIED)", { status: 403 });
    }
    if (rawSql.includes("currentDatabase()")) {
      return new Response(Buffer.from(encodeSingleStringPayload("db", parsed.searchParams.get("database") ?? "default")), { status: 200 });
    }
    if (dbsParam.includes("other_db") && rawSql.includes("FROM system.tables")) {
      openTableCalls++;
      if (failOpenTable) {
        return new Response("Code: 500. DB::Exception: transient open failure", { status: 500 });
      }
      return new Response(
        Buffer.from(
          encodeRbRows(
            [
              ["database", "String"], ["name", "String"], ["engine", "String"], ["comment", "String"],
              ["sorting_key", "String"], ["primary_key", "String"], ["partition_key", "String"], ["sampling_key", "String"],
              ["rows", "String"], ["bytes", "String"], ["definition", "String"],
            ],
            [[
              "other_db", "lazy_items", "MergeTree", "", "id", "id", "", "", "1", "64",
              "CREATE TABLE other_db.lazy_items (`id` UInt32) ENGINE = MergeTree ORDER BY id",
            ]],
          ),
        ),
        { status: 200 },
      );
    }
    if (dbsParam.includes("other_db") && rawSql.includes("FROM system.columns")) {
      return new Response(
        Buffer.from(
          encodeRbRows(
            [
              ["database", "String"], ["table", "String"], ["name", "String"], ["ordinal", "String"], ["type", "String"],
              ["comment", "String"], ["default_kind", "String"], ["sorting", "String"], ["primary", "String"],
              ["partition", "String"], ["sampling", "String"], ["compressed", "String"],
            ],
            [["other_db", "lazy_items", "id", "1", "UInt32", "", "", "1", "1", "0", "0", "8"]],
          ),
        ),
        { status: 200 },
      );
    }
    if (rawSql.includes("FROM system.tables")) {
      return new Response(
        Buffer.from(
          encodeRbRows(
            [
              ["database", "String"], ["name", "String"], ["engine", "String"], ["comment", "String"],
              ["sorting_key", "String"], ["primary_key", "String"], ["partition_key", "String"], ["sampling_key", "String"],
              ["rows", "String"], ["bytes", "String"], ["definition", "String"],
            ],
            [[
              "analytics_db", "items", "MergeTree", "", "id", "id", "", "", "3", "128",
              "CREATE TABLE analytics_db.items (`id` UInt32, `s` String, CONSTRAINT c_pos CHECK id > 0, INDEX idx_s s TYPE set(0) GRANULARITY 2, PROJECTION p_s (SELECT s ORDER BY s)) ENGINE = MergeTree ORDER BY id",
            ]],
          ),
        ),
        { status: 200 },
      );
    }
    if (rawSql.includes("FROM system.columns")) {
      return new Response(
        Buffer.from(
          encodeRbRows(
            [
              ["database", "String"], ["table", "String"], ["name", "String"], ["ordinal", "String"], ["type", "String"],
              ["comment", "String"], ["default_kind", "String"], ["sorting", "String"], ["primary", "String"],
              ["partition", "String"], ["sampling", "String"], ["compressed", "String"],
            ],
            [
              ["analytics_db", "items", "id", "1", "UInt32", "", "", "1", "1", "0", "0", "16"],
              ["analytics_db", "items", "s", "2", "String", "", "", "0", "0", "0", "0", "32"],
            ],
          ),
        ),
        { status: 200 },
      );
    }
    if (rawSql.includes("FROM system.functions") && !force497Functions) {
      return new Response(
        Buffer.from(
          encodeRbRows(
            [["name", "String"], ["aggregate", "String"]],
            [["custom_live_fn", "0"]],
          ),
        ),
        { status: 200 },
      );
    }
    return baseFetch(input, init);
  };

  const conn = await connect({
    url: "https://ch.example.invalid:8443",
    database: "analytics_db",
    retry: false,
    fetch: recordingFetch,
    settings: {
      session_id: "sess_abc_123",
      session_check: 1,
      session_timeout: 30,
      quota_key: "team-a",
      role: "reader",
    },
  });

  // 1. Probe + metadata requests received database + session query params & headers even under readonly=1.
  assert.ok(seenUrls.length >= 2);
  for (let i = 0; i < seenUrls.length; i++) {
    assert.equal(seenUrls[i]!.searchParams.get("database"), "analytics_db");
    assert.equal(seenHeaders[i]!["x-clickhouse-database"], "analytics_db");
    assert.equal(seenUrls[i]!.searchParams.get("session_id"), "sess_abc_123");
    assert.equal(seenUrls[i]!.searchParams.get("session_check"), "1");
    assert.equal(seenUrls[i]!.searchParams.get("session_timeout"), "30");
    assert.equal(seenUrls[i]!.searchParams.get("quota_key"), "team-a");
    assert.equal(seenUrls[i]!.searchParams.get("role"), "reader");
  }

  // 2. Live introspectSnapshot reused pull parsing for constraints & system.functions.
  const items = conn.db.analytics_db!.items!;
  // Parsed CHECK constraint (id > 0) produces A-VALUE-OUTSIDE when filtering id = 0!
  assert.ok(items.filter((r: any) => r.id.eq(0)).advise().some((a) => a.code === "A-VALUE-OUTSIDE"));
  // Parsed system.functions validates custom_live_fn while rejecting unknown functions with E-NAME!
  assert.match(items.select((r: any) => ({ out: fn.custom_live_fn!(r.id) })).sql().sql, /custom_live_fn/);
  assert.throws(
    () => items.select((r: any) => ({ out: fn.definitely_unknown_fn!(r.id) })).sql(),
    (e: unknown) => e instanceof ChdfError && e.code === "E-NAME",
  );

  // 3. UnopenedTable.open() retry on error + concurrent dedup + caching for outside-scope database.
  const lazy = conn.table("other_db", "lazy_items");
  failOpenTable = true;
  await assert.rejects(() => lazy.open(), (e: unknown) => e instanceof ChdfError);
  failOpenTable = false;
  const before = openTableCalls;
  const [t1, t2] = await Promise.all([lazy.open(), lazy.open()]);
  const t3 = await lazy.open();
  assert.equal(t1, t2);
  assert.equal(t2, t3);
  assert.equal(openTableCalls, before + 1);
  // Subsequent conn.table("other_db", "lazy_items") also returns the cached opened table synchronously.
  assert.equal(conn.table("other_db", "lazy_items"), t1);
  await conn.disconnect();

  // 4. ACCESS_DENIED (497) fallback on system.functions succeeds cleanly without crashing connect().
  force497Functions = true;
  const restrictedConn = await connect({ url: "https://ch.example.invalid:8443", database: "analytics_db", retry: false, fetch: recordingFetch });
  assert.ok(restrictedConn.db.analytics_db?.items);
  await restrictedConn.disconnect();

  // 5. Reserved settings.database and invalid HTTP session param values still reject (L8).
  await assert.rejects(
    async () => connect({ url: "https://ch.example.invalid:8443", settings: { database: "other" } as never, fetch: baseFetch }),
    (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE",
  );
  for (const bad of [
    { session_id: "bad\nid" },
    { session_check: "maybe" },
    { session_timeout: -5 },
    { quota_key: "" },
    { role: "bad\0role" },
  ] as const) {
    assert.throws(
      () =>
        createDirectTransport({
          url: "https://ch.example.invalid:8443",
          settings: bad as never,
          fetch: baseFetch,
        }),
      (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE",
    );
  }
});

test("L8, L10 [fixture]: QueryEvent emits operation/cache/codec/phase timings, fires on values/describe hits and runChecks, and supports traceparent factory (§9.2)", async () => {
  // 1. Mock HTTP transport verifies traceparent factory invocation, ExecOptions.traceparent override, L8 factory rejection, and HTTP phase timings + codec.
  const tbl = tableRef("default", "nums", { n: t.UInt32 });
  const settings: readonly (readonly [string, string, 0 | 1])[] = [
    ["framing_output_format", "none", 1],
    ["enable_http_compression", "0", 0],
    ["http_wait_end_of_query", "1", 0],
    ["output_format_arrow_compression_method", "none", 0],
  ];
  const baseMock = createMockClickHouseFetch(settings);
  const seenTraceparents: string[] = [];
  let tpSeq = 0;
  const httpEvents: QueryEvent[] = [];

  const recordingFetch: typeof globalThis.fetch = async (input, init) => {
    const hdrs = init?.headers as Record<string, string> | undefined;
    if (hdrs?.["traceparent"]) seenTraceparents.push(hdrs["traceparent"]);
    return baseMock.mockFetch(input, init);
  };

  const httpConn = await connect({
    url: "https://ch.example.invalid:8443",
    retry: false,
    fetch: recordingFetch,
    traceparent: () => `00-${"a".repeat(32)}-${(++tpSeq).toString(16).padStart(16, "0")}-01`,
    onEvent: (ev) => httpEvents.push(ev),
  });
  try {
    const beforeTpCount = seenTraceparents.length;
    await httpConn.attach(tbl.select("n")).collect();
    await httpConn.attach(tbl.select("n")).collect();
    const overrideTp = `00-${"c".repeat(32)}-1111222233334444-01`;
    await httpConn.attach(tbl.select("n")).collect({ traceparent: overrideTp });

    const queryTps = seenTraceparents.slice(beforeTpCount);
    assert.equal(queryTps.length, 3);
    assert.equal(queryTps[0], `00-${"a".repeat(32)}-0000000000000001-01`);
    assert.equal(queryTps[1], `00-${"a".repeat(32)}-0000000000000002-01`);
    assert.equal(queryTps[2], overrideTp);

    const ends = httpEvents.filter((e) => e.type === "end");
    assert.equal(ends.length, 3);
    for (const end of ends) {
      assert.equal(end.operation, "collect");
      assert.equal(end.cache, "none");
      assert.equal(end.codec, "arrow_uncompressed");
      assert.equal(typeof end.headersMs, "number");
      assert.equal(typeof end.bodyMs, "number");
      assert.equal(typeof end.decodeMs, "number");
      assert.ok((end.headersMs ?? -1) >= 0 && (end.bodyMs ?? -1) >= 0 && (end.decodeMs ?? -1) >= 0);
    }
  } finally {
    await httpConn.disconnect();
  }

  // Invalid dynamic traceparent fails L8 before issuing any HTTP fetch.
  let badTpFetched = false;
  const badTpConn = await connect({
    url: "https://ch.example.invalid:8443",
    retry: false,
    traceparent: () => "NOT-A-VALID-TRACEPARENT",
    fetch: async (input, init) => {
      const body = typeof init?.body === "string" ? init.body : "";
      if (!body.includes("system.") && !body.includes("currentDatabase()")) badTpFetched = true;
      return baseMock.mockFetch(input, init);
    },
  });
  await assert.rejects(
    () => badTpConn.attach(tbl.select("n")).collect(),
    (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE",
  );
  assert.equal(badTpFetched, false);
  await badTpConn.disconnect();

  // 2. Real Engine execution verifies operation across schema/explain/estimate/describe/values/check/collect/stream + cache-hit events.
  const engine = getSharedTransportEngine();
  engine.exec("CREATE DATABASE IF NOT EXISTS obs_db");
  engine.exec("DROP TABLE IF EXISTS obs_db.events");
  engine.exec("CREATE TABLE obs_db.events (id Int32, tag String) ENGINE = MergeTree() ORDER BY id");
  engine.exec("INSERT INTO obs_db.events VALUES (1, 'alpha'), (2, 'beta')");

  const opsEvents: QueryEvent[] = [];
  const engConn = await connect({
    url: "http://obs-test.invalid",
    transport: engine.transport(),
    databases: ["obs_db"],
    onEvent: (ev) => opsEvents.push(ev),
  });
  try {
    const f = engConn.db["obs_db"]!["events"]!;
    await f.schema();
    await f.explain();
    await f.estimate();
    const cf = f.cached("60s");
    await cf.describe();
    await cf.describe();
    await cf.values("tag");
    await cf.values("tag");
    await f.expect(law.unique("id"), { check: true }).collect();
    for await (const _batch of f.sortBy("id").stream()) { /* drain */ }

    const endOps = opsEvents.filter((e) => e.type === "end");
    const hasOp = (op: QueryEvent["operation"], cache?: QueryEvent["cache"]) =>
      endOps.some((e) => e.operation === op && (cache === undefined || e.cache === cache));

    assert.ok(hasOp("schema", "none"), "expected operation='schema'");
    assert.ok(hasOp("explain", "none"), "expected operation='explain'");
    assert.ok(hasOp("estimate", "none"), "expected operation='estimate'");
    assert.ok(hasOp("describe", "none"), "expected operation='describe' miss");
    assert.ok(hasOp("describe", "memory"), "expected operation='describe' cache hit onEvent");
    assert.ok(hasOp("values", "none"), "expected operation='values' miss");
    assert.ok(hasOp("values", "memory"), "expected operation='values' cache hit onEvent");
    assert.ok(hasOp("check"), "expected operation='check' for runChecks");
    assert.ok(hasOp("collect", "none"), "expected operation='collect'");
    assert.ok(hasOp("stream", "none"), "expected operation='stream'");
  } finally {
    await engConn.disconnect();
  }
});

test("L9 [fixture]: ExecOptions.retry, RetryOptions.retryOn, and buffered small mid-body E-STREAM-TRUNCATED retry across DirectTransport (§9.2)", async () => {
  const tbl = tableRef("default", "nums", { n: t.UInt32 });
  const settings: readonly (readonly [string, string, 0 | 1])[] = [
    ["framing_output_format", "none", 1],
    ["enable_http_compression", "0", 0],
    ["http_wait_end_of_query", "1", 0],
  ];
  const baseMock = createMockClickHouseFetch(settings);
  const fullArrow = encodeArrowStream(
    decodeRowBinary(encodeSingleUInt32Payload("n", 42), {
      queryId: "mock",
      planHash: "",
      complete: true,
      order: "arbitrary",
      approximate: [],
      cache: "none",
      advice: [],
      ledger: { laws: [], entries: [] },
    }),
  );
  // Strip the ArrowStream EOS trailer (last 8 bytes) to trigger E-STREAM-TRUNCATED after HTTP 200 headers.
  const truncatedArrow = fullArrow.subarray(0, fullArrow.length - 8);

  // 1. ExecOptions.retry: false overrides connection-level retry on transient 503.
  let queryCalls = 0;
  const connNoRetry = await connect({
    url: "https://ch.example.invalid:8443",
    retry: { maxAttempts: 3, baseDelayMs: 1, maxDelayMs: 2 },
    fetch: async (input, init) => {
      const sql = typeof init?.body === "string" ? init.body : "";
      if (sql.includes("system.") || sql.includes("currentDatabase()")) return baseMock.mockFetch(input, init);
      queryCalls++;
      return new Response("busy", { status: 503 });
    },
  });
  await assert.rejects(
    () => connNoRetry.attach(tbl.select("n")).collect({ retry: false }),
    (e: unknown) => e instanceof ChdfError && e.code === "E-SERVER" && e.httpStatus === 503,
  );
  assert.equal(queryCalls, 1, "ExecOptions.retry: false must disable connection-level retries");
  await connNoRetry.disconnect();

  // 2. Buffered small: true retries mid-body E-STREAM-TRUNCATED and invokes RetryOptions.retryOn(err, attempt).
  let bodyAttempt = 0;
  const retryOnLog: [string, number][] = [];
  const events: QueryEvent[] = [];
  const connMidRetry = await connect({
    url: "https://ch.example.invalid:8443",
    retry: { maxAttempts: 1, baseDelayMs: 0, maxDelayMs: 0 },
    onEvent: (ev) => events.push(ev),
    fetch: async (input, init) => {
      const sql = typeof init?.body === "string" ? init.body : "";
      if (sql.includes("system.") || sql.includes("currentDatabase()")) return baseMock.mockFetch(input, init);
      bodyAttempt++;
      const payload = bodyAttempt === 1 ? truncatedArrow : fullArrow;
      return new Response(Buffer.from(payload), {
        status: 200,
        headers: {
          "x-clickhouse-query-id": new URL(String(input)).searchParams.get("query_id") ?? "q-mid",
          "x-clickhouse-summary": '{"read_rows":"1","result_rows":"1","elapsed_ns":"1000"}',
        },
      });
    },
  });
  const okTbl = await connMidRetry.attach(tbl.select("n")).head(1, {
    retry: {
      maxAttempts: 3,
      baseDelayMs: 1,
      maxDelayMs: 2,
      retryOn: (err, attempt) => {
        retryOnLog.push([err.code, attempt]);
        return err.code === "E-STREAM-TRUNCATED";
      },
    },
  });
  assert.equal(okTbl.numRows, 1);
  assert.equal(okTbl.col("n").get(0), 42);
  assert.equal(bodyAttempt, 2);
  assert.deepEqual(retryOnLog, [["E-STREAM-TRUNCATED", 1]]);
  assert.equal(events.some((e) => e.type === "retry"), true);

  // When retryOn returns false, stop retrying immediately.
  bodyAttempt = 0;
  let deniedAttempt = 0;
  await assert.rejects(
    () =>
      connMidRetry.attach(tbl.select("n")).head(1, {
        retry: {
          maxAttempts: 3,
          baseDelayMs: 1,
          maxDelayMs: 2,
          retryOn: (_err, attempt) => {
            deniedAttempt = attempt;
            return false;
          },
        },
      }),
    (e: unknown) => e instanceof ChdfError && e.code === "E-STREAM-TRUNCATED",
  );
  assert.equal(deniedAttempt, 1);
  assert.equal(bodyAttempt, 1, "retryOn returning false must prevent subsequent attempt");
  await connMidRetry.disconnect();

  // 3. Streaming (small: false) does NOT retry mid-body truncation; HTTP 500 error body never retries mid-body.
  let streamAttempts = 0;
  const streamConn = await connect({
    url: "https://ch.example.invalid:8443",
    retry: { maxAttempts: 3, baseDelayMs: 1, maxDelayMs: 2 },
    fetch: async (input, init) => {
      const sql = typeof init?.body === "string" ? init.body : "";
      if (sql.includes("system.") || sql.includes("currentDatabase()")) return baseMock.mockFetch(input, init);
      if (sql.startsWith("KILL QUERY")) return new Response("", { status: 200 });
      streamAttempts++;
      const stream = new ReadableStream<Uint8Array>({
        start(ctrl) {
          ctrl.enqueue(truncatedArrow);
          ctrl.error(new Error("socket closed mid-stream"));
        },
      });
      return new Response(stream, {
        status: 200,
        headers: {
          "x-clickhouse-query-id": "q-stream-mid",
          "x-clickhouse-summary": '{"read_rows":"1","result_rows":"1","elapsed_ns":"1000"}',
        },
      });
    },
  });
  await assert.rejects(
    async () => {
      for await (const _b of streamConn.attach(tbl.select("n")).stream()) { /* consume */ }
    },
    (e: unknown) => e instanceof ChdfError && e.code === "E-STREAM-TRUNCATED",
  );
  assert.equal(streamAttempts, 1, "streaming small:false responses must never retry mid-body");

  let errBodyAttempts = 0;
  const errConn = await connect({
    url: "https://ch.example.invalid:8443",
    retry: { maxAttempts: 3, baseDelayMs: 1, maxDelayMs: 2 },
    fetch: async (input, init) => {
      const sql = typeof init?.body === "string" ? init.body : "";
      if (sql.includes("system.") || sql.includes("currentDatabase()")) return baseMock.mockFetch(input, init);
      if (sql.startsWith("KILL QUERY")) return new Response("", { status: 200 });
      errBodyAttempts++;
      const stream = new ReadableStream<Uint8Array>({
        start(ctrl) {
          ctrl.enqueue(enc.encode("DB::Exception: boom"));
          ctrl.error(new Error("truncated 500 body"));
        },
      });
      return new Response(stream, { status: 500 });
    },
  });
  await assert.rejects(
    () => errConn.attach(tbl.select("n")).collect(),
    (e: unknown) => e instanceof ChdfError,
  );
  assert.equal(errBodyAttempts, 1, "non-OK HTTP error response body read failure must never retry mid-body");
  await streamConn.disconnect();
  await errConn.disconnect();
});

test("L4, L9 [fixture]: arrowCompression ('none', 'zstd', 'lz4', 'auto', readonly=1 fallback) negotiates ClickHouse ArrowStream codec (§9.3)", async () => {
  const tbl = tableRef("default", "nums", { n: t.UInt32 });
  const frame = tbl.select("n");
  const changeableSettings: readonly (readonly [string, string, 0 | 1])[] = [
    ["framing_output_format", "none", 1],
    ["enable_http_compression", "0", 0],
    ["http_wait_end_of_query", "1", 0],
    ["output_format_arrow_compression_method", "lz4_frame", 0],
  ];
  const lockedLz4Settings: readonly (readonly [string, string, 0 | 1])[] = [
    ["framing_output_format", "none", 1],
    ["enable_http_compression", "0", 0],
    ["http_wait_end_of_query", "1", 0],
    ["output_format_arrow_compression_method", "lz4_frame", 1],
  ];
  const lockedNoneSettings: readonly (readonly [string, string, 0 | 1])[] = [
    ["framing_output_format", "none", 1],
    ["enable_http_compression", "0", 0],
    ["http_wait_end_of_query", "1", 0],
    ["output_format_arrow_compression_method", "none", 1],
  ];

  // 1. Default ('none'): arrow_uncompressed, sends output_format_arrow_compression_method=none when changeable.
  const mNone = createMockClickHouseFetch(changeableSettings);
  const tNone = createDirectTransport({ url: "https://ch.example.invalid:8443", fetch: mNone.mockFetch });
  const pNone = await tNone.probe();
  assert.equal(pNone.capabilities.codec, "arrow_uncompressed");
  await (await tNone.execute({ queryId: "ac-none", query: frame.sql({ codec: pNone.capabilities.codec }), small: true })).batches[Symbol.asyncIterator]().next();
  assert.equal(mNone.requests[1]!.params.get("output_format_arrow_compression_method"), "none");

  // 2. 'zstd' (changeable): arrow_zstd_worker, sends output_format_arrow_compression_method=zstd.
  const mZstd = createMockClickHouseFetch(changeableSettings);
  const tZstd = createDirectTransport({ url: "https://ch.example.invalid:8443", fetch: mZstd.mockFetch, arrowCompression: "zstd" });
  const pZstd = await tZstd.probe();
  assert.equal(pZstd.capabilities.codec, "arrow_zstd_worker");
  await (await tZstd.execute({ queryId: "ac-zstd", query: frame.sql({ codec: pZstd.capabilities.codec }), small: true })).batches[Symbol.asyncIterator]().next();
  assert.equal(mZstd.requests[1]!.params.get("output_format_arrow_compression_method"), "zstd");

  // 3. 'lz4' (changeable): arrow_lz4_worker, sends output_format_arrow_compression_method=lz4_frame (ClickHouse enum value).
  const mLz4 = createMockClickHouseFetch(changeableSettings);
  const tLz4 = createDirectTransport({ url: "https://ch.example.invalid:8443", fetch: mLz4.mockFetch, arrowCompression: "lz4" });
  const pLz4 = await tLz4.probe();
  assert.equal(pLz4.capabilities.codec, "arrow_lz4_worker");
  await (await tLz4.execute({ queryId: "ac-lz4", query: frame.sql({ codec: pLz4.capabilities.codec }), small: true })).batches[Symbol.asyncIterator]().next();
  assert.equal(mLz4.requests[1]!.params.get("output_format_arrow_compression_method"), "lz4_frame");

  // 4. 'auto' prefers 'arrow_zstd_worker' when changeable, and honors locked readonly=1 server settings without Code 164!
  const mAuto = createMockClickHouseFetch(changeableSettings);
  const tAuto = createDirectTransport({ url: "https://ch.example.invalid:8443", fetch: mAuto.mockFetch, arrowCompression: "auto" });
  assert.equal((await tAuto.probe()).capabilities.codec, "arrow_zstd_worker");

  const mLockedLz4 = createMockClickHouseFetch(lockedLz4Settings);
  const tLockedLz4 = createDirectTransport({ url: "https://ch.example.invalid:8443", fetch: mLockedLz4.mockFetch, arrowCompression: "zstd" });
  const pLockedLz4 = await tLockedLz4.probe();
  assert.equal(pLockedLz4.capabilities.codec, "arrow_lz4_worker");
  await (await tLockedLz4.execute({ queryId: "ac-locked-lz4", query: frame.sql({ codec: pLockedLz4.capabilities.codec }), small: true })).batches[Symbol.asyncIterator]().next();
  assert.equal(mLockedLz4.requests[1]!.params.has("output_format_arrow_compression_method"), false);

  const mLockedNone = createMockClickHouseFetch(lockedNoneSettings);
  const tLockedNone = createDirectTransport({ url: "https://ch.example.invalid:8443", fetch: mLockedNone.mockFetch, arrowCompression: "auto" });
  const pLockedNone = await tLockedNone.probe();
  assert.equal(pLockedNone.capabilities.codec, "arrow_uncompressed");
  await (await tLockedNone.execute({ queryId: "ac-locked-none", query: frame.sql({ codec: pLockedNone.capabilities.codec }), small: true })).batches[Symbol.asyncIterator]().next();
  assert.equal(mLockedNone.requests[1]!.params.has("output_format_arrow_compression_method"), false);

  assert.throws(
    () => createDirectTransport({ url: "https://ch.example.invalid:8443", arrowCompression: "brotli" as never }),
    (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE",
  );
});

test("L4, L9 [fixture]: live ClickHouse ArrowStream zstd and lz4_frame wire compression end-to-end (§9.3)", async () => {
  const liveUrl = process.env["CHDF_ENGINE_URL"] ?? "http://127.0.0.1:28123";
  let reachable = false;
  try {
    const ping = await fetch(`${liveUrl}/ping`);
    reachable = ping.ok;
  } catch {
    reachable = false;
  }
  if (!reachable) return;

  const numTbl = tableRef("system", "numbers", { number: t.UInt64 });
  const seenSettings: (string | null)[] = [];
  const recordingFetch: typeof globalThis.fetch = async (input, init) => {
    seenSettings.push(new URL(String(input)).searchParams.get("output_format_arrow_compression_method"));
    return globalThis.fetch(input, init);
  };

  for (const [pref, expectedCodec, expectedWire] of [
    ["zstd", "arrow_zstd_worker", "zstd"],
    ["lz4", "arrow_lz4_worker", "lz4_frame"],
    ["auto", "arrow_zstd_worker", "zstd"],
  ] as readonly (readonly ["zstd" | "lz4" | "auto", Codec, string])[]) {
    seenSettings.length = 0;
    const events: QueryEvent[] = [];
    const conn = await connect({
      url: liveUrl,
      fetch: recordingFetch,
      arrowCompression: pref,
      onEvent: (ev) => events.push(ev),
    });
    try {
      assert.equal(conn.capabilities.codec, expectedCodec);
      const res = await conn.attach(numTbl).filter((r) => r.number.lt(500)).select("number").sortBy("number").collect();
      assert.equal(res.numRows, 500);
      assert.equal(res.col("number").get(0), 0n);
      assert.equal(res.col("number").get(499), 499n);
      assert.equal(seenSettings.includes(expectedWire), true, `expected output_format_arrow_compression_method=${expectedWire}`);
      const endEv = events.find((e) => e.type === "end" && e.operation === "collect");
      assert.equal(endEv?.codec, expectedCodec);
      assert.ok((endEv?.headersMs ?? -1) >= 0);
      assert.ok((endEv?.bodyMs ?? -1) >= 0);
      assert.ok((endEv?.decodeMs ?? -1) >= 0);
  } finally {
    await conn.disconnect();
  }
  }
});

test("L8, L10 [fixture]: connect() URL shorthand, concise { user, password } & static { token } Auth, and connectFromEnv() (#575, decision 0186)", async () => {
  const settings: readonly (readonly [string, string, 0 | 1])[] = [
    ["framing_output_format", "none", 1],
    ["enable_http_compression", "0", 0],
    ["http_wait_end_of_query", "1", 0],
  ];
  const baseMock = createMockClickHouseFetch(settings);
  const seenHeaders: Record<string, string>[] = [];
  const seenUrls: string[] = [];

  const recordingFetch: typeof globalThis.fetch = async (input, init) => {
    seenUrls.push(String(input));
    seenHeaders.push({ ...((init?.headers as Record<string, string>) ?? {}) });
    return baseMock.mockFetch(input, init);
  };

  // 1. connect(url, options?) string shorthand with concise { user, password } auth
  const c1 = await connect("https://ch.example.invalid:8443", {
    auth: { user: "alice", password: "s3cret" },
    retry: false,
    fetch: recordingFetch,
  });
  const expectedBasic = `Basic ${Buffer.from("alice:s3cret", "utf8").toString("base64")}`;
  assert.ok(seenHeaders.length > 0 && seenHeaders.every((h) => h["authorization"] === expectedBasic));
  await c1[Symbol.asyncDispose]();

  // 2. Embedded credentials in URL string shorthand are still rejected (L8, §9.2), even with custom transport
  assert.throws(
    () => connect("https://alice:secret@ch.example.invalid:8443"),
    (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE" && /Credentials must travel in auth headers/.test(e.message),
  );
  assert.throws(
    () => connect("https://alice:secret@ch.example.invalid:8443", { transport: createDirectTransport({ url: "https://ch.example.invalid:8443" }) }),
    (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE" && /Credentials must travel in auth headers/.test(e.message),
  );
  assert.throws(
    () => connect("https://ch.example.invalid:8443?readonly=1"),
    (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE",
  );
  assert.throws(
    () => (connect as (...args: unknown[]) => unknown)({ url: "https://ch.example.invalid:8443" }, { retry: false }),
    (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE",
  );

  // 3. Static { token: string } sends Bearer header and does NOT trigger 401 refresh retry
  seenHeaders.length = 0;
  let unauthCalls = 0;
  const staticTokenConn = await connect("https://ch.example.invalid:8443", {
    auth: { token: "static-tok-xyz" },
    retry: false,
    fetch: async (input, init) => {
      const body = typeof init?.body === "string" ? init.body : "";
      seenHeaders.push({ ...((init?.headers as Record<string, string>) ?? {}) });
      if (!body.includes("system.") && !body.includes("currentDatabase()")) {
        unauthCalls++;
        return new Response("Authentication failed", { status: 401 });
      }
      return baseMock.mockFetch(input, init);
    },
  });
  assert.ok(seenHeaders.every((h) => h["authorization"] === "Bearer static-tok-xyz"));
  await assert.rejects(
    () => staticTokenConn.attach(tableRef("default", "nums", { n: t.UInt32 })).collect(),
    (e: unknown) => e instanceof ChdfError && e.code === "E-SERVER",
  );
  assert.equal(unauthCalls, 1, "static string token must not retry 401 with forceRefresh");
  await staticTokenConn.disconnect();

  // 4. connectFromEnv() reads CHDF_URL, CHDF_DATABASE, CHDF_TOKEN > CHDF_KEY > CHDF_USER/CHDF_PASSWORD and allows overrides
  const envKeys = ["CHDF_URL", "CHDF_USER", "CHDF_PASSWORD", "CHDF_KEY", "CHDF_TOKEN", "CHDF_DATABASE"] as const;
  const savedEnv: Record<string, string | undefined> = {};
  for (const k of envKeys) savedEnv[k] = process.env[k];
  const clearEnv = () => {
    for (const k of envKeys) delete process.env[k];
  };

  try {
    clearEnv();
    await assert.rejects(
      () => connectFromEnv({ fetch: recordingFetch, retry: false }),
      (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE" && /CHDF_URL/.test(e.message),
    );

    // Basic auth via CHDF_USER + CHDF_PASSWORD + CHDF_DATABASE
    process.env["CHDF_URL"] = "https://env.example.invalid:8443";
    process.env["CHDF_USER"] = "analyst";
    process.env["CHDF_PASSWORD"] = "pw123";
    process.env["CHDF_DATABASE"] = "analytics";
    seenHeaders.length = 0;
    seenUrls.length = 0;
    const envBasic = await connectFromEnv({ fetch: recordingFetch, retry: false });
    assert.ok(seenUrls[0]!.startsWith("https://env.example.invalid:8443/"));
    assert.ok(seenUrls[0]!.includes("database=analytics"));
    assert.equal(seenHeaders[0]!["authorization"], `Basic ${Buffer.from("analyst:pw123", "utf8").toString("base64")}`);
    await envBasic.disconnect();

    // CHDF_KEY takes precedence over CHDF_PASSWORD (sends X-ClickHouse-User + X-ClickHouse-Key)
    process.env["CHDF_KEY"] = "key-secret";
    seenHeaders.length = 0;
    const envKey = await connectFromEnv({ fetch: recordingFetch, retry: false });
    assert.equal(seenHeaders[0]!["x-clickhouse-user"], "analyst");
    assert.equal(seenHeaders[0]!["x-clickhouse-key"], "key-secret");
    assert.equal(seenHeaders[0]!["authorization"], undefined);
    await envKey.disconnect();

    // CHDF_TOKEN takes precedence over CHDF_KEY and CHDF_USER/CHDF_PASSWORD
    process.env["CHDF_TOKEN"] = "env-bearer-tok";
    seenHeaders.length = 0;
    const envTok = await connectFromEnv({ fetch: recordingFetch, retry: false });
    assert.equal(seenHeaders[0]!["authorization"], "Bearer env-bearer-tok");
    await envTok.disconnect();

    // Explicit options override env vars
    seenHeaders.length = 0;
    seenUrls.length = 0;
    const overridden = await connectFromEnv({
      url: "https://override.example.invalid:8443",
      auth: { user: "override_u", password: "" },
      database: "custom_db",
      fetch: recordingFetch,
      retry: false,
    });
    assert.ok(seenUrls[0]!.startsWith("https://override.example.invalid:8443/"));
    assert.ok(seenUrls[0]!.includes("database=custom_db"));
    assert.equal(seenHeaders[0]!["authorization"], `Basic ${Buffer.from("override_u:", "utf8").toString("base64")}`);
    await overridden.disconnect();
  } finally {
    for (const k of envKeys) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
  }
});

let sharedTransportEngine: Engine | undefined;
function getSharedTransportEngine(): Engine {
  return (sharedTransportEngine ??= new Engine({ profile: {}, reset: true }));
}

test("L5, L11 [fixture]: .cached() is honored by scalar(), count(), exists(), stream(), and toArrow() with use_query_cache, client cache, buffer isolation, and invalidation (#615)", async () => {
  const engine = getSharedTransportEngine();
  engine.exec("CREATE DATABASE IF NOT EXISTS cache615_db");
  engine.exec("DROP TABLE IF EXISTS cache615_db.items");
  engine.exec("CREATE TABLE cache615_db.items (id UInt32, sym String, val Int64) ENGINE = MergeTree ORDER BY id");
  engine.exec("INSERT INTO cache615_db.items VALUES (1, 'AAPL', 100), (2, 'MSFT', 250), (3, 'AAPL', 150)");

  const baseTr = engine.transport();
  const seenSettings: (readonly (readonly [string, string])[])[] = [];
  let execCount = 0;
  const events: QueryEvent[] = [];

  const innerProbe = await baseTr.probe();
  const capsWithQueryCache = {
    ...innerProbe.capabilities,
    serverQueryCache: true,
    settings: [
      ...innerProbe.capabilities.settings.filter((s) => s.name !== "use_query_cache"),
      Object.freeze({ name: "use_query_cache", value: "0", changeable: true }),
    ],
  };

  const trackedTr: Transport = {
    kind: "mock",
    probe: async () => ({ ...innerProbe, capabilities: capsWithQueryCache }),
    execute: async (req) => {
      execCount++;
      if ("settings" in req.query) seenSettings.push(req.query.settings);
      return baseTr.execute(req);
    },
  };

  const conn = await connect({
    url: "http://cache615.invalid",
    transport: trackedTr,
    databases: ["cache615_db"],
    onEvent: (ev) => events.push(ev),
  });
  try {
    const items = conn.db["cache615_db"]!["items"]!;
    const aapl = items.filter((r) => r["sym"]!.eq("AAPL")).sortBy("id").cached("60s");
    const emptyCached = items.filter((r) => r["sym"]!.eq("NOPE")).cached("60s");

    // Reset counters after connect introspection.
    execCount = 0;
    seenSettings.length = 0;
    events.length = 0;

    // 1. scalar() honors .cached() (sends use_query_cache=1, caches in memory, bypass/refresh, invalidation)
    assert.equal(await aapl.select("val").scalar("val"), 100n);
    assert.equal(execCount, 1);
    assert.ok(seenSettings.at(-1)!.some(([k, v]) => k === "use_query_cache" && v === "1"), "scalar() must send use_query_cache=1");
    assert.equal(events.filter((e) => e.type === "end").at(-1)?.cache, "none");

    assert.equal(await aapl.select("val").scalar("val"), 100n);
    assert.equal(execCount, 1, "second cached scalar() must hit memory cache");
    assert.equal(events.filter((e) => e.type === "end").at(-1)?.cache, "memory");

    // scalar({ cache: "bypass" }) & { cache: false } skip client cache AND omit use_query_cache=1
    assert.equal(await aapl.select("val").scalar("val", { cache: "bypass" }), 100n);
    assert.equal(execCount, 2);
    assert.equal(seenSettings.at(-1)!.some(([k]) => k === "use_query_cache"), false, "bypass must omit use_query_cache");
    assert.equal(await aapl.select("val").scalar("val", { cache: false }), 100n);
    assert.equal(execCount, 3);

    // scalar({ cache: "refresh" }) re-executes and keeps cache populated
    assert.equal(await aapl.select("val").scalar("val", { cache: "refresh" }), 100n);
    assert.equal(execCount, 4);
    assert.equal(await aapl.select("val").scalar("val"), 100n);
    assert.equal(execCount, 4);

    // 2. count() honors .cached() (including invalidation by original frame's planHash!)
    assert.equal(await aapl.count(), 2n);
    assert.equal(execCount, 5);
    assert.ok(seenSettings.at(-1)!.some(([k, v]) => k === "use_query_cache" && v === "1"), "count() must send use_query_cache=1");
    assert.equal(await aapl.count(), 2n);
    assert.equal(execCount, 5, "second cached count() must hit memory cache");
    assert.equal(events.filter((e) => e.type === "end").at(-1)?.cache, "memory");

    // Invalidate by original frame's planHash -> count() misses and re-executes!
    conn.cache.invalidate({ planHash: aapl.sql().planHash });
    assert.equal(await aapl.count(), 2n);
    assert.equal(execCount, 6, "invalidate({ planHash }) must evict cached count()");

    // 3. exists() honors .cached() (both true and false results!)
    assert.equal(await aapl.exists(), true);
    assert.equal(execCount, 7);
    assert.ok(seenSettings.at(-1)!.some(([k, v]) => k === "use_query_cache" && v === "1"), "exists() must send use_query_cache=1");
    assert.equal(await aapl.exists(), true);
    assert.equal(execCount, 7, "second cached exists() (true) must hit memory cache");
    assert.equal(events.filter((e) => e.type === "end").at(-1)?.cache, "memory");

    assert.equal(await emptyCached.exists(), false);
    assert.equal(execCount, 8);
    assert.equal(await emptyCached.exists(), false);
    assert.equal(execCount, 8, "second cached exists() (false) must hit memory cache");
    assert.equal(await emptyCached.exists({ cache: "bypass" }), false);
    assert.equal(execCount, 9);
    assert.equal(seenSettings.at(-1)!.some(([k]) => k === "use_query_cache"), false);

    // 4. toArrow() honors .cached(), reports cache stats, and isolates returned Uint8Array buffers against transfer/detach & mutation!
    const arrow1 = await aapl.toArrow();
    assert.equal(execCount, 10);
    assert.ok(arrow1.byteLength > 0);
    assert.ok(seenSettings.at(-1)!.some(([k, v]) => k === "use_query_cache" && v === "1"), "toArrow() must send use_query_cache=1");
    assert.equal(events.filter((e) => e.type === "end").at(-1)?.cache, "none");

    // Mutate AND detach arrow1's ArrayBuffer via structuredClone transfer!
    const origByte0 = arrow1[0]!;
    arrow1[0] = origByte0 ^ 0xff;
    const transferred = structuredClone(arrow1, { transfer: [arrow1.buffer] });
    assert.equal(arrow1.byteLength, 0, "arrow1 buffer should now be detached");
    assert.ok(transferred.byteLength > 0);

    // Second cached toArrow() must STILL hit memory cache and return intact, un-mutated, non-detached ArrowStream bytes!
    const arrow2 = await aapl.toArrow();
    assert.equal(execCount, 10, "second cached toArrow() must hit memory cache");
    assert.equal(events.filter((e) => e.type === "end").at(-1)?.cache, "memory");
    assert.equal(arrow2.byteLength, transferred.byteLength);
    assert.equal(arrow2[0], origByte0, "mutating first toArrow() buffer must not corrupt cached bytes");
    assert.equal(checkArrowFraming(arrow2), null, "cached toArrow() must return valid ArrowStream framing");

    // toArrow({ cache: "bypass" }) omits use_query_cache and hits transport
    const arrowBypass = await aapl.toArrow({ cache: "bypass" });
    assert.equal(execCount, 11);
    assert.equal(seenSettings.at(-1)!.some(([k]) => k === "use_query_cache"), false);
    assert.equal(checkArrowFraming(arrowBypass), null);

    // 5. stream() honors .cached() (sends use_query_cache=1, caches on full completion, hits memory cache on retry, does NOT cache on early break!)
    conn.cache.clear();
    const drain = async (it: AsyncIterable<import("../spec/contracts.ts").Table>) => {
      const batches: import("../spec/contracts.ts").Table[] = [];
      for await (const b of it) batches.push(b);
      return batches;
    };

    const s1 = await drain(aapl.stream());
    assert.equal(execCount, 12);
    assert.ok(seenSettings.at(-1)!.some(([k, v]) => k === "use_query_cache" && v === "1"), "stream() must send use_query_cache=1");
    assert.equal(s1.reduce((sum, b) => sum + b.numRows, 0), 2);
    // Detach yielded batch from live stream: cached table must remain intact!
    s1[0]!.detach();

    const s2 = await drain(aapl.stream());
    assert.equal(execCount, 12, "second cached stream() must hit memory cache");
    assert.equal(s2.length, 1);
    assert.equal(s2[0]!.numRows, 2);
    assert.equal(s2[0]!.meta.cache, "memory");
    assert.equal(events.filter((e) => e.type === "end").at(-1)?.operation, "stream");
    assert.equal(events.filter((e) => e.type === "end").at(-1)?.cache, "memory");

    // stream({ cache: "bypass" }) bypasses cache and omits use_query_cache
    const sBypass = await drain(aapl.stream({ cache: "bypass" }));
    assert.equal(execCount, 13);
    assert.equal(seenSettings.at(-1)!.some(([k]) => k === "use_query_cache"), false);
    assert.equal(sBypass.reduce((sum, b) => sum + b.numRows, 0), 2);

    // Early break out of Arrow stream must NOT populate cache!
    let multiCalls = 0;
    const multiConn = buildConnection(
      { snapshotVersion: "0.5", serverVersion: "26.12.0.0", pulledAt: "2026-12-24T00:00:00Z", catalogVersion: versionOf([]), tables: [], dictionaries: [] },
      defaultCapabilities({ codec: "arrow_uncompressed", serverQueryCache: true }),
      {
        kind: "mock",
        probe: async () => ({ capabilities: defaultCapabilities({ codec: "arrow_uncompressed", serverQueryCache: true }) }),
        execute: async () => {
          multiCalls++;
          return {
            codec: "arrow_uncompressed",
            batches: (async function* () {
              // Emit a single valid ArrowStream split across 2 chunks
              const full = makeArrowBytes([1, 2, 3, 4]);
              yield full.subarray(0, 64);
              yield full.subarray(64);
            })(),
          };
        },
      },
    );
    const mf = multiConn.attach(tableRef("default", "nums", { n: t.UInt32 }).select("n")).cached("60s");
    for await (const _b of mf.stream()) {
      break;
    }
    assert.equal(multiCalls, 1);
    assert.equal(multiConn.cache.stats().entries, 0, "early break in stream() must not populate cache");
    const fullAfterBreak = await drain(mf.stream());
    assert.equal(multiCalls, 2);
    assert.equal(fullAfterBreak.reduce((s, b) => s + b.numRows, 0), 4);
    assert.equal(multiConn.cache.stats().entries, 1);
    await multiConn.disconnect();

    // Cache stats & invalidation by alias cover all entries cleanly.
    const hitsBeforeClear = conn.cache.stats().hits;
    assert.ok(hitsBeforeClear >= 5, `expected >= 5 cache hits across all terminals, got ${hitsBeforeClear}`);
    assert.ok(conn.cache.invalidate({ alias: "cache615_db.items" }) >= 1);
    assert.equal(conn.cache.stats().entries, 0);
  } finally {
    await conn.disconnect();
  }
});

test("L9, L11 [fixture]: in-flight dedup aborting one caller never cancels other active callers and still populates cache (#615)", async () => {
  const tbl = tableRef("default", "nums", { n: t.UInt32 });
  const arrowPayload = makeArrowBytes([7, 8, 9]);
  const probeSettings: readonly (readonly [string, string, 0 | 1])[] = [
    ["readonly", "0", 1],
    ["wait_end_of_query", "0", 0],
    ["output_format_arrow_compression_method", "none", 0],
    ["cancel_http_readonly_queries_on_client_close", "0", 1],
  ];
  const baseMock = createMockClickHouseFetch(probeSettings);

  let dataFetchCalls = 0;
  let upstreamAbortedCount = 0;
  let killCount = 0;
  let releaseFetch!: () => void;
  let holdNextFetch = true;

  const slowFetch: typeof globalThis.fetch = async (input, init) => {
    const sql = typeof init?.body === "string" ? init.body : "";
    if (sql.includes("system.settings") || sql.includes("currentDatabase()") || sql.includes("FROM system.tables") || sql.includes("FROM system.columns") || sql.includes("FROM system.functions") || sql.includes("FROM system.aggregate_function_combinators")) {
      return baseMock.mockFetch(input, init);
    }
    if (sql.startsWith("KILL QUERY")) {
      killCount++;
      return new Response("", { status: 200 });
    }
    dataFetchCalls++;
    if (holdNextFetch) {
      await new Promise<void>((resolve, reject) => {
        releaseFetch = resolve;
        init?.signal?.addEventListener(
          "abort",
          () => {
            upstreamAbortedCount++;
            reject(init.signal?.reason ?? new DOMException("Aborted", "AbortError"));
          },
          { once: true },
        );
      });
    }
    return new Response(Buffer.from(arrowPayload), { status: 200 });
  };

  const conn = await connect({
    url: "http://127.0.0.1:8123",
    retry: false,
    fetch: slowFetch,
  });
  try {
    const q = conn.attach(tbl.select("n")).cached("60s");

    // 1. Caller A passes acA.signal, Caller B passes NO signal.
    //    Caller A aborts -> ONLY Caller A rejects; HTTP fetch stays alive; Caller B succeeds AND cache is populated!
    const acA = new AbortController();
    const pA = q.collect({ signal: acA.signal });
    const pB = q.collect();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(dataFetchCalls, 1, "concurrent identical collect() calls must deduplicate");

    acA.abort(new Error("cancel-A"));
    await assert.rejects(() => pA, (e: unknown) => e instanceof ChdfError && e.code === "E-ABORTED");
    assert.equal(upstreamAbortedCount, 0, "aborting Caller A must not abort shared HTTP fetch");
    assert.equal(killCount, 0, "aborting Caller A must not fire KILL QUERY while Caller B is active");

    releaseFetch();
    const resB = await pB;
    assert.equal(resB.numRows, 3);
    assert.deepEqual([...resB.col("n")], [7, 8, 9]);
    assert.equal(resB.meta.cache, "inflight");

    // Even though leader Caller A aborted, completed upstream result MUST be stored in memory cache!
    const resC = await q.collect();
    assert.equal(resC.meta.cache, "memory");
    assert.equal(dataFetchCalls, 1, "Caller C must hit memory cache without extra HTTP call");

    // 2. When ALL subscribers abort, upstream HTTP fetch IS aborted and KILL QUERY fires!
    conn.cache.clear();
    const ac1 = new AbortController();
    const ac2 = new AbortController();
    const p1 = q.collect({ signal: ac1.signal });
    const p2 = q.collect({ signal: ac2.signal });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(dataFetchCalls, 2);

    ac1.abort();
    await assert.rejects(() => p1, (e: unknown) => e instanceof ChdfError && e.code === "E-ABORTED");
    assert.equal(upstreamAbortedCount, 0);

    ac2.abort();
    await assert.rejects(() => p2, (e: unknown) => e instanceof ChdfError && e.code === "E-ABORTED");
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(upstreamAbortedCount, 1, "upstream HTTP fetch must abort when last subscriber aborts");
    assert.equal(killCount, 1, "KILL QUERY must fire once all subscribers abort");

    // Subsequent request starts fresh and succeeds.
    holdNextFetch = false;
    const fresh = await q.collect();
    assert.equal(fresh.numRows, 3);
    assert.equal(dataFetchCalls, 3);
  } finally {
    await conn.disconnect();
  }
});

test("L8, L10 [fixture]: connectFromEnv() honors CHDF_SNAPSHOT and comma-separated CHDF_DATABASE, and Frame.show() defaults to 20 rows (#626, decision 0217)", async () => {
  const { mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const work = mkdtempSync(join(tmpdir(), "chdf-626-env-"));
  const envKeys = ["CHDF_URL", "CHDF_USER", "CHDF_PASSWORD", "CHDF_KEY", "CHDF_TOKEN", "CHDF_DATABASE", "CHDF_SNAPSHOT"] as const;
  const savedEnv: Record<string, string | undefined> = {};
  for (const k of envKeys) savedEnv[k] = process.env[k];
  const clearEnv = () => {
    for (const k of envKeys) delete process.env[k];
  };

  try {
    const snapTables: CatalogSnapshot["tables"] = [
      {
        database: "snap_db",
        table: "orders",
        engine: "MergeTree",
        sortingKey: ["id"],
        primaryKey: ["id"],
        columns: [
          {
            name: "id",
            position: 1,
            typeText: "UInt64",
            dtype: { kind: "int", bits: 64, signed: false },
            keys: { sorting: true, primary: true, partition: false, sampling: false },
            domain: {},
          },
        ],
        constraints: [],
        roles: { inferred: {}, annotated: {} },
      },
    ];
    const snapObj: CatalogSnapshot = {
      snapshotVersion: "0.5",
      serverVersion: "26.11.7.10",
      pulledAt: "2026-12-24T00:00:00Z",
      catalogVersion: versionOf(snapTables),
      tables: snapTables,
      dictionaries: [],
    };
    const snapPath = join(work, "catalog.json");
    writeFileSync(snapPath, JSON.stringify(snapObj), "utf8");
    const badJsonPath = join(work, "bad.json");
    writeFileSync(badJsonPath, "{ not json", "utf8");

    const mock = createMockClickHouseFetch([]);
    const seenUrls: string[] = [];
    const seenBodies: string[] = [];
    const recordingFetch: typeof fetch = async (input, init) => {
      seenUrls.push(String(input));
      seenBodies.push(typeof init?.body === "string" ? init.body : "");
      return mock.mockFetch(input, init);
    };

    // 1. CHDF_SNAPSHOT loads committed snapshot and skips live system.tables introspection
    clearEnv();
    process.env["CHDF_URL"] = "https://snap.example.invalid:8443";
    process.env["CHDF_SNAPSHOT"] = snapPath;
    const snapConn = await connectFromEnv({ fetch: recordingFetch, retry: false });
    assert.deepEqual(
      snapConn.info().tables.map((tb) => `${tb.database}.${tb.table}`),
      ["snap_db.orders"],
    );
    assert.ok(!seenBodies.some((b) => b.includes("FROM system.tables")), "CHDF_SNAPSHOT must skip live system.tables introspection");
    await snapConn.disconnect();

    // Explicit { snapshot } overrides CHDF_SNAPSHOT (even if CHDF_SNAPSHOT points to a missing file)
    process.env["CHDF_SNAPSHOT"] = join(work, "missing.json");
    const explicitSnapConn = await connectFromEnv({ snapshot: snapObj, fetch: recordingFetch, retry: false });
    assert.equal(explicitSnapConn.info().tables[0]?.table, "orders");
    await explicitSnapConn.disconnect();

    // Missing or malformed CHDF_SNAPSHOT throws E-TYPE
    await assert.rejects(
      () => connectFromEnv({ fetch: recordingFetch, retry: false }),
      (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE" && /CHDF_SNAPSHOT/.test(e.message),
    );
    process.env["CHDF_SNAPSHOT"] = badJsonPath;
    await assert.rejects(
      () => connectFromEnv({ fetch: recordingFetch, retry: false }),
      (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE" && /CHDF_SNAPSHOT/.test(e.message),
    );

    // 2. Comma-separated CHDF_DATABASE splits into databases: ["db_one", "db_two"] without sending invalid database= URL param
    clearEnv();
    process.env["CHDF_URL"] = "https://multi.example.invalid:8443";
    process.env["CHDF_DATABASE"] = "db_one, db_two, db_one";
    seenUrls.length = 0;
    seenBodies.length = 0;
    const multiConn = await connectFromEnv({ fetch: recordingFetch, retry: false });
    assert.ok(!seenUrls.some((u) => u.includes("database=db_one")), "multi-DB CHDF_DATABASE must not pass comma string as single database= param");
    const tablesQuery = seenBodies.find((b) => b.includes("FROM system.tables")) ?? "";
    const tablesIdx = seenBodies.findIndex((b) => b.includes("FROM system.tables"));
    assert.ok(tablesQuery.length > 0 && tablesIdx >= 0);
    assert.ok(seenUrls[tablesIdx]!.includes("db_one") && seenUrls[tablesIdx]!.includes("db_two"), `expected both DBs in introspection params: ${seenUrls[tablesIdx]}`);
    await multiConn.disconnect();

    // Explicit { databases } overrides CHDF_DATABASE without leaking single-db env var
    process.env["CHDF_DATABASE"] = "ignored_db";
    seenUrls.length = 0;
    const overrideMulti = await connectFromEnv({ databases: ["explicit_a", "explicit_b"], fetch: recordingFetch, retry: false });
    assert.ok(!seenUrls.some((u) => u.includes("ignored_db")));
    await overrideMulti.disconnect();

    // 3. Frame.show() defaults to 20 rows (LIMIT 21), matching LocalFrame.show() and CLI
    const eng = getSharedTransportEngine();
    eng.exec("CREATE DATABASE IF NOT EXISTS show626_db");
    eng.exec("DROP TABLE IF EXISTS show626_db.nums");
    eng.exec("CREATE TABLE show626_db.nums (n UInt32) ENGINE = MergeTree ORDER BY n");
    eng.exec("INSERT INTO show626_db.nums SELECT number FROM numbers(30)");
    const liveConn = await connect({ url: "http://127.0.0.1:8123", transport: eng.transport(), databases: ["show626_db"] });
    const origLog = console.log;
    console.log = () => {};
    try {
      const tbl = liveConn.db["show626_db"]!["nums"]!;
      const shown = await tbl.sortBy("n").show();
      assert.equal(shown.numRows, 20, "Frame.show() default must return 20 rows");
      assert.equal(shown.meta.complete, false);
      const headed = await tbl.sortBy("n").head();
      assert.equal(headed.numRows, 10, "Frame.head() default remains 10 rows");
    } finally {
      console.log = origLog;
      await liveConn.disconnect();
      eng.exec("DROP DATABASE IF EXISTS show626_db");
    }
  } finally {
    for (const k of envKeys) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
    rmSync(work, { recursive: true, force: true });
  }
});

