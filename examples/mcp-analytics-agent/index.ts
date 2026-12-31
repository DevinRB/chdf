import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { count, createModel, fromRequest, safeValidateRequest, t, tableRef } from "@chdf/chdf";
import type { RequestPolicy } from "@chdf/chdf";
import { createMcpServer, executeLlmToolCall, toLlmTools } from "@chdf/chdf/mcp";
import { fromDdl } from "@chdf/chdf/sources";

/**
 * Guardrailed AI & MCP analytics example (`@chdf/chdf/mcp`).
 *
 * Demonstrates:
 * - SemanticModel (`createModel`) + non-overridable tenant RLS (`RequestPolicy.requiredFilters`)
 * - Pre-flight scan budgets (`maxScanRows`), cardinality caps (`maxGroupBy`, `maxLimit`),
 *   causal checks (`requireCausal`), PII redaction (`redactColumns`), and default-closed `query_safe_plan`
 * - OpenAI, Anthropic, and Gemini tool schemas via `toLlmTools()`
 * - Offline MCP JSON-RPC 2.0 dispatch (`createMcpServer`) and `executeLlmToolCall()`
 */
const ordersDdl = `
CREATE TABLE analytics.orders (
  order_id UInt64,
  tenant_id LowCardinality(String),
  order_date Date,
  region LowCardinality(String),
  channel LowCardinality(String),
  customer_email String,
  revenue Float64,
  cost Float64
) ENGINE = MergeTree()
ORDER BY (tenant_id, order_date, order_id);
`;

export const snapshot = fromDdl(ordersDdl);

const ordersTable = tableRef("analytics", "orders", {
  order_id: t.UInt64,
  tenant_id: t.LowCardinality(t.String),
  order_date: t.Date,
  region: t.LowCardinality(t.String),
  channel: t.LowCardinality(t.String),
  customer_email: t.String,
  revenue: t.Float64,
  cost: t.Float64,
});

export const analyticsModel = createModel(
  { analytics: { orders: ordersTable } },
  {
    analytics: {
      orders: {
        roles: { eventTime: "order_date" },
        measures: (r) => ({
          revenue: { expr: r.revenue.sum(), role: { kind: "additive", currency: "USD" } },
          orders: { expr: count(), role: { kind: "additive" } },
          avg_order_value: {
            kind: "derived",
            expr: (m) => m["revenue"].div(m["orders"]),
            role: { kind: "ratio", numerator: "revenue", denominator: "orders" },
          },
        }),
      },
    },
  },
);

export const tenantPolicy: RequestPolicy = {
  allowTables: ["analytics.orders"],
  allowGroupDimensions: ["region", "channel", "order_date"],
  allowFilterDimensions: ["region", "channel", "order_date", "tenant_id"],
  allowMeasures: ["revenue", "orders", "avg_order_value"],
  requiredFilters: [{ col: "tenant_id", op: "eq", value: "acme" }],
  maxGroupBy: 2,
  maxLimit: 50,
  maxWindow: "90d",
};

export function createAgentGateway() {
  return {
    catalog: snapshot,
    model: analyticsModel,
    policy: tenantPolicy,
    // Guardrails: bound scans and rows, enforce causality, redact PII, keep raw/safe plans disabled by default.
    maxScanRows: 10_000_000,
    maxRows: 50,
    requireCausal: true,
    redactColumns: ["customer_email"],
    allowSafePlans: false,
  };
}

export async function runOfflineDemo() {
  const gatewayOptions = createAgentGateway();
  const server = createMcpServer(gatewayOptions);

  // 1. Emit provider-specific LLM tool schemas directly from the guarded semantic model.
  const openaiTools = toLlmTools(analyticsModel, { provider: "openai", policy: tenantPolicy });
  const anthropicTools = toLlmTools(analyticsModel, { provider: "anthropic", policy: tenantPolicy });
  const geminiTools = toLlmTools(analyticsModel, { provider: "gemini", policy: tenantPolicy });

  console.log("-- LLM tool counts:", {
    openai: openaiTools.length,
    anthropic: anthropicTools.length,
    gemini: geminiTools.length,
  });

  // 2. Drive the MCP JSON-RPC 2.0 protocol offline (`initialize`, `tools/list`, `resources/list`).
  const initResp = await server.handleMessage({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2025-03-26", clientInfo: { name: "demo-agent", version: "1.0.0" } },
  });
  const tools = server.listTools();
  const resources = server.listResources();
  console.log("-- MCP protocol:", (initResp?.result as { protocolVersion?: string } | undefined)?.protocolVersion);
  console.log("-- Enabled MCP tools:", tools.map((tool) => tool.name).join(", "));
  console.log("-- MCP resources:", resources.map((res) => res.uri).join(", "));

  // 3. Dispatch a real OpenAI-shaped tool call (`describe_table`) through `executeLlmToolCall()`.
  const describeCall = await executeLlmToolCall(gatewayOptions, {
    id: "call_describe_orders",
    type: "function",
    function: {
      name: "describe_table",
      arguments: JSON.stringify({ table: "analytics.orders" }),
    },
  });
  console.log("-- describe_table ok:", describeCall.ok, "table:", describeCall.data?.["table"]);

  // 4. Verify `query_safe_plan` is disabled by default (`allowSafePlans: false`).
  const blockedPlan = await server.callTool("query_safe_plan", { plan: {} });
  console.log("-- query_safe_plan blocked by default:", Boolean(blockedPlan.isError));

  // 5. Compile a validated, tenant-RLS-enforced semantic request offline (`L8` parameterized).
  const req = {
    from: "analytics.orders",
    by: ["region"],
    measures: ["revenue", "orders", "avg_order_value"],
    last: "30d",
    limit: 10,
  };
  const checked = safeValidateRequest(analyticsModel, req, tenantPolicy);
  if (!checked.ok) {
    throw new Error(`Unexpected policy refusal: ${checked.errors.map((e) => e.message).join("; ")}`);
  }
  const compiled = fromRequest(analyticsModel, req, tenantPolicy).sql({ now: "2026-01-15T00:00:00Z" });
  console.log("\n-- Tenant-scoped compiled SQL (requiredFilters injected automatically):\n");
  console.log(compiled.format());

  // 6. Verify out-of-policy request (`maxGroupBy: 2`) is rejected before SQL compilation.
  const tooManyGroups = safeValidateRequest(
    analyticsModel,
    { ...req, by: ["region", "channel", "order_date"] },
    tenantPolicy,
  );
  console.log(
    "\n-- Policy rejection on 3 group dimensions:",
    tooManyGroups.ok ? "allowed" : tooManyGroups.errors.map((e) => `${e.code}: ${e.message}`).join("; "),
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await runOfflineDemo();
}
