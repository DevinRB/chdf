// Wire protocol, capability probe, transports, RowBinaryWithNamesAndTypes, and exact results
// (W1 #41, W2 #42; spec §4.1, §5.5, §6.3, §9.1–§9.4; L5, L8/wire).

import assert from "node:assert/strict";
import { test } from "node:test";
import { Session } from "chdb";
import {
  ChdfError,
  connect,
  lit,
  param,
  sql,
  t,
  tableRef,
  wireParams,
  type CompiledQuery,
} from "../src/index.ts";
import { buildCapabilities, buildDoctorReport, defaultCapabilities } from "../src/probe.ts";
import { ColumnImpl, DateValueImpl, DecimalValueImpl, InstantValueImpl, TableImpl } from "../src/result.ts";
import { decodeRowBinary, decodeRowBinaryRaw, parseDtype } from "../src/rowbinary.ts";
import {
  Scheduler,
  createMockTransport,
  findExceptionBlock,
  unframeJsonPackets,
  verifyResponsePayload,
} from "../src/transport.ts";
import {
  MULTIPART_THRESHOLD,
  authHeaders,
  civilDate,
  daysFromCivil,
  encodeHttpRequest,
  instantISO,
  paramText,
  validateBaseUrl,
  validateHeaders,
  validateParamType,
} from "../src/wire.ts";
import { snapshot } from "../dogfood/uses.ts";
import { corpus } from "./corpus.ts";
import { rng } from "./generate.ts";

const session = new Session();

async function chdbRowBinary(query: string, params: Record<string, unknown> = {}): Promise<Uint8Array> {
  if (Object.keys(params).length > 0) {
    // Use queryBind with TSV or format? queryAsync supports RowBinaryWithNamesAndTypes directly.
    // For parameterized tests on chdb we test via HTTP when live server is up, and via wireParams+chdb below.
  }
  const res = await session.queryAsync(query, { format: "RowBinaryWithNamesAndTypes" });
  return new Uint8Array(res.bytes());
}

const emptyMeta = (queryId = "q1") => ({
  queryId,
  planHash: "test",
  complete: true as const,
  order: "arbitrary" as const,
  approximate: [] as const,
  cache: "none" as const,
  advice: [] as const,
  ledger: { laws: [], entries: [] },
});

const LIVE_URL = process.env["CHDF_TEST_HTTP_URL"] ?? "http://127.0.0.1:28141";
async function liveReachable(): Promise<boolean> {
  try {
    const res = await fetch(`${LIVE_URL}/ping`, { signal: AbortSignal.timeout(1000) });
    return res.ok;
  } catch {
    return false;
  }
}

// ---- L5: Exact lossless numerics & all ClickHouse types via RowBinary -------

test("L5 [fixture]: boundary values of every ClickHouse type arrive exact over RowBinaryWithNamesAndTypes without passing through IEEE double", async () => {
  const bytes = await chdbRowBinary(`
    SELECT
      toInt8(-128) AS i8_min,
      toInt8(127) AS i8_max,
      toUInt8(255) AS u8_max,
      toInt16(-32768) AS i16_min,
      toUInt16(65535) AS u16_max,
      toInt32(-2147483648) AS i32_min,
      toUInt32(4294967295) AS u32_max,
      toInt64(-9223372036854775808) AS i64_min,
      toInt64(9223372036854775807) AS i64_max,
      toUInt64(18446744073709551615) AS u64_max,
      toInt128('-170141183460469231731687303715884105728') AS i128_min,
      toUInt128('340282366920938463463374607431768211455') AS u128_max,
      toInt256('-57896044618658097711785492504343953926634992332820282019728792003956564819968') AS i256_min,
      toUInt256('115792089237316195423570985008687907853269984665640564039457584007913129639935') AS u256_max,
      toFloat32(1.5) AS f32,
      toFloat64(-0.0) AS f64_neg_zero,
      toDecimal32('-1234567.89', 2) AS d32,
      toDecimal64('999999999999.123456', 6) AS d64,
      toDecimal128('-1234567890123456789012345678.1234567890', 10) AS d128,
      toDecimal256('12345678901234567890123456789012345678901234567890123456.12345678901234567890', 20) AS d256,
      toDate('1970-01-01') AS d_epoch,
      toDate('2026-01-15') AS d_now,
      toDate32('1960-02-29') AS d32_leap,
      toDateTime('2026-01-15 12:34:56', 'UTC') AS dt,
      toDateTime64('2026-01-15 12:34:56.789123456', 9, 'UTC') AS dt64_ns,
      toDateTime64('1969-12-31 23:59:59.500', 3, 'UTC') AS dt64_pre_epoch,
      toUUID('01020304-0506-0708-090a-0b0c0d0e0f10') AS u,
      toIPv4('192.168.1.2') AS ip4,
      toIPv6('2001:db8::1') AS ip6,
      toIPv6('::') AS ip6_zero,
      toIPv6('::ffff:192.168.1.2') AS ip6_mapped,
      CAST('down', 'Enum8(''up'' = 1, ''down'' = -2)') AS e8,
      CAST('big', 'Enum16(''small'' = -1000, ''big'' = 1000)') AS e16,
      true AS b_true,
      false AS b_false,
      'hello 😀\\0tab\\there\\nline' AS s,
      toFixedString('ab', 4) AS fs,
      toLowCardinality('SPY') AS lc,
      CAST(NULL, 'Nullable(Int64)') AS n_null,
      CAST(42, 'Nullable(Int64)') AS n_val,
      [1, NULL, 3] AS arr,
      map('k1', toUInt64(9007199254740993)) AS mp,
      (toInt32(7), 'tup') AS tup
  `);

  const tbl = decodeRowBinary(bytes, emptyMeta());
  assert.equal(tbl.numRows, 1);

  assert.equal(tbl.col("i8_min").get(0), -128);
  assert.equal(tbl.col("i8_max").get(0), 127);
  assert.equal(tbl.col("u8_max").get(0), 255);
  assert.equal(tbl.col("i16_min").get(0), -32768);
  assert.equal(tbl.col("u16_max").get(0), 65535);
  assert.equal(tbl.col("i32_min").get(0), -2147483648);
  assert.equal(tbl.col("u32_max").get(0), 4294967295);

  // 64-bit, 128-bit, 256-bit integers arrive as exact bigint, never IEEE double.
  assert.equal(tbl.col("i64_min").get(0), -9223372036854775808n);
  assert.equal(tbl.col("i64_max").get(0), 9223372036854775807n);
  assert.equal(tbl.col("u64_max").get(0), 18446744073709551615n);
  assert.equal(tbl.col("i128_min").get(0), -170141183460469231731687303715884105728n);
  assert.equal(tbl.col("u128_max").get(0), 340282366920938463463374607431768211455n);
  assert.equal(tbl.col("i256_min").get(0), -57896044618658097711785492504343953926634992332820282019728792003956564819968n);
  assert.equal(tbl.col("u256_max").get(0), 115792089237316195423570985008687907853269984665640564039457584007913129639935n);

  // Floats
  assert.equal(tbl.col("f32").get(0), 1.5);
  assert.ok(Object.is(tbl.col("f64_neg_zero").get(0), -0));

  // Decimals (Decimal32, Decimal64, Decimal128, Decimal256)
  assert.equal(String(tbl.col("d32").get(0)), "-1234567.89");
  assert.equal(String(tbl.col("d64").get(0)), "999999999999.123456");
  assert.equal(String(tbl.col("d128").get(0)), "-1234567890123456789012345678.1234567890");
  assert.equal(String(tbl.col("d256").get(0)), "12345678901234567890123456789012345678901234567890123456.12345678901234567890");

  // Dates & DateTimes
  assert.equal((tbl.col("d_epoch").get(0) as { toISOString(): string }).toISOString(), "1970-01-01");
  assert.equal((tbl.col("d_now").get(0) as { toISOString(): string }).toISOString(), "2026-01-15");
  assert.equal((tbl.col("d32_leap").get(0) as { toISOString(): string }).toISOString(), "1960-02-29");
  assert.equal((tbl.col("dt").get(0) as { toISOString(): string }).toISOString(), "2026-01-15T12:34:56Z");
  assert.equal((tbl.col("dt64_ns").get(0) as { toISOString(): string }).toISOString(), "2026-01-15T12:34:56.789123456Z");
  assert.equal((tbl.col("dt64_pre_epoch").get(0) as { toISOString(): string }).toISOString(), "1969-12-31T23:59:59.500Z");

  // UUID, IPv4, IPv6, Enums, Bools, Strings, Nested
  assert.equal(tbl.col("u").get(0), "01020304-0506-0708-090a-0b0c0d0e0f10");
  assert.equal(tbl.col("ip4").get(0), "192.168.1.2");
  assert.equal(tbl.col("ip6").get(0), "2001:db8::1");
  assert.equal(tbl.col("ip6_zero").get(0), "::");
  assert.equal(tbl.col("ip6_mapped").get(0), "::ffff:192.168.1.2");
  assert.equal(tbl.col("e8").get(0), "down");
  assert.equal(tbl.col("e16").get(0), "big");
  assert.equal(tbl.col("b_true").get(0), true);
  assert.equal(tbl.col("b_false").get(0), false);
  assert.equal(tbl.col("s").get(0), "hello 😀\0tab\there\nline");
  assert.equal(tbl.col("fs").get(0), "ab\0\0");
  assert.equal(tbl.col("lc").get(0), "SPY");
  assert.equal(tbl.col("n_null").get(0), null);
  assert.equal(tbl.col("n_null").nullCount, 1);
  assert.ok(tbl.col("n_null").validity instanceof Uint8Array);
  assert.equal(tbl.col("n_val").get(0), 42n);
  assert.equal(tbl.col("n_val").nullCount, 0);
  assert.deepEqual(tbl.col("arr").get(0), [1, null, 3]);
  assert.equal((tbl.col("mp").get(0) as Map<string, bigint>).get("k1"), 9007199254740993n);
  assert.deepEqual(tbl.col("tup").get(0), [7, "tup"]);

  // toFloat64Array checked conversion
  assert.throws(() => tbl.col("i64_max").toFloat64Array(), (e: unknown) => e instanceof ChdfError && e.code === "E-CODEC-LOSSY");
  assert.throws(() => tbl.col("u256_max").toFloat64Array(), (e: unknown) => e instanceof ChdfError && e.code === "E-CODEC-LOSSY");
  assert.throws(() => tbl.col("d64").toFloat64Array(), (e: unknown) => e instanceof ChdfError && e.code === "E-CODEC-LOSSY");
  assert.throws(() => tbl.col("d128").toFloat64Array(), (e: unknown) => e instanceof ChdfError && e.code === "E-CODEC-LOSSY");
  assert.throws(() => tbl.col("s").toFloat64Array(), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
  const lossy = tbl.col("i64_max").toFloat64Array({ allowPrecisionLoss: true });
  assert.equal(lossy.length, 1);
  assert.ok(Number.isFinite(lossy[0]!));
  assert.equal(tbl.col("d32").toFloat64Array()[0], -1234567.89);
  assert.equal(tbl.col("d64").toFloat64Array({ allowPrecisionLoss: true })[0], 999999999999.1234);
  const safeF64 = tbl.col("i32_min").toFloat64Array();
  assert.equal(safeF64[0], -2147483648);
  const withNull = tbl.col("n_null").toFloat64Array();
  assert.ok(Number.isNaN(withNull[0]!));

  // High-scale exact vs lossy Decimals over RowBinary (#524)
  const decBytes = await chdbRowBinary(`
    SELECT
      toDecimal64('0.5', 18) AS d18_half,
      toDecimal64('0.500000000000000001', 18) AS d18_lossy,
      toDecimal64('1.0', 17) AS d17_one,
      toDecimal128('1.0', 18) AS d38_one,
      toDecimal128('12.5', 18) AS d38_exact,
      toDecimal128('1.000000000000000001', 18) AS d38_lossy,
      toDecimal128('12345678901234567890.123456789012345678', 18) AS d38_big,
      toDecimal64('0.10', 2) AS d_point_one
  `);
  const decTbl = decodeRowBinary(decBytes, emptyMeta());
  assert.equal(decTbl.col("d18_half").toFloat64Array()[0], 0.5);
  assert.equal(decTbl.col("d17_one").toFloat64Array()[0], 1.0);
  assert.equal(decTbl.col("d38_one").toFloat64Array()[0], 1.0);
  assert.equal(decTbl.col("d38_exact").toFloat64Array()[0], 12.5);
  assert.equal(decTbl.col("d_point_one").toFloat64Array()[0], 0.1);
  assert.throws(() => decTbl.col("d18_lossy").toFloat64Array(), (e: unknown) => e instanceof ChdfError && e.code === "E-CODEC-LOSSY");
  assert.equal(decTbl.col("d18_lossy").toFloat64Array({ allowPrecisionLoss: true })[0], 0.5);
  assert.throws(() => decTbl.col("d38_lossy").toFloat64Array(), (e: unknown) => e instanceof ChdfError && e.code === "E-CODEC-LOSSY");
  assert.equal(decTbl.col("d38_lossy").toFloat64Array({ allowPrecisionLoss: true })[0], 1.0);
  assert.throws(() => decTbl.col("d38_big").toFloat64Array(), (e: unknown) => e instanceof ChdfError && e.code === "E-CODEC-LOSSY");
  assert.equal(decTbl.col("d38_big").toFloat64Array({ allowPrecisionLoss: true })[0], Number("12345678901234567890.123456789012345678"));

  // rows() iterator
  const rows = [...tbl.rows()];
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!["u64_max"], 18446744073709551615n);

  // detach() transfers buffers and invalidates every table and column access (E-DETACHED)
  const colRef = tbl.col("i64_max");
  const buffers = tbl.detach();
  assert.ok(buffers.length > 0);
  assert.throws(() => tbl.numRows, (e: unknown) => e instanceof ChdfError && e.code === "E-DETACHED");
  assert.throws(() => tbl.columns, (e: unknown) => e instanceof ChdfError && e.code === "E-DETACHED");
  assert.throws(() => tbl.col("i64_max"), (e: unknown) => e instanceof ChdfError && e.code === "E-DETACHED");
  assert.throws(() => [...tbl.rows()], (e: unknown) => e instanceof ChdfError && e.code === "E-DETACHED");
  assert.throws(() => tbl.detach(), (e: unknown) => e instanceof ChdfError && e.code === "E-DETACHED");
  assert.throws(() => colRef.get(0), (e: unknown) => e instanceof ChdfError && e.code === "E-DETACHED");
  assert.throws(() => colRef.toFloat64Array(), (e: unknown) => e instanceof ChdfError && e.code === "E-DETACHED");
  assert.throws(() => colRef.storage, (e: unknown) => e instanceof ChdfError && e.code === "E-DETACHED");
});

// ---- L8/wire: Parameter encoding fuzz corpus & request safety ---------------

test("L8/wire [property]: hostile strings, fuzz corpus, and generated values round-trip on the wire without splicing", async () => {
  const random = rng(20261130);
  const hostileStrings = [
    ...corpus,
    "",
    "\\N",
    "\\\\N",
    "'",
    "''",
    "\\'",
    "\\",
    "\0",
    "\t\n\r\b\f",
    "'; DROP TABLE users; --",
    "{injected:String}",
    "😀\0\n\\N'\"",
  ];
  // Add 60 generated adversarial strings mixing escape characters, quotes, NUL, and unicode.
  const alphabet = ["a", "'", '"', "\\", "\n", "\t", "\r", "\0", "N", "{", "}", ";", "😀", "δ", " "];
  for (let i = 0; i < 60; i++) {
    const len = 1 + Math.floor(random() * 24);
    let s = "";
    for (let j = 0; j < len; j++) s += alphabet[Math.floor(random() * alphabet.length)]!;
    hostileStrings.push(s);
  }

  // Every string escapes cleanly without unescaped control chars and never collides with NULL `\N`.
  for (const s of hostileStrings) {
    const wire = paramText(s);
    assert.notEqual(wire, "\\N", `string ${JSON.stringify(s)} must never encode as SQL NULL \\N`);
    assert.ok(!/[\t\n\r\0\b\f]/.test(wire), `unescaped control character in ${JSON.stringify(wire)}`);
  }
  assert.equal(paramText(null), "\\N");

  // Type grammar validation rejects any injection attempt in parameter type strings.
  assert.doesNotThrow(() => validateParamType("Array(Tuple(Int64, Nullable(String)))"));
  assert.throws(() => validateParamType("String); DROP TABLE x; --"), /E-IR|E-TYPE/);
  assert.throws(() => validateParamType("Int64 + 1"), /E-IR|E-TYPE/);

  // Base URL validation refuses query strings and embedded credentials (§9.2).
  assert.throws(() => validateBaseUrl("http://127.0.0.1:8123/?user=default"), /E-TYPE/);
  assert.throws(() => validateBaseUrl("http://user:pass@127.0.0.1:8123"), /E-TYPE/);
  assert.throws(() => validateBaseUrl("ftp://127.0.0.1:8123"), /E-TYPE/);

  // Multipart threshold switches to FormData when encoded URL exceeds threshold (§9.2).
  const baseUrl = validateBaseUrl("http://127.0.0.1:8123");
  const smallReq = await encodeHttpRequest({ baseUrl, sql: "SELECT {s:String}", params: { s: "ok" }, auth: { basic: { user: "u", password: "p" } } });
  assert.equal(smallReq.multipart, false);
  assert.equal(smallReq.redirect, "error");
  assert.ok(smallReq.headers["authorization"]?.startsWith("Basic "));
  const bigVal = "x".repeat(MULTIPART_THRESHOLD + 100);
  const bigReq = await encodeHttpRequest({ baseUrl, sql: "SELECT {s:String}", params: { s: bigVal } });
  assert.equal(bigReq.multipart, true);
  assert.equal(bigReq.url, "http://127.0.0.1:8123/");
  assert.ok(bigReq.body instanceof FormData);

  // Multipart with queryId keeps ?query_id=... on the URL (avoiding bare POST / -> 302 /play redirects)
  // without duplicating query_id in FormData, while keeping query + settings + param_* in FormData.
  const playBase = validateBaseUrl("https://play.clickhouse.com");
  const mpQueryId = await encodeHttpRequest({
    baseUrl: playBase,
    sql: "SELECT {s:String}",
    params: { s: bigVal },
    settings: { wait_end_of_query: "1" },
    queryId: "q/123&a=b",
  });
  assert.equal(mpQueryId.multipart, true);
  assert.equal(mpQueryId.redirect, "error");
  assert.equal(mpQueryId.url, "https://play.clickhouse.com/?query_id=q%2F123%26a%3Db");
  assert.ok(mpQueryId.body instanceof FormData);
  assert.equal(mpQueryId.body.has("query_id"), false);
  assert.equal(mpQueryId.body.get("query"), "SELECT {s:String}");
  assert.equal(mpQueryId.body.get("param_s"), bigVal);
  assert.equal(mpQueryId.body.get("wait_end_of_query"), "1");

  // Multipart without queryId keeps ?wait_end_of_query=1 on the URL when present in settings, omitting it from FormData.
  const mpWait = await encodeHttpRequest({
    baseUrl: playBase,
    sql: "SELECT {s:String}",
    params: { s: bigVal },
    settings: { wait_end_of_query: "1", max_threads: "2" },
  });
  assert.equal(mpWait.multipart, true);
  assert.equal(mpWait.redirect, "error");
  assert.equal(mpWait.url, "https://play.clickhouse.com/?wait_end_of_query=1");
  assert.ok(mpWait.body instanceof FormData);
  assert.equal(mpWait.body.has("wait_end_of_query"), false);
  assert.equal(mpWait.body.get("max_threads"), "2");
  assert.equal(mpWait.body.get("query"), "SELECT {s:String}");
  assert.equal(mpWait.body.get("param_s"), bigVal);

  // Calendar round-trip arithmetic check (L5, L10, §9.2).
  for (const days of [-25000n, -1n, 0n, 1n, 18321n, 20468n, 50000n]) {
    const d = civilDate(days);
    assert.equal(daysFromCivil(d.year, d.month, d.day), days);
  }
  assert.equal(instantISO(-500n, 3), "1969-12-31T23:59:59.500Z");

  // If live ClickHouse HTTP server is running, round-trip every valid UTF-8 hostile string directly over HTTP!
  if (await liveReachable()) {
    const liveBase = validateBaseUrl(LIVE_URL);
    const validUtf8 = hostileStrings.filter((s) => !/[\uD800-\uDFFF]/.test(s));
    for (const s of validUtf8.slice(0, 50)) {
      const req = await encodeHttpRequest({
        baseUrl: liveBase,
        sql: "SELECT {v:String} AS v FORMAT RowBinaryWithNamesAndTypes",
        params: { v: s },
        settings: { wait_end_of_query: "1" },
      });
      const res = await fetch(req.url, { method: req.method, headers: req.headers, body: req.body, redirect: req.redirect });
      assert.equal(res.status, 200, `failed for ${JSON.stringify(s)}`);
      const tbl = decodeRowBinary(new Uint8Array(await res.arrayBuffer()), emptyMeta());
      assert.equal(tbl.col("v").get(0), s, `round-trip mismatch for ${JSON.stringify(s)}`);
    }
    const mpLiveId = `chdf-wire-mp-${process.pid}`;
    const mpLive = await encodeHttpRequest({
      baseUrl: liveBase,
      sql: "SELECT {v:String} AS v FORMAT RowBinaryWithNamesAndTypes",
      params: { v: bigVal },
      settings: { wait_end_of_query: "1" },
      queryId: mpLiveId,
    });
    assert.equal(mpLive.multipart, true);
    assert.ok(mpLive.url.endsWith(`?query_id=${encodeURIComponent(mpLiveId)}`));
    const mpRes = await fetch(mpLive.url, { method: mpLive.method, headers: mpLive.headers, body: mpLive.body, redirect: mpLive.redirect });
    assert.equal(mpRes.status, 200);
    assert.equal(mpRes.headers.get("x-clickhouse-query-id"), mpLiveId);
    const mpTbl = decodeRowBinary(new Uint8Array(await mpRes.arrayBuffer()), emptyMeta());
    assert.equal(mpTbl.col("v").get(0), bigVal);
  }
});

// ---- W1: Mock transport, attach(), scheduler, and §9.4 failure detection ----

test("W1: mock transport runs connect(), attach(), collect(), doctor(), disconnect() with zero network", async () => {
  const payload = await chdbRowBinary("SELECT toUInt32(7) AS n, 'ok' AS s");
  const seenQueries: CompiledQuery[] = [];
  const transport = createMockTransport({
    catalog: snapshot,
    execute: (req) => {
      seenQueries.push(req.query as CompiledQuery);
      return payload;
    },
  });

  const conn = await connect({ url: "http://mock.invalid", transport });
  assert.equal(conn.capabilities.serverVersion, "26.11.0.0");
  const doc = conn.doctor();
  assert.ok(doc.text.includes("ClickHouse"));
  assert.equal(conn.capabilities.overflow.length, 10);

  // Offline frame attached to connection keeps bindings and runs cleanly.
  const offline = tableRef("probe", "listed", { n: t.UInt32, s: t.String })
    .filter((r) => r.n.gt(param("min")))
    .bind({ min: 5 });
  const attached = conn.attach(offline);
  const result = await attached.collect();
  assert.equal(result.numRows, 1);
  assert.equal(result.col("n").get(0), 7);
  assert.equal(result.col("s").get(0), "ok");
  assert.equal(result.meta.complete, true);
  assert.equal(result.meta.schemaDrift, undefined);
  assert.equal(seenQueries.length, 1);
  assert.equal(seenQueries[0]!.params.find((p) => p.name === "min")?.value, "5");

  // Schema drift (§6.2) is reported when server returns a different type than the offline frame expected.
  const drifted = conn.attach(tableRef("probe", "listed", { n: t.Int64, s: t.String }));
  const driftedRes = await drifted.collect();
  assert.deepEqual(driftedRes.meta.schemaDrift, [{ column: "n", expected: "Int64", actual: "UInt32" }]);

  // In-flight deduplication returns cache: "inflight" to the coalesced caller (§9.7, §11.2).
  let slowCalls = 0;
  const slowTransport = createMockTransport({
    catalog: snapshot,
    execute: async () => {
      slowCalls++;
      await new Promise((r) => setTimeout(r, 25));
      return payload;
    },
  });
  const slowConn = await connect({ url: "http://mock.invalid", transport: slowTransport });
  const slowFrame = slowConn.attach(offline);
  const [firstRes, secondRes] = await Promise.all([slowFrame.collect(), slowFrame.collect()]);
  assert.equal(slowCalls, 1);
  assert.equal(firstRes.meta.cache, "none");
  assert.equal(secondRes.meta.cache, "inflight");
  assert.equal(secondRes.col("n").get(0), 7);
  await slowConn.disconnect();

  // UnopenedTable outside eager scope throws E-UNOPENED on verbs until open().
  const lazy = conn.table("other_db", "unopened_tbl");
  assert.equal(lazy.opened, false);
  assert.throws(() => (lazy as unknown as { limit(n: number): unknown }).limit(1), (e: unknown) => e instanceof ChdfError && e.code === "E-UNOPENED");

  // Disconnecting rejects further execution with E-OFFLINE.
  await conn.disconnect();
  await assert.rejects(() => attached.collect(), (e: unknown) => e instanceof ChdfError && e.code === "E-OFFLINE");
});

test("W1: §9.4 failure detection catches HTTP errors, HTTP 200 exception headers, framed exceptions, tag blocks, RowBinary truncation, and summary mismatch", async () => {
  const validRb = await chdbRowBinary("SELECT toUInt32(1) AS a");
  const enc = new TextEncoder();

  // Rule 3: HTTP 500
  assert.throws(
    () => verifyResponsePayload({
      status: 500,
      exceptionCodeHeader: "62",
      exceptionTagHeader: null,
      summaryHeader: null,
      body: enc.encode("Code: 62. DB::Exception: Syntax error"),
      codec: "row_binary",
      framed: false,
      queryId: "q3",
    }),
    (e: unknown) => e instanceof ChdfError && e.code === "E-SERVER" && e.server?.code === 62,
  );

  // Rule 3: HTTP 200 with X-ClickHouse-Exception-Code header
  assert.throws(
    () => verifyResponsePayload({
      status: 200,
      exceptionCodeHeader: "395",
      exceptionTagHeader: null,
      summaryHeader: null,
      body: enc.encode("Code: 395. DB::Exception: boom"),
      codec: "row_binary",
      framed: false,
      queryId: "q3b",
    }),
    (e: unknown) => e instanceof ChdfError && e.code === "E-SERVER" && e.server?.code === 395,
  );

  // Rule 4: JSONEachPacketBase64 exception packet and missing terminal progress packet
  const framedErr = enc.encode('{"packet":"exception","exception":"Code: 395. DB::Exception: boom"}\n');
  assert.throws(
    () => verifyResponsePayload({ status: 200, exceptionCodeHeader: null, exceptionTagHeader: null, summaryHeader: null, body: framedErr, codec: "row_binary", framed: true, queryId: "q4a" }),
    (e: unknown) => e instanceof ChdfError && e.code === "E-SERVER" && e.server?.code === 395,
  );
  const framedNoProgress = enc.encode('{"packet":"data","data":"AAAA"}\n');
  assert.throws(
    () => verifyResponsePayload({ status: 200, exceptionCodeHeader: null, exceptionTagHeader: null, summaryHeader: null, body: framedNoProgress, codec: "row_binary", framed: true, queryId: "q4b" }),
    (e: unknown) => e instanceof ChdfError && e.code === "E-STREAM-TRUNCATED",
  );
  const b64 = Buffer.from(validRb).toString("base64");
  const framedOk = enc.encode(`{"packet":"data","data":"${b64}"}\n{"packet":"progress","progress":{"result_rows":"1","read_rows":"1","elapsed_ns":"1000000"}}\n`);
  const parsedFrame = unframeJsonPackets(framedOk);
  assert.equal(parsedFrame.exception, null);
  assert.equal(parsedFrame.finalResultRows, 1);
  assert.equal(parsedFrame.progress.length, 1);

  // Rule 5: Exception tag block with tag header and without tag header (structural)
  const msg = "Code: 241. DB::Exception: Memory limit exceeded\n";
  const tag = "abcdefgh12345678";
  const tagged = enc.encode(`partial\r\n__exception__\r\n${tag}\r\n${msg}${msg.length} ${tag}\r\n__exception__\r\n`);
  assert.equal(findExceptionBlock(tagged, tag)?.lengthOk, true);
  assert.equal(findExceptionBlock(tagged, null)?.lengthOk, true);
  assert.throws(
    () => verifyResponsePayload({ status: 200, exceptionCodeHeader: null, exceptionTagHeader: tag, summaryHeader: null, body: tagged, codec: "row_binary", framed: false, queryId: "q5" }),
    (e: unknown) => e instanceof ChdfError && e.code === "E-SERVER" && e.server?.code === 241,
  );

  // Rule 6: RowBinary mid-row truncation throws E-STREAM-TRUNCATED
  assert.throws(
    () => decodeRowBinaryRaw(validRb.subarray(0, validRb.length - 2)),
    (e: unknown) => e instanceof ChdfError && e.code === "E-STREAM-TRUNCATED",
  );
  assert.throws(
    () => decodeRowBinaryRaw(new Uint8Array(0)),
    (e: unknown) => e instanceof ChdfError && e.code === "E-STREAM-TRUNCATED",
  );
  // Malformed 0-column header with trailing bytes fails cleanly instead of looping.
  assert.throws(
    () => decodeRowBinaryRaw(new Uint8Array([0, 1])),
    (e: unknown) => e instanceof ChdfError && e.code === "E-STREAM-TRUNCATED",
  );

  // Legitimate HTTP 200 RowBinary string data containing ClickHouse exception text must NOT false-positive as E-SERVER.
  const benignText = "Code: 42. DB::Exception: harmless log message";
  const benignRb = await chdbRowBinary(`SELECT '${benignText}' AS msg`);
  const benignVerified = verifyResponsePayload({
    status: 200,
    exceptionCodeHeader: null,
    exceptionTagHeader: null,
    summaryHeader: '{"result_rows":"1"}',
    body: benignRb,
    codec: "row_binary",
    framed: false,
    queryId: "q_benign",
  });
  const benignTbl = decodeRowBinary(benignVerified.payload, emptyMeta("q_benign"));
  assert.equal(benignTbl.col("msg").get(0), benignText);
});

test("W1: Scheduler enforces concurrency cap and latest-wins slot abort", async () => {
  const sched = new Scheduler(2);
  let active = 0;
  let peak = 0;
  const run = (ms: number) =>
    sched.run(async () => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, ms));
      active--;
      return true;
    });
  await Promise.all([run(20), run(20), run(20), run(20)]);
  assert.equal(peak, 2);

  // Latest-wins slot aborts earlier signal.
  let firstAborted = false;
  const p1 = sched.run(
    (sig) =>
      new Promise<string>((resolve) => {
        sig.addEventListener("abort", () => {
          firstAborted = true;
          resolve("aborted");
        });
      }),
    { slot: "search" },
  );
  const p2 = sched.run(async () => "second", { slot: "search" });
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(firstAborted, true);
  assert.equal(r1.value, "aborted");
  assert.equal(r2.value, "second");
});

test("L9, L10 [fixture]: Scheduler dedup ref-counts active subscribers so aborting one caller never cancels others (#615)", async () => {
  const sched = new Scheduler(2);

  // 1. Caller A (with signalA) starts key "k1", Caller B (no signal) joins "k1".
  //    Aborting signalA immediately rejects ONLY Caller A; upstream stays alive and Caller B resolves!
  let resolveWork1!: (v: string) => void;
  let upstreamAborted1 = false;
  let workStarts1 = 0;
  const acA = new AbortController();
  const pA = sched.run(
    (sig) => {
      workStarts1++;
      sig.addEventListener("abort", () => {
        upstreamAborted1 = true;
      });
      return new Promise<string>((resolve) => {
        resolveWork1 = resolve;
      });
    },
    { key: "k1", signal: acA.signal },
  );
  const pB = sched.run(
    async () => {
      workStarts1++;
      return "should-not-run";
    },
    { key: "k1" },
  );
  assert.equal(workStarts1, 1);

  const reasonA = new Error("caller-a-cancelled");
  acA.abort(reasonA);
  await assert.rejects(
    () => pA,
    (e: unknown) => e instanceof ChdfError && e.code === "E-ABORTED" && e.cause === reasonA,
  );
  assert.equal(upstreamAborted1, false, "upstream must remain active while Caller B is subscribed");

  resolveWork1("shared-result");
  const resB = await pB;
  assert.equal(resB.value, "shared-result");
  assert.equal(resB.deduped, true);

  // 2. Caller C (signalC) + Caller D (signalD) share key "k2":
  //    aborting signalC keeps upstream alive; aborting signalD drops subscribers to 0 and aborts upstream!
  let upstreamAborted2 = false;
  const acC = new AbortController();
  const acD = new AbortController();
  const pC = sched.run(
    (sig) =>
      new Promise<string>((_resolve, reject) => {
        sig.addEventListener("abort", () => {
          upstreamAborted2 = true;
          reject(new ChdfError("E-ABORTED", "upstream aborted"));
        });
      }),
    { key: "k2", signal: acC.signal },
  );
  const pD = sched.run(async () => "unused", { key: "k2", signal: acD.signal });

  acC.abort(new Error("c-abort"));
  await assert.rejects(() => pC, (e: unknown) => e instanceof ChdfError && e.code === "E-ABORTED");
  assert.equal(upstreamAborted2, false, "upstream must not abort while Caller D is still active");

  acD.abort(new Error("d-abort"));
  await assert.rejects(() => pD, (e: unknown) => e instanceof ChdfError && e.code === "E-ABORTED");
  assert.equal(upstreamAborted2, true, "upstream must abort once all subscribers have aborted");

  // Once removed from inflight, a new caller on "k2" starts fresh cleanly.
  const freshK2 = await sched.run(async () => "fresh-after-abort", { key: "k2" });
  assert.equal(freshK2.value, "fresh-after-abort");
  assert.equal(freshK2.deduped, false);

  // 3. Follower with already-aborted signal rejects immediately without affecting active leader.
  let resolveWork3!: (v: string) => void;
  let upstreamAborted3 = false;
  const pLead = sched.run(
    (sig) => {
      sig.addEventListener("abort", () => {
        upstreamAborted3 = true;
      });
      return new Promise<string>((resolve) => {
        resolveWork3 = resolve;
      });
    },
    { key: "k3" },
  );
  const preAborted = new AbortController();
  preAborted.abort(new Error("already-dead"));
  await assert.rejects(
    () => sched.run(async () => "never", { key: "k3", signal: preAborted.signal }),
    (e: unknown) => e instanceof ChdfError && e.code === "E-ABORTED",
  );
  assert.equal(upstreamAborted3, false);
  resolveWork3("leader-ok");
  assert.equal((await pLead).value, "leader-ok");

  // 4. Follower aborting its own signal rejects only follower while leader resolves; post-settle abort is a no-op.
  let resolveWork4!: (v: string) => void;
  const acLead4 = new AbortController();
  const acFollow4 = new AbortController();
  const pLead4 = sched.run(
    () => new Promise<string>((resolve) => { resolveWork4 = resolve; }),
    { key: "k4", signal: acLead4.signal },
  );
  const pFollow4 = sched.run(async () => "never", { key: "k4", signal: acFollow4.signal });
  acFollow4.abort(new Error("follower-only"));
  await assert.rejects(() => pFollow4, (e: unknown) => e instanceof ChdfError && e.code === "E-ABORTED");
  resolveWork4("lead4-ok");
  assert.equal((await pLead4).value, "lead4-ok");
  acLead4.abort(); // post-settlement abort must be a clean no-op

  // 5. Slot supersession on one subscriber does not cancel another subscriber sharing the same dedup key.
  let resolveWork5!: (v: string) => void;
  let upstreamAborted5 = false;
  const pSlotA = sched.run(
    (sig) => {
      sig.addEventListener("abort", () => { upstreamAborted5 = true; });
      return new Promise<string>((resolve) => { resolveWork5 = resolve; });
    },
    { key: "k5", slot: "panel-1" },
  );
  const pOtherB = sched.run(async () => "unused", { key: "k5" });
  const pSlotSupersede = sched.run(async () => "new-panel-1", { key: "k5-other", slot: "panel-1" });
  await assert.rejects(() => pSlotA, (e: unknown) => e instanceof ChdfError && e.code === "E-ABORTED" && /Superseded/.test(e.message));
  assert.equal(upstreamAborted5, false, "superseding slot on Caller A must not abort upstream for Caller B");
  assert.equal((await pSlotSupersede).value, "new-panel-1");
  resolveWork5("k5-ok");
  assert.equal((await pOtherB).value, "k5-ok");

  // 6. Synchronous throw inside work cleans up inflight entry and slot cleanly.
  await assert.rejects(
    () => sched.run(() => { throw new Error("sync-boom"); }, { key: "k-sync" }),
    /sync-boom/,
  );
  const afterSync = await sched.run(async () => "recovered", { key: "k-sync" });
  assert.equal(afterSync.value, "recovered");
  assert.equal(afterSync.deduped, false);
});

test("W1/W2 live HTTP: probe, attach, inline, view, query, dynamic tableRef, and overflow doctor on ClickHouse 26.11", async (tCtx) => {
  if (!(await liveReachable())) {
    tCtx.skip("no live ClickHouse HTTP server on 127.0.0.1:28141");
    return;
  }

  const conn = await connect({ url: LIVE_URL, databases: ["system"] });
  assert.ok(Number(conn.capabilities.serverVersion.split(".")[0]) >= 26);
  assert.equal(conn.capabilities.headersReadable, true);
  assert.equal(conn.capabilities.overflow.length, 10);
  assert.ok(conn.doctor().text.includes(conn.capabilities.serverVersion));

  // 1. connection.inline() with hostile strings, NULLs, and bigints (L8, L5)
  const inl = conn.inline(
    [
      { sym: "SPY", qty: 100n, note: "hello\t'world'\n\\N" },
      { sym: "QQQ", qty: 9007199254740993n, note: null },
    ],
    { sym: t.String, qty: t.Int64, note: t.Nullable(t.String) },
  );
  const inlTbl = await inl.sortBy("sym").collect();
  assert.equal(inlTbl.numRows, 2);
  assert.equal(inlTbl.col("sym").get(0), "QQQ");
  assert.equal(inlTbl.col("qty").get(0), 9007199254740993n);
  assert.equal(inlTbl.col("note").get(0), null);
  assert.equal(inlTbl.col("sym").get(1), "SPY");
  assert.equal(inlTbl.col("note").get(1), "hello\t'world'\n\\N");

  // 2. connection.query(sql`...`) opaque statement frame
  const qTbl = await conn.query(sql`SELECT number AS n, toString(number) AS s FROM numbers(3)`).limit(2).collect();
  assert.equal(qTbl.numRows, 2);
  assert.equal(qTbl.col("n").get(0), 0n);
  assert.equal(qTbl.col("s").get(1), "1");

  // 3. dynamic tableRef(db, table) attached to connection
  const dyn = conn.attach(tableRef("system", "one").select("dummy"));
  const dynTbl = await dyn.collect();
  assert.equal(dynTbl.numRows, 1);
  assert.equal(dynTbl.col("dummy").get(0), 0);

  // 4. connection.view() against a real parameterized view
  await fetch(LIVE_URL, { method: "POST", body: "CREATE DATABASE IF NOT EXISTS chdf_wire_test" });
  await fetch(LIVE_URL, {
    method: "POST",
    body: "CREATE OR REPLACE VIEW chdf_wire_test.v_mul AS SELECT number * {k:Int64} AS v FROM numbers(3)",
  });
  const viewTbl = await conn.view("chdf_wire_test.v_mul", { k: 10 }).collect();
  assert.equal(viewTbl.numRows, 3);
  assert.equal(viewTbl.col("v").get(2), 20n);
  await fetch(LIVE_URL, { method: "POST", body: "DROP DATABASE IF EXISTS chdf_wire_test SYNC" });

  // 5. buildCapabilities + buildDoctorReport report overflow truncation accurately
  const truncatedCaps = defaultCapabilities({
    overflow: defaultCapabilities().overflow.map((o) =>
      o.mode === "read" ? { ...o, value: "break", limit: "10000", changeable: false, canTruncate: true } : o,
    ),
  });
  const report = buildDoctorReport(truncatedCaps);
  assert.ok(report.fallbacks.some((f) => f.capability.includes("read")));
  assert.ok(report.text.includes("CAN TRUNCATE"));

  // Check parseDtype on compound types
  assert.equal(parseDtype("LowCardinality(Nullable(String))").kind, "lowCardinality");
  assert.equal(parseDtype("Decimal(18, 4)").kind, "decimal");
  assert.equal(parseDtype("Map(String, Array(Int32))").kind, "map");

  // Verify buildCapabilities reads raw probe RowBinary payload directly
  const probePayload = await chdbRowBinary(
    "SELECT version() AS server_version, timezone() AS server_timezone, [('read_overflow_mode', 'break', toUInt8(1)), ('max_rows_to_read', '500', toUInt8(1))] AS settings_list",
  );
  const parsedCaps = buildCapabilities(probePayload, { headersReadable: true, exceptionTag: true, summaryReadable: true });
  const readOv = parsedCaps.overflow.find((o) => o.mode === "read")!;
  assert.equal(readOv.canTruncate, true);
  assert.equal(readOv.limit, "500");

  // Verify wireParams handles optional unbound parameters cleanly
  const optFrame = tableRef("probe", "t", { n: t.UInt32 }).filter((r) => r.n.gt(param.optional("lo")));
  const wp = wireParams(optFrame.sql());
  assert.equal(wp["_chdf_set_lo"], "0");

  await conn.disconnect();
});

test("L8/wire [fixture]: H1 wireParams unwraps Nullable/LowCardinality/SimpleAggregateFunction for Date/DateTime, authHeaders rejects CR/LF/NUL, and validateHeaders uses null-proto + FORBIDDEN_KEYS (decision 0141)", async () => {
  // 1. P1: Nullable / LowCardinality / SimpleAggregateFunction wrapping Date / Date32 / DateTime / DateTime64
  const wp = wireParams({
    params: [
      { name: "d_null", type: "Nullable(Date)", value: "19723" }, // 2024-01-01
      { name: "d32_lc", type: "LowCardinality(Nullable(Date32))", value: "19723" },
      { name: "d_saf", type: "SimpleAggregateFunction(max, Date)", value: "19723" },
      { name: "dt_null", type: "Nullable(DateTime('UTC'))", value: "1704067200" }, // 2024-01-01 00:00:00
      { name: "dt64_null", type: "Nullable(DateTime64(3, 'UTC'))", value: "1704067200500" },
      { name: "arr_d", type: "Array(Nullable(Date))", value: ["19723", null] },
      { name: "d_is_null", type: "Nullable(Date)", value: null },
    ] as never,
  });
  assert.equal(wp["d_null"], "2024-01-01");
  assert.equal(wp["d32_lc"], "2024-01-01");
  assert.equal(wp["d_saf"], "2024-01-01");
  assert.equal(wp["dt_null"], "2024-01-01 00:00:00");
  assert.equal(wp["dt64_null"], "2024-01-01 00:00:00.500");
  assert.deepEqual(wp["arr_d"], ["2024-01-01", null]);
  assert.equal(wp["d_is_null"], null);

  // 2. P2: authHeaders() rejects CR/LF/NUL across basic, headers, and token auth!
  await assert.rejects(() => authHeaders({ basic: { user: "u\r\n", password: "p" } }), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
  await assert.rejects(() => authHeaders({ basic: { user: "u", password: "p\0" } }), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
  await assert.rejects(() => authHeaders({ headers: { user: "u\n", key: "k" } }), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
  await assert.rejects(() => authHeaders({ headers: { user: "u", key: "k\r" } }), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
  await assert.rejects(() => authHeaders({ token: () => "tok\r\nX-Evil: 1" }), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
  await assert.rejects(() => authHeaders({ token: () => "" }), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
  const okAuth = await authHeaders({ token: () => "valid-tok" });
  assert.equal(Object.getPrototypeOf(okAuth), null);
  assert.equal(okAuth["authorization"], "Bearer valid-tok");

  // 3. P2: validateHeaders() returns null-prototype object and rejects __proto__, constructor, prototype!
  const vh = validateHeaders({ "X-Custom": "ok" });
  assert.equal(Object.getPrototypeOf(vh), null);
  assert.equal(vh["x-custom"], "ok");
  assert.throws(() => validateHeaders(JSON.parse('{"__proto__":"bad"}')), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
  assert.throws(() => validateHeaders({ constructor: "bad" }), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
  assert.throws(() => validateHeaders({ prototype: "bad" }), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
});

test("L4, L5, L8, L10 [property]: DecimalValue, InstantValue, DateValue, Column, Table interop & encodeHttpRequest database (#534)", async () => {
  // 1. DecimalValue: toNumber(), toFixed() half-away-from-zero bigint rounding, toJSON(), JSON.stringify().
  const pos = new DecimalValueImpl(12345n, 3); // 12.345
  assert.equal(pos.toString(), "12.345");
  assert.equal(pos.toJSON(), "12.345");
  assert.equal(JSON.stringify({ price: pos }), '{"price":"12.345"}');
  assert.equal(pos.toNumber(), 12.345);
  assert.equal(pos.toFixed(), "12.345");
  assert.equal(pos.toFixed(2), "12.35");
  assert.equal(pos.toFixed(5), "12.34500");
  assert.equal(pos.toFixed(0), "12");

  const negHalf = new DecimalValueImpl(-1255n, 3); // -1.255
  assert.equal(negHalf.toFixed(2), "-1.26");
  assert.equal(new DecimalValueImpl(-5n, 3).toFixed(2), "-0.01"); // -0.005 -> -0.01
  assert.equal(new DecimalValueImpl(-4n, 3).toFixed(2), "0.00"); // -0.004 -> 0.00 (no signed zero)
  const hugeDec = new DecimalValueImpl(1234567890123456789012345n, 6);
  assert.equal(hugeDec.toFixed(2), "1234567890123456789.01");
  assert.throws(() => pos.toFixed(-1), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
  assert.throws(() => pos.toFixed(1.5), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
  assert.throws(() => pos.toFixed(101), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");

  // 2. InstantValue & DateValue: epochMs (negative sub-second floored toward -Infinity), toDate(), toJSON().
  const inst = new InstantValueImpl(1_700_000_000_123_999n, 6, "UTC");
  assert.equal(inst.epochMs, 1_700_000_000_123);
  const instDate = inst.toDate();
  assert.ok(instDate instanceof Date);
  assert.equal(instDate.getTime(), 1_700_000_000_123);
  instDate.setTime(0); // Mutating returned Date does not affect InstantValue.
  assert.equal(inst.toDate().getTime(), 1_700_000_000_123);
  assert.equal(inst.toJSON(), inst.toISOString());
  assert.equal(JSON.stringify(inst), JSON.stringify(inst.toISOString()));

  // Negative pre-1970 sub-second ticks floor toward -Infinity (-1 us -> -1 ms, -1001 us -> -2 ms).
  assert.equal(new InstantValueImpl(-1n, 6, "UTC").epochMs, -1);
  assert.equal(new InstantValueImpl(-1000n, 6, "UTC").epochMs, -1);
  assert.equal(new InstantValueImpl(-1001n, 6, "UTC").epochMs, -2);
  assert.equal(new InstantValueImpl(42n, 0, "UTC").epochMs, 42_000);
  assert.equal(new InstantValueImpl(1_700_000_000_123_456_789n, 9, "UTC").epochMs, 1_700_000_000_123);

  const epochDay = new DateValueImpl(0);
  assert.equal(epochDay.epochMs, 0);
  assert.equal(epochDay.toDate().toISOString(), "1970-01-01T00:00:00.000Z");
  assert.equal(epochDay.toJSON(), "1970-01-01");
  assert.equal(JSON.stringify({ day: new DateValueImpl(-1) }), '{"day":"1969-12-31"}');

  // 3. Column.toArray(), Column[Symbol.iterator](), Table[Symbol.iterator](), Table.toObjects(), Table.toArrays(), AnyTable.col().
  const tblCols = {
    id: t.UInt32,
    tag: t.Nullable(t.String),
    __proto__: t.String,
  };
  const tbl = new TableImpl<import("../spec/contracts.ts").SchemaOfSpec<typeof tblCols>>(
    2,
    [
      {
        info: { name: "id", typeText: "UInt32", dtype: { kind: "int", bits: 32, signed: false } },
        length: 2,
        nullCount: 0,
        storage: { kind: "nested" },
        readValue: (i) => [1, 2][i]!,
      },
      {
        info: { name: "tag", typeText: "Nullable(String)", dtype: { kind: "nullable", inner: { kind: "string" } } },
        length: 2,
        nullCount: 1,
        storage: { kind: "nested" },
        readValue: (i) => ["alpha", null][i] ?? null,
      },
      {
        info: { name: "__proto__", typeText: "String", dtype: { kind: "string" } },
        length: 2,
        nullCount: 0,
        storage: { kind: "nested" },
        readValue: (i) => ["p0", "p1"][i]!,
      },
    ],
    {
      queryId: "q-wire-interop",
      planHash: "0".repeat(32),
      complete: true,
      order: "total",
      approximate: [],
      cache: "none",
      advice: [],
      ledger: { laws: [], entries: [] },
    },
  );

  const idCol = tbl.col("id");
  assert.ok(idCol instanceof ColumnImpl);
  assert.deepEqual(idCol.toArray(), [1, 2]);
  assert.deepEqual([...idCol], [1, 2]);
  assert.deepEqual(tbl.col("tag").toArray(), ["alpha", null]);

  // Iterating Table yields its rows, toObjects() produces plain Object.prototype objects cleanly, toArrays() produces 2D rows.
  assert.equal([...tbl].length, 2);
  const objs = tbl.toObjects();
  assert.equal(objs.length, 2);
  assert.equal(Object.getPrototypeOf(objs[0]), Object.prototype);
  assert.equal(objs[0]!.hasOwnProperty("id"), true);
  assert.equal(objs[0]!.id, 1);
  assert.equal(objs[0]!.tag, "alpha");
  assert.equal(Object.getOwnPropertyDescriptor(objs[0]!, "__proto__")?.value, "p0");
  assert.equal(({} as Record<string, unknown>)["polluted"], undefined);

  assert.deepEqual(tbl.toArrays(), [
    [1, "alpha", "p0"],
    [2, null, "p1"],
  ]);

  // AnyTable.col(name) resolves valid columns and rejects unknown ones.
  const anyTbl = tbl as import("../spec/contracts.ts").AnyTable;
  assert.deepEqual(anyTbl.col("tag").toArray(), ["alpha", null]);
  assert.throws(() => anyTbl.col("missing"), (e: unknown) => e instanceof ChdfError && e.code === "E-NAME");

  // Detached guards across new Table & Column iterators/materializers.
  tbl.detach();
  assert.throws(() => idCol.toArray(), (e: unknown) => e instanceof ChdfError && e.code === "E-DETACHED");
  assert.throws(() => [...idCol], (e: unknown) => e instanceof ChdfError && e.code === "E-DETACHED");
  assert.throws(() => [...tbl], (e: unknown) => e instanceof ChdfError && e.code === "E-DETACHED");
  assert.throws(() => tbl.toObjects(), (e: unknown) => e instanceof ChdfError && e.code === "E-DETACHED");
  assert.throws(() => tbl.toArrays(), (e: unknown) => e instanceof ChdfError && e.code === "E-DETACHED");

  // 4. encodeHttpRequest({ database }): query param, X-ClickHouse-Database header, multipart body, and L8 validation.
  const baseUrl = validateBaseUrl("https://ch.example.invalid:8443");
  const reqDb = await encodeHttpRequest({
    baseUrl,
    sql: "SELECT 1",
    database: "analytics_prod",
  });
  const reqUrl = new URL(reqDb.url);
  assert.equal(reqUrl.searchParams.get("database"), "analytics_prod");
  assert.equal(reqDb.headers["x-clickhouse-database"], "analytics_prod");

  const mpDb = await encodeHttpRequest({
    baseUrl,
    sql: "SELECT 1",
    database: "analytics_prod",
    params: { big: "x".repeat(MULTIPART_THRESHOLD + 64) },
  });
  assert.ok(mpDb.body instanceof FormData);
  assert.equal(mpDb.body.get("database"), "analytics_prod");
  assert.equal(mpDb.headers["x-clickhouse-database"], "analytics_prod");

  for (const badDb of ["", "db\r\n", "db\0", 123 as unknown as string]) {
    await assert.rejects(
      () => encodeHttpRequest({ baseUrl, sql: "SELECT 1", database: badDb }),
      (e: unknown) => e instanceof ChdfError && (e.code === "E-TYPE" || e.code === "E-NAME"),
    );
  }
});

test("L5, L10 [fixture]: Table.toSerializableRows(), toJson(), toCsv(), toNdjson() and unified plain-object row prototypes (#621, decision 0212)", async () => {
  const tbl = new TableImpl(
    2,
    [
      {
        info: { name: "cnt", typeText: "UInt64", dtype: { kind: "int", bits: 64, signed: false } },
        length: 2,
        nullCount: 0,
        storage: { kind: "nested" },
        readValue: (i) => [42n, 9_007_199_254_740_993n][i]!,
      },
      {
        info: { name: "px", typeText: "Decimal(10, 2)", dtype: { kind: "decimal", precision: 10, scale: 2 } },
        length: 2,
        nullCount: 0,
        storage: { kind: "nested" },
        readValue: (i) => new DecimalValueImpl([1234n, -50n][i]!, 2),
      },
      {
        info: { name: "day", typeText: "Date", dtype: { kind: "date", wide: false } },
        length: 2,
        nullCount: 0,
        storage: { kind: "nested" },
        readValue: (i) => new DateValueImpl([20_000, 20_001][i]!),
      },
      {
        info: { name: "ts", typeText: "DateTime64(3, 'UTC')", dtype: { kind: "datetime64", precision: 3, timezone: "UTC" } },
        length: 2,
        nullCount: 0,
        storage: { kind: "nested" },
        readValue: (i) => new InstantValueImpl([1_700_000_000_125n, 1_700_000_001_000n][i]!, 3, "UTC"),
      },
      {
        info: { name: "meta_map", typeText: "Map(String, Int64)", dtype: { kind: "map", key: { kind: "string" }, value: { kind: "int", bits: 64, signed: true } } },
        length: 2,
        nullCount: 0,
        storage: { kind: "nested" },
        readValue: (i) =>
          i === 0
            ? new Map<string, bigint>([["__proto__", 7n], ["k", 9_007_199_254_740_995n]])
            : new Map<string, bigint>([["ok", 1n]]),
      },
      {
        info: { name: "note", typeText: "Nullable(String)", dtype: { kind: "nullable", inner: { kind: "string" } } },
        length: 2,
        nullCount: 1,
        storage: { kind: "nested" },
        readValue: (i) => ["hello, world", null][i] ?? null,
      },
      {
        info: { name: "__proto__", typeText: "String", dtype: { kind: "string" } },
        length: 2,
        nullCount: 0,
        storage: { kind: "nested" },
        readValue: (i) => ["safe0", "safe1"][i]!,
      },
    ],
    {
      queryId: "q-621",
      planHash: "0".repeat(32),
      complete: true,
      order: "total",
      approximate: [],
      cache: "none",
      advice: [],
      ledger: { laws: [], entries: [] },
    },
  );

  // 1. Unified plain Object.prototype across rows(), [Symbol.iterator](), toObjects(), first(), last(), at(), map(), filter()
  const fromRowsIter = [...tbl.rows()];
  const fromSymIter = [...tbl];
  const fromObjects = tbl.toObjects();
  const firstRow = tbl.first()!;
  const lastRow = tbl.last()!;
  const atRow = tbl.at(0)!;
  const mappedRows = tbl.map((r) => r);
  const filteredRows = tbl.filter(() => true);

  for (const row of [fromRowsIter[0]!, fromRowsIter[1]!, fromSymIter[0]!, fromObjects[0]!, firstRow, lastRow, atRow, mappedRows[0]!, filteredRows[0]!]) {
    assert.equal(Object.getPrototypeOf(row), Object.prototype);
    assert.equal(Object.prototype.hasOwnProperty.call(row, "cnt"), true);
    assert.equal(row.hasOwnProperty("cnt"), true);
    assert.equal(Object.hasOwn(row, "__proto__"), true);
  }
  assert.equal(Object.getOwnPropertyDescriptor(fromRowsIter[0]!, "__proto__")?.value, "safe0");
  assert.equal(Object.getOwnPropertyDescriptor(fromRowsIter[1]!, "__proto__")?.value, "safe1");
  assert.equal(({} as Record<string, unknown>)["polluted"], undefined);
  assert.deepEqual(fromRowsIter, fromObjects);
  assert.deepEqual(fromSymIter, fromObjects);
  assert.deepEqual(firstRow, fromRowsIter[0]);
  assert.deepEqual(lastRow, fromRowsIter[1]);

  // 2. Table.toSerializableRows() handles BigInt, Decimal, Date, Instant, Map(__proto__), and works with JSON.stringify & Response.json
  const serDefault = tbl.toSerializableRows();
  assert.equal(serDefault.length, 2);
  assert.equal(serDefault[0]!["cnt"], 42);
  assert.equal(serDefault[1]!["cnt"], "9007199254740993");
  assert.equal(serDefault[0]!["px"], "12.34");
  assert.equal(serDefault[1]!["px"], "-0.50");
  assert.equal(serDefault[0]!["day"], "2024-10-04");
  assert.equal(serDefault[0]!["ts"], "2023-11-14T22:13:20.125Z");
  assert.equal(serDefault[1]!["note"], null);
  assert.equal(Object.hasOwn(serDefault[0]!, "__proto__"), true);
  assert.equal(serDefault[0]!["__proto__"], "safe0");
  assert.equal(Object.getPrototypeOf(serDefault[0]!), Object.prototype);
  const meta0 = serDefault[0]!["meta_map"] as Record<string, unknown>;
  assert.equal(Object.hasOwn(meta0, "__proto__"), true);
  assert.equal(meta0["__proto__"], 7);
  assert.equal(meta0["k"], "9007199254740995");
  const resp = Response.json(serDefault);
  const parsedResp = (await resp.json()) as Record<string, unknown>[];
  assert.equal(parsedResp.length, 2);
  assert.equal(parsedResp[0]!["cnt"], 42);
  assert.equal(parsedResp[1]!["cnt"], "9007199254740993");

  const serAlways = tbl.toSerializableRows({ bigintAsString: "always" });
  assert.equal(serAlways[0]!["cnt"], "42");
  assert.equal((serAlways[0]!["meta_map"] as Record<string, unknown>)["__proto__"], "7");

  // 3. Table.toJson(), Table.toCsv(), Table.toNdjson()
  const jsonCompact = tbl.toJson();
  assert.ok(jsonCompact.includes('"__proto__":"safe0"'));
  assert.ok(jsonCompact.includes('"cnt":"9007199254740993"'));
  const jsonPretty = tbl.toJson({ pretty: true, bigintAsString: "always" });
  assert.ok(jsonPretty.includes('\n  {\n    "cnt": "42"'));
  assert.equal(tbl.toJson({ pretty: 4 }).includes('\n    {\n        "cnt": 42'), true);

  const ndjson = tbl.toNdjson();
  const ndLines = ndjson.split("\n");
  assert.equal(ndLines.length, 2);
  assert.ok(ndLines[0]!.includes('"__proto__":"safe0"'));
  assert.ok(ndLines[1]!.includes('"cnt":"9007199254740993"'));
  assert.ok(tbl.toNdjson({ bigintAsString: "always" }).split("\n")[0]!.includes('"cnt":"42"'));

  const csv = tbl.toCsv();
  const csvLines = csv.split("\n");
  assert.equal(csvLines[0], "cnt,px,day,ts,meta_map,note,__proto__");
  assert.ok(csvLines[1]!.includes('"hello, world"'));
  assert.ok(csvLines[2]!.startsWith("9007199254740993,-0.50,2024-10-05,"));
  const csvCustom = tbl.toCsv({ delimiter: ";", header: false, nullText: "NA", lineEnding: "\r\n" });
  assert.equal(csvCustom.split("\r\n").length, 2);
  assert.ok(csvCustom.includes(";NA;safe1"));

  // 4. Strict option & arity validation (E-TYPE)
  assert.throws(() => tbl.toSerializableRows({ bigintAsString: "bad" as never }), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
  assert.throws(() => tbl.toSerializableRows({ bogus: true } as never), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
  assert.throws(() => tbl.toJson({ pretty: -1 }), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
  assert.throws(() => tbl.toJson({ pretty: 1.5 }), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
  assert.throws(() => tbl.toJson({ bogus: true } as never), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
  assert.throws(() => tbl.toCsv({ delimiter: "::" }), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
  assert.throws(() => tbl.toCsv({ lineEnding: "\r" as never }), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
  assert.throws(() => tbl.toCsv({ header: "yes" as never }), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
  assert.throws(() => tbl.toNdjson({ bigintAsString: "bad" as never }), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
  assert.throws(() => tbl.toNdjson({ pretty: true } as never), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");

  // 5. Detached table guard (E-DETACHED)
  tbl.detach();
  assert.throws(() => tbl.toSerializableRows(), (e: unknown) => e instanceof ChdfError && e.code === "E-DETACHED");
  assert.throws(() => tbl.toJson(), (e: unknown) => e instanceof ChdfError && e.code === "E-DETACHED");
  assert.throws(() => tbl.toCsv(), (e: unknown) => e instanceof ChdfError && e.code === "E-DETACHED");
  assert.throws(() => tbl.toNdjson(), (e: unknown) => e instanceof ChdfError && e.code === "E-DETACHED");
});

test("L5, L8/wire [fixture]: RowBinary decodes native JSON columns (typed paths, nested objects, arrays, Nullable, Int64/UInt64, Decimal, __proto__ safety, truncation) (#652)", async () => {
  const bytes = await chdbRowBinary(`
    SELECT
      CAST('{}', 'JSON') AS j_empty,
      CAST('{"a":1,"b":"hi","c":true,"d":1.5,"e":null}', 'JSON') AS j_basic,
      CAST('{"a":{"b":{"c":1,"d":"café 😀"}},"arr":[1,"x",true,null,{"k":"v"}]}', 'JSON') AS j_nested,
      CAST('{"u":18446744073709551615,"i":-9223372036854775808}', 'JSON') AS j_wide,
      CAST('{"a":7,"b":null,"d":1.25}', 'JSON(a Int32, b Nullable(String), d Decimal(10, 2))') AS j_typed,
      CAST('{"__proto__":{"polluted":1},"x":2}', 'JSON') AS j_proto,
      CAST(NULL, 'Nullable(JSON)') AS j_null,
      CAST('{"ok":1}', 'Nullable(JSON)') AS j_nonnull,
      [CAST('{"k":1}', 'JSON'), CAST('{}', 'JSON')] AS j_arr,
      map('m', CAST('{"v":2}', 'JSON')) AS j_map,
      (toInt32(9), CAST('{"t":3}', 'JSON')) AS j_tup
  `);

  const tbl = decodeRowBinary(bytes, emptyMeta());
  assert.equal(tbl.numRows, 1);
  assert.equal(tbl.col("j_empty").get(0), "{}");
  assert.equal(tbl.col("j_basic").get(0), '{"a":1,"b":"hi","c":true,"d":1.5}');
  assert.equal(tbl.col("j_nested").get(0), '{"a":{"b":{"c":1,"d":"café 😀"}},"arr":[1,"x",true,null,{"k":"v"}]}');
  // 64-bit integers inside JSON stay exact (L5).
  assert.equal(tbl.col("j_wide").get(0), '{"i":-9223372036854775808,"u":18446744073709551615}');
  assert.equal(tbl.col("j_typed").get(0), '{"a":7,"b":null,"d":1.25}');
  // __proto__ key is preserved in JSON without polluting Object.prototype.
  assert.equal(tbl.col("j_proto").get(0), '{"__proto__":{"polluted":1},"x":2}');
  assert.equal(({} as Record<string, unknown>)["polluted"], undefined);
  assert.equal(tbl.col("j_null").get(0), null);
  assert.equal(tbl.col("j_nonnull").get(0), '{"ok":1}');
  assert.deepEqual(tbl.col("j_arr").get(0), ['{"k":1}', "{}"]);
  assert.equal((tbl.col("j_map").get(0) as Map<string, string>).get("m"), '{"v":2}');
  assert.deepEqual(tbl.col("j_tup").get(0), [9, '{"t":3}']);

  // Truncated RowBinary JSON payload fails cleanly with E-STREAM-TRUNCATED.
  const truncatedBytes = bytes.subarray(0, bytes.length - 3);
  assert.throws(() => decodeRowBinary(truncatedBytes, emptyMeta()), (e: unknown) => e instanceof ChdfError && e.code === "E-STREAM-TRUNCATED");
});

test("L8/wire [fixture]: nested Array(Array(T)) and 3D array params format cleanly and encodeHttpRequest preserves non-root pathnames (#652)", async () => {
  // H-06: wireParams + paramText for 2D/3D arrays across ints, floats, decimals, bools, strings, dates, and nulls.
  const wp = wireParams({
    params: [
      { name: "i2", type: "Array(Array(Int32))", value: [["1", "2"], ["3"], []] as never },
      { name: "ni2", type: "Array(Array(Nullable(Int32)))", value: [["1", null], ["3"]] as never },
      { name: "f2", type: "Array(Array(Float64))", value: [["1.5", "2.5"], ["3.25"]] as never },
      { name: "nf2", type: "Array(Array(Nullable(Float64)))", value: [["1.5", null], ["2.5"]] as never },
      { name: "d2", type: "Array(Array(Decimal(10, 2)))", value: [["1.25", "-2.50"], ["3.50"]] as never },
      { name: "b2", type: "Array(Array(Bool))", value: [["true", "false"], ["true"]] as never },
      { name: "s2", type: "Array(Array(String))", value: [["a", "b'c", "d\\e"], ["z"]] as never },
      { name: "ns2", type: "Array(Array(Nullable(String)))", value: [["a", null], ["b"]] as never },
      { name: "dt2", type: "Array(Array(Date))", value: [["20468"], ["0"]] as never },
      { name: "i3", type: "Array(Array(Array(Int32)))", value: [[["1", "2"], []], [["3"]]] as never },
    ],
    unbound: [{ name: "opt2", type: "Array(Array(Int32))", required: false, many: false }],
  } as never);

  assert.equal(paramText(wp["i2"]), "[[1,2],[3],[]]");
  assert.equal(paramText(wp["ni2"]), "[[1,NULL],[3]]");
  assert.equal(paramText(wp["f2"]), "[[1.5,2.5],[3.25]]");
  assert.equal(paramText(wp["nf2"]), "[[1.5,NULL],[2.5]]");
  assert.equal(paramText(wp["d2"]), "[[1.25,-2.50],[3.50]]");
  assert.equal(paramText(wp["b2"]), "[[true,false],[true]]");
  assert.equal(paramText(wp["s2"]), "[['a','b\\'c','d\\\\e'],['z']]");
  assert.equal(paramText(wp["ns2"]), "[['a',NULL],['b']]");
  assert.equal(paramText(wp["dt2"]), "[['2026-01-15'],['1970-01-01']]");
  assert.equal(paramText(wp["i3"]), "[[[1,2],[]],[[3]]]");
  assert.equal(paramText(wp["opt2"]), "[]");

  // Non-nullable nested Float array with NULL still refuses cleanly with E-CAPABILITY.
  assert.throws(
    () => wireParams({ params: [{ name: "bad", type: "Array(Array(Float64))", value: [["1.5", null]] as never }] } as never),
    (e: unknown) => e instanceof ChdfError && e.code === "E-CAPABILITY",
  );

  // L-03: encodeHttpRequest preserves non-root pathnames without appending an extraneous trailing slash.
  const proxyUrl = validateBaseUrl("http://127.0.0.1:4173/ch-proxy");
  const proxyReq = await encodeHttpRequest({ baseUrl: proxyUrl, sql: "SELECT 1", params: { s: "ok" } });
  assert.equal(proxyReq.url, "http://127.0.0.1:4173/ch-proxy?param_s=ok");
  const proxyBare = await encodeHttpRequest({ baseUrl: proxyUrl, sql: "SELECT 1" });
  assert.equal(proxyBare.url, "http://127.0.0.1:4173/ch-proxy");
  const proxyMp = await encodeHttpRequest({
    baseUrl: proxyUrl,
    sql: "SELECT {s:String}",
    params: { s: "x".repeat(MULTIPART_THRESHOLD + 10) },
    queryId: "q-proxy",
  });
  assert.equal(proxyMp.multipart, true);
  assert.equal(proxyMp.url, "http://127.0.0.1:4173/ch-proxy?query_id=q-proxy");

  const slashUrl = validateBaseUrl("http://127.0.0.1:4173/ch-proxy/");
  const slashReq = await encodeHttpRequest({ baseUrl: slashUrl, sql: "SELECT 1", params: { s: "ok" } });
  assert.equal(slashReq.url, "http://127.0.0.1:4173/ch-proxy/?param_s=ok");

  const rootUrl = validateBaseUrl("http://127.0.0.1:8123");
  const rootReq = await encodeHttpRequest({ baseUrl: rootUrl, sql: "SELECT 1", params: { s: "ok" } });
  assert.equal(rootReq.url, "http://127.0.0.1:8123/?param_s=ok");

  // Live ClickHouse round-trip for nested array params when reachable.
  if (await liveReachable()) {
    const liveBase = validateBaseUrl(LIVE_URL);
    const req = await encodeHttpRequest({
      baseUrl: liveBase,
      sql: "SELECT {i2:Array(Array(Int32))} AS i2, {ni2:Array(Array(Nullable(Int32)))} AS ni2, {s2:Array(Array(String))} AS s2, {dt2:Array(Array(Date))} AS dt2, {i3:Array(Array(Array(Int32)))} AS i3 FORMAT RowBinaryWithNamesAndTypes",
      params: { i2: wp["i2"], ni2: wp["ni2"], s2: wp["s2"], dt2: wp["dt2"], i3: wp["i3"] },
      settings: { wait_end_of_query: "1" },
    });
    const res = await fetch(req.url, { method: req.method, headers: req.headers, body: req.body, redirect: req.redirect });
    assert.equal(res.status, 200);
    const tbl = decodeRowBinary(new Uint8Array(await res.arrayBuffer()), emptyMeta());
    assert.deepEqual(tbl.col("i2").get(0), [[1, 2], [3], []]);
    assert.deepEqual(tbl.col("ni2").get(0), [[1, null], [3]]);
    assert.deepEqual(tbl.col("s2").get(0), [["a", "b'c", "d\\e"], ["z"]]);
    assert.deepEqual((tbl.col("dt2").get(0) as readonly (readonly { toISOString(): string }[])[]).map((r) => r.map((d) => d.toISOString())), [["2026-01-15"], ["1970-01-01"]]);
    assert.deepEqual(tbl.col("i3").get(0), [[[1, 2], []], [[3]]]);
  }
});

test("L8/wire [fixture]: findExceptionBlock decodes UTF-8 non-ASCII mid-stream ClickHouse exceptions losslessly with byte-length verification (#652)", () => {
  const enc = new TextEncoder();
  const utf8Msg = "Code: 395. DB::Exception: ошибка café 日本語 😀\n";
  const msgBytes = enc.encode(utf8Msg);
  assert.ok(msgBytes.byteLength > utf8Msg.length, "multi-byte UTF-8 message must have byte length > UTF-16 length");

  const tag = "a1b2c3d4e5f60708";
  const block = enc.encode(`\r\n__exception__\r\n${tag}\r\n${utf8Msg}${msgBytes.byteLength} ${tag}\r\n__exception__\r\n`);
  // Prepend arbitrary non-UTF-8 binary Arrow/RowBinary prefix bytes before the exception block.
  const prefix = new Uint8Array([0xff, 0xfe, 0x80, 0x00, 0xc3, 0x28]);
  const payload = new Uint8Array(prefix.length + block.length);
  payload.set(prefix, 0);
  payload.set(block, prefix.length);

  // Tagged mode verifies exact UTF-8 byte length and decodes cleanly without mojibake.
  assert.deepEqual(findExceptionBlock(payload, tag), { message: utf8Msg, lengthOk: true });

  // Tagless mode verifies structural match + exact UTF-8 byte length and decodes cleanly.
  assert.deepEqual(findExceptionBlock(payload, null), { message: utf8Msg, lengthOk: true });

  // Truncated tagged block without closing trailer still decodes UTF-8 without mojibake.
  const partialBlock = enc.encode(`\r\n__exception__\r\n${tag}\r\n${utf8Msg}`);
  const partialPayload = new Uint8Array(prefix.length + partialBlock.length);
  partialPayload.set(prefix, 0);
  partialPayload.set(partialBlock, prefix.length);
  assert.deepEqual(findExceptionBlock(partialPayload, tag), { message: utf8Msg.trim(), lengthOk: false });

  // Wrong byte length (e.g., UTF-16 length instead of UTF-8 byte length) is flagged in tagged mode and rejected in tagless mode.
  const badLenBlock = enc.encode(`\r\n__exception__\r\n${tag}\r\n${utf8Msg}${utf8Msg.length} ${tag}\r\n__exception__\r\n`);
  assert.deepEqual(findExceptionBlock(badLenBlock, tag), { message: utf8Msg, lengthOk: false });
  assert.equal(findExceptionBlock(badLenBlock, null), null);
});

test("L8/wire [fixture]: #659 wireParams() and paramText() encode nested 2D/3D numeric, nullable, and quoted-string array parameters without double-quoting", () => {
  const wp = wireParams({
    params: [
      { name: "m2", type: "Array(Array(Int32))", value: [["1", "2"], ["3"]] },
      { name: "m3", type: "Array(Array(Array(Nullable(Int32))))", value: [[["1", null]], []] },
      { name: "sm", type: "Array(Array(String))", value: [["a'b", "c\\d"], []] },
    ],
  });
  assert.equal(paramText(wp["m2"]), "[[1,2],[3]]");
  assert.equal(paramText(wp["m3"]), "[[[1,NULL]],[]]");
  assert.equal(paramText(wp["sm"]), "[['a\\'b','c\\\\d'],[]]");
});

test("L8/wire [fixture]: encodeHttpRequest skips encodeURIComponent on oversized payloads and paramsInBody while keeping exact 4096-byte boundary behavior (#711)", async () => {
  const baseUrl = validateBaseUrl("http://127.0.0.1:8123");
  const prefixLen = "http://127.0.0.1:8123/?param_s=".length;
  const origEncode = globalThis.encodeURIComponent;
  let encodeCalls = 0;
  let encodedChars = 0;
  globalThis.encodeURIComponent = ((value: string | number | boolean) => {
    encodeCalls++;
    encodedChars += String(value).length;
    return origEncode(value);
  }) as typeof encodeURIComponent;
  try {
    // 1. Massive oversized inline tuple payload takes multipart without calling encodeURIComponent at all.
    encodeCalls = 0;
    encodedChars = 0;
    const huge = "x".repeat(128_000);
    const hugeReq = await encodeHttpRequest({ baseUrl, sql: "SELECT {s:String}", params: { s: huge } });
    assert.equal(hugeReq.multipart, true);
    assert.equal(encodeCalls, 0, "oversized payload must skip encodeURIComponent completely");
    assert.equal((hugeReq.body as FormData).get("param_s"), huge);

    // 2. Oversized payload with hoisted queryId encodes only the short queryId, never the huge param.
    encodeCalls = 0;
    encodedChars = 0;
    const hugeWithId = await encodeHttpRequest({ baseUrl, sql: "SELECT {s:String}", params: { s: huge }, queryId: "q1" });
    assert.equal(hugeWithId.multipart, true);
    assert.equal(encodeCalls, 1);
    assert.equal(encodedChars, 2);

    // 3. paramsInBody: true skips encodeURIComponent on pairs even for small params.
    encodeCalls = 0;
    const bodyReq = await encodeHttpRequest({ baseUrl, sql: "SELECT {s:String}", params: { s: "small" }, paramsInBody: true });
    assert.equal(bodyReq.multipart, true);
    assert.equal(encodeCalls, 0);

    // 4. Exact boundary: raw length === MULTIPART_THRESHOLD (4096) all unreserved ASCII -> stays inline POST (multipart: false).
    encodeCalls = 0;
    const exactFit = "a".repeat(MULTIPART_THRESHOLD - prefixLen);
    const fitReq = await encodeHttpRequest({ baseUrl, sql: "SELECT {s:String}", params: { s: exactFit } });
    assert.equal(fitReq.multipart, false);
    assert.equal(fitReq.url.length, MULTIPART_THRESHOLD);
    assert.ok(encodeCalls > 0);

    // 5. Exact boundary: raw length === MULTIPART_THRESHOLD (4096) with one space -> encoded 4098 > 4096 -> switches to multipart.
    encodeCalls = 0;
    const rawFitWithSpace = "a".repeat(MULTIPART_THRESHOLD - prefixLen - 1) + " ";
    const spaceReq = await encodeHttpRequest({ baseUrl, sql: "SELECT {s:String}", params: { s: rawFitWithSpace } });
    assert.equal(spaceReq.multipart, true);
    assert.ok(encodeCalls > 0);

    // 6. Exact boundary: raw length === MULTIPART_THRESHOLD + 1 (4097) -> skips encodeURIComponent immediately.
    encodeCalls = 0;
    const oneOver = "a".repeat(MULTIPART_THRESHOLD - prefixLen + 1);
    const overReq = await encodeHttpRequest({ baseUrl, sql: "SELECT {s:String}", params: { s: oneOver } });
    assert.equal(overReq.multipart, true);
    assert.equal(encodeCalls, 0);

    // 7. Raw length below threshold with many percent-encoded bytes -> encoded length exceeds threshold -> multipart.
    encodeCalls = 0;
    const manySpaces = " ".repeat(1500);
    const encOverReq = await encodeHttpRequest({ baseUrl, sql: "SELECT {s:String}", params: { s: manySpaces } });
    assert.equal(encOverReq.multipart, true);
    assert.ok(encodeCalls > 0);

    // 8. Astral UTF-16 surrogate pairs exceeding threshold in raw length -> skips encodeURIComponent safely.
    encodeCalls = 0;
    const emojiOver = "😀".repeat(2100);
    const emojiReq = await encodeHttpRequest({ baseUrl, sql: "SELECT {s:String}", params: { s: emojiOver } });
    assert.equal(emojiReq.multipart, true);
    assert.equal(encodeCalls, 0);
  } finally {
    globalThis.encodeURIComponent = origEncode;
  }
});

// ---- Wave D2 (ADR 0238): Connection.insert() & Connection.exec() -------------

test("L8, L11 [fixture]: #715 Connection.insert() encodes ArrowStream/JSONEachRow, batches, quotes identifiers, validates schema/Enum, never auto-retries, and invalidates table cache tags", async () => {
  const { encodeArrowStream, checkArrowFraming } = await import("../src/arrow.ts");

  const snap = await snapshotOfWriteTest();
  const requests: { url: string; headers: Headers; body: unknown }[] = [];
  let failNextWith: { status: number; text: string } | "network" | undefined;
  let failOnInsertNum = 0;
  let insertCallCount = 0;

  const mkProbeReply = () => {
    const row = (cols: readonly { name: string; type: string; write: () => Uint8Array }[]) => {
      const enc = new TextEncoder();
      const varint = (n: number): number[] => {
        const out: number[] = [];
        let v = n >>> 0;
        while (v >= 0x80) { out.push((v & 0x7f) | 0x80); v >>>= 7; }
        out.push(v);
        return out;
      };
      const str = (s: string): number[] => {
        const b = enc.encode(s);
        return [...varint(b.length), ...b];
      };
      const parts: number[] = [...varint(cols.length)];
      for (const c of cols) parts.push(...str(c.name));
      for (const c of cols) parts.push(...str(c.type));
      for (const c of cols) parts.push(...c.write());
      return new Uint8Array(parts);
    };
    const enc = new TextEncoder();
    const s = (v: string) => () => {
      const b = enc.encode(v);
      return new Uint8Array([b.length, ...b]);
    };
    return row([
      { name: "v", type: "String", write: s("26.8.51.4") },
      { name: "tz", type: "String", write: s("UTC") },
      { name: "settings", type: "Array(Tuple(String, String, UInt8))", write: () => new Uint8Array([0]) },
    ]);
  };

  const mkSelectReply = (n: number) => {
    const enc = new TextEncoder();
    const name = enc.encode("c");
    const type = enc.encode("UInt64");
    const buf = new Uint8Array(1 + 1 + name.length + 1 + type.length + 8);
    let o = 0;
    buf[o++] = 1;
    buf[o++] = name.length; buf.set(name, o); o += name.length;
    buf[o++] = type.length; buf.set(type, o); o += type.length;
    new DataView(buf.buffer).setBigUint64(o, BigInt(n), true);
    return buf;
  };

  const events: string[] = [];
  const conn = await connect({
    url: "http://mock-ch.invalid:8123",
    snapshot: snap,
    auth: { basic: { user: "writer", password: "secret" } },
    retry: { maxAttempts: 4, baseDelayMs: 1, maxDelayMs: 2 },
    onEvent: (ev) => { events.push(`${ev.type}:${ev.operation ?? ""}`); },
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const urlStr = String(input);
      const headers = new Headers(init?.headers);
      const body = init?.body;
      requests.push({ url: urlStr, headers, body });

      if (typeof body === "string" && /SELECT version\(\)/i.test(body)) {
        return new Response(mkProbeReply(), { status: 200 });
      }
      const u = new URL(urlStr);
      const qParam = u.searchParams.get("query") ?? "";
      if (/^INSERT INTO /i.test(qParam)) {
        insertCallCount++;
        if (failNextWith === "network") {
          failNextWith = undefined;
          throw new TypeError("socket hang up");
        }
        if (failNextWith) {
          const f = failNextWith;
          failNextWith = undefined;
          return new Response(f.text, { status: f.status });
        }
        if (failOnInsertNum > 0 && insertCallCount === failOnInsertNum) {
          failOnInsertNum = 0;
          return new Response("Code: 241. DB::Exception: MEMORY_LIMIT_EXCEEDED", { status: 500 });
        }
        const isAsyncNoWait = u.searchParams.get("async_insert") === "1" && u.searchParams.get("wait_for_async_insert") === "0";
        return new Response("", {
          status: 200,
          headers: {
            "x-clickhouse-query-id": u.searchParams.get("query_id") ?? "qid",
            "x-clickhouse-summary": JSON.stringify({
              written_rows: isAsyncNoWait ? "0" : "2",
              written_bytes: isAsyncNoWait ? "0" : "64",
              elapsed_ns: "1200000",
            }),
          },
        });
      }
      if (typeof body === "string" && /^SELECT /i.test(body.trim())) {
        const isArrow = /FORMAT\s+ArrowStream/i.test(body);
        const payload = isArrow
          ? encodeArrowStream(
              new TableImpl(
                1,
                [{
                  info: { name: "c", typeText: "UInt64", dtype: parseDtype("UInt64") },
                  length: 1,
                  nullCount: 0,
                  storage: { kind: "uint64", values: new BigUint64Array([42n]) },
                  readValue: () => 42n,
                }],
                emptyMeta(),
              ),
            )
          : mkSelectReply(42);
        return new Response(new Uint8Array(payload), {
          status: 200,
          headers: { "x-clickhouse-summary": JSON.stringify({ result_rows: "1" }) },
        });
      }
      // exec() DDL / DML / insertInto
      if (failNextWith && failNextWith !== "network") {
        const f = failNextWith;
        failNextWith = undefined;
        return new Response(f.text, { status: f.status });
      }
      return new Response("", {
        status: 200,
        headers: {
          "x-clickhouse-query-id": u.searchParams.get("query_id") ?? "exec-qid",
          "x-clickhouse-summary": JSON.stringify({ written_rows: "5", written_bytes: "128", elapsed_ns: "2000000" }),
        },
      });
    }) as typeof globalThis.fetch,
  });

  // 1. Seed cache entries for BOTH target table and an unrelated table.
  const cachedOrders = conn.db["app"]!["orders"]!.agg((r) => ({ c: r.id!.count() })).cached("1m");
  const cachedOther = conn.db["app"]!["other"]!.agg((r) => ({ c: r.id!.count() })).cached("1m");
  await cachedOrders.collect();
  await cachedOther.collect();
  assert.equal(conn.cache.stats().entries, 2);

  // 2. ArrowStream insert with batchRows: 2 across 3 rows -> 2 HTTP POSTs, L8 quoted identifiers, auth in header only, cache invalidated!
  const insRes = await conn.insert(
    "app.orders",
    [
      { id: 1, side: "buy", note: "a" },
      { id: 2, side: "sell", note: null },
      { id: 3, side: "buy" },
    ],
    { batchRows: 2, asyncInsert: true, waitForAsyncInsert: true, queryId: "ins-test-1" },
  );
  assert.equal(insRes.table, "app.orders");
  assert.equal(insRes.format, "arrow");
  assert.equal(insRes.batches, 2);
  assert.equal(insRes.rowsWritten, 4n); // mock returns written_rows: "2" per batch
  assert.deepEqual(insRes.queryIds, ["ins-test-1", "ins-test-1-b2"]);
  const arrowReq = requests.find((r) => r.url.includes("FORMAT+ArrowStream") || r.url.includes("FORMAT%20ArrowStream"));
  assert.ok(arrowReq, "expected ArrowStream INSERT request");
  assert.equal(arrowReq.headers.get("content-type"), "application/octet-stream");
  assert.ok(arrowReq.headers.get("authorization")?.startsWith("Basic "));
  assert.ok(!arrowReq.url.includes("secret"), "credentials must never appear in URL (L8/§9.2)");
  assert.ok(arrowReq.url.includes("async_insert=1") && arrowReq.url.includes("wait_for_async_insert=1"));
  assert.equal(checkArrowFraming(arrowReq.body as Uint8Array), null, "body must be valid ArrowStream with EOS");
  assert.ok(decodeURIComponent(arrowReq.url.replace(/\+/g, " ")).includes("INSERT INTO `app`.`orders` (`id`, `side`, `note`) FORMAT ArrowStream"));
  assert.equal(conn.cache.stats().entries, 1, "only app.orders cache entry should be invalidated");
  assert.ok(events.includes("start:insert") && events.includes("end:insert"));

  // 3. JSONEachRow fallback + AsyncIterable streaming + asyncInsert without wait fallback.
  async function* rowStream() {
    yield [{ id: 10, side: "buy", note: "x" }];
    yield [{ id: 11, side: "sell", note: null }];
  }
  const jsonRes = await conn.insert(["app", "orders"], rowStream(), { format: "json", batchRows: 1, asyncInsert: true, waitForAsyncInsert: false });
  assert.equal(jsonRes.format, "json");
  assert.equal(jsonRes.batches, 2);
  assert.equal(jsonRes.rowsWritten, 0n); // mock returns written_rows: "0" for async_insert=1&wait_for_async_insert=0
  assert.ok(jsonRes.bytesSent > 0n);

  // 4. Pre-send validation: unknown column (E-NAME), Enum violation (E-VALUE), nullability (E-TYPE), duplicate columns (E-DUPCOL), truncated ArrowStream (E-STREAM-TRUNCATED).
  const reqBeforeValidation = requests.length;
  await assert.rejects(
    () => conn.insert("app.orders", [{ id: 1, side: "buy", bogus: 1 }] as never),
    (e: unknown) => e instanceof ChdfError && e.code === "E-NAME",
  );
  await assert.rejects(
    () => conn.insert("app.orders", [{ id: 1, side: "short" }] as never),
    (e: unknown) => e instanceof ChdfError && e.code === "E-VALUE",
  );
  await assert.rejects(
    () => conn.insert("app.orders", [{ id: null, side: "buy" }] as never),
    (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE",
  );
  await assert.rejects(
    () => conn.insert("app.orders", [{ id: 1, side: "buy" }], { columns: ["id", "id"] }),
    (e: unknown) => e instanceof ChdfError && e.code === "E-DUPCOL",
  );
  const validArrow = encodeArrowStream(
    new TableImpl(
      1,
      [{
        info: { name: "id", typeText: "Int32", dtype: parseDtype("Int32") },
        length: 1,
        nullCount: 0,
        storage: { kind: "int32", values: new Int32Array([7]) },
        readValue: () => 7,
      }],
      emptyMeta(),
    ),
  );
  await assert.rejects(
    () => conn.insert("app.orders", validArrow.subarray(0, validArrow.byteLength - 8)),
    (e: unknown) => e instanceof ChdfError && e.code === "E-STREAM-TRUNCATED",
  );
  assert.equal(requests.length, reqBeforeValidation, "invalid inserts must be rejected before sending HTTP requests");

  // 5. ZERO auto-retry on HTTP 503 or network errors for BOTH insert() and exec()!
  const beforeRetryCheck = requests.length;
  failNextWith = { status: 503, text: "Service Unavailable" };
  await assert.rejects(() => conn.insert("app.orders", [{ id: 1, side: "buy" }]), (e: unknown) => e instanceof ChdfError && e.code === "E-SERVER");
  assert.equal(requests.length - beforeRetryCheck, 1, "insert() must NEVER auto-retry on HTTP 503");

  failNextWith = "network";
  await assert.rejects(() => conn.insert("app.orders", [{ id: 1, side: "buy" }]), (e: unknown) => e instanceof ChdfError && e.code === "E-NETWORK" && e.retryable === false);
  assert.equal(requests.length - beforeRetryCheck, 2, "insert() must NEVER auto-retry on network failure");

  failNextWith = { status: 503, text: "Service Unavailable" };
  await assert.rejects(() => conn.exec({ sql: "INSERT INTO `app`.`orders` (`id`, `side`) VALUES ({id:Int32}, {side:String})", params: { id: 1, side: "buy" } }), (e: unknown) => e instanceof ChdfError && e.code === "E-SERVER");
  assert.equal(requests.length - beforeRetryCheck, 3, "exec() must NEVER auto-retry on HTTP 503");

  // 6. Partial multi-batch failure STILL invalidates table cache tag for committed batch 1!
  await cachedOrders.collect();
  assert.equal(conn.cache.stats().entries, 2);
  insertCallCount = 0;
  failOnInsertNum = 2;
  await assert.rejects(
    () => conn.insert("app.orders", [{ id: 1, side: "buy" }, { id: 2, side: "sell" }], { batchRows: 1 }),
    (e: unknown) => e instanceof ChdfError && e.code === "E-SERVER",
  );
  assert.equal(conn.cache.stats().entries, 1, "committed batch 1 must invalidate app.orders cache tag even when batch 2 fails");

  // 7. exec(CompiledInsert) & exec({ sql, params }) L8 binding, E-UNBOUND, E-PARAM, cache invalidation!
  await cachedOrders.collect();
  assert.equal(conn.cache.stats().entries, 2);
  const compiledIns = conn.db["app"]!["other"]!
    .filter((r) => r.id!.gt(param("minId", t.Int32)))
    .select((r) => ({ id: r.id!, side: lit("buy", t.Enum8("buy", "sell")), note: lit(null, t.Nullable(t.String)) }))
    .insertInto(conn.db["app"]!["orders"]!);
  await assert.rejects(() => conn.exec(compiledIns), (e: unknown) => e instanceof ChdfError && e.code === "E-UNBOUND");

  const execIns = await conn.exec(
    conn.db["app"]!["other"]!
      .select((r) => ({ id: r.id!, side: lit("buy", t.Enum8("buy", "sell")), note: lit(null, t.Nullable(t.String)) }))
      .insertInto(conn.db["app"]!["orders"]!),
    { queryId: "exec-ins-1" },
  );
  assert.equal(execIns.queryId, "exec-ins-1");
  assert.equal(execIns.rowsWritten, 5n);
  assert.equal(execIns.bytesWritten, 128n);
  assert.deepEqual(execIns.invalidatedTables, ["app.orders"]);
  assert.equal(conn.cache.stats().entries, 1, "exec(insertInto) must invalidate target table cache tag");

  await assert.rejects(
    () => conn.exec({ sql: "SELECT {x:Int32}", params: { y: 1 } }),
    (e: unknown) => e instanceof ChdfError && e.code === "E-PARAM",
  );
  await assert.rejects(
    () => conn.exec({ sql: "SELECT {x:Int32}" }),
    (e: unknown) => e instanceof ChdfError && e.code === "E-UNBOUND",
  );
  const execParamRes = await conn.exec({
    sql: "DELETE FROM `app`.`orders` WHERE `id` = {id:Int32}",
    params: { id: 7 },
  });
  assert.equal(execParamRes.rowsWritten, 5n);
  const lastExecReq = requests[requests.length - 1]!;
  assert.ok(lastExecReq.url.includes("param_id=7"), `expected L8 param_id=7, got ${lastExecReq.url}`);

  await conn.disconnect();
});

async function snapshotOfWriteTest() {
  const { snapshotOf, table } = await import("./snapshots.ts");
  return snapshotOf([
    table("app", "orders", [
      ["id", "Int32"],
      ["side", "Enum8('buy' = 1, 'sell' = 2)"],
      ["note", "Nullable(String)"],
    ]),
    table("app", "other", [
      ["id", "Int32"],
    ]),
  ]);
}
