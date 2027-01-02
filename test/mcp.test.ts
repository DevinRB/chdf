// Tests for @chdf/chdf/mcp guardrailed MCP server, transports, LLM adapters, and chdf mcp CLI
// (L8, L10, L11, L12, L13; decision 0237, #714).

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
  planHash,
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
  evaluateVerifiedQueries,
  executeLlmToolCall,
  serveMcpStdio,
  toAiTools,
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
  await conn.exec("DROP TABLE IF EXISTS analytics.trades");
  await conn.exec("DROP TABLE IF EXISTS analytics.secrets");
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
  assert.deepEqual((init24?.result as { capabilities: unknown }).capabilities, { tools: {}, resources: {}, prompts: {} });
  assert.deepEqual((init24?.result as { serverInfo: unknown }).serverInfo, { name: "test-chdf", version: "1.0.0" });

  const init25 = await server.handleMessage({
    jsonrpc: "2.0",
    id: 2,
    method: "initialize",
    params: { protocolVersion: "2025-03-26" },
  });
  assert.equal((init25?.result as { protocolVersion: string }).protocolVersion, "2025-03-26");

  const init2511 = await server.handleMessage({
    jsonrpc: "2.0",
    id: 201,
    method: "initialize",
    params: { protocolVersion: "2025-11-25" },
  });
  assert.equal((init2511?.result as { protocolVersion: string }).protocolVersion, "2025-11-25");

  const init26Default = await server.handleMessage({
    jsonrpc: "2.0",
    id: 202,
    method: "initialize",
    params: {},
  });
  assert.equal((init26Default?.result as { protocolVersion: string }).protocolVersion, "2026-07-28");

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
    ["chdf_app_drilldown", "describe_table", "list_tables", "profile_table", "query_semantic_model", "run_sealed_query", "sample_column_values", "search_chdf_guide"],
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
    assert.equal(sampled.structuredContent?.["truncated"], false);
    assert.equal(sampled.structuredContent?.["complete"], true);

    const sampledTrunc = await server.callTool("sample_column_values", { table: "analytics.trades", column: "symbol", limit: 2 });
    assert.equal(sampledTrunc.isError, undefined);
    assert.equal((sampledTrunc.structuredContent?.["values"] as unknown[]).length, 2);
    assert.equal(sampledTrunc.structuredContent?.["truncated"], true);
    assert.equal(sampledTrunc.structuredContent?.["complete"], false);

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

test("L8, L11, L12 [fixture]: createMcpHandler enforces strict concurrent per-request tenant isolation via McpAuthContext (ADR 0244)", async () => {
  const baseConn = await openTestLocalConn();
  let connAAttaches = 0;
  let connBAttaches = 0;
  const connA = {
    ...baseConn,
    attach: (frame: any) => {
      connAAttaches++;
      return baseConn.attach(frame);
    },
  } as unknown as typeof baseConn;
  const connB = {
    ...baseConn,
    attach: (frame: any) => {
      connBAttaches++;
      return baseConn.attach(frame);
    },
  } as unknown as typeof baseConn;
  try {
    const model = buildTradesModel();
    const seenSealedParams: { tenant: string; symbol: string }[] = [];
    const sealed = seal(
      {
        byTenant: tableRef("analytics", "trades", { symbol: t.String, qty: t.UInt32 })
          .filter((r) => r.symbol.eq(param("symbol")))
          .agg((r) => ({ totalQty: r.qty.sum() })),
      },
      { target: "endpoints", serverParams: ["symbol"] },
    );

    const handler = createMcpHandler({
      path: "/mcp",
      model,
      manifest: sealed.manifest,
      policy: { allowTables: ["analytics.trades"] },
      sealedExecutor: async (_entry, params) => {
        seenSealedParams.push({ tenant: String(params["tenant"] ?? ""), symbol: String(params["symbol"] ?? "") });
        return [{ totalQty: params["symbol"] === "AAPL" ? 14 : 8 }];
      },
      authorize: async (req) => {
        const tok = req.headers.get("authorization");
        if (tok === "Bearer tenant-a") {
          await new Promise((r) => setTimeout(r, 15));
          return {
            tenantId: "tenant-a",
            conn: connA,
            policy: {
              allowTables: ["analytics.trades", "analytics.secrets"], // must NOT widen base allowTables!
              requiredFilters: [{ col: "symbol", op: "eq", value: "AAPL" }],
            },
            serverParams: { symbol: "AAPL" },
            redact: ["trader_email"],
            meta: { secretTrace: "internal-a" },
          };
        }
        if (tok === "Bearer tenant-b") {
          return {
            tenantId: "tenant-b",
            conn: connB,
            policy: {
              allowTables: ["analytics.trades"],
              requiredFilters: [{ col: "symbol", op: "eq", value: "MSFT" }],
            },
            serverParams: { symbol: "MSFT" },
            redact: (rows, ctx) => rows.map((row) => ({ ...row, price: -1, _seenTenant: ctx.tenantId === "tenant-b" })),
          };
        }
        if (tok === "Bearer shared") {
          return undefined;
        }
        return new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 });
      },
    });

    const post = (token: string, body: unknown) =>
      handler(
        new Request("https://mcp.example.com/mcp", {
          method: "POST",
          headers: { authorization: token, "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
      );

    // Fire concurrent requests for Tenant A and Tenant B
    const [resA, resB, resASecret, resSpoof, resShared] = await Promise.all([
      post("Bearer tenant-a", {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "query_semantic_model",
          arguments: { request: { from: "analytics.trades", select: ["symbol", "price", "trader_email"] } },
        },
      }),
      post("Bearer tenant-b", {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "query_semantic_model",
          arguments: { request: { from: "analytics.trades", select: ["symbol", "price", "trader_email"] } },
        },
      }),
      post("Bearer tenant-a", {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "describe_table", arguments: { table: "analytics.secrets" } },
      }),
      post("Bearer tenant-a", {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "run_sealed_query", arguments: { query: "byTenant", params: { symbol: "MSFT" } } },
      }),
      post("Bearer shared", { jsonrpc: "2.0", id: 5, method: "ping" }),
    ]);

    const bodyA = (await resA.json()) as JsonRpcResponse;
    const scA = (bodyA.result as { structuredContent: Record<string, unknown> }).structuredContent;
    assert.equal(scA["tenantId"], "tenant-a");
    assert.ok((scA["rows"] as Record<string, unknown>[]).length > 0);
    for (const row of scA["rows"] as Record<string, unknown>[]) {
      assert.equal(row["symbol"], "AAPL");
      assert.equal(row["trader_email"], "[REDACTED]");
    }
    assert.ok(scA["ledger"] !== null && typeof scA["ledger"] === "object");
    assert.equal("meta" in scA, false); // internal meta must never leak to clients

    const bodyB = (await resB.json()) as JsonRpcResponse;
    const scB = (bodyB.result as { structuredContent: Record<string, unknown> }).structuredContent;
    assert.equal(scB["tenantId"], "tenant-b");
    assert.ok((scB["rows"] as Record<string, unknown>[]).length > 0);
    for (const row of scB["rows"] as Record<string, unknown>[]) {
      assert.equal(row["symbol"], "MSFT");
      assert.equal(row["price"], -1);
      assert.equal(row["_seenTenant"], true);
    }
    assert.ok(scB["ledger"] !== null && typeof scB["ledger"] === "object");

    // Tenant A cannot widen base policy.allowTables to analytics.secrets
    const secretBody = (await resASecret.json()) as JsonRpcResponse;
    assert.equal((secretBody.result as { isError?: boolean }).isError, true);
    assert.equal((secretBody.result as { structuredContent: { code: string } }).structuredContent.code, "E-ROLE");

    // Client cannot spoof serverParams-owned parameter
    const spoofBody = (await resSpoof.json()) as JsonRpcResponse;
    assert.equal((spoofBody.result as { isError?: boolean }).isError, true);
    assert.equal((spoofBody.result as { structuredContent: { code: string } }).structuredContent.code, "E-PARAM");

    // Fast shared path when authorize returns undefined
    assert.equal(resShared.status, 200);
    assert.deepEqual(await resShared.json(), { jsonrpc: "2.0", id: 5, result: {} });

    // Valid sealed calls inject tenant-scoped serverParams cleanly
    const sealedA = (await (await post("Bearer tenant-a", {
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: { name: "run_sealed_query", arguments: { query: "byTenant", params: {} } },
    })).json()) as JsonRpcResponse;
    const sealedB = (await (await post("Bearer tenant-b", {
      jsonrpc: "2.0",
      id: 7,
      method: "tools/call",
      params: { name: "run_sealed_query", arguments: { query: "byTenant", params: {} } },
    })).json()) as JsonRpcResponse;
    assert.equal(((sealedA.result as { structuredContent: { rows: { totalQty: number }[] } }).structuredContent.rows[0]?.totalQty), 14);
    assert.equal(((sealedB.result as { structuredContent: { rows: { totalQty: number }[] } }).structuredContent.rows[0]?.totalQty), 8);
    assert.deepEqual(seenSealedParams.map((p) => p.symbol).sort(), ["AAPL", "MSFT"]);
    assert.equal(connAAttaches, 1);
    assert.equal(connBAttaches, 1);
  } finally {
    await baseConn.disconnect();
  }
});

test("L10, L11 [fixture]: MCP annotations, prompts/list + prompts/get, ledger in query_safe_plan, and RFC 9728 OAuth 2.1 metadata (ADR 0244)", async () => {
  const conn = await openTestLocalConn();
  try {
    const model = buildTradesModel();
    const server = createMcpServer({
      conn,
      model,
      allowSafePlans: true,
      prompts: [
        {
          name: "daily_brief",
          description: "Custom brief prompt",
          arguments: [{ name: "desk", description: "Trading desk", required: true }],
          render: (args) => ({
            description: `Brief for ${args["desk"]}`,
            messages: [{ role: "user", content: { type: "text", text: `Summarize ${args["desk"]} activity.` } }],
          }),
        },
      ],
    });

    // All tools carry read-only safety annotations
    const tools = server.listTools();
    assert.ok(tools.length >= 7);
    for (const tool of tools) {
      assert.deepEqual(tool.annotations, {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      });
    }

    // query_safe_plan includes ledger
    const safeIr = (conn.db["analytics"]!["trades"]! as unknown as ReturnType<typeof tableRef>)
      .select("symbol", "price")
      .limit(2)
      .toIR();
    const safeRes = await server.callTool("query_safe_plan", { plan: safeIr });
    assert.equal(safeRes.isError, undefined, JSON.stringify(safeRes.structuredContent));
    assert.ok(safeRes.structuredContent?.["ledger"] !== null && typeof safeRes.structuredContent?.["ledger"] === "object");

    // prompts/list + prompts/get
    const pList = await server.handleMessage({ jsonrpc: "2.0", id: 1, method: "prompts/list" });
    const promptNames = ((pList?.result as { prompts: { name: string }[] }).prompts).map((p) => p.name);
    assert.ok(promptNames.includes("explore_model"));
    assert.ok(promptNames.includes("check_governance"));
    assert.ok(promptNames.includes("inspect_verified_queries"));
    assert.ok(promptNames.includes("daily_brief"));

    const pGov = await server.handleMessage({
      jsonrpc: "2.0",
      id: 2,
      method: "prompts/get",
      params: { name: "check_governance", arguments: { table: "analytics.trades" } },
    });
    assert.match(((pGov?.result as { messages: { content: { text: string } }[] }).messages[0]!.content.text), /ledger\.entries/);

    const pCustom = await server.handleMessage({
      jsonrpc: "2.0",
      id: 3,
      method: "prompts/get",
      params: { name: "daily_brief", arguments: { desk: "equities" } },
    });
    assert.equal(((pCustom?.result as { messages: { content: { text: string } }[] }).messages[0]!.content.text), "Summarize equities activity.");

    const pMissingArg = await server.handleMessage({
      jsonrpc: "2.0",
      id: 4,
      method: "prompts/get",
      params: { name: "daily_brief", arguments: {} },
    });
    assert.equal(pMissingArg?.error?.code, -32602);

    const pUnknown = await server.handleMessage({
      jsonrpc: "2.0",
      id: 5,
      method: "prompts/get",
      params: { name: "missing_prompt" },
    });
    assert.equal(pUnknown?.error?.code, -32602);

    // OAuth 2.1 RFC 9728 protected-resource metadata + WWW-Authenticate on 401
    const handler = createMcpHandler({
      path: "/mcp",
      cors: true,
      oauth: {
        authorizationServers: ["https://auth.example.com"],
        scopesSupported: ["chdf:read", "chdf:query"],
        resourceDocumentation: "https://docs.example.com/mcp",
      },
      authorize: (req) => {
        if (req.headers.get("authorization") === "Bearer throw401") {
          throw Object.assign(new Error("expired"), { httpStatus: 401 });
        }
        if (req.headers.get("authorization") !== "Bearer valid") {
          return new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 });
        }
      },
    });

    const metaRes = await handler(new Request("https://api.example.com/.well-known/oauth-protected-resource/mcp"));
    assert.equal(metaRes.status, 200);
    const metaJson = (await metaRes.json()) as Record<string, unknown>;
    assert.equal(metaJson["resource"], "https://api.example.com/mcp");
    assert.deepEqual(metaJson["authorization_servers"], ["https://auth.example.com"]);
    assert.deepEqual(metaJson["bearer_methods_supported"], ["header"]);
    assert.deepEqual(metaJson["scopes_supported"], ["chdf:read", "chdf:query"]);
    assert.equal(metaJson["resource_documentation"], "https://docs.example.com/mcp");

    const rootMetaRes = await handler(new Request("https://api.example.com/.well-known/oauth-protected-resource"));
    assert.equal(rootMetaRes.status, 200);

    const preflightMeta = await handler(
      new Request("https://api.example.com/.well-known/oauth-protected-resource", { method: "OPTIONS" }),
    );
    assert.equal(preflightMeta.status, 204);

    const unauthRes = await handler(
      new Request("https://api.example.com/mcp", {
        method: "POST",
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
      }),
    );
    assert.equal(unauthRes.status, 401);
    assert.match(
      unauthRes.headers.get("www-authenticate") ?? "",
      /^Bearer resource_metadata="https:\/\/api\.example\.com\/\.well-known\/oauth-protected-resource\/mcp", scope="chdf:read chdf:query"$/,
    );

    const thrown401 = await handler(
      new Request("https://api.example.com/mcp", {
        method: "POST",
        headers: { authorization: "Bearer throw401" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" }),
      }),
    );
    assert.equal(thrown401.status, 401);
    assert.match(thrown401.headers.get("www-authenticate") ?? "", /resource_metadata="https:\/\/api\.example\.com\/\.well-known\/oauth-protected-resource\/mcp"/);
  } finally {
    await conn.disconnect();
  }
});

test("L10, L11, L13 [fixture]: toAiTools emits Vercel AI SDK v5/v6 Standard JSON Schema tools with compact toModelOutput and needsApproval (ADR 0244)", async () => {
  const conn = await openTestLocalConn();
  try {
    const model = buildTradesModel();
    const policy = { allowTables: ["analytics.trades"] };

    const aiTools = toAiTools(model, {
      conn,
      policy,
      modelPreviewRows: 2,
      softScanRows: 1000,
    });
    const qTool = aiTools["query_semantic_model"]!;
    assert.ok(qTool);
    assert.ok(qTool.description.length > 0);

    // Standard JSON Schema v1 shape
    const std = qTool.inputSchema["~standard"];
    assert.equal(std.version, 1);
    assert.equal(std.vendor, "chdf");
    assert.equal(std.jsonSchema.input()["type"], "object");
    assert.equal(std.jsonSchema.output()["type"], "object");
    const validRes = std.validate({ request: { from: "analytics.trades" } });
    assert.ok(!validRes.issues && validRes.value);
    assert.ok(std.validate({}).issues?.length);
    assert.ok(std.validate({ request: {}, extra: 1 }).issues?.length);
    assert.ok(std.validate(JSON.parse('{"__proto__":{"x":1},"request":{}}')).issues?.length);

    // execute keeps full rows + ledger; toModelOutput compacts previewRows
    const rawOut = await qTool.execute({
      from: "analytics.trades",
      by: ["symbol"],
      measures: ["trades", "volume"],
      orderBy: [{ by: "symbol", dir: "asc" }],
    });
    assert.equal((rawOut["rows"] as unknown[]).length, 3);
    assert.ok(rawOut["ledger"] !== null && typeof rawOut["ledger"] === "object");

    const modelOut = qTool.toModelOutput(rawOut);
    assert.equal(modelOut.type, "json");
    assert.equal((modelOut.value["previewRows"] as unknown[]).length, 2);
    assert.equal(modelOut.value["previewTruncated"], true);
    assert.equal(modelOut.value["rowCount"], 3);
    assert.ok(modelOut.value["planHash"]);
    assert.ok(modelOut.value["causal"]);
    assert.ok(modelOut.value["ledgerSummary"]);

    // Policy error throws ChdfError
    await assert.rejects(
      () => qTool.execute({ request: { from: "analytics.secrets", measures: ["trades"] } }),
      /validation failed/i,
    );

    // needsApproval returns true when EXPLAIN ESTIMATE exceeds softScanRows / softScanBytes without calling collect()
    let collectCalled = false;
    const estMockConn = {
      db: conn.db,
      info: () => conn.info(),
      attach: () => ({
        estimate: async () => ({ rows: 5_000n, marks: 2n, parts: 1, unknown: [], bytes: 8_000_000n }),
        collect: async () => {
          collectCalled = true;
          throw new Error("collect() must not run during needsApproval()");
        },
      }),
    } as unknown as typeof conn;

    const approvalRowsTools = toAiTools(model, { conn: estMockConn, softScanRows: 1000 });
    assert.equal(
      await approvalRowsTools["query_semantic_model"]!.needsApproval({
        request: { from: "analytics.trades", by: ["symbol"], measures: ["trades"] },
      }),
      true,
    );
    const approvalBytesTools = toAiTools(model, { conn: estMockConn, softScanBytes: 1_000_000 });
    assert.equal(
      await approvalBytesTools["query_semantic_model"]!.needsApproval({
        request: { from: "analytics.trades", by: ["symbol"], measures: ["trades"] },
      }),
      true,
    );
    const approvalHighTools = toAiTools(model, { conn: estMockConn, softScanRows: 100_000, softScanBytes: 100_000_000 });
    assert.equal(
      await approvalHighTools["query_semantic_model"]!.needsApproval({
        request: { from: "analytics.trades", by: ["symbol"], measures: ["trades"] },
      }),
      false,
    );
    const approvalDisabled = toAiTools(model, { conn: estMockConn });
    assert.equal(
      await approvalDisabled["query_semantic_model"]!.needsApproval({
        request: { from: "analytics.trades", by: ["symbol"], measures: ["trades"] },
      }),
      false,
    );
    assert.equal(collectCalled, false);
  } finally {
    await conn.disconnect();
  }
});

test("L10, L11, L12 [fixture]: VQR tools, drift refusal, chdf eval CLI, and chdf init --skills (ADR 0244)", async () => {
  const cat = catalog(tradesSnapshot);
  const model = buildTradesModel();
  const leakyModel = buildCausalViolationModel();

  const validIr = (cat.db["analytics"]!["trades"]! as unknown as ReturnType<typeof tableRef>)
    .select("symbol", "qty")
    .limit(5)
    .toIR();
  const validIrHash = planHash(validIr);

  const secretIr = (cat.db["analytics"]!["secrets"]! as unknown as ReturnType<typeof tableRef>)
    .select("id")
    .limit(1)
    .toIR();

  const vqrEntries = [
    {
      id: "top_trades",
      question: "Total trading volume and notional by symbol",
      model: "default",
      request: { from: "analytics.trades", by: ["symbol"], measures: ["volume", "notional"] },
      causal: true,
      tags: ["trades", "volume"],
    },
    {
      id: "recent_qty_ir",
      question: "Sample quantities from trades",
      ir: validIr as unknown as Record<string, unknown>,
      planHash: validIrHash,
      causal: true,
      tags: ["sample", "trades"],
    },
    {
      id: "restricted_secrets",
      question: "List secret token IDs",
      ir: secretIr as unknown as Record<string, unknown>,
      tags: ["internal"],
    },
  ];

  // MCP server exposes list_verified_queries, match_verified_query, and chdf://vqr/queries filtered by policy
  const srv = createMcpServer({
    catalog: cat,
    model,
    policy: { allowTables: ["analytics.trades"] },
    verifiedQueries: vqrEntries,
  });
  const toolNames = srv.listTools().map((t) => t.name);
  assert.ok(toolNames.includes("list_verified_queries"));
  assert.ok(toolNames.includes("match_verified_query"));
  assert.ok(srv.listResources().some((r) => r.uri === "chdf://vqr/queries"));

  const listed = await srv.callTool("list_verified_queries", {});
  assert.equal(listed.isError, undefined);
  assert.deepEqual(
    (listed.structuredContent?.["queries"] as { id: string }[]).map((q) => q.id),
    ["top_trades", "recent_qty_ir"], // restricted_secrets hidden by allowTables
  );

  const matched = await srv.callTool("match_verified_query", { question: "notional volume per symbol" });
  assert.equal(matched.isError, undefined);
  assert.equal((matched.structuredContent?.["bestMatch"] as { id: string }).id, "top_trades");

  // Drift / causal failure fails closed in createMcpServer
  assert.throws(
    () =>
      createMcpServer({
        catalog: cat,
        verifiedQueries: [{ id: "drifted", question: "bad hash", ir: validIr as unknown as Record<string, unknown>, planHash: "0".repeat(32) }],
      }),
    /planHash mismatch/i,
  );
  assert.throws(
    () =>
      createMcpServer({
        catalog: cat,
        model: leakyModel,
        verifiedQueries: [
          {
            id: "leaky",
            question: "future price",
            request: { from: "analytics.trades", by: ["symbol"], measures: ["future_price"] },
            causal: true,
          },
        ],
      }),
    /causal/i,
  );

  // evaluateVerifiedQueries reports errors cleanly without throwing
  const evalBad = evaluateVerifiedQueries(
    [
      { id: "drifted", question: "bad hash", ir: validIr as unknown as Record<string, unknown>, planHash: "0".repeat(32) },
      { id: "leaky", question: "future price", request: { from: "analytics.trades", by: ["symbol"], measures: ["future_price"] }, causal: true },
    ],
    { catalog: cat, model: leakyModel },
  );
  assert.equal(evalBad[0]!.ok, false);
  assert.equal(evalBad[0]!.planHashMatch, false);
  assert.equal(evalBad[1]!.ok, false);
  assert.equal(evalBad[1]!.causalPass, false);

  const work = mkdtempSync(join(tmpdir(), "chdf-f2-cli-"));
  try {
    const snapPath = join(work, "catalog.json");
    writeFileSync(snapPath, JSON.stringify(tradesSnapshot, null, 2), "utf8");

    const okSuitePath = join(work, "vqr-ok.json");
    writeFileSync(okSuitePath, JSON.stringify(vqrEntries, null, 2), "utf8");

    const modelPath = join(work, "model.ts");
    const indexUrl = new URL("../src/index.ts", import.meta.url).href;
    writeFileSync(
      modelPath,
      `import { catalog, count, createModel } from ${JSON.stringify(indexUrl)};
const snap = ${JSON.stringify(tradesSnapshot)};
const cat = catalog(snap);
export const model = createModel(cat, {
  analytics: {
    trades: {
      roles: { eventTime: "ts", entityKeys: ["symbol"] },
      dimensions: { symbol: (r) => r.symbol },
      measures: {
        trades: () => count(),
        volume: (r) => r.qty.sum(),
        notional: (r) => r.price.mul(r.qty).sum(),
      },
    },
  },
});
`,
      "utf8",
    );

    // chdf eval passes (table and --json)
    const evalOut: string[] = [];
    const evalErr: string[] = [];
    const evalCode = await runCli(["eval", okSuitePath, "--snapshot", snapPath, "--model", modelPath], {
      stdout: (s) => evalOut.push(s),
      stderr: (s) => evalErr.push(s),
    });
    assert.equal(evalCode, 0, evalErr.join("\n"));
    assert.match(evalOut.join("\n"), /Evaluated 3 verified query\(ies\): 3 passed, 0 failed\./);

    const evalJsonOut: string[] = [];
    const evalJsonCode = await runCli(["eval", okSuitePath, "--snapshot", snapPath, "--model", modelPath, "--json"], {
      stdout: (s) => evalJsonOut.push(s),
      stderr: () => {},
    });
    assert.equal(evalJsonCode, 0);
    assert.equal((JSON.parse(evalJsonOut.join("\n")) as { ok: boolean; passed: number }).passed, 3);

    // chdf eval fails (exit 1) on pinned hash mismatch
    const badSuitePath = join(work, "vqr-bad.json");
    writeFileSync(
      badSuitePath,
      JSON.stringify([{ id: "bad", question: "bad", ir: validIr, planHash: "f".repeat(32) }]),
      "utf8",
    );
    const badEvalOut: string[] = [];
    const badEvalCode = await runCli(["eval", badSuitePath, "--snapshot", snapPath], {
      stdout: (s) => badEvalOut.push(s),
      stderr: () => {},
    });
    assert.equal(badEvalCode, 1);
    assert.match(badEvalOut.join("\n"), /FAIL/);

    // chdf eval works with a .ts suite module
    const tsSuitePath = join(work, "vqr-suite.ts");
    writeFileSync(tsSuitePath, `export const verifiedQueries = ${JSON.stringify(vqrEntries)};\n`, "utf8");
    const tsEvalCode = await runCli(["eval", tsSuitePath, "--snapshot", snapPath, "--model", modelPath, "--json"], {
      stdout: () => {},
      stderr: () => {},
    });
    assert.equal(tsEvalCode, 0);

    // chdf init --skills emits SKILL.md for single agent and all agents, guarding overwrite without --force
    const skillsDir = join(work, "skills-proj");
    const claudeOut: string[] = [];
    const claudeCode = await runCli(["init", "--skills", "--agent", "claude", "--dir", skillsDir], {
      stdout: (s) => claudeOut.push(s),
      stderr: () => {},
    });
    assert.equal(claudeCode, 0);
    const claudeSkill = join(skillsDir, ".claude/skills/chdf/SKILL.md");
    assert.equal(existsSync(claudeSkill), true);
    const skillText = readFileSync(claudeSkill, "utf8");
    assert.match(skillText, /^---\nname: chdf\ndescription: .+\n---/);
    assert.match(skillText, /checkCausal\(\)/);
    assert.match(skillText, /ledger\(\)/);
    assert.match(skillText, /guide\(\)/);
    assert.match(skillText, /toAiTools/);

    // Refuses overwrite without --force
    const blockErr: string[] = [];
    const blockCode = await runCli(["init", "--skills", "--agent", "claude", "--dir", skillsDir], {
      stdout: () => {},
      stderr: (s) => blockErr.push(s),
    });
    assert.equal(blockCode, 1);
    assert.match(blockErr.join("\n"), /Refusing to overwrite/);

    // --agent all --force emits all 3 agent packs
    const allOut: string[] = [];
    const allCode = await runCli(["init", "--skills", "--agent", "all", "--dir", skillsDir, "--force", "--json"], {
      stdout: (s) => allOut.push(s),
      stderr: () => {},
    });
    assert.equal(allCode, 0);
    const allParsed = JSON.parse(allOut.join("\n")) as { ok: boolean; files: string[] };
    assert.equal(allParsed.ok, true);
    assert.equal(allParsed.files.length, 3);
    assert.equal(existsSync(join(skillsDir, ".cursor/skills/chdf/SKILL.md")), true);
    assert.equal(existsSync(join(skillsDir, ".codex/skills/chdf/SKILL.md")), true);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});
