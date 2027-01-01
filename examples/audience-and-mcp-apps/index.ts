import { count, createModel, t, tableRef } from "@chdf/chdf";
import { defineAudienceView, renderAudienceHtml } from "@chdf/chdf/audience";
import { createMcpServer, toAiTools } from "@chdf/chdf/mcp";
import { createHybridPreaggConnector, requestToSearchParams, searchParamsToRequest } from "@chdf/chdf/mosaic";
import { seal } from "@chdf/chdf/seal";
import { createStaticSealedClient } from "@chdf/chdf/sealed";

// 1. Offline static sealed bundle (zero backend required)
const metrics = tableRef("analytics", "daily_rev", {
  day: t.Date,
  region: t.String,
  revenue: t.Float64,
  orders: t.UInt32,
});
const summaryFrame = metrics.groupBy("region").agg((r) => ({
  orders: count(),
  revenue: r.revenue.sum(),
}));
const staticSeal = seal(
  { revByRegion: summaryFrame },
  {
    target: "static",
    staticData: {
      revByRegion: [
        { region: "US", orders: 120, revenue: 48_500 },
        { region: "EU", orders: 85, revenue: 31_200 },
      ],
    },
    signKey: "example-hmac-secret",
    signKeyId: "demo-k1",
  },
);
const staticClient = createStaticSealedClient(staticSeal.staticBundle!, {
  verifyKey: "example-hmac-secret",
  keyId: "demo-k1",
});
const staticTable = await staticClient.run("revByRegion");
console.log(`Static sealed bundle returned ${staticTable.numRows} rows:`);
staticTable.show();

// 2. Provenance-linked, CSP-strict Audience View HTML (zero 'unsafe-inline', zero CDN)
const view = defineAudienceView({
  title: "Q4 Regional Revenue Review",
  sections: [
    {
      heading: "Summary",
      body: "Top region revenue: {{metric:revByRegion.revenue | format=currency:USD}}\n\n{{table:revByRegion}}\n\n{{chart:revByRegion | y=revenue}}",
    },
  ],
});
const html = renderAudienceHtml(view, {
  revByRegion: [
    { region: "US", orders: 120, revenue: 48_500 },
    { region: "EU", orders: 85, revenue: 31_200 },
  ],
});
console.log(
  `Audience HTML rendered (${html.length} bytes, CSP=${html.includes("Content-Security-Policy")}, provenance=${html.includes("chdf-provenance")})`,
);

// 3. Mosaic hybrid pre-agg connector (ratio-safe rollups) + URL state round-trip
const connector = createHybridPreaggConnector(
  [
    { region: "US", num: 48_500, den: 120 },
    { region: "EU", num: 31_200, den: 85 },
  ],
  {
    dimensions: ["region"],
    measures: {
      num: "additive",
      aov: { kind: "ratio", numerator: "num", denominator: "den" },
    },
  },
);
const rolled = await connector.query({ type: "json", groupBy: ["region"], measures: ["num", "aov"] });
const params = requestToSearchParams({ from: "daily_rev", by: ["region"], limit: 10 });
const roundTripped = searchParamsToRequest(params);
console.log(`Mosaic rows: ${Array.isArray(rolled) ? rolled.length : 0}, URL state from=${roundTripped.from}, limit=${roundTripped.limit}`);

// 4. SEP-1865 MCP Apps (ui://chdf/explorer) + Vercel AI SDK tool map
const model = createModel(
  { analytics: { daily_rev: metrics } },
  {
    analytics: {
      daily_rev: {
        roles: { eventTime: "day" },
        measures: (r) => ({
          revenue: { expr: r.revenue.sum(), role: { kind: "additive", currency: "USD" } },
          orders: { expr: r.orders.sum(), role: { kind: "additive" } },
        }),
      },
    },
  },
);
const mcpServer = createMcpServer({
  model,
  policy: {
    allowTables: ["analytics.daily_rev"],
    allowGroupDimensions: ["region", "day"],
    allowMeasures: ["revenue", "orders"],
    maxGroupBy: 2,
    maxLimit: 50,
  },
  maxRows: 50,
  requireCausal: true,
});
const resources = await mcpServer.handleMessage({ jsonrpc: "2.0", id: 1, method: "resources/list" });
const aiTools = toAiTools({ model });
const toolNames = mcpServer.listTools().map((tool) => tool.name);
console.log(`MCP tools (${toolNames.length}): ${toolNames.join(", ")}`);
console.log(`AI SDK tools (${Object.keys(aiTools).length}): ${Object.keys(aiTools).join(", ")}`);
console.log(`MCP Apps UI resource present: ${JSON.stringify(resources).includes("ui://chdf/explorer")}`);
