// Tests for Wave F11 MCP Apps Proof-Carrying BI (`ui://chdf/explorer`, SEP-1865 / MCP 2026-07-28)
// (L8, L10, L11, L12, L13; ADR 0254, issue #757).

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import vm from "node:vm";
import { connectLocal } from "../src/chdb.ts";
import { catalog, count, createModel, param, t, tableRef } from "../src/index.ts";
import {
  buildMcpAppExplorerHtml,
  createMcpHandler,
  createMcpServer,
  MCP_APP_CSP_META,
  MCP_APP_EXPLORER_URI,
  MCP_APP_EXTENSION_ID,
  MCP_APP_MIME_TYPE,
  toAiTools,
  toLlmTools,
  type JsonRpcResponse,
} from "../src/mcp.ts";
import { MCP_APP_CSP_POLICY, safeJsonForScript } from "../src/mcp-app-ui.ts";
import { snapshotOf } from "../src/pull.ts";
import { seal } from "../src/seal.ts";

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
    { database: "analytics", table: "trades", name: "symbol", type: "LowCardinality(String)", is_in_sorting_key: "1", is_in_primary_key: "1", comment: "Ticker" },
    { database: "analytics", table: "trades", name: "ts", type: "DateTime64(3, 'UTC')", is_in_sorting_key: "1", is_in_primary_key: "0", comment: "Timestamp" },
    { database: "analytics", table: "trades", name: "side", type: "Enum8('BUY' = 1, 'SELL' = 2)", is_in_sorting_key: "0", is_in_primary_key: "0", comment: "" },
    { database: "analytics", table: "trades", name: "price", type: "Float64", is_in_sorting_key: "0", is_in_primary_key: "0", comment: "Price" },
    { database: "analytics", table: "trades", name: "qty", type: "UInt32", is_in_sorting_key: "0", is_in_primary_key: "0", comment: "Quantity" },
    { database: "analytics", table: "trades", name: "trader_email", type: "String", is_in_sorting_key: "0", is_in_primary_key: "0", comment: "PII" },
    { database: "analytics", table: "secrets", name: "id", type: "UInt64", is_in_sorting_key: "1", is_in_primary_key: "1", comment: "" },
    { database: "analytics", table: "secrets", name: "token", type: "String", is_in_sorting_key: "0", is_in_primary_key: "0", comment: "" },
  ],
  pulledAt: "2027-01-01T00:00:00Z",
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

test("L10, L11 [fixture]: SEP-1865 initialize capability negotiation across protocol versions and enableMcpApps opt-out (ADR 0254)", async () => {
  const server = createMcpServer({
    catalog: catalog(tradesSnapshot),
    model: buildTradesModel(),
    allowSafePlans: true,
  });

  // 2026-07-28, 2025-11-25, and 2025-03-26 advertise io.modelcontextprotocol/ui extension.
  for (const proto of ["2026-07-28", "2025-11-25", "2025-03-26"]) {
    const res = await server.handleMessage({
      jsonrpc: "2.0",
      id: proto,
      method: "initialize",
      params: { protocolVersion: proto },
    });
    const result = res?.result as { protocolVersion: string; capabilities: Record<string, unknown> };
    assert.equal(result.protocolVersion, proto);
    assert.deepEqual(result.capabilities["extensions"], {
      [MCP_APP_EXTENSION_ID]: { mimeTypes: [MCP_APP_MIME_TYPE] },
    });
  }

  // Legacy 2024-11-05 omits extensions for backward compatibility.
  const init24 = await server.handleMessage({
    jsonrpc: "2.0",
    id: "2024-11-05",
    method: "initialize",
    params: { protocolVersion: "2024-11-05" },
  });
  assert.deepEqual((init24?.result as { capabilities: unknown }).capabilities, {
    tools: {},
    resources: {},
    prompts: {},
  });

  // enableMcpApps: false omits extension capability, resource, tool, and _meta.ui annotations.
  const sealed = seal(
    { qtyBySide: tableRef("analytics", "trades", { side: t.String, qty: t.UInt32 }).select("side", "qty") },
    { target: "endpoints" },
  );
  const optedOut = createMcpServer({
    catalog: catalog(tradesSnapshot),
    model: buildTradesModel(),
    manifest: sealed.manifest,
    allowSafePlans: true,
    enableMcpApps: false,
  });
  const optInit = await optedOut.handleMessage({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2026-07-28" },
  });
  assert.equal("extensions" in ((optInit?.result as { capabilities: Record<string, unknown> }).capabilities), false);
  assert.equal(optedOut.listResources().some((r) => r.uri === MCP_APP_EXPLORER_URI), false);
  const readDisabled = await optedOut.handleMessage({
    jsonrpc: "2.0",
    id: 2,
    method: "resources/read",
    params: { uri: MCP_APP_EXPLORER_URI },
  });
  assert.equal(readDisabled?.error?.code, -32002);
  const toolsOut = optedOut.listTools();
  assert.equal(toolsOut.some((tool) => tool.name === "chdf_app_drilldown"), false);
  for (const name of ["query_semantic_model", "run_sealed_query", "query_safe_plan"]) {
    const def = toolsOut.find((tool) => tool.name === name);
    assert.ok(def, `expected ${name}`);
    assert.equal(def._meta, undefined);
  }
  const drillDisabled = await optedOut.callTool("chdf_app_drilldown", { request: { from: "analytics.trades" } });
  assert.equal(drillDisabled.isError, true);
  assert.equal(drillDisabled.structuredContent?.["code"], "E-CAPABILITY");
});

test("L10, L11 [fixture]: resources/list + resources/read serve zero-network CSP-strict XSS-safe ui://chdf/explorer HTML (ADR 0254)", async () => {
  const maliciousTitle = '<script>alert("xss")</script> & "\'';
  const server = createMcpServer({
    name: maliciousTitle,
    catalog: catalog(tradesSnapshot),
    model: buildTradesModel(),
  });

  const listRes = await server.handleMessage({ jsonrpc: "2.0", id: 1, method: "resources/list" });
  const resources = (listRes?.result as { resources: { uri: string; mimeType?: string; _meta?: { ui?: { csp?: unknown } } }[] }).resources;
  const explorer = resources.find((r) => r.uri === MCP_APP_EXPLORER_URI);
  assert.ok(explorer, "resources/list must register ui://chdf/explorer");
  assert.equal(explorer.mimeType, MCP_APP_MIME_TYPE);
  assert.deepEqual(explorer._meta?.ui?.csp, { connectDomains: [], resourceDomains: [] });
  assert.deepEqual(MCP_APP_CSP_META, { connectDomains: [], resourceDomains: [] });

  const readRes = await server.handleMessage({
    jsonrpc: "2.0",
    id: 2,
    method: "resources/read",
    params: { uri: MCP_APP_EXPLORER_URI },
  });
  const content = (readRes?.result as { contents: { uri: string; mimeType: string; text: string; _meta?: { ui?: { csp?: unknown } } }[] }).contents[0]!;
  assert.equal(content.uri, MCP_APP_EXPLORER_URI);
  assert.equal(content.mimeType, MCP_APP_MIME_TYPE);
  assert.deepEqual(content._meta?.ui?.csp, { connectDomains: [], resourceDomains: [] });

  const html = content.text;
  // Exact strict zero-network hash-based meta CSP directive (no 'unsafe-inline').
  assert.doesNotMatch(MCP_APP_CSP_POLICY, /unsafe-inline|unsafe-eval/);
  assert.match(
    MCP_APP_CSP_POLICY,
    /^default-src 'none'; script-src 'sha256-[A-Za-z0-9+/=]+'; style-src 'sha256-[A-Za-z0-9+/=]+'; img-src data:; connect-src 'none'; base-uri 'none'; form-action 'none';$/,
  );
  const cspMetaMatch = /<meta http-equiv="Content-Security-Policy" content="([^"]+)">/.exec(html);
  assert.ok(cspMetaMatch, "expected CSP meta tag");
  const decodedCsp = cspMetaMatch[1]!.replace(/&#39;/g, "'");
  assert.doesNotMatch(decodedCsp, /unsafe-inline|unsafe-eval/);
  const styleMatch = /<style>([\s\S]*?)<\/style>/.exec(html);
  const scriptForHash = /<script>([\s\S]*?)<\/script>/.exec(html);
  assert.ok(styleMatch && scriptForHash);
  const expectedStyleHash = createHash("sha256").update(styleMatch[1]!, "utf8").digest("base64");
  const expectedScriptHash = createHash("sha256").update(scriptForHash[1]!, "utf8").digest("base64");
  assert.equal(
    decodedCsp,
    `default-src 'none'; script-src 'sha256-${expectedScriptHash}'; style-src 'sha256-${expectedStyleHash}'; img-src data:; connect-src 'none'; base-uri 'none'; form-action 'none';`,
  );
  assert.ok(buildMcpAppExplorerHtml().includes(`<meta http-equiv="Content-Security-Policy" content="${MCP_APP_CSP_POLICY.replace(/'/g, "&#39;")}">`));

  // Zero external CDNs, remote scripts/fonts/fetch/XHR/WebSocket, or innerHTML sinks.
  assert.doesNotMatch(html, /<(?:script|link|img|iframe|object|embed)\b[^>]+(?:src|href|data)\s*=/i);
  assert.doesNotMatch(html, /url\s*\(\s*["']?(?:https?:|\/\/)/i);
  assert.doesNotMatch(html, /\b(?:fetch|XMLHttpRequest|WebSocket|EventSource|sendBeacon)\s*\(/);
  assert.doesNotMatch(html, /\.innerHTML\b|\.outerHTML\b|document\.write\s*\(/);
  const nonNsUrls = [...html.matchAll(/https?:\/\/[^\s"'<>)]+/gi)]
    .map((m) => m[0])
    .filter((u) => u !== "http://www.w3.org/2000/svg");
  assert.deepEqual(nonNsUrls, [], `unexpected external URLs in explorer HTML: ${nonNsUrls.join(", ")}`);

  // XSS payloads in server name / title and initialPayload are strictly escaped.
  assert.equal(html.includes('<script>alert("xss")</script>'), false);
  assert.ok(html.includes("&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;"));

  const xssHtml = buildMcpAppExplorerHtml({
    title: "Safe</title><script>evil()</script>",
    initialPayload: JSON.parse('{"planHash":"abc","note":"</script><img src=x onerror=1>","__proto__":{"polluted":true}}'),
  });
  assert.equal(xssHtml.includes("<script>evil()</script>"), false);
  assert.equal(xssHtml.includes("</script><img"), false);
  assert.ok(xssHtml.includes("\\u003c/script\\u003e\\u003cimg"));
  assert.equal(safeJsonForScript(JSON.parse('{"a":"<x>","__proto__":{"p":1}}')).includes("__proto__"), false);

  // Tufte-slate styling, governance ribbon, Measure.kind guards, SVG chart, and postMessage bridge present.
  assert.ok(html.includes("#fafaf8") && html.includes("#334155"));
  assert.ok(html.includes("governance-ribbon"));
  assert.ok(html.includes("ui/initialize"));
  assert.ok(html.includes("ui/notifications/tool-input"));
  assert.ok(html.includes("ui/notifications/tool-result"));
  assert.ok(html.includes("chdf_app_drilldown"));
  assert.ok(html.includes("Ratio recomputed (never summed)"));
  assert.ok(html.includes("Snapshot never summed"));

  // Extract inline script and confirm clean parsing & runtime bridge behavior with mock DOM.
  const scriptMatch = /<script>([\s\S]*)<\/script>/.exec(html);
  assert.ok(scriptMatch, "expected inline <script>");
  assert.doesNotThrow(() => new Function(scriptMatch[1]!));
});

test("L10, L11 [fixture]: explorer inline script executes postMessage handshake, rejects spoofed origins/sources, respects Measure.kind, sorts, and renders SVG (ADR 0254)", () => {
  const html = buildMcpAppExplorerHtml({ title: "Runtime Check", maxTableRows: 50 });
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
    appendChild(child: FakeNode): FakeNode {
      this.children.push(child);
      return child;
    }
    removeChild(child: FakeNode): FakeNode {
      const idx = this.children.indexOf(child);
      if (idx >= 0) this.children.splice(idx, 1);
      return child;
    }
    setAttribute(k: string, v: string): void {
      this.attrs.set(k, v);
    }
    getAttribute(k: string): string | undefined {
      return this.attrs.get(k);
    }
    addEventListener(type: string, fn: (ev: any) => void): void {
      const list = this.listeners.get(type) ?? [];
      list.push(fn);
      this.listeners.set(type, list);
    }
    dispatch(type: string, ev: any = {}): void {
      for (const fn of this.listeners.get(type) ?? []) fn({ preventDefault: () => {}, ...ev });
    }
    findAll(pred: (n: FakeNode) => boolean, acc: FakeNode[] = []): FakeNode[] {
      if (pred(this)) acc.push(this);
      for (const c of this.children) c.findAll(pred, acc);
      return acc;
    }
    allText(): string {
      return this.textContent + this.children.map((c) => c.allText()).join(" ");
    }
  }

  const byId = new Map<string, FakeNode>();
  for (const id of ["bridge-status", "governance-ribbon", "error-banner", "kpi-strip", "measure-select", "chart-kind", "chart-wrap", "table-wrap"]) {
    byId.set(id, new FakeNode("div"));
  }
  const docEl = new FakeNode("html");
  const docListeners = new Map<string, ((ev?: any) => void)[]>();
  const winListeners = new Map<string, ((ev: any) => void)[]>();
  const posted: { msg: any; origin: string }[] = [];
  const fakeParent = {
    postMessage(msg: any, origin: string) {
      posted.push({ msg, origin });
    },
  };
  const fakeWindow: Record<string, any> = {
    parent: fakeParent,
    addEventListener(type: string, fn: (ev: any) => void) {
      const list = winListeners.get(type) ?? [];
      list.push(fn);
      winListeners.set(type, list);
    },
    removeEventListener(type: string, fn: (ev: any) => void) {
      winListeners.set(type, (winListeners.get(type) ?? []).filter((f) => f !== fn));
    },
  };
  const fakeDocument = {
    documentElement: docEl,
    getElementById: (id: string) => byId.get(id) ?? null,
    createElement: (tag: string) => new FakeNode(tag),
    createElementNS: (_ns: string, tag: string) => new FakeNode(tag),
    addEventListener(type: string, fn: (ev?: any) => void) {
      const list = docListeners.get(type) ?? [];
      list.push(fn);
      docListeners.set(type, list);
    },
  };

  vm.runInNewContext(scriptMatch[1]!, {
    window: fakeWindow,
    document: fakeDocument,
    console,
  });
  for (const fn of docListeners.get("DOMContentLoaded") ?? []) fn();

  // 1. Handshake starts with ui/initialize.
  assert.equal(posted.length, 1);
  assert.equal(posted[0]!.msg.method, "ui/initialize");
  const initId = posted[0]!.msg.id;

  const sendHost = (source: any, origin: string, data: any) => {
    for (const fn of winListeners.get("message") ?? []) fn({ source, origin, data });
  };

  // 2. Spoofed source is ignored.
  sendHost({}, "https://evil.example", { jsonrpc: "2.0", id: initId, result: {} });
  assert.equal(posted.length, 1);

  // 3. Valid host init reply pins hostOrigin and emits ui/notifications/initialized.
  sendHost(fakeParent, "https://host.example", { jsonrpc: "2.0", id: initId, result: {} });
  assert.equal(posted.length, 2);
  assert.equal(posted[1]!.msg.method, "ui/notifications/initialized");
  assert.equal(posted[1]!.origin, "https://host.example");

  // 4. Different origin after pinning is dropped.
  sendHost(fakeParent, "https://attacker.example", {
    jsonrpc: "2.0",
    method: "ui/notifications/tool-result",
    params: { structuredContent: { rows: [{ symbol: "PWNED", volume: 999 }] } },
  });
  assert.equal(byId.get("table-wrap")!.allText().includes("PWNED"), false);

  // 5. Valid tool-input + tool-result renders Governance Ribbon, Measure.kind-safe KPIs, SVG bar chart, and sortable table.
  sendHost(fakeParent, "https://host.example", {
    jsonrpc: "2.0",
    method: "ui/notifications/tool-input",
    params: { arguments: { request: { from: "analytics.trades", by: ["symbol"], measures: ["volume"] } } },
  });
  sendHost(fakeParent, "https://host.example", {
    jsonrpc: "2.0",
    method: "ui/notifications/tool-result",
    params: {
      structuredContent: {
        planHash: "abcdef0123456789ffff",
        queryId: "q-42",
        asOf: "2027-01-01T00:00:00Z",
        complete: false,
        truncated: true,
        rowCount: 2,
        causal: { ok: true, violations: [], opaque: [] },
        ledger: { laws: ["L1", "L12"], entries: [{ verdict: "verified" }, { verdict: "assumed" }] },
        advice: [{ code: "A-INDEX" }],
        redactedColumns: ["trader_email"],
        columns: [
          { name: "symbol", type: "String" },
          { name: "volume", type: "UInt64" },
          { name: "hit_rate", type: "Float64" },
          { name: "last_price", type: "Float64" },
        ],
        measures: {
          volume: { kind: "additive" },
          hit_rate: { kind: "ratio" },
          last_price: { kind: "snapshot" },
        },
        rows: [
          { symbol: "MSFT", volume: 8, hit_rate: 0.75, last_price: 421 },
          { symbol: "AAPL", volume: 14, hit_rate: 0.5, last_price: 191 },
        ],
      },
    },
  });

  const ribbonText = byId.get("governance-ribbon")!.allText();
  assert.match(ribbonText, /abcdef012345/);
  assert.match(ribbonText, /q-42/);
  assert.match(ribbonText, /1 verified/);
  assert.match(ribbonText, /1 assumed/);
  assert.match(ribbonText, /2027-01-01T00:00:00Z/);
  assert.match(ribbonText, /truncated/);
  assert.match(ribbonText, /A-INDEX/);
  assert.match(ribbonText, /trader_email/);

  // Ratios must NOT be summed (0.75 + 0.5 = 1.25 must never appear as a KPI total).
  const kpiText = byId.get("kpi-strip")!.allText();
  assert.match(kpiText, /22/); // additive sum 8 + 14
  assert.match(kpiText, /Never summed across rows/);
  assert.equal(kpiText.includes("1.25"), false);
  assert.match(kpiText, /Snapshot never summed/);
  assert.match(kpiText, /191/); // last snapshot row

  // Inline SVG chart rendered.
  const svgs = byId.get("chart-wrap")!.findAll((n) => n.tagName === "svg");
  assert.equal(svgs.length, 1);
  assert.equal(byId.get("chart-kind")!.textContent, "bar chart · additive");

  // Clicking column header sorts rows numerically/lexicographically.
  const headers = byId.get("table-wrap")!.findAll((n) => n.tagName === "th");
  headers[0]!.dispatch("click"); // sort symbol asc -> AAPL first
  const firstBtn = byId.get("table-wrap")!.findAll((n) => n.tagName === "button")[0]!;
  assert.equal(firstBtn.textContent, "AAPL");

  // Clicking a dimension cell sends tools/call for chdf_app_drilldown over pinned hostOrigin.
  firstBtn.dispatch("click");
  assert.equal(posted.length, 3);
  assert.equal(posted[2]!.origin, "https://host.example");
  assert.equal(posted[2]!.msg.method, "tools/call");
  assert.equal(posted[2]!.msg.params.name, "chdf_app_drilldown");
  assert.deepEqual(JSON.parse(JSON.stringify(posted[2]!.msg.params.arguments)), {
    dimension: "symbol",
    value: "AAPL",
    limit: 50,
    source: "semantic",
    request: { from: "analytics.trades", by: ["symbol"], measures: ["volume"] },
  });
});

test("L10, L11 [fixture]: tools/list attaches _meta.ui bindings and LLM/AI tool adapters hide app-only chdf_app_drilldown (ADR 0254)", async () => {
  const model = buildTradesModel();
  const sealed = seal(
    { q: tableRef("analytics", "trades", { symbol: t.String }).select("symbol") },
    { target: "endpoints" },
  );
  const server = createMcpServer({
    catalog: catalog(tradesSnapshot),
    model,
    manifest: sealed.manifest,
    allowSafePlans: true,
  });

  const listRes = await server.handleMessage({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  const tools = (listRes?.result as {
    tools: {
      name: string;
      annotations?: Record<string, unknown>;
      _meta?: { ui?: { resourceUri?: string; visibility?: string[] } };
    }[];
  }).tools;

  for (const name of ["query_semantic_model", "run_sealed_query", "query_safe_plan"]) {
    const def = tools.find((tool) => tool.name === name);
    assert.ok(def, `missing tool ${name}`);
    assert.deepEqual(def._meta?.ui, { resourceUri: MCP_APP_EXPLORER_URI });
  }

  const drill = tools.find((tool) => tool.name === "chdf_app_drilldown");
  assert.ok(drill, "missing chdf_app_drilldown");
  assert.deepEqual(drill._meta?.ui, { visibility: ["app"], resourceUri: MCP_APP_EXPLORER_URI });
  assert.deepEqual(drill.annotations, {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  });

  // Non-query inspection tools do not bind explorer UI.
  assert.equal(tools.find((tool) => tool.name === "list_tables")?._meta, undefined);

  // LLM / AI SDK adapters exclude app-only tools by default.
  const oaTools = toLlmTools({ catalog: catalog(tradesSnapshot), model, manifest: sealed.manifest, allowSafePlans: true });
  assert.equal(oaTools.some((tool) => "function" in tool && tool.function.name === "chdf_app_drilldown"), false);
  const aiTools = toAiTools({ catalog: catalog(tradesSnapshot), model, manifest: sealed.manifest, allowSafePlans: true });
  assert.equal("chdf_app_drilldown" in aiTools, false);
});

test("L8, L11, L12, L13 [fixture]: chdf_app_drilldown enforces per-request tenant RLS, RequestPolicy, redaction, causality, and budget circuit breaker (ADR 0254)", async () => {
  const baseConn = await openTestLocalConn();
  try {
    const model = buildTradesModel();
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
      allowSafePlans: true,
      policy: { allowTables: ["analytics.trades"] },
      sealedExecutor: async (_entry, params) => [{ totalQty: params["symbol"] === "AAPL" ? 14 : 8 }],
      authorize: async (req) => {
        const tok = req.headers.get("authorization");
        if (tok === "Bearer tenant-a") {
          return {
            tenantId: "tenant-a",
            conn: baseConn,
            policy: {
              allowTables: ["analytics.trades", "analytics.secrets"], // cannot widen base allowTables
              requiredFilters: [{ col: "symbol", op: "eq", value: "AAPL" }],
            },
            serverParams: { symbol: "AAPL" },
            redact: ["trader_email"],
          };
        }
        if (tok === "Bearer tenant-b") {
          return {
            tenantId: "tenant-b",
            conn: baseConn,
            policy: {
              allowTables: ["analytics.trades"],
              requiredFilters: [{ col: "symbol", op: "eq", value: "MSFT" }],
            },
            serverParams: { symbol: "MSFT" },
            redact: (rows, ctx) => rows.map((row) => ({ ...row, price: -1, _tenantOk: ctx.tenantId === "tenant-b" })),
          };
        }
        return new Response("unauthorized", { status: 401 });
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

    const [okA, crossA, okB, sealedSpoof, sealedOkA, secretDrill, redactedFilter, safePlanBlocked] = await Promise.all([
      // Tenant A intra-tenant drilldown (side = BUY) -> only AAPL BUY row, redacted email.
      post("Bearer tenant-a", {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "chdf_app_drilldown",
          arguments: {
            source: "semantic",
            request: { from: "analytics.trades", select: ["symbol", "side", "price", "trader_email"] },
            dimension: "side",
            value: "BUY",
          },
        },
      }),
      // Tenant A attempting cross-tenant drilldown on MSFT -> 0 rows due to AND-merged requiredFilters.
      post("Bearer tenant-a", {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "chdf_app_drilldown",
          arguments: {
            source: "semantic",
            request: { from: "analytics.trades", select: ["symbol", "side", "price"] },
            dimension: "symbol",
            value: "MSFT",
          },
        },
      }),
      // Tenant B concurrent drilldown -> only MSFT rows with custom redaction.
      post("Bearer tenant-b", {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "chdf_app_drilldown",
          arguments: {
            source: "semantic",
            request: { from: "analytics.trades", select: ["symbol", "side", "price"] },
            dimension: "side",
            value: "BUY",
          },
        },
      }),
      // Sealed drilldown trying to spoof server-owned `symbol` param -> E-PARAM.
      post("Bearer tenant-a", {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: {
          name: "chdf_app_drilldown",
          arguments: { source: "sealed", query: "byTenant", dimension: "symbol", value: "MSFT" },
        },
      }),
      // Sealed drilldown without spoofing -> tenant A serverParams injected.
      post("Bearer tenant-a", {
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: {
          name: "chdf_app_drilldown",
          arguments: { source: "sealed", query: "byTenant", params: {} },
        },
      }),
      // Policy allowTables blocks analytics.secrets.
      post("Bearer tenant-a", {
        jsonrpc: "2.0",
        id: 6,
        method: "tools/call",
        params: {
          name: "chdf_app_drilldown",
          arguments: { source: "semantic", request: { from: "analytics.secrets", select: ["id"] } },
        },
      }),
      // Filtering on redacted column trader_email is blocked (anti-oracle leak).
      post("Bearer tenant-a", {
        jsonrpc: "2.0",
        id: 7,
        method: "tools/call",
        params: {
          name: "chdf_app_drilldown",
          arguments: {
            source: "semantic",
            request: { from: "analytics.trades", select: ["symbol"] },
            dimension: "trader_email",
            value: "alice@example.com",
          },
        },
      }),
      // safe_plan drilldown fails closed when policy.requiredFilters is active.
      post("Bearer tenant-a", {
        jsonrpc: "2.0",
        id: 8,
        method: "tools/call",
        params: {
          name: "chdf_app_drilldown",
          arguments: {
            source: "safe_plan",
            plan: (baseConn.db["analytics"]!["trades"]! as unknown as ReturnType<typeof tableRef>).select("symbol", "qty").toIR(),
            dimension: "symbol",
            value: "MSFT",
          },
        },
      }),
    ]);

    const okAData = (((await okA.json()) as JsonRpcResponse).result as { structuredContent: Record<string, unknown> }).structuredContent;
    assert.equal(okAData["tenantId"], "tenant-a");
    assert.equal(okAData["rowCount"], 1);
    assert.equal(okAData["complete"], true);
    assert.ok(okAData["planHash"]);
    assert.ok(okAData["ledger"] && typeof okAData["ledger"] === "object");
    assert.equal(((okAData["rows"] as Record<string, unknown>[])[0]!["symbol"]), "AAPL");
    assert.equal(((okAData["rows"] as Record<string, unknown>[])[0]!["side"]), "BUY");
    assert.equal(((okAData["rows"] as Record<string, unknown>[])[0]!["trader_email"]), "[REDACTED]");

    const crossAData = (((await crossA.json()) as JsonRpcResponse).result as { structuredContent: Record<string, unknown> }).structuredContent;
    assert.equal(crossAData["rowCount"], 0);
    assert.deepEqual(crossAData["rows"], []);

    const okBData = (((await okB.json()) as JsonRpcResponse).result as { structuredContent: Record<string, unknown> }).structuredContent;
    assert.equal(okBData["tenantId"], "tenant-b");
    assert.equal(okBData["rowCount"], 2);
    for (const row of okBData["rows"] as Record<string, unknown>[]) {
      assert.equal(row["symbol"], "MSFT");
      assert.equal(row["price"], -1);
      assert.equal(row["_tenantOk"], true);
    }

    assert.equal((((await sealedSpoof.json()) as JsonRpcResponse).result as { structuredContent: { code: string } }).structuredContent.code, "E-PARAM");
    const sealedAData = (((await sealedOkA.json()) as JsonRpcResponse).result as { structuredContent: Record<string, unknown> }).structuredContent;
    assert.equal((sealedAData["rows"] as { totalQty: number }[])[0]?.totalQty, 14);
    const secretResBody = ((await secretDrill.json()) as JsonRpcResponse).result as { isError?: boolean; structuredContent: { code: string; message: string } };
    assert.equal(secretResBody.isError, true);
    assert.equal(secretResBody.structuredContent.code, "E-NAME");
    assert.match(secretResBody.structuredContent.message, /analytics\.secrets/);
    assert.equal((((await redactedFilter.json()) as JsonRpcResponse).result as { structuredContent: { code: string } }).structuredContent.code, "E-ROLE");
    assert.equal((((await safePlanBlocked.json()) as JsonRpcResponse).result as { structuredContent: { code: string } }).structuredContent.code, "E-ROLE");

    // safe_plan drilldown succeeds when requiredFilters is absent, applies L8 filter, redacts, and blocks injection.
    const safeServer = createMcpServer({
      conn: baseConn,
      allowSafePlans: true,
      policy: { allowTables: ["analytics.trades"] },
      redactColumns: ["analytics.trades.trader_email"],
    });
    const safeIr = (baseConn.db["analytics"]!["trades"]! as unknown as ReturnType<typeof tableRef>)
      .select("symbol", "side", "qty", "trader_email")
      .toIR();
    const safeOk = await safeServer.callTool("chdf_app_drilldown", {
      source: "safe_plan",
      plan: safeIr,
      dimension: "symbol",
      value: "AAPL",
    });
    assert.equal(safeOk.isError, undefined, JSON.stringify(safeOk.structuredContent));
    assert.equal(safeOk.structuredContent?.["rowCount"], 2);
    for (const row of safeOk.structuredContent?.["rows"] as Record<string, unknown>[]) {
      assert.equal(row["symbol"], "AAPL");
      assert.equal(row["trader_email"], "[REDACTED]");
    }
    const safeInject = await safeServer.callTool("chdf_app_drilldown", {
      source: "safe_plan",
      plan: safeIr,
      dimension: "symbol; DROP TABLE x",
      value: "AAPL",
    });
    assert.equal(safeInject.isError, true);
    assert.equal(safeInject.structuredContent?.["code"], "E-TYPE");
    const safeRedactedCol = await safeServer.callTool("chdf_app_drilldown", {
      source: "safe_plan",
      plan: safeIr,
      dimension: "trader_email",
      value: "alice@example.com",
    });
    assert.equal(safeRedactedCol.isError, true);
    assert.equal(safeRedactedCol.structuredContent?.["code"], "E-ROLE");

    // Budget circuit breaker stops chdf_app_drilldown before collect().
    let collectCalled = false;
    const budgetMockConn = {
      db: baseConn.db,
      info: () => baseConn.info(),
      attach: () => ({
        sql: () => ({ sql: "SELECT * FROM analytics.trades", params: [], planHash: "budget-hash" }),
        advise: () => [],
        ledger: () => ({ laws: [], entries: [] }),
        checkCausal: () => ({ ok: true, violations: [], opaque: [] }),
        estimate: async () => ({ rows: 500_000n, marks: 64n, parts: 4, unknown: [], bytes: 10_000_000n }),
        collect: async () => {
          collectCalled = true;
          throw new Error("collect() must not run when estimate() exceeds budget");
        },
      }),
    } as unknown as typeof baseConn;
    const budgetServer = createMcpServer({
      conn: budgetMockConn,
      model,
      maxScanRows: 10_000,
    });
    const budgetRes = await budgetServer.callTool("chdf_app_drilldown", {
      source: "semantic",
      request: { from: "analytics.trades", by: ["symbol"], measures: ["trades"] },
      dimension: "symbol",
      value: "AAPL",
    });
    assert.equal(budgetRes.isError, true);
    assert.equal(budgetRes.structuredContent?.["code"], "E-BUDGET");
    assert.equal(collectCalled, false);

    // Causal enforcement blocks non-causal drilldown.
    const causalServer = createMcpServer({
      conn: baseConn,
      model: buildCausalViolationModel(),
      requireCausal: true,
    });
    const causalRes = await causalServer.callTool("chdf_app_drilldown", {
      source: "semantic",
      request: { from: "analytics.trades", by: ["symbol"], measures: ["future_price"] },
      dimension: "symbol",
      value: "AAPL",
    });
    assert.equal(causalRes.isError, true);
    assert.equal(causalRes.structuredContent?.["code"], "E-LAW");
  } finally {
    await baseConn.disconnect();
  }
});
