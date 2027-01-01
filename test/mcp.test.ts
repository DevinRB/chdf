// Tests for @chdf/chdf/mcp guardrailed MCP server, transports, LLM adapters, and chdf mcp CLI
// (L8, L10, L11, L12, L13; decision 0237, #714).

import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { runCli } from "../src/cli.ts";
import { connectLocal, createChdbTransport } from "../src/chdb.ts";
import {
  catalog,
  connect,
  count,
  createModel,
  param,
  t,
  tableRef,
  type Catalog,
  type ColType,
  type Connection,
  type TEnum,
  type TFloat,
  type TInt,
  type TStr,
  type TTime,
} from "../src/index.ts";
import {
  createMcpHandler,
  createMcpServer,
  executeLlmToolCall,
  serveMcpStdio,
  toLlmTools,
  type JsonRpcResponse,
} from "../src/mcp.ts";
import { seal } from "../src/seal.ts";
import { snapshotOf } from "../src/pull.ts";

const tradesSnapshot = snapshotOf({
  tables: [
    {
      database: "analytics",
      name: "trades",
      engine: "MergeTree",
      comment: "Executed trades",
      sorting_key: "symbol, ts",
      primary_key: "symbol",
      partition_key: "toYYYYMM(ts)",
      total_rows: "5",
    },
    {
      database: "analytics",
      name: "secrets",
      engine: "MergeTree",
      comment: "Restricted table",
      sorting_key: "id",
      primary_key: "id",
      partition_key: "",
      total_rows: "1",
    },
  ],
  columns: [
    { database: "analytics", table: "trades", name: "symbol", type: "LowCardinality(String)", is_in_sorting_key: "1", is_in_primary_key: "1", comment: "Ticker symbol" },
    { database: "analytics", table: "trades", name: "ts", type: "DateTime64(3, 'UTC')", is_in_sorting_key: "1", is_in_primary_key: "0", comment: "Event timestamp" },
    { database: "analytics", table: "trades", name: "side", type: "Enum8('BUY' = 1, 'SELL' = 2)", is_in_sorting_key: "0", is_in_primary_key: "0", comment: "" },
    { database: "analytics", table: "trades", name: "price", type: "Float64", is_in_sorting_key: "0", is_in_primary_key: "0", comment: "Trade price" },
    { database: "analytics", table: "trades", name: "qty", type: "UInt32", is_in_sorting_key: "0", is_in_primary_key: "0", comment: "Quantity" },
    { database: "analytics", table: "trades", name: "trader_email", type: "String", is_in_sorting_key: "0", is_in_primary_key: "0", comment: "PII email" },
    { database: "analytics", table: "secrets", name: "id", type: "UInt64", is_in_sorting_key: "1", is_in_primary_key: "1", comment: "" },
    { database: "analytics", table: "secrets", name: "token", type: "String", is_in_sorting_key: "0", is_in_primary_key: "0", comment: "" },
  ],
  pulledAt: "2026-12-31T00:00:00Z",
  serverVersion: "26.11.1.1",
});

function buildTradesModel() {
  const cat = catalog(tradesSnapshot);
  return createModel(cat as any, {
    analytics: {
      trades: {
        roles: { eventTime: "ts", entityKeys: ["symbol"] },
        dimensions: {
          symbol: (r: any) => r.symbol,
          side: (r: any) => r.side,
        },
        measures: {
          trades: () => count(),
          volume: (r: any) => r.qty.sum(),
          notional: (r: any) => r.price.mul(r.qty).sum(),
        },
      },
    },
  });
}

function buildCausalViolationModel() {
  const cat = catalog(tradesSnapshot);
  return createModel(cat as any, {
    analytics: {
      trades: {
        roles: { eventTime: "ts", entityKeys: ["symbol"] },
        dimensions: { symbol: (r: any) => r.symbol },
        measures: {
          future_price: (r: any) => r.price.shift(-1, { by: "symbol", orderBy: "ts" }).sum(),
        },
      },
    },
  });
}

async function openTestLocalConn() {
  const conn = await connectLocal({ databases: ["analytics"] });
  await conn.exec("CREATE DATABASE IF NOT EXISTS analytics");
  await conn.exec(`
    CREATE TABLE analytics.trades (
      symbol LowCardinality(String),
      ts DateTime64(3, 'UTC'),
      side Enum8('BUY' = 1, 'SELL' = 2),
      price Float64,
      qty UInt32,
      trader_email String
    ) ENGINE = MergeTree ORDER BY (symbol, ts)
  `);
  await conn.exec(`
    INSERT INTO analytics.trades VALUES
      ('AAPL', '2026-12-01 10:00:00.000', 'BUY', 190.5, 10, 'alice@example.com'),
      ('AAPL', '2026-12-01 10:05:00.000', 'SELL', 191.0, 4, 'alice@example.com'),
      ('MSFT', '2026-12-01 10:01:00.000', 'BUY', 420.0, 5, 'bob@example.com'),
      ('MSFT', '2026-12-01 10:02:00.000', 'BUY', 421.0, 3, 'carol@example.com'),
      ('NVDA', '2026-12-01 10:03:00.000', 'SELL', 135.25, 20, 'dave@example.com')
  `);
  await conn.exec(`
    CREATE TABLE analytics.secrets (
      id UInt64,
      token String
    ) ENGINE = MergeTree ORDER BY id
  `);
  await conn.exec(`INSERT INTO analytics.secrets VALUES (1, 'super-secret')`);
  await conn.refresh();
  return conn;
}

test("L10, L11 [fixture]: MCP JSON-RPC 2.0 initialize, notifications/initialized, ping, tools/list, resources, and error resilience", async () => {
  const model = buildTradesModel();
  const cat = catalog(tradesSnapshot);
  const frame = tableRef("analytics", "trades", { symbol: t.String, side: t.Enum("BUY", "SELL"), qty: t.UInt32 })
    .filter((r) => [r.symbol.eq(param("sym")), r.side.eq(param("side"))])
    .agg((r) => ({ totalQty: r.qty.sum() }));
  const sealed = seal({ qtyBySym: frame }, { target: "endpoints" });

  const server = createMcpServer({
    name: "test-chdf",
    version: "1.0.0",
    catalog: cat,
    model,
    manifest: sealed.manifest,
    policy: { allowTables: ["analytics.trades"] },
    redactColumns: ["trader_email"],
  });

  // Negotiates 2024-11-05 and 2025-03-26 cleanly
  const init24 = await server.handleMessage({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2024-11-05" },
  });
  assert.equal((init24?.result as { protocolVersion: string }).protocolVersion, "2024-11-05");
  assert.deepEqual((init24?.result as { capabilities: unknown }).capabilities, { tools: {}, resources: {} });
  assert.deepEqual((init24?.result as { serverInfo: unknown }).serverInfo, { name: "test-chdf", version: "1.0.0" });

  const init25 = await server.handleMessage({
    jsonrpc: "2.0",
    id: 2,
    method: "initialize",
    params: { protocolVersion: "2025-03-26" },
  });
  assert.equal((init25?.result as { protocolVersion: string }).protocolVersion, "2025-03-26");

  // Notification produces NO response
  const notif = await server.handleMessage({ jsonrpc: "2.0", method: "notifications/initialized" });
  assert.equal(notif, null);
  const customNotif = await server.handleMessage({ jsonrpc: "2.0", method: "ping" });
  assert.equal(customNotif, null);

  // Ping
  const ping = await server.handleMessage({ jsonrpc: "2.0", id: 3, method: "ping" });
  assert.deepEqual(ping?.result, {});

  // tools/list hides disabled-by-default query_safe_plan
  const listRes = await server.handleMessage({ jsonrpc: "2.0", id: 4, method: "tools/list" });
  const toolNames = ((listRes?.result as { tools: { name: string }[] }).tools).map((x) => x.name);
  assert.deepEqual(
    toolNames.sort(),
    ["describe_table", "list_tables", "profile_table", "query_semantic_model", "run_sealed_query", "sample_column_values", "search_chdf_guide"],
  );
  assert.ok(!toolNames.includes("query_safe_plan"));

  // resources/list & resources/read
  const resList = await server.handleMessage({ jsonrpc: "2.0", id: 5, method: "resources/list" });
  const uris = ((resList?.result as { resources: { uri: string }[] }).resources).map((r) => r.uri);
  assert.ok(uris.includes("chdf://catalog/schema"));
  assert.ok(uris.includes("chdf://guide/summary"));
  assert.ok(uris.includes("chdf://models/default"));
  assert.ok(uris.includes("chdf://manifest/queries"));

  const schemaRes = await server.handleMessage({ jsonrpc: "2.0", id: 6, method: "resources/read", params: { uri: "chdf://catalog/schema" } });
  const schemaText = ((schemaRes?.result as { contents: { text: string }[] }).contents[0]!.text);
  const schemaParsed = JSON.parse(schemaText) as { tables: { fullName: string }[] };
  assert.deepEqual(schemaParsed.tables.map((tb) => tb.fullName), ["analytics.trades"]); // secrets filtered by allowTables

  const guideRes = await server.handleMessage({ jsonrpc: "2.0", id: 7, method: "resources/read", params: { uri: "chdf://guide/summary" } });
  assert.match((guideRes?.result as { contents: { text: string }[] }).contents[0]!.text, /# chdf guide/);

  const manifestRes = await server.handleMessage({ jsonrpc: "2.0", id: 8, method: "resources/read", params: { uri: "chdf://manifest/queries" } });
  const manifestText = (manifestRes?.result as { contents: { text: string }[] }).contents[0]!.text;
  assert.match(manifestText, /qtyBySym/);
  assert.doesNotMatch(manifestText, /SELECT/); // never exposes SQL text

  // Invalid JSON / invalid params / unknown method / unknown resource never crash
  assert.equal((await server.handleMessage("{bad json"))?.error?.code, -32700);
  assert.equal((await server.handleMessage({ jsonrpc: "2.0", id: 9, method: "nope/nope" }))?.error?.code, -32601);
  assert.equal((await server.handleMessage({ jsonrpc: "2.0", id: 10, method: "tools/call", params: {} }))?.error?.code, -32602);
  assert.equal((await server.handleMessage({ jsonrpc: "2.0", id: 11, method: "resources/read", params: { uri: "chdf://missing" } }))?.error?.code, -32002);

  // Disabled query_safe_plan explicitly returns isError: true
  const disabledCall = await server.callTool("query_safe_plan", { plan: {} });
  assert.equal(disabledCall.isError, true);
  assert.equal(disabledCall.structuredContent?.["code"], "E-CAPABILITY");

  // Prototype pollution keys rejected (L11)
  const polluted = await server.handleMessage(
    JSON.parse('{"jsonrpc":"2.0","id":12,"method":"tools/call","params":{"name":"list_tables","arguments":{"__proto__":{"polluted":true}}}}'),
  );
  assert.equal(polluted?.error?.code, -32602);
  assert.equal(({} as Record<string, unknown>)["polluted"], undefined);
});

test("L8, L11, L12, L13 [fixture]: all 8 MCP tools enforce guardrails against embedded ClickHouse", async () => {
  const conn = await openTestLocalConn();
  try {
    const model = buildTradesModel();
    const tradesFrame = conn.db["analytics"]!["trades"]! as unknown as ReturnType<typeof tableRef>;
    const directSealed = seal(
      {
        qtyBySide: tradesFrame
          .filter((r: any) => r.side.eq(param("side")))
          .groupBy("side")
          .agg((r: any) => ({ qty: r.qty.sum() })),
      },
      { target: "direct" },
    );

    const server = createMcpServer({
      conn,
      model,
      manifest: directSealed.manifest,
      policy: { allowTables: ["analytics.trades"] },
      allowSafePlans: true,
      allowFunctions: [],
      maxRows: 3,
      maxScanRows: 100,
      redactColumns: ["trader_email"],
    });

    // 1. list_tables honors allowTables
    const listed = await server.callTool("list_tables");
    assert.equal(listed.isError, undefined);
    assert.deepEqual((listed.structuredContent?.["tables"] as { fullName: string }[]).map((tb) => tb.fullName), ["analytics.trades"]);

    // 2. describe_table returns columns, keys, semantic measures/dimensions, and blocks secrets
    const desc = await server.callTool("describe_table", { table: "analytics.trades" });
    assert.equal(desc.isError, undefined);
    assert.ok((desc.structuredContent?.["measures"] as { name: string }[]).some((m) => m.name === "notional"));
    assert.ok((desc.structuredContent?.["columns"] as { name: string; redacted?: boolean }[]).find((c) => c.name === "trader_email")?.redacted);
    const blockedDesc = await server.callTool("describe_table", { table: "analytics.secrets" });
    assert.equal(blockedDesc.isError, true);
    assert.equal(blockedDesc.structuredContent?.["code"], "E-ROLE");

    // 3. sample_column_values uses L8-safe Frame query, honors maxRows & redactColumns, rejects injection
    const sampled = await server.callTool("sample_column_values", { table: "analytics.trades", column: "symbol", limit: 10 });
    assert.equal(sampled.isError, undefined);
    const vals = sampled.structuredContent?.["values"] as { value: string; count: number }[];
    assert.equal(vals.length, 3);
    assert.equal(sampled.structuredContent?.["truncated"], true);

    const sampledSearch = await server.callTool("sample_column_values", { table: "analytics.trades", column: "symbol", search: "NV' OR 1=1--" });
    assert.equal(sampledSearch.isError, undefined);
    assert.deepEqual(sampledSearch.structuredContent?.["values"], []); // safely parameterized, zero injection!

    const redactedSample = await server.callTool("sample_column_values", { table: "analytics.trades", column: "trader_email" });
    assert.equal(redactedSample.isError, true);
    assert.equal(redactedSample.structuredContent?.["code"], "E-ROLE");

    const badColSample = await server.callTool("sample_column_values", { table: "analytics.trades", column: "symbol; DROP TABLE analytics.trades" });
    assert.equal(badColSample.isError, true);
    assert.equal(badColSample.structuredContent?.["code"], "E-NAME");

    // 4. profile_table redacts sensitive columns without exposing stats
    const profiled = await server.callTool("profile_table", { table: "analytics.trades", columns: ["symbol", "price", "trader_email"] });
    assert.equal(profiled.isError, undefined);
    const profCols = profiled.structuredContent?.["columns"] as Record<string, unknown>[];
    assert.equal(profCols.find((c) => c["column"] === "trader_email")?.["redacted"], true);
    assert.equal(profCols.find((c) => c["column"] === "trader_email")?.["min"], undefined);
    assert.ok(profCols.find((c) => c["column"] === "price")?.["mean"] !== undefined);

    // 5. search_chdf_guide
    const guideSearch = await server.callTool("search_chdf_guide", { query: "weighted average", limit: 5 });
    assert.equal(guideSearch.isError, undefined);
    assert.ok((guideSearch.structuredContent?.["results"] as { name: string }[]).some((r) => r.name === "wavg"));
    const guideLookup = await server.callTool("search_chdf_guide", { name: "createMcpServer" });
    assert.equal(guideLookup.structuredContent?.["count"], 1);

    // 6. query_semantic_model executes valid requests, redacts PII, rejects invalid requests
    const semRes = await server.callTool("query_semantic_model", {
      request: {
        from: "analytics.trades",
        by: ["symbol"],
        measures: ["trades", "volume", "notional"],
        orderBy: [{ by: "volume", dir: "desc" }],
      },
    });
    assert.equal(semRes.isError, undefined, JSON.stringify(semRes.structuredContent));
    assert.equal(semRes.structuredContent?.["rowCount"], 3);
    assert.match(String(semRes.structuredContent?.["sql"]), /SELECT/);

    const semRedact = await server.callTool("query_semantic_model", {
      request: {
        from: "analytics.trades",
        select: ["symbol", "trader_email"],
        limit: 2,
      },
    });
    assert.equal(semRedact.isError, undefined);
    for (const row of semRedact.structuredContent?.["rows"] as Record<string, unknown>[]) {
      assert.equal(row["trader_email"], "[REDACTED]");
    }
    assert.deepEqual(semRedact.structuredContent?.["redactedColumns"], ["trader_email"]);

    const semInvalid = await server.callTool("query_semantic_model", {
      request: { from: "analytics.secrets", measures: ["trades"] },
    });
    assert.equal(semInvalid.isError, true);
    assert.equal(semInvalid.structuredContent?.["code"], "E-IR");

    // 7. query_safe_plan (enabled here) accepts clean IR, blocks raw SQL, disallowed functions & allowTables bypass
    const validIr = (conn.db["analytics"]!["trades"]! as unknown as ReturnType<typeof tableRef>)
      .select("symbol", "price", "trader_email")
      .limit(2)
      .toIR();
    const safeRes = await server.callTool("query_safe_plan", { plan: validIr });
    assert.equal(safeRes.isError, undefined, JSON.stringify(safeRes.structuredContent));
    assert.equal(safeRes.structuredContent?.["rowCount"], 2);
    for (const row of safeRes.structuredContent?.["rows"] as Record<string, unknown>[]) {
      assert.equal(row["trader_email"], "[REDACTED]");
    }
    assert.ok(Array.isArray(safeRes.structuredContent?.["advisories"]));

    const rawSqlIr = {
      irVersion: "0.5.0",
      root: { kind: "rawQuery", parts: ["SELECT * FROM analytics.secrets"] },
    };
    const rawBlocked = await server.callTool("query_safe_plan", { plan: rawSqlIr });
    assert.equal(rawBlocked.isError, true);
    assert.equal(rawBlocked.structuredContent?.["code"], "E-IR");

    const callIr = {
      irVersion: "0.5.0",
      root: {
        kind: "project",
        mode: "select",
        source: { kind: "scan", database: "analytics", table: "trades", final: false },
        exprs: [["x", { kind: "call", fn: "version", params: [], args: [] }]],
      },
    };
    const fnBlocked = await server.callTool("query_safe_plan", { plan: callIr });
    assert.equal(fnBlocked.isError, true);
    assert.equal(fnBlocked.structuredContent?.["code"], "E-IR");

    const secretScanIr = (conn.db["analytics"]!["secrets"]! as unknown as ReturnType<typeof tableRef>).select("id", "token").toIR();
    const tableBlocked = await server.callTool("query_safe_plan", { plan: secretScanIr });
    assert.equal(tableBlocked.isError, true);
    assert.equal(tableBlocked.structuredContent?.["code"], "E-ROLE");

    // 8. run_sealed_query validates enum params and executes direct manifest via conn transport
    const sealedOk = await server.callTool("run_sealed_query", { query: "qtyBySide", params: { side: "BUY" } });
    assert.equal(sealedOk.isError, undefined, JSON.stringify(sealedOk.structuredContent));
    assert.equal((sealedOk.structuredContent?.["rows"] as { qty: number }[])[0]?.qty, 18);

    const sealedBadEnum = await server.callTool("run_sealed_query", { query: "qtyBySide", params: { side: "INVALID" } });
    assert.equal(sealedBadEnum.isError, true);
    assert.equal(sealedBadEnum.structuredContent?.["code"], "E-VALUE");

    const sealedMissing = await server.callTool("run_sealed_query", { query: "doesNotExist" });
    assert.equal(sealedMissing.isError, true);
    assert.equal(sealedMissing.structuredContent?.["code"], "E-NAME");
  } finally {
    await conn.disconnect();
  }
});

test("L12, L13 [fixture]: requireCausal rejects look-ahead models and maxScanRows/maxScanBytes circuit breaker stops scans before collect()", async () => {
  const conn = await openTestLocalConn();
  try {
    // Causal enforcement
    const leakyModel = buildCausalViolationModel();
    const causalServer = createMcpServer({
      conn,
      model: leakyModel,
      requireCausal: true,
    });
    const causalRes = await causalServer.callTool("query_semantic_model", {
      request: { from: "analytics.trades", by: ["symbol"], measures: ["future_price"] },
    });
    assert.equal(causalRes.isError, true);
    assert.equal(causalRes.structuredContent?.["code"], "E-LAW");
    assert.match(String(causalRes.structuredContent?.["message"]), /causal/i);

    // Pre-execution estimate() circuit breaker (must NOT invoke collect())
    let collectCalled = false;
    const mockAttached = {
      sql: () => ({ sql: "SELECT * FROM analytics.trades", params: [], planHash: "abc" }),
      advise: () => [],
      checkCausal: () => ({ ok: true, violations: [], opaque: [] }),
      estimate: async () => ({ rows: 500_000n, marks: 64n, parts: 4, unknown: [], bytes: 10_000_000n }),
      collect: async () => {
        collectCalled = true;
        throw new Error("collect() must not be called when estimate() exceeds budget");
      },
    };
    const mockConn = {
      db: conn.db,
      info: () => conn.info(),
      attach: () => mockAttached,
      frame: () => mockAttached,
    } as unknown as typeof conn;

    const rowBudgetServer = createMcpServer({
      conn: mockConn,
      model: buildTradesModel(),
      maxScanRows: 10_000,
    });
    const rowBudgetRes = await rowBudgetServer.callTool("query_semantic_model", {
      request: { from: "analytics.trades", by: ["symbol"], measures: ["trades"] },
    });
    assert.equal(rowBudgetRes.isError, true);
    assert.equal(rowBudgetRes.structuredContent?.["code"], "E-BUDGET");
    assert.equal(collectCalled, false);

    const byteBudgetServer = createMcpServer({
      conn: mockConn,
      model: buildTradesModel(),
      maxScanBytes: 1_000_000,
    });
    const byteBudgetRes = await byteBudgetServer.callTool("query_semantic_model", {
      request: { from: "analytics.trades", by: ["symbol"], measures: ["trades"] },
    });
    assert.equal(byteBudgetRes.isError, true);
    assert.equal(byteBudgetRes.structuredContent?.["code"], "E-BUDGET");
    assert.equal(collectCalled, false);
  } finally {
    await conn.disconnect();
  }
});

test("L10 [fixture]: toLlmTools emits OpenAI, Anthropic, and Gemini schemas and executeLlmToolCall shares identical guardrails", async () => {
  const conn = await openTestLocalConn();
  try {
    const model = buildTradesModel();
    const policy = { allowTables: ["analytics.trades"], maxLimit: 2 };

    const openaiTools = toLlmTools(model, { provider: "openai", policy });
    assert.equal(openaiTools.length, 1);
    const oa = openaiTools[0] as { type: string; function: { name: string; parameters: Record<string, unknown> } };
    assert.equal(oa.type, "function");
    assert.equal(oa.function.name, "query_semantic_model");
    assert.equal(oa.function.parameters["type"], "object");

    const anthropicTools = toLlmTools(model, { provider: "anthropic", policy });
    const an = anthropicTools[0] as { name: string; description: string; input_schema: Record<string, unknown> };
    assert.equal(an.name, "query_semantic_model");
    assert.ok(an.description.length > 0);
    assert.equal(an.input_schema["type"], "object");

    const geminiTools = toLlmTools(model, { provider: "gemini", policy });
    const gm = geminiTools[0] as { name: string; description: string; parameters: Record<string, unknown> };
    assert.equal(gm.name, "query_semantic_model");
    assert.equal("$schema" in gm.parameters, false);
    assert.equal("additionalProperties" in gm.parameters, false);

    // Manifest adapter
    const sealed = seal(
      { q: tableRef("analytics", "trades", { symbol: t.String }).select("symbol") },
      { target: "endpoints" },
    );
    const manifestTools = toLlmTools(sealed.manifest, { provider: "openai" });
    assert.equal((manifestTools[0] as { function: { name: string } }).function.name, "run_sealed_query");

    // OpenAI JSON-string call shape (also tests direct unwrapped AnalyticalRequest)
    const oaExec = await executeLlmToolCall(
      { conn, model, policy },
      {
        id: "call_1",
        type: "function",
        function: {
          name: "query_semantic_model",
          arguments: JSON.stringify({ from: "analytics.trades", by: ["symbol"], measures: ["trades"], limit: 2 }),
        },
      },
    );
    assert.equal(oaExec.ok, true);
    assert.equal(oaExec.id, "call_1");
    assert.equal((oaExec.data?.["rows"] as unknown[]).length, 2);

    // Anthropic input shape hitting policy maxLimit refusal
    const anExec = await executeLlmToolCall(
      { conn, model, policy },
      {
        id: "toolu_2",
        name: "query_semantic_model",
        input: { request: { from: "analytics.trades", by: ["symbol"], measures: ["trades"], limit: 50 } },
      },
    );
    assert.equal(anExec.ok, false);
    assert.equal(anExec.error?.code, "E-IR");

    // Gemini args shape
    const gmExec = await executeLlmToolCall(
      { conn, model, policy },
      {
        name: "search_chdf_guide",
        args: { name: "rollup" },
      },
    );
    assert.equal(gmExec.ok, true);
    assert.equal(gmExec.data?.["count"], 1);
  } finally {
    await conn.disconnect();
  }
});

test("L10, L11 [fixture]: createMcpHandler Streamable HTTP handles POST, batch, notifications (202), CORS OPTIONS, 405, 413, and auth", async () => {
  const handler = createMcpHandler({
    path: "/mcp",
    cors: { origin: ["https://app.example.com"], credentials: true },
    maxBodyBytes: 256,
    authorize: (req) => {
      if (req.headers.get("authorization") !== "Bearer ok") {
        return new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 });
      }
    },
  });

  // 404 on wrong path
  const wrongPath = await handler(new Request("https://mcp.example.com/other", { method: "POST", body: "{}" }));
  assert.equal(wrongPath.status, 404);

  // CORS preflight OPTIONS
  const preflight = await handler(
    new Request("https://mcp.example.com/mcp", {
      method: "OPTIONS",
      headers: { origin: "https://app.example.com" },
    }),
  );
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get("access-control-allow-origin"), "https://app.example.com");
  assert.equal(preflight.headers.get("access-control-allow-credentials"), "true");

  // 405 on GET
  const getRes = await handler(new Request("https://mcp.example.com/mcp", { method: "GET" }));
  assert.equal(getRes.status, 405);
  assert.match(getRes.headers.get("allow") ?? "", /POST/);

  // 401 from authorize hook with CORS applied
  const unauth = await handler(
    new Request("https://mcp.example.com/mcp", {
      method: "POST",
      headers: { origin: "https://app.example.com" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    }),
  );
  assert.equal(unauth.status, 401);
  assert.equal(unauth.headers.get("access-control-allow-origin"), "https://app.example.com");

  // 202 for notification-only POST
  const notifRes = await handler(
    new Request("https://mcp.example.com/mcp", {
      method: "POST",
      headers: { authorization: "Bearer ok" },
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    }),
  );
  assert.equal(notifRes.status, 202);

  // 200 for valid JSON-RPC POST
  const pingRes = await handler(
    new Request("https://mcp.example.com/mcp", {
      method: "POST",
      headers: { authorization: "Bearer ok", origin: "https://app.example.com" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 7, method: "ping" }),
    }),
  );
  assert.equal(pingRes.status, 200);
  assert.deepEqual(await pingRes.json(), { jsonrpc: "2.0", id: 7, result: {} });

  // 200 for batch containing notification + request
  const batchRes = await handler(
    new Request("https://mcp.example.com/mcp", {
      method: "POST",
      headers: { authorization: "Bearer ok" },
      body: JSON.stringify([
        { jsonrpc: "2.0", method: "notifications/initialized" },
        { jsonrpc: "2.0", id: 8, method: "ping" },
      ]),
    }),
  );
  assert.equal(batchRes.status, 200);
  assert.deepEqual(await batchRes.json(), [{ jsonrpc: "2.0", id: 8, result: {} }]);

  // 400 parse error on bad JSON
  const badJson = await handler(
    new Request("https://mcp.example.com/mcp", {
      method: "POST",
      headers: { authorization: "Bearer ok" },
      body: "{oops",
    }),
  );
  assert.equal(badJson.status, 400);
  assert.equal(((await badJson.json()) as JsonRpcResponse).error?.code, -32700);

  // 413 on oversized body
  const bigRes = await handler(
    new Request("https://mcp.example.com/mcp", {
      method: "POST",
      headers: { authorization: "Bearer ok" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 9, method: "ping", params: { pad: "x".repeat(400) } }),
    }),
  );
  assert.equal(bigRes.status, 413);
});

test("L10 [fixture]: serveMcpStdio handles newline-delimited JSON-RPC, split chunks, EOF, and AbortSignal", async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const chunks: string[] = [];
  output.on("data", (c) => chunks.push(String(c)));

  const done = serveMcpStdio({ input, output, catalog: catalog(tradesSnapshot) });
  // Write split chunk + notification + ping + invalid line
  input.write('{"jsonrpc":"2.0","id":1,"method":"init');
  input.write('ialize","params":{"protocolVersion":"2025-03-26"}}\n');
  input.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
  input.write('{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"list_tables","arguments":{}}}\n');
  input.write("not-json\n");
  input.end();
  await done;

  const lines = chunks.join("").trim().split("\n").map((l) => JSON.parse(l) as JsonRpcResponse);
  assert.equal(lines.length, 3); // no line for notification!
  assert.equal(lines[0]!.id, 1);
  assert.equal((lines[0]!.result as { protocolVersion: string }).protocolVersion, "2025-03-26");
  assert.equal(lines[1]!.id, 2);
  assert.equal((lines[1]!.result as { structuredContent: { count: number } }).structuredContent.count, 2);
  assert.equal(lines[2]!.error?.code, -32700);

  // AbortSignal stops immediately
  const ac = new AbortController();
  const input2 = new PassThrough();
  const output2 = new PassThrough();
  const done2 = serveMcpStdio({ input: input2, output: output2, signal: ac.signal });
  ac.abort();
  await done2;
});

test("L8, L10 [fixture]: chdf mcp CLI runs over stdio with --snapshot, --model, --max-rows, and --help", async () => {
  const outHelp: string[] = [];
  const errHelp: string[] = [];
  const helpCode = await runCli(["mcp", "--help"], {
    stdout: (s) => outHelp.push(s),
    stderr: (s) => errHelp.push(s),
  });
  assert.equal(helpCode, 0);
  assert.match(outHelp.join("\n"), /Usage: chdf mcp/);
  assert.match(outHelp.join("\n"), /--allow-safe-plans/);

  const work = mkdtempSync(join(tmpdir(), "chdf-mcp-cli-"));
  try {
    const snapPath = join(work, "catalog.json");
    writeFileSync(snapPath, JSON.stringify(tradesSnapshot, null, 2), "utf8");

    const input = new PassThrough();
    const output = new PassThrough();
    const outChunks: string[] = [];
    output.on("data", (c) => outChunks.push(String(c)));

    const stdoutLines: string[] = [];
    const stderrLines: string[] = [];
    const cliPromise = runCli(["mcp", "--snapshot", snapPath, "--max-rows", "5", "--require-causal"], {
      stdout: (s) => stdoutLines.push(s),
      stderr: (s) => stderrLines.push(s),
      input,
      output,
    });

    input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } })}\n`);
    input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "list_tables", arguments: {} } })}\n`);
    input.end();

    const exitCode = await cliPromise;
    assert.equal(exitCode, 0, stderrLines.join("\n"));
    assert.equal(stdoutLines.length, 0); // JSON-RPC only goes to output stream
    const parsed = outChunks.join("").trim().split("\n").map((l) => JSON.parse(l) as JsonRpcResponse);
    assert.equal(parsed.length, 2);
    assert.equal((parsed[1]!.result as { structuredContent: { count: number } }).structuredContent.count, 2);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test("L10 [fixture]: createMcpServer accepts typed Catalog<C, Sem> and Connection<C, Sem> with narrowed semantics (#742)", async () => {
  type TypedTradesDb = {
    readonly analytics: {
      readonly trades: {
        readonly symbol: ColType<TStr, false>;
        readonly ts: ColType<TTime, false>;
        readonly side: ColType<TEnum<"BUY" | "SELL">, false>;
        readonly price: ColType<TFloat, false>;
        readonly qty: ColType<TInt<32, false>, false>;
        readonly trader_email: ColType<TStr, false>;
      };
      readonly secrets: {
        readonly id: ColType<TInt<64, false>, false>;
        readonly token: ColType<TStr, false>;
      };
    };
  };
  type TypedTradesSem = {
    readonly analytics: {
      readonly trades: {
        readonly entityKeys: "symbol";
        readonly measures: "trades" | "volume";
        readonly measureTypes: {
          readonly trades: ColType<TInt<64, false>, false>;
          readonly volume: ColType<TInt<64, false>, false>;
        };
        readonly dimensions: "symbol" | "side";
      };
    };
  };

  // Offline typed Catalog<C, Sem> passes directly without `.snapshot` or casts.
  const typedCat: Catalog<TypedTradesDb, TypedTradesSem> = catalog<TypedTradesDb, TypedTradesSem>(tradesSnapshot);
  const offlineServer = createMcpServer({
    name: "typed-cat-mcp",
    catalog: typedCat,
    policy: { allowTables: ["analytics.trades"] },
  });
  const listRes = await offlineServer.callTool("list_tables", {});
  assert.equal(listRes.isError, undefined);
  assert.equal((listRes.structuredContent as { count: number }).count, 1);

  const descRes = await offlineServer.callTool("describe_table", { table: "analytics.trades" });
  assert.equal(descRes.isError, undefined);
  const desc = descRes.structuredContent as { database: string; table: string };
  assert.equal(desc.database, "analytics");
  assert.equal(desc.table, "trades");

  // Live typed Connection<C, Sem> passes directly without casts.
  const transport = createChdbTransport();
  const typedConn: Connection<TypedTradesDb, TypedTradesSem> = await connect<TypedTradesDb, TypedTradesSem>({
    url: "http://chdb.invalid",
    transport,
    snapshot: tradesSnapshot,
  });
  try {
    await typedConn.exec({ sql: "CREATE DATABASE IF NOT EXISTS analytics" });
    await typedConn.exec({
      sql: `
        CREATE TABLE analytics.trades (
          symbol LowCardinality(String),
          ts DateTime64(3, 'UTC'),
          side Enum8('BUY' = 1, 'SELL' = 2),
          price Float64,
          qty UInt32,
          trader_email String
        ) ENGINE = MergeTree ORDER BY (symbol, ts)
      `,
    });
    await typedConn.exec({
      sql: `
        INSERT INTO analytics.trades VALUES
          ('AAPL', '2026-12-01 10:00:00.000', 'BUY', 190.5, 10, 'alice@example.com'),
          ('MSFT', '2026-12-01 10:01:00.000', 'SELL', 420.0, 5, 'bob@example.com')
      `,
    });

    const liveServer = createMcpServer({
      name: "typed-conn-mcp",
      conn: typedConn,
      policy: { allowTables: ["analytics.trades"] },
    });
    const sampleRes = await liveServer.callTool("sample_column_values", {
      table: "analytics.trades",
      column: "symbol",
      limit: 5,
    });
    assert.equal(sampleRes.isError, undefined);
    const values = (sampleRes.structuredContent as { values: { value: string }[] }).values.map((v) => v.value).sort();
    assert.deepEqual(values, ["AAPL", "MSFT"]);
  } finally {
    await typedConn.disconnect();
  }
});

