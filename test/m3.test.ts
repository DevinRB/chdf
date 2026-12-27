// M3 thin slice (M3-SLICE #284; spec §4.4, §4.5, §9.5, §11.1, §11.2, §11.3; L6/overflow, S22/overflow).
// Tests identity-partitioned LRU memory cache, cost guard (preflight/server/auto), L6/overflow enforcement,
// and bounded/full Frame.values() and Frame.describe() against unit mocks and live ClickHouse 26.8 & 26.11.

import assert from "node:assert/strict";
import { test } from "node:test";
import { ChdfError, connect, param, sql, tableRef } from "../src/index.ts";
import { MemoryCache, serializeCacheKey } from "../src/cache.ts";
import { buildConnection } from "../src/connect.ts";
import { OVERFLOW_SETTING_NAME, defaultCapabilities } from "../src/probe.ts";
import type { CacheKey, CatalogSnapshot, CompiledQuery, OverflowMode, QueryBudget, Transport, TransportRequest } from "../spec/contracts.ts";
import dogfoodSnapshot from "../dogfood/catalog.json" with { type: "json" };

const enc = new TextEncoder();
const leb = (n: number): number[] => {
  const out: number[] = [];
  let v = n;
  do {
    let b = v & 0x7f;
    v >>>= 7;
    if (v) b |= 0x80;
    out.push(b);
  } while (v);
  return out;
};
const strBytes = (s: string): number[] => {
  const b = enc.encode(s);
  return [...leb(b.length), ...b];
};
const u64Bytes = (n: bigint): number[] => {
  const buf = new ArrayBuffer(8);
  new DataView(buf).setBigUint64(0, n, true);
  return [...new Uint8Array(buf)];
};
const i32Bytes = (n: number): number[] => {
  const buf = new ArrayBuffer(4);
  new DataView(buf).setInt32(0, n, true);
  return [...new Uint8Array(buf)];
};

/** Encode a small RowBinaryWithNamesAndTypes response with Int32 or String/UInt64 rows for deterministic mock transports. */
function rbInt32(colName: string, values: readonly number[]): Uint8Array {
  const bytes: number[] = [1, ...strBytes(colName), ...strBytes("Int32")];
  for (const v of values) bytes.push(...i32Bytes(v));
  return new Uint8Array(bytes);
}

function rbEstimate(rows: { db: string; table: string; parts: number; rows: bigint; marks: bigint }[]): Uint8Array {
  const cols = [
    ["database", "String"],
    ["table", "String"],
    ["parts", "UInt64"],
    ["rows", "UInt64"],
    ["marks", "UInt64"],
  ] as const;
  const bytes: number[] = [cols.length];
  for (const [n] of cols) bytes.push(...strBytes(n));
  for (const [, ty] of cols) bytes.push(...strBytes(ty));
  for (const r of rows) {
    bytes.push(...strBytes(r.db), ...strBytes(r.table), ...u64Bytes(BigInt(r.parts)), ...u64Bytes(r.rows), ...u64Bytes(r.marks));
  }
  return new Uint8Array(bytes);
}

function rbValueCounts(rows: readonly (readonly [string, bigint])[]): Uint8Array {
  const bytes: number[] = [2, ...strBytes("value"), ...strBytes("count"), ...strBytes("String"), ...strBytes("UInt64")];
  for (const [v, c] of rows) bytes.push(...strBytes(v), ...u64Bytes(c));
  return new Uint8Array(bytes);
}

function rbDistinctStrings(values: readonly string[]): Uint8Array {
  const bytes: number[] = [1, ...strBytes("value"), ...strBytes("String")];
  for (const v of values) bytes.push(...strBytes(v));
  return new Uint8Array(bytes);
}

async function refusalAsync(fn: () => Promise<unknown>): Promise<ChdfError> {
  try {
    await fn();
  } catch (err) {
    assert.ok(err instanceof ChdfError, String(err));
    return err;
  }
  assert.fail("Expected ChdfError");
}

import { versionOf } from "../src/catalog.ts";

function mockSnapshot(tableRows?: string): CatalogSnapshot {
  const keys = { sorting: false, primary: false, partition: false, sampling: false };
  const tables: CatalogSnapshot["tables"] = [
    {
      database: "market",
      table: "trades",
      engine: "MergeTree",
      sortingKey: ["symbol", "ts"],
      primaryKey: ["symbol", "ts"],
      ...(tableRows !== undefined ? { rows: tableRows } : {}),
      columns: [
        { name: "id", position: 1, typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true }, keys, domain: {} },
        {
          name: "symbol",
          position: 2,
          typeText: "String",
          dtype: { kind: "string" },
          keys: { ...keys, sorting: true, primary: true },
          domain: { list: { standing: "declared", sources: ["annotation"], values: [{ value: "SPY" as never }, { value: "QQQ" as never }] } },
        },
        {
          name: "side",
          position: 3,
          typeText: "Enum8('BUY' = 1, 'SELL' = 2)",
          dtype: { kind: "enum", bits: 8, members: [["BUY", 1], ["SELL", 2]] },
          keys,
          domain: { list: { standing: "closed", sources: ["type"], values: [{ value: "BUY" as never }, { value: "SELL" as never }] } },
        },
        { name: "ts", position: 4, typeText: "DateTime64(3, 'UTC')", dtype: { kind: "datetime64", precision: 3, timezone: "UTC" }, keys: { ...keys, sorting: true, primary: true }, domain: {} },
      ],
      constraints: [],
      roles: { inferred: { eventTime: "ts" }, annotated: {} },
    },
  ];
  return {
    snapshotVersion: "0.5",
    serverVersion: "26.11.0.0",
    pulledAt: "2026-12-01T00:00:00Z",
    catalogVersion: versionOf(tables),
    tables,
    dictionaries: [],
  };
}

const oneChunk = (bytes: Uint8Array): AsyncIterable<Uint8Array> => ({
  async *[Symbol.asyncIterator]() {
    yield bytes;
  },
});

const ALL_OVERFLOW_MODES: readonly OverflowMode[] = [
  "result", "read", "read_leaf", "timeout", "group_by", "sort", "join", "distinct", "set", "transfer",
];

test("L6/overflow, S22/overflow [fixture]: overflow matrix overrides every changeable non-throw mode to 'throw' and marks unchangeable truncating modes as complete='unknown'", async () => {
  const snap = mockSnapshot("10");

  for (const mode of ALL_OVERFLOW_MODES) {
    const modeValue = mode === "group_by" ? "any" : "break";
    const settingName = OVERFLOW_SETTING_NAME[mode];

    // Case 1: changeable non-throw mode with finite limit -> chdf overrides to 'throw' on every query, so complete stays true.
    const seenSettings: (readonly (readonly [string, string])[])[] = [];
    const capsChangeable = defaultCapabilities({
      codec: "row_binary",
      overflow: ALL_OVERFLOW_MODES.map((m) =>
        Object.freeze(
          m === mode
            ? { mode: m, value: modeValue, limit: "100", changeable: true, canTruncate: false }
            : { mode: m, value: "throw", limit: null, changeable: true, canTruncate: false },
        ),
      ),
    });
    const trChangeable: Transport = {
      kind: "mock",
      probe: async () => ({ capabilities: capsChangeable, catalog: snap }),
      execute: async (req: TransportRequest) => {
        if ("settings" in req.query) seenSettings.push(req.query.settings);
        return { codec: "row_binary", batches: oneChunk(rbInt32("id", [1, 2])) };
      },
    };
    const conn1 = buildConnection(snap, capsChangeable, trChangeable);
    const tbl1 = await (conn1.db as unknown as { market: { trades: { select(c: string): { collect(): Promise<{ meta: { complete: unknown } }> } } } }).market.trades.select("id").collect();
    assert.equal(tbl1.meta.complete, true, `${mode}: changeable override keeps complete=true`);
    assert.ok(
      seenSettings[0]?.some(([k, v]) => k === settingName && v === "throw"),
      `${mode}: must send ${settingName}=throw when server has ${modeValue} with finite limit`,
    );

    // Case 2: unchangeable non-throw mode with finite limit -> canTruncate=true, complete="unknown", incomplete={ reason: "overflow", modes: [mode] }.
    const capsLocked = defaultCapabilities({
      codec: "row_binary",
      overflow: ALL_OVERFLOW_MODES.map((m) =>
        Object.freeze(
          m === mode
            ? { mode: m, value: modeValue, limit: "100", changeable: false, canTruncate: true }
            : { mode: m, value: "throw", limit: null, changeable: false, canTruncate: false },
        ),
      ),
    });
    const trLocked: Transport = {
      kind: "mock",
      probe: async () => ({ capabilities: capsLocked, catalog: snap }),
      execute: async () => ({ codec: "row_binary", batches: oneChunk(rbInt32("id", [1, 2])) }),
    };
    const conn2 = buildConnection(snap, capsLocked, trLocked);
    const tbl2 = await (conn2.db as unknown as { market: { trades: { select(c: string): { collect(): Promise<{ meta: { complete: unknown; incomplete?: { reason: string; modes?: readonly string[] } } }> } } } }).market.trades.select("id").collect();
    assert.equal(tbl2.meta.complete, "unknown", `${mode}: locked truncating mode sets complete="unknown"`);
    assert.deepEqual(tbl2.meta.incomplete, { reason: "overflow", modes: [mode] });

    // Case 3: unchangeable non-throw mode with NO finite limit (limit: null) -> cannot truncate, complete=true.
    const capsUnlimited = defaultCapabilities({
      codec: "row_binary",
      overflow: ALL_OVERFLOW_MODES.map((m) =>
        Object.freeze(
          m === mode
            ? { mode: m, value: modeValue, limit: null, changeable: false, canTruncate: false }
            : { mode: m, value: "throw", limit: null, changeable: false, canTruncate: false },
        ),
      ),
    });
    const trUnlimited: Transport = {
      kind: "mock",
      probe: async () => ({ capabilities: capsUnlimited, catalog: snap }),
      execute: async () => ({ codec: "row_binary", batches: oneChunk(rbInt32("id", [1])) }),
    };
    const conn3 = buildConnection(snap, capsUnlimited, trUnlimited);
    const tbl3 = await (conn3.db as unknown as { market: { trades: { select(c: string): { collect(): Promise<{ meta: { complete: unknown } }> } } } }).market.trades.select("id").collect();
    assert.equal(tbl3.meta.complete, true, `${mode}: unlimited non-throw mode cannot truncate`);
  }
});

test("§11.2 [fixture]: identity-partitioned MemoryCache isolates all 7 CacheKey fields, evicts LRU by bytes, honors TTL & detach(), sends use_query_cache, and clears on disconnect()", async () => {
  // 1. All 7 CacheKey fields partition keys strictly (two identities never share an entry).
  const baseKey: CacheKey = {
    planHash: "h1",
    params: [{ name: "p" as never, type: "String" as never, value: "a" }],
    endpoint: "https://ch.example.com",
    identity: "basic:alice",
    catalogVersion: "v1",
    settings: [["join_use_nulls", "1"]],
    compilerVersion: "0.0.0",
  };
  const baseStr = serializeCacheKey(baseKey);
  const variants: CacheKey[] = [
    { ...baseKey, planHash: "h2" },
    { ...baseKey, params: [{ name: "p" as never, type: "String" as never, value: "b" }] },
    { ...baseKey, endpoint: "https://other.example.com" },
    { ...baseKey, identity: "basic:bob" },
    { ...baseKey, catalogVersion: "v2" },
    { ...baseKey, settings: [["join_use_nulls", "0"]] },
    { ...baseKey, compilerVersion: "0.1.0" },
  ];
  for (const v of variants) assert.notEqual(serializeCacheKey(v), baseStr);

  // 2. Byte-bounded LRU eviction ordering & expiration.
  const lru = new MemoryCache<string>(1300);
  lru.set("a", "A", 600, 10_000);
  lru.set("b", "B", 600, 10_000);
  assert.equal(lru.get("a", 1_000), "A"); // Touch A so B is LRU.
  lru.set("c", "C", 600, 10_000); // Must evict B, keeping A & C.
  assert.equal(lru.get("b", 1_000), undefined);
  assert.equal(lru.get("a", 1_000), "A");
  assert.equal(lru.get("c", 1_000), "C");
  assert.equal(lru.get("a", 10_000), undefined); // Expired at expiresAt.
  lru.set("huge", "H", 5000, 20_000); // Larger than maxBytes is never stored.
  assert.equal(lru.get("huge", 1_000), undefined);

  // 3. Connection-level cached() execution with deterministic clock, use_query_cache, detach() safety, identity isolation, and disconnect() clear.
  const snap = mockSnapshot("10");
  let clockMs = Date.parse("2026-12-01T12:00:00Z");
  const nowFn = () => new Date(clockMs).toISOString();
  let execCount = 0;
  const seenSettings: (readonly (readonly [string, string])[])[] = [];
  const caps = defaultCapabilities({ codec: "row_binary", serverQueryCache: true });
  const tr: Transport = {
    kind: "mock",
    probe: async () => ({ capabilities: caps, catalog: snap }),
    execute: async (req) => {
      execCount++;
      if ("settings" in req.query) seenSettings.push(req.query.settings);
      return { codec: "row_binary", batches: oneChunk(rbInt32("id", [execCount])) };
    },
  };

  const alice = buildConnection(snap, caps, tr, { now: nowFn, auth: { basic: { user: "alice", password: "x" } }, endpoint: "https://ch.example.com" });
  const bob = buildConnection(snap, caps, tr, { now: nowFn, auth: { basic: { user: "bob", password: "y" } }, endpoint: "https://ch.example.com" });
  const qAlice = (alice.db as unknown as { market: { trades: { select(c: string): { cached(ttl: string): { collect(): Promise<{ meta: { cache: string }; col(c: string): { get(i: number): unknown }; detach(): readonly ArrayBuffer[] }> } } } } }).market.trades.select("id").cached("30s");
  const qBob = (bob.db as unknown as { market: { trades: { select(c: string): { cached(ttl: string): { collect(): Promise<{ meta: { cache: string }; col(c: string): { get(i: number): unknown } }> } } } } }).market.trades.select("id").cached("30s");

  const r1 = await qAlice.collect();
  assert.equal(r1.meta.cache, "none");
  assert.equal(r1.col("id").get(0), 1);
  assert.equal(execCount, 1);
  assert.ok(seenSettings[0]?.some(([k, v]) => k === "use_query_cache" && v === "1"), "sends use_query_cache=1 when serverQueryCache is changeable");

  // Second call within TTL hits client memory cache (zero network calls).
  const r2 = await qAlice.collect();
  assert.equal(r2.meta.cache, "memory");
  assert.equal(r2.col("id").get(0), 1);
  assert.equal(execCount, 1);

  // Separate identity (bob) never shares alice's cached entry.
  const rb1 = await qBob.collect();
  assert.equal(rb1.meta.cache, "none");
  assert.equal(rb1.col("id").get(0), 2);
  assert.equal(execCount, 2);

  // Detaching a cached table evicts the entry so the next caller re-fetches instead of getting E-DETACHED.
  r2.detach();
  const r3 = await qAlice.collect();
  assert.equal(r3.meta.cache, "none");
  assert.equal(r3.col("id").get(0), 3);
  assert.equal(execCount, 3);

  // Advancing clock past 30s TTL expires the cached entry.
  clockMs += 31_000;
  const r4 = await qAlice.collect();
  assert.equal(r4.meta.cache, "none");
  assert.equal(r4.col("id").get(0), 4);
  assert.equal(execCount, 4);

  await alice.disconnect();
  assert.equal((await refusalAsync(() => qAlice.collect())).code, "E-OFFLINE");
});

test("§11.1 [fixture]: cost guard enforces preflight/server/auto guardMode, caches EXPLAIN ESTIMATE, throws E-BUDGET naming sorting-key columns, handles onUnknown, and enriches server read-limit errors", async () => {
  const snap = mockSnapshot("100000");
  let estimateCalls = 0;
  let queryCalls = 0;
  let estRows = 50_000n;
  let estUnknown = false;
  let forceServer158 = false;
  let lastSettings: readonly (readonly [string, string])[] = [];

  const makeConn = (capsOverrides: Partial<ReturnType<typeof defaultCapabilities>>, budget?: QueryBudget) => {
    const caps = defaultCapabilities({ codec: "row_binary", ...capsOverrides });
    const tr: Transport = {
      kind: "mock",
      probe: async () => ({ capabilities: caps, catalog: snap }),
      execute: async (req) => {
        const q = req.query as CompiledQuery;
        if (q.sql.startsWith("EXPLAIN ESTIMATE ")) {
          estimateCalls++;
          return {
            codec: "row_binary",
            batches: oneChunk(rbEstimate(estUnknown ? [] : [{ db: "market", table: "trades", parts: 4, rows: estRows, marks: 10n }])),
          };
        }
        queryCalls++;
        lastSettings = q.settings;
        if (forceServer158) {
          throw new ChdfError("E-SERVER", "Limit for rows (controlled by 'max_rows_to_read' setting) exceeded", {
            server: { code: 158, message: "TOO_MANY_ROWS", queryId: req.queryId },
          });
        }
        return { codec: "row_binary", batches: oneChunk(rbInt32("id", [1])) };
      },
    };
    return buildConnection(snap, caps, tr, { ...(budget ? { budget } : {}) });
  };

  // 1. Preflight blocks over-budget scan with E-BUDGET carrying estimate and sorting-key hint.
  const connPre = makeConn({}, { guardMode: "preflight", maxScanRows: 10_000 });
  const q = (connPre.db as unknown as { market: { trades: { select(c: string): { collect(o?: unknown): Promise<unknown> } } } }).market.trades.select("id");
  const overErr = await refusalAsync(() => q.collect());
  assert.equal(overErr.code, "E-BUDGET");
  assert.equal(overErr.estimate?.rows, 50_000n);
  assert.match(overErr.suggestion ?? "", /symbol, ts/);
  assert.equal(estimateCalls, 1);
  assert.equal(queryCalls, 0);

  // Cached estimate reused on second check (no duplicate EXPLAIN ESTIMATE).
  const overErr2 = await refusalAsync(() => q.collect());
  assert.equal(overErr2.code, "E-BUDGET");
  assert.equal(estimateCalls, 1);

  // skipEstimate bypasses preflight.
  await q.collect({ skipEstimate: true });
  assert.equal(queryCalls, 1);

  // Under budget executes cleanly.
  estRows = 500n;
  const connUnder = makeConn({}, { guardMode: "preflight", maxScanRows: 10_000 });
  const qUnder = (connUnder.db as unknown as { market: { trades: { select(c: string): { collect(): Promise<unknown> } } } }).market.trades.select("id");
  estimateCalls = 0;
  queryCalls = 0;
  await qUnder.collect();
  assert.equal(estimateCalls, 1);
  assert.equal(queryCalls, 1);

  // 2. onUnknown handling: deny, confirm, allow.
  estUnknown = true;
  const connDeny = makeConn({}, { guardMode: "preflight", maxScanRows: 10_000, onUnknown: "deny" });
  assert.equal((await refusalAsync(() => (connDeny.db as unknown as { market: { trades: { select(c: string): { collect(): Promise<unknown> } } } }).market.trades.select("id").collect())).code, "E-BUDGET");

  const connConfirm = makeConn({}, { guardMode: "preflight", maxScanRows: 10_000, onUnknown: "confirm" });
  const confErr = await refusalAsync(() => (connConfirm.db as unknown as { market: { trades: { select(c: string): { collect(): Promise<unknown> } } } }).market.trades.select("id").collect());
  assert.equal(confErr.code, "E-BUDGET");
  assert.match(confErr.suggestion ?? "", /skipEstimate: true/);

  const connAllow = makeConn({}, { guardMode: "preflight", maxScanRows: 10_000, onUnknown: "allow" });
  queryCalls = 0;
  await (connAllow.db as unknown as { market: { trades: { select(c: string): { collect(): Promise<unknown> } } } }).market.trades.select("id").collect();
  assert.equal(queryCalls, 1);
  estUnknown = false;

  // 3. guardMode: "auto" picks server guard when max_rows_to_read + read_overflow_mode are changeable, and preflight when not.
  estimateCalls = 0;
  queryCalls = 0;
  const changeableSettings = [
    { name: "max_rows_to_read", value: "0", changeable: true },
    { name: "read_overflow_mode", value: "throw", changeable: true },
    { name: "max_bytes_to_read", value: "0", changeable: true },
    { name: "max_execution_time", value: "0", changeable: true },
    { name: "timeout_overflow_mode", value: "throw", changeable: true },
    { name: "max_result_rows", value: "0", changeable: true },
    { name: "max_result_bytes", value: "0", changeable: true },
    { name: "result_overflow_mode", value: "throw", changeable: true },
  ];
  const connAutoServer = makeConn({ settings: changeableSettings }, {
    guardMode: "auto",
    maxScanRows: 2000,
    maxScanBytes: 1_000_000,
    maxSeconds: 15,
    maxResultRows: 500,
    maxResultBytes: 5_000_000,
  });
  await (connAutoServer.db as unknown as { market: { trades: { select(c: string): { collect(): Promise<unknown> } } } }).market.trades.select("id").collect();
  assert.equal(estimateCalls, 0, "auto mode skips EXPLAIN ESTIMATE when server read guard is changeable");
  assert.equal(queryCalls, 1);
  const sMap = new Map(lastSettings);
  assert.equal(sMap.get("max_rows_to_read"), "2000");
  assert.equal(sMap.get("read_overflow_mode"), "throw");
  assert.equal(sMap.get("max_bytes_to_read"), "1000000");
  assert.equal(sMap.get("max_execution_time"), "15");
  assert.equal(sMap.get("timeout_overflow_mode"), "throw");
  assert.equal(sMap.get("max_result_rows"), "500");
  assert.equal(sMap.get("max_result_bytes"), "5000000");
  assert.equal(sMap.get("result_overflow_mode"), "throw");

  // Server 158 error gets enriched with offline sorting-key suggestion.
  forceServer158 = true;
  const srvErr = await refusalAsync(() => (connAutoServer.db as unknown as { market: { trades: { select(c: string): { collect(): Promise<unknown> } } } }).market.trades.select("id").collect());
  assert.equal(srvErr.code, "E-SERVER");
  assert.equal(srvErr.server?.code, 158);
  assert.match(srvErr.suggestion ?? "", /symbol, ts/);
  forceServer158 = false;

  // auto falls back to preflight when max_rows_to_read is NOT changeable.
  estRows = 50_000n;
  estimateCalls = 0;
  const connAutoFallback = makeConn({ settings: [{ name: "max_rows_to_read", value: "0", changeable: false }] }, { guardMode: "auto", maxScanRows: 1000 });
  const fbErr = await refusalAsync(() => (connAutoFallback.db as unknown as { market: { trades: { select(c: string): { collect(): Promise<unknown> } } } }).market.trades.select("id").collect());
  assert.equal(fbErr.code, "E-BUDGET");
  assert.equal(estimateCalls, 1);
});

test("§4.4, §4.5, L6 [fixture]: Frame.values() bounds leaf scans BEFORE criteria without sending max_rows_to_read, probes limit+1, handles counts:false/search/cache", async () => {
  const snap = mockSnapshot("4");
  const seenQueries: CompiledQuery[] = [];
  const caps = defaultCapabilities({
    codec: "row_binary",
    settings: [
      { name: "max_rows_to_read", value: "0", changeable: true },
      { name: "read_overflow_mode", value: "throw", changeable: true },
    ],
  });
  let mode: "counts" | "counts3" | "distinct" = "counts";
  const tr: Transport = {
    kind: "mock",
    probe: async () => ({ capabilities: caps, catalog: snap }),
    execute: async (req) => {
      seenQueries.push(req.query as CompiledQuery);
      if (mode === "distinct") return { codec: "row_binary", batches: oneChunk(rbDistinctStrings(["QQQ", "SPY"])) };
      if (mode === "counts3") return { codec: "row_binary", batches: oneChunk(rbValueCounts([["SPY", 2n], ["QQQ", 1n], ["AAPL", 1n]])) };
      return { codec: "row_binary", batches: oneChunk(rbValueCounts([["SPY", 2n], ["QQQ", 2n]])) };
    },
  };
  const conn = buildConnection(snap, caps, tr, { budget: { discoveryRows: 500, maxScanRows: 1000 } });
  const trades = (conn.db as unknown as { market: { trades: ReturnType<typeof tableRef> } }).market.trades as unknown as {
    filter(fn: (r: Record<string, { eq(v: unknown): unknown }>) => unknown): {
      values(col: string, opts?: unknown): Promise<{ column: string; values: readonly { value: unknown; count?: bigint }[]; complete: unknown; domain: { list?: { standing: string } }; meta: { cache: string; incomplete?: { reason: string } } }>;
    };
    values(col: string, opts?: unknown): Promise<{ column: string; values: readonly { value: unknown; count?: bigint }[]; complete: unknown; domain: { list?: { standing: string } }; meta: { cache: string; incomplete?: { reason: string } } }>;
    cached(ttl: string): { values(col: string, opts?: unknown): Promise<{ meta: { cache: string }; values: readonly unknown[] }> };
  };

  // 1. Bounded read on filtered frame puts LIMIT discoveryRows INSIDE subquery before WHERE and NEVER sends max_rows_to_read.
  const filteredRes = await trades.filter((r) => r["side"]!.eq("BUY")).values("symbol", { limit: 10 });
  assert.equal(filteredRes.column, "symbol");
  assert.equal(filteredRes.complete, true);
  assert.equal(filteredRes.domain.list?.standing, "declared");
  assert.deepEqual(filteredRes.values, [{ value: "SPY", count: 2n }, { value: "QQQ", count: 2n }]);
  const qSql = seenQueries[0]!.sql;
  const limitPos = qSql.indexOf("LIMIT 500");
  const wherePos = qSql.indexOf("WHERE ");
  assert.ok(limitPos >= 0 && wherePos > limitPos, `bound LIMIT 500 must precede WHERE filter (decision 0030): ${qSql}`);
  assert.ok(!seenQueries[0]!.settings.some(([k]) => k === "max_rows_to_read"), "bounded discovery must NEVER send max_rows_to_read (§4.5)");

  // 2. Limit hit (limit=2, server returns 3 sentinel rows) -> sliced to 2, complete=false, incomplete.reason="limit".
  mode = "counts3";
  const cut = await trades.values("symbol", { limit: 2 });
  assert.equal(cut.values.length, 2);
  assert.equal(cut.complete, false);
  assert.equal(cut.meta.incomplete?.reason, "limit");

  // 3. counts: false omits counts, refuses order: "count", and active search sets complete=false.
  mode = "distinct";
  assert.equal((await refusalAsync(() => trades.values("symbol", { counts: false, order: "count" }))).code, "E-TYPE");
  const searched = await trades.values("symbol", { counts: false, search: "SP" });
  assert.equal(searched.complete, false, "active search never claims complete=true (contracts.ts)");
  assert.ok(searched.values.every((item) => !("count" in item)));

  // 4. Omitted optional placeholder search keeps complete=true.
  const optSearch = await trades.values("symbol", { counts: false, search: param.optional("q") });
  assert.equal(optSearch.complete, true);

  // 5. scan: "full" omits discoveryRows bound and applies ordinary server max_rows_to_read guard.
  const fullBefore = seenQueries.length;
  await trades.values("symbol", { counts: false, scan: "full" });
  assert.ok(!seenQueries[fullBefore]!.sql.includes("LIMIT 500"));
  assert.ok(seenQueries[fullBefore]!.settings.some(([k, v]) => k === "max_rows_to_read" && v === "1000"));

  // 6. cached().values() hits client LRU memory cache.
  const callsBeforeCache = seenQueries.length;
  const cv1 = await trades.cached("60s").values("symbol", { counts: false });
  assert.equal(cv1.meta.cache, "none");
  assert.equal(seenQueries.length, callsBeforeCache + 1);
  const cv2 = await trades.cached("60s").values("symbol", { counts: false });
  assert.equal(cv2.meta.cache, "memory");
  assert.equal(seenQueries.length, callsBeforeCache + 1);
});

test("§4.4, §4.5, §11.1, §11.2, L6/overflow [fixture]: live ClickHouse integration for values(), describe(), cached() LRU, MergeTree cost guard, and dogfood discovery", async () => {
  const liveUrl = process.env["CHDF_ENGINE_URL"] ?? "http://127.0.0.1:28123";
  let reachable = false;
  try {
    const ping = await fetch(`${liveUrl}/?query=SELECT+1`);
    reachable = ping.ok;
  } catch {
    reachable = false;
  }
  if (!reachable) return;

  const dbName = `chdf_m3_live_${process.pid}`;
  const execHttp = async (statement: string): Promise<void> => {
    const res = await fetch(liveUrl, { method: "POST", body: statement });
    if (!res.ok) throw new Error(`ClickHouse HTTP ${res.status}: ${await res.text()}`);
  };

  try {
    await execHttp(`DROP DATABASE IF EXISTS ${dbName}`);
    await execHttp(`CREATE DATABASE ${dbName}`);
    await execHttp(`CREATE TABLE ${dbName}.trades (
      id UInt32,
      symbol LowCardinality(String),
      side Enum8('BUY' = 1, 'SELL' = 2),
      ts DateTime64(3, 'UTC'),
      day Date,
      price Float64,
      fee Nullable(Float64),
      notional Decimal(10, 2),
      venue Nullable(String),
      flag Bool,
      tags Array(String)
    ) ENGINE = MergeTree ORDER BY (symbol, ts)`);
    await execHttp(`INSERT INTO ${dbName}.trades VALUES
      (1,  'SPY',  'BUY',  '2026-10-05 14:30:00.000', '2026-10-05', 100.0, NULL,  1000.50, 'NYSE', true,  ['etf']),
      (2,  'SPY',  'SELL', '2026-10-05 14:31:00.000', '2026-10-05', 200.0, 0.50,  2000.25, 'ARCA', false, ['etf']),
      (3,  'SPY',  'BUY',  '2026-10-05 14:32:00.000', '2026-10-05', 300.0, nan,   3000.00, NULL,   true,  ['etf', 'liq']),
      (4,  'QQQ',  'BUY',  '2026-10-05 14:33:00.000', '2026-10-05', 400.0, 1.50,  4000.75, 'NYSE', true,  ['tech']),
      (5,  'QQQ',  'SELL', '2026-10-05 14:34:00.000', '2026-10-05', 500.0, NULL,  5000.00, NULL,   false, ['tech']),
      (6,  'AAPL', 'BUY',  '2026-10-05 14:35:00.000', '2026-10-05', 150.0, 0.25,  1500.00, 'BATS', true,  ['eq']),
      (7,  'MSFT', 'BUY',  '2026-10-05 14:36:00.000', '2026-10-05', 250.0, 0.75,  2500.00, 'NYSE', true,  ['eq']),
      (8,  'NVDA', 'SELL', '2026-10-05 14:37:00.000', '2026-10-05', 350.0, NULL,  3500.00, 'ARCA', false, ['eq'])`);

    // Also load dogfood issues table to exercise discovery directly on dogfood schema.
    await execHttp(`CREATE TABLE ${dbName}.issues (
      number UInt32,
      state Enum8('open' = 1, 'closed' = 2),
      kind Enum8('package' = 1, 'decision' = 2, 'friction' = 3, 'bug' = 4),
      milestone Nullable(String),
      title String
    ) ENGINE = MergeTree ORDER BY number`);
    await execHttp(`INSERT INTO ${dbName}.issues VALUES
      (283, 'closed', 'decision', 'M3', 'core ceiling 130kb'),
      (284, 'open',   'package',  'M3', 'M3-SLICE'),
      (285, 'closed', 'package',  'M4', 'SEAL1'),
      (286, 'open',   'friction', NULL, 'small ergonomics')`);

    const conn = await connect({ url: liveUrl, databases: [dbName], cache: { memoryBytes: 4 * 1024 * 1024 } });
    try {
      const db = conn.db as Record<string, Record<string, any>>;
      const trades = db[dbName]!["trades"]!;
      const issues = db[dbName]!["issues"]!;

      // 1. Frame.values() — counted, ordered by count & value, complete=true.
      const symAll = await trades.values("symbol");
      assert.equal(symAll.complete, true);
      assert.equal(symAll.values.length, 5);
      assert.equal(symAll.values[0].value, "SPY");
      assert.equal(symAll.values[0].count, 3n);
      assert.equal(symAll.values[1].value, "QQQ");
      assert.equal(symAll.values[1].count, 2n);

      // counts: false + search prefix (case-insensitive) -> no count field, complete=false.
      const symSearch = await trades.values("symbol", { counts: false, search: "sp" });
      assert.equal(symSearch.complete, false);
      assert.deepEqual(symSearch.values, [{ value: "SPY" }]);

      // contains search.
      const symContains = await trades.values("symbol", { counts: false, search: "sf", match: "contains" });
      assert.deepEqual(symContains.values, [{ value: "MSFT" }]);

      // dropNull false vs true.
      const venuesAll = await trades.values("venue", { dropNull: false });
      assert.ok(venuesAll.values.some((v: { value: unknown }) => v.value === null));
      const venuesNonNull = await trades.values("venue", { dropNull: true });
      assert.ok(venuesNonNull.values.every((v: { value: unknown }) => v.value !== null));

      // limit n+1 probe detects truncation.
      const symCut = await trades.values("symbol", { limit: 2 });
      assert.equal(symCut.values.length, 2);
      assert.equal(symCut.complete, false);
      assert.equal(symCut.meta.incomplete?.reason, "limit");

      // Bounded discovery with tight discoveryRows on filtered frame hits bound -> complete=false (decision 0030).
      const symBounded = await trades.filter((r: any) => r.symbol.eq("SPY")).values("venue", { budget: { discoveryRows: 3 } });
      assert.equal(symBounded.complete, false);

      // scan: "full" returns complete=true even with tight discoveryRows.
      const symFull = await trades.filter((r: any) => r.symbol.eq("SPY")).values("venue", { scan: "full", budget: { discoveryRows: 3 } });
      assert.equal(symFull.complete, true);
      assert.equal(symFull.values.length, 3);

      // Closed Enum domain reported on ValueList.domain.
      const sides = await trades.values("side");
      assert.equal(sides.complete, true);
      assert.equal(sides.domain.list?.standing, "closed");

      // 2. Frame.describe() — single bounded request across all column types.
      const prof = await trades.describe({ exact: true });
      assert.equal(prof.rows, 8n);
      assert.equal(prof.complete, true);
      assert.deepEqual(prof.approximate, ["top"]);
      const byCol = new Map<string, any>(prof.columns.map((c: any) => [c.column, c]));

      // Float column with NULL and NaN: S3 counts NULL & NaN separately, min/max skip NaN, mean includes NaN!
      const fee = byCol.get("fee");
      assert.equal(fee.nulls, 3n);
      assert.equal(fee.nans, 1n);
      assert.equal(fee.min, "0.25");
      assert.equal(fee.max, "1.5");
      assert.ok(Number.isNaN(fee.mean), "S3: mean over Float64 containing NaN is NaN");

      // Regular Float64 without NaN.
      const price = byCol.get("price");
      assert.equal(price.nulls, 0n);
      assert.equal(price.nans, 0n);
      assert.equal(price.min, "100");
      assert.equal(price.max, "500");
      assert.equal(price.mean, 281.25);

      // Decimal column: canonical min/max & numeric mean.
      const notional = byCol.get("notional");
      assert.equal(notional.min, "1000.50");
      assert.equal(notional.max, "5000.00");
      assert.equal(typeof notional.mean, "number");

      // DateTime64 & Date: canonical ISO min/max, no nans, no mean.
      const ts = byCol.get("ts");
      assert.equal(ts.min, "2026-10-05T14:30:00.000Z");
      assert.equal(ts.max, "2026-10-05T14:37:00.000Z");
      assert.equal(ts.nans, undefined);
      assert.equal(ts.mean, undefined);
      const day = byCol.get("day");
      assert.equal(day.min, "2026-10-05");
      assert.equal(day.max, "2026-10-05");

      // Enum & Array: no min/max (unorderable), exact distinct & top populated.
      const side = byCol.get("side");
      assert.equal(side.min, undefined);
      assert.equal(side.max, undefined);
      assert.equal(side.distinct.count, 2n);
      assert.equal(side.distinct.exact, true);
      const tags = byCol.get("tags");
      assert.equal(tags.min, undefined);
      assert.equal(tags.distinct.count, 4n);

      // Nullable string top includes NULL count cleanly.
      const venue = byCol.get("venue");
      assert.equal(venue.nulls, 2n);
      assert.ok(venue.top.some((v: { value: unknown; count?: string }) => v.value === null && v.count === "2"));

      // top: 0 + exact: true -> approximate is empty!
      const exactNoTop = await trades.describe({ columns: ["symbol", "price"], top: 0, exact: true });
      assert.deepEqual(exactNoTop.approximate, []);
      assert.equal(exactNoTop.columns.length, 2);
      assert.deepEqual(exactNoTop.columns[0].top, []);

      // Empty filtered frame -> rows = 0n, min/max/mean absent, top = [].
      const emptyProf = await trades.filter((r: any) => r.id.gt(9999)).describe({ columns: ["price", "venue"], exact: true });
      assert.equal(emptyProf.rows, 0n);
      assert.equal(emptyProf.columns[0].min, undefined);
      assert.equal(emptyProf.columns[0].mean, undefined);
      assert.deepEqual(emptyProf.columns[0].top, []);

      // Dynamic conn.query() frame describe().
      const dynProf = await conn.query(sql`SELECT number, toString(number) AS s FROM system.numbers LIMIT 4`).describe({ exact: true });
      assert.equal(dynProf.rows, 4n);
      assert.equal(dynProf.columns.length, 2);

      // Dogfood issues table live discovery.
      const issueKinds = await issues.values("kind");
      assert.equal(issueKinds.complete, true);
      assert.equal(issueKinds.values[0].value, "package");
      assert.equal(issueKinds.values[0].count, 2n);
      const issueProf = await issues.describe({ columns: ["state", "kind", "milestone"], exact: true });
      assert.equal(issueProf.rows, 4n);
      assert.equal(issueProf.columns[2].nulls, 1n);

      // 3. Live MergeTree cost guard: preflight E-BUDGET names sorting keys (symbol, ts).
      const preErr = await refusalAsync(() =>
        trades.select("id").collect({ budget: { guardMode: "preflight", maxScanRows: 2 } }),
      );
      assert.equal(preErr.code, "E-BUDGET");
      assert.ok((preErr.estimate?.rows ?? 0n) >= 8n);
      assert.match(preErr.suggestion ?? "", /symbol, ts/);

      // Live server read guard (max_rows_to_read + read_overflow_mode='throw') -> E-SERVER 158 enriched with sorting-key hint.
      const srvReadErr = await refusalAsync(() =>
        trades.select("id").collect({ budget: { guardMode: "server", maxScanRows: 2 } }),
      );
      assert.equal(srvReadErr.code, "E-SERVER");
      assert.equal(srvReadErr.server?.code, 158);
      assert.match(srvReadErr.suggestion ?? "", /symbol, ts/);

      // Live L6/overflow server result guard (max_result_rows + result_overflow_mode='throw') -> E-SERVER 396 (no silent truncation).
      const srvResErr = await refusalAsync(() =>
        trades.select("id").collect({ budget: { guardMode: "server", maxResultRows: 2 } }),
      );
      assert.equal(srvResErr.code, "E-SERVER");
      assert.equal(srvResErr.server?.code, 396);

      // 4. Live cached() query hits client memory LRU on second execution.
      const cachedFrame = trades.select("id", "symbol").sortBy("id").cached("60s");
      const first = await cachedFrame.collect();
      assert.equal(first.meta.cache, "none");
      assert.equal(first.numRows, 8);
      const second = await cachedFrame.collect();
      assert.equal(second.meta.cache, "memory");
      assert.equal(second.numRows, 8);

      // 5. Live Connection.observe() & connect({ observe: "auto" }) (§4.5, L2, L14/observed).
      assert.equal(conn.info().tables.find((t) => t.table === "trades")?.observedAt, undefined);
      const observedConn = await conn.observe([{ database: dbName, table: "trades" }]);
      assert.notEqual(observedConn, conn);
      assert.equal(observedConn.catalogVersion, conn.catalogVersion);
      // Original connection remains unchanged and frozen (L2).
      assert.equal(conn.info().tables.find((t) => t.table === "trades")?.observedAt, undefined);
      assert.ok(typeof observedConn.info().tables.find((t) => t.table === "trades")?.observedAt === "string");
      assert.equal(observedConn.info().tables.find((t) => t.table === "issues")?.observedAt, undefined);

      const obsTrades = (observedConn.db as Record<string, Record<string, any>>)[dbName]!["trades"]!;
      const venueField = obsTrades.info().fields.find((f: any) => f.name === "venue");
      assert.equal(venueField.domain.list?.standing, "observed");
      assert.equal(venueField.domain.list?.observed?.complete, true);
      assert.deepEqual(
        venueField.domain.list?.values.map((v: any) => v.value),
        ["ARCA", "BATS", "NYSE", null],
      );
      assert.equal(venueField.domain.range?.standing, "observed");
      assert.equal(venueField.domain.range?.min, "ARCA");
      assert.equal(venueField.domain.range?.max, "NYSE");
      // Closed Enum domain stays closed.
      const sideField = obsTrades.info().fields.find((f: any) => f.name === "side");
      assert.equal(sideField.domain.list?.standing, "closed");
      // Complete observation advises A-VALUE-OUTSIDE for unseen values and compiles to identical SQL.
      assert.deepEqual(obsTrades.filter((r: any) => r.venue.eq("IEX")).advise().map((a: any) => a.code), ["A-VALUE-OUTSIDE"]);
      assert.deepEqual(obsTrades.filter((r: any) => r.venue.eq("NYSE")).advise(), []);
      assert.deepEqual(obsTrades.filter((r: any) => r.venue.eq("IEX")).sql(), trades.filter((r: any) => r.venue.eq("IEX")).sql());

      // Tight discoveryRows bound marks observation incomplete (complete: false) -> NO A-VALUE-OUTSIDE.
      const boundedConn = await conn.observe([{ database: dbName, table: "trades" }], { budget: { discoveryRows: 3 } });
      const bTrades = (boundedConn.db as Record<string, Record<string, any>>)[dbName]!["trades"]!;
      assert.equal(bTrades.info().fields.find((f: any) => f.name === "venue")?.domain.list?.observed?.complete, false);
      assert.deepEqual(bTrades.filter((r: any) => r.venue.eq("IEX")).advise(), []);

      // connect({ observe: "auto" }) observes up to budget.discoveryTables automatically.
      const autoConn = await connect({ url: liveUrl, databases: [dbName], observe: "auto", budget: { discoveryTables: 1 } });
      try {
        const obsTables = autoConn.info().tables.filter((t) => t.observedAt !== undefined);
        assert.equal(obsTables.length, 1);
      } finally {
        await autoConn.disconnect();
      }

      // Offline dogfood catalog snapshot check (sanity check snapshot loads & exposes sorting keys).
      assert.ok(dogfoodSnapshot.tables.length >= 4);
    } finally {
      await conn.disconnect();
    }
  } finally {
    await execHttp(`DROP DATABASE IF EXISTS ${dbName}`);
  }
});

/** Encode one RowBinaryWithNamesAndTypes row for Connection.observe() mock tests. */
function rbObserveStringCol(rows: bigint, nulls: bigint, dist: bigint, vals: readonly string[], minVal: string | null, maxVal: string | null): Uint8Array {
  const cols = [
    ["_chdf_rows", "UInt64"],
    ["_chdf_null_0", "UInt64"],
    ["_chdf_dist_0", "UInt64"],
    ["_chdf_vals_0", "Array(String)"],
    ["_chdf_min_0", "Nullable(String)"],
    ["_chdf_max_0", "Nullable(String)"],
  ] as const;
  const bytes: number[] = [cols.length];
  for (const [n] of cols) bytes.push(...strBytes(n));
  for (const [, ty] of cols) bytes.push(...strBytes(ty));
  bytes.push(...u64Bytes(rows), ...u64Bytes(nulls), ...u64Bytes(dist));
  bytes.push(...leb(vals.length));
  for (const v of vals) bytes.push(...strBytes(v));
  if (minVal === null) bytes.push(1);
  else bytes.push(0, ...strBytes(minVal));
  if (maxVal === null) bytes.push(1);
  else bytes.push(0, ...strBytes(maxVal));
  return new Uint8Array(bytes);
}

test("§4.5, L2, L14/observed [fixture]: Connection.observe() and connect({ observe: 'auto' }) stamp identity/completeness, preserve immutability, enforce bounds, and handle failures safely", async () => {
  const baseSnap = mockSnapshot("4");
  const keys = { sorting: false, primary: false, partition: false, sampling: false };
  const tables = baseSnap.tables.map((tb) => ({
    ...tb,
    columns: [
      ...tb.columns,
      { name: "venue", position: 5, typeText: "String", dtype: { kind: "string" as const }, keys, domain: {} },
    ],
  }));
  const snap: CatalogSnapshot = { ...baseSnap, catalogVersion: versionOf(tables), tables };
  const executed: string[] = [];
  let rowCount = 4n;
  let shouldFail = false;
  const makeTransport = (kind: "mock" | "endpoint" = "mock"): Transport => ({
    kind,
    probe: async () => ({ capabilities: defaultCapabilities(), catalog: snap }),
    execute: async (req: TransportRequest) => {
      executed.push((req.query as CompiledQuery).sql);
      if (shouldFail) throw new ChdfError("E-SERVER", "permission denied");
      const bytes = rbObserveStringCol(rowCount, 0n, 2n, ["ARCA", "NYSE"], "ARCA", "NYSE");
      return {
        codec: "row_binary",
        batches: (async function* () { yield bytes; })(),
      };
    },
  });

  const conn = buildConnection(snap, defaultCapabilities(), makeTransport(), {
    auth: { basic: { user: "alice", password: "secret" } },
    now: () => "2026-12-01T10:00:00Z",
  });

  // Explicit observe() returns a new frozen Connection and leaves original untouched (L2).
  const observedConn = await conn.observe([{ database: "market", table: "trades" }], { columns: ["venue"] });
  assert.equal(executed.length, 1);
  assert.ok(executed[0]!.includes("groupUniqArray(1001)"));
  assert.equal(conn.info().tables[0]!.observedAt, undefined);
  assert.equal(observedConn.info().tables[0]!.observedAt, "2026-12-01T10:00:00Z");
  assert.equal(observedConn.catalogVersion, conn.catalogVersion);
  assert.ok(Object.isFrozen(observedConn) && Object.isFrozen(observedConn.db));

  const venueField = (observedConn.db as Record<string, Record<string, any>>)["market"]!["trades"]!.info().fields.find((f: any) => f.name === "venue");
  assert.equal(venueField.domain.list.standing, "observed");
  assert.deepEqual(venueField.domain.list.observed, { at: "2026-12-01T10:00:00Z", identity: "basic:alice", complete: true });
  assert.deepEqual(
    (observedConn.db as Record<string, Record<string, any>>)["market"]!["trades"]!.filter((r: any) => r.venue.eq("IEX")).advise().map((a: any) => a.code),
    ["A-VALUE-OUTSIDE"],
  );
  assert.deepEqual(
    (observedConn.db as Record<string, Record<string, any>>)["market"]!["trades"]!.filter((r: any) => r.venue.eq("NYSE")).advise(),
    [],
  );

  // Bounded read reaching discoveryRows marks complete: false and stays silent on advise().
  rowCount = 2n;
  const partialConn = await conn.observe([{ database: "market", table: "trades" }], { columns: ["venue"], budget: { discoveryRows: 2 } });
  const partialField = (partialConn.db as Record<string, Record<string, any>>)["market"]!["trades"]!.info().fields.find((f: any) => f.name === "venue");
  assert.equal(partialField.domain.list.observed.complete, false);
  assert.deepEqual((partialConn.db as Record<string, Record<string, any>>)["market"]!["trades"]!.filter((r: any) => r.venue.eq("IEX")).advise(), []);

  // Error checks: unknown table/column -> E-NAME, bad input -> E-TYPE, disconnected -> E-OFFLINE.
  assert.equal((await refusalAsync(() => conn.observe([{ database: "market", table: "nope" }]))).code, "E-NAME");
  assert.equal((await refusalAsync(() => conn.observe([{ database: "market", table: "trades" }], { columns: ["nope"] }))).code, "E-NAME");
  assert.equal((await refusalAsync(() => (conn as any).observe("bad"))).code, "E-TYPE");

  // connect({ observe: "auto" }) skips endpoint transport and never fails connect() on query error.
  executed.length = 0;
  const endpointConn = await connect({ url: "https://api.example.invalid", transport: makeTransport("endpoint"), observe: "auto" });
  assert.equal(executed.length, 0);
  assert.equal(endpointConn.info().tables[0]!.observedAt, undefined);

  shouldFail = true;
  const resilientConn = await connect({ url: "http://127.0.0.1:8123", transport: makeTransport("mock"), observe: "auto" });
  assert.equal(resilientConn.info().tables[0]!.observedAt, undefined);

  // Disconnected connection refuses observe() with E-OFFLINE.
  await conn.disconnect();
  assert.equal((await refusalAsync(() => conn.observe([]))).code, "E-OFFLINE");
});

test("§11.1, L6 [fixture]: H-10 empty 0-part MergeTree EXPLAIN ESTIMATE reports 0 rows instead of unknown while non-MergeTree and malformed responses remain unknown (#656)", async () => {
  const keys = { sorting: false, primary: false, partition: false, sampling: false };
  const idCol = { name: "id", position: 1, typeText: "Int32", dtype: { kind: "int" as const, bits: 32 as const, signed: true }, keys, domain: {} };
  const tables: CatalogSnapshot["tables"] = [
    { database: "market", table: "mt_empty", engine: "MergeTree", sortingKey: ["id"], primaryKey: ["id"], rows: "0", columns: [idCol], constraints: [], roles: { inferred: {}, annotated: {} } },
    { database: "market", table: "rmt_empty", engine: "ReplacingMergeTree", sortingKey: ["id"], primaryKey: ["id"], rows: "0", columns: [idCol], constraints: [], roles: { inferred: {}, annotated: {} } },
    { database: "market", table: "mt_full", engine: "MergeTree", sortingKey: ["id"], primaryKey: ["id"], rows: "50", columns: [idCol], constraints: [], roles: { inferred: {}, annotated: {} } },
    { database: "market", table: "mem_empty", engine: "Memory", sortingKey: [], primaryKey: [], rows: "0", columns: [idCol], constraints: [], roles: { inferred: {}, annotated: {} } },
  ];
  const snap: CatalogSnapshot = {
    snapshotVersion: "0.5",
    serverVersion: "26.12.0.0",
    pulledAt: "2026-12-27T00:00:00Z",
    catalogVersion: versionOf(tables),
    tables,
    dictionaries: [],
  };

  let estimatePayload: () => Uint8Array = () => rbEstimate([]);
  const caps = defaultCapabilities({ codec: "row_binary" });
  const tr: Transport = {
    kind: "mock",
    probe: async () => ({ capabilities: caps, catalog: snap }),
    execute: async (req) => {
      const q = req.query as CompiledQuery;
      if (q.sql.startsWith("EXPLAIN ESTIMATE ")) {
        return { codec: "row_binary", batches: oneChunk(estimatePayload()) };
      }
      return { codec: "row_binary", batches: oneChunk(rbInt32("id", [])) };
    },
  };
  const conn = buildConnection(snap, caps, tr, { budget: { guardMode: "preflight", maxScanRows: 100, onUnknown: "deny" } });
  const db = conn.db as unknown as Record<string, Record<string, any>>;

  // 1. Empty 0-part MergeTree and ReplacingMergeTree with 0-row EXPLAIN ESTIMATE -> rows=0n, unknown=[], collect() allowed!
  const estEmpty = await db["market"]!["mt_empty"]!.estimate();
  assert.equal(estEmpty.rows, 0n);
  assert.equal(estEmpty.parts, 0);
  assert.equal(estEmpty.marks, 0n);
  assert.deepEqual(estEmpty.unknown, []);
  assert.equal((await db["market"]!["mt_empty"]!.collect()).numRows, 0);
  assert.deepEqual((await db["market"]!["rmt_empty"]!.estimate()).unknown, []);
  assert.equal((await db["market"]!["rmt_empty"]!.collect()).numRows, 0);

  // 2. Empty Memory table (non-MergeTree, even with rows="0") stays unknown and is blocked by onUnknown: "deny"!
  const estMem = await db["market"]!["mem_empty"]!.estimate();
  assert.deepEqual(estMem.unknown, ["market.mem_empty"]);
  assert.equal((await refusalAsync(() => db["market"]!["mem_empty"]!.collect())).code, "E-BUDGET");

  // 3. Non-empty MergeTree returning 0 rows from EXPLAIN ESTIMATE remains unknown (never silently bypassed).
  const estFullUnknown = await db["market"]!["mt_full"]!.estimate();
  assert.deepEqual(estFullUnknown.unknown, ["market.mt_full"]);
  assert.equal((await refusalAsync(() => db["market"]!["mt_full"]!.collect())).code, "E-BUDGET");

  // 4. Join of empty MergeTree + non-empty MergeTree (EXPLAIN ESTIMATE emits only mt_full) -> unknown=[]!
  estimatePayload = () => rbEstimate([{ db: "market", table: "mt_full", parts: 1, rows: 50n, marks: 1n }]);
  const estJoinMt = await db["market"]!["mt_empty"]!.join(db["market"]!["mt_full"]!, { on: "id" }).estimate();
  assert.deepEqual(estJoinMt.unknown, []);
  assert.equal(estJoinMt.rows, 50n);

  // 5. Join of empty MergeTree + Memory -> only Memory is listed in unknown.
  estimatePayload = () => rbEstimate([]);
  const estJoinMem = await db["market"]!["mt_empty"]!.join(db["market"]!["mem_empty"]!, { on: "id" }).estimate();
  assert.deepEqual(estJoinMem.unknown, ["market.mem_empty"]);
  assert.equal((await refusalAsync(() => db["market"]!["mt_empty"]!.join(db["market"]!["mem_empty"]!, { on: "id" }).collect())).code, "E-BUDGET");

  // 6. Malformed EXPLAIN ESTIMATE schema (missing required 5 columns) treats even empty MergeTree as unknown!
  estimatePayload = () => rbInt32("unexpected", []);
  const estBad = await db["market"]!["mt_empty"]!.estimate();
  assert.deepEqual(estBad.unknown, ["market.mt_empty"]);
  assert.equal((await refusalAsync(() => db["market"]!["mt_empty"]!.collect({ cache: "bypass" }))).code, "E-BUDGET");
  await conn.disconnect();

  // 7. Live ClickHouse check (if server is reachable).
  const liveUrl = process.env["CHDF_ENGINE_URL"] ?? "http://127.0.0.1:28123";
  let reachable = false;
  try {
    reachable = (await fetch(`${liveUrl}/?query=SELECT+1`)).ok;
  } catch {
    reachable = false;
  }
  if (!reachable) return;

  const dbName = `chdf_h10_656_${process.pid}`;
  const execHttp = async (statement: string): Promise<void> => {
    const res = await fetch(liveUrl, { method: "POST", body: statement });
    if (!res.ok) throw new Error(`ClickHouse HTTP ${res.status}: ${await res.text()}`);
  };
  try {
    await execHttp(`DROP DATABASE IF EXISTS ${dbName}`);
    await execHttp(`CREATE DATABASE ${dbName}`);
    await execHttp(`CREATE TABLE ${dbName}.mt_empty (id Int32, s String) ENGINE = MergeTree ORDER BY id`);
    await execHttp(`CREATE TABLE ${dbName}.mem_empty (id Int32) ENGINE = Memory`);
    await execHttp(`CREATE TABLE ${dbName}.mem_full (id Int32) ENGINE = Memory`);
    await execHttp(`INSERT INTO ${dbName}.mem_full VALUES (1), (2)`);

    const liveConn = await connect({
      url: liveUrl,
      databases: [dbName],
      budget: { guardMode: "preflight", maxScanRows: 100, onUnknown: "deny" },
    });
    try {
      const liveDb = liveConn.db as Record<string, Record<string, any>>;
      const liveEstEmpty = await liveDb[dbName]!["mt_empty"]!.estimate();
      assert.equal(liveEstEmpty.rows, 0n);
      assert.equal(liveEstEmpty.parts, 0);
      assert.deepEqual(liveEstEmpty.unknown, []);
      assert.equal((await liveDb[dbName]!["mt_empty"]!.collect()).numRows, 0);

      // Non-MergeTree tables remain blocked by onUnknown: "deny".
      assert.equal((await refusalAsync(() => liveDb[dbName]!["mem_empty"]!.collect())).code, "E-BUDGET");
      assert.equal((await refusalAsync(() => liveDb[dbName]!["mem_full"]!.collect())).code, "E-BUDGET");
      assert.equal((await refusalAsync(() => liveConn.query(sql`SELECT number FROM system.numbers LIMIT 2`).collect())).code, "E-BUDGET");

      // Inserting rows into previously empty MergeTree picks up live EXPLAIN ESTIMATE counts immediately.
      await execHttp(`INSERT INTO ${dbName}.mt_empty VALUES (1, 'a'), (2, 'b'), (3, 'c')`);
      const afterInsert = await liveDb[dbName]!["mt_empty"]!.estimate();
      assert.equal(afterInsert.rows, 3n);
      assert.deepEqual(afterInsert.unknown, []);
      assert.equal(
        (await refusalAsync(() => liveDb[dbName]!["mt_empty"]!.collect({ budget: { guardMode: "preflight", maxScanRows: 1, onUnknown: "deny" }, cache: "bypass" }))).code,
        "E-BUDGET",
      );
    } finally {
      await liveConn.disconnect();
    }
  } finally {
    await execHttp(`DROP DATABASE IF EXISTS ${dbName}`);
  }
});

test("§9.7, §11.2, L6 [fixture]: M-06 concurrent in-flight dedup and MemoryCache hits give each caller an independent DetachState and transfer-safe buffers (#656)", async () => {
  const snap = mockSnapshot("10");
  const caps = defaultCapabilities({ codec: "row_binary" });
  let execCount = 0;
  let releaseExec: (() => void) | undefined;
  let gate: Promise<void> | undefined;

  const tr: Transport = {
    kind: "mock",
    probe: async () => ({ capabilities: caps, catalog: snap }),
    execute: async () => {
      execCount++;
      const cur = execCount;
      if (gate) await gate;
      return { codec: "row_binary", batches: oneChunk(rbInt32("id", [cur * 10, cur * 10 + 1])) };
    },
  };

  const conn = buildConnection(snap, caps, tr);
  const trades = (conn.db as unknown as { market: { trades: any } }).market.trades;

  // 1. Concurrent uncached in-flight dedup: Caller A detaches synchronously (and transfers ArrayBuffers!) without breaking Caller B.
  gate = new Promise<void>((resolve) => {
    releaseExec = resolve;
  });
  const qUncached = trades.select("id");
  const pA = qUncached.collect().then((tblA: any) => {
    const bufs = tblA.detach();
    // Simulate Worker transfer neutering the returned ArrayBuffers.
    structuredClone(bufs, { transfer: [...bufs] });
    assert.throws(() => tblA.numRows, (e: unknown) => e instanceof ChdfError && e.code === "E-DETACHED");
    return tblA;
  });
  const pB = qUncached.collect();
  releaseExec!();
  const [tblA, tblB] = await Promise.all([pA, pB]);
  assert.equal(execCount, 1, "concurrent callers must share one wire execution");
  assert.equal(tblB.meta.cache, "inflight");
  assert.equal(tblB.numRows, 2);
  assert.deepEqual(tblB.col("id").toArray(), [10, 11]);
  assert.throws(() => tblA.toObjects(), (e: unknown) => e instanceof ChdfError && e.code === "E-DETACHED");
  const bufsB = tblB.detach();
  assert.ok(bufsB.length > 0);
  assert.throws(() => tblB.numRows, (e: unknown) => e instanceof ChdfError && e.code === "E-DETACHED");

  // 2. MemoryCache hits: detaching one hit evicts the cache entry & subtracts bytes, while peer handles stay live and readable!
  gate = undefined;
  const qCached = trades.select("id").cached("60s");
  const r1 = await qCached.collect();
  const r2 = await qCached.collect();
  const r3 = await qCached.collect();
  assert.equal(execCount, 2);
  assert.equal(r1.meta.cache, "none");
  assert.equal(r2.meta.cache, "memory");
  assert.equal(r3.meta.cache, "memory");
  assert.equal(conn.cache.stats().entries, 1);

  const r2Bufs = r2.detach();
  structuredClone(r2Bufs, { transfer: [...r2Bufs] });
  assert.throws(() => r2.numRows, (e: unknown) => e instanceof ChdfError && e.code === "E-DETACHED");
  assert.equal(conn.cache.stats().entries, 0, "detaching a cached handle must evict the memory cache entry");
  assert.equal(conn.cache.stats().bytes, 0, "detaching a cached handle must subtract its bytes immediately");

  // Peers r1 and r3 remain completely live & unaffected!
  assert.deepEqual(r1.col("id").toArray(), [20, 21]);
  assert.deepEqual(r3.col("id").toArray(), [20, 21]);

  // Re-populating the cache and detaching a stale peer (r3) must NOT evict the new entry (r4)!
  const r4 = await qCached.collect();
  assert.equal(execCount, 3);
  assert.equal(r4.meta.cache, "none");
  assert.equal(conn.cache.stats().entries, 1);
  r3.detach();
  assert.equal(conn.cache.stats().entries, 1, "detaching stale old handle must not evict refreshed cache entry");
  const r5 = await qCached.collect();
  assert.equal(r5.meta.cache, "memory");
  assert.deepEqual(r5.col("id").toArray(), [30, 31]);

  // Detaching r1 does not affect r4 or r5 either.
  r1.detach();
  assert.deepEqual(r4.col("id").toArray(), [30, 31]);
  assert.deepEqual(r5.col("id").toArray(), [30, 31]);

  await conn.disconnect();
});

