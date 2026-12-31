# Guardrailed AI & MCP Analytics Agent (`@chdf/chdf/mcp`)

Expose a ClickHouse semantic layer to AI agents and LLMs through MCP JSON-RPC 2.0 (`createMcpServer`, `serveMcpStdio`, `createMcpHandler`) and native function-calling schemas (`toLlmTools`, `executeLlmToolCall`) — with zero runtime dependencies and default-closed guardrails.

## What this example demonstrates

1. **Offline catalog & semantic model (`fromDdl`, `createModel`):** Defines `analytics.orders` with additive (`revenue`, `orders`) and ratio-safe (`avg_order_value`) measures plus `eventTime` roles.
2. **Defense-in-depth guardrails (`RequestPolicy` + `McpServerOptions`):**
   - Non-overridable tenant row-level security via `requiredFilters` (`tenant_id = 'acme'`)
   - Separate `allowGroupDimensions` / `allowFilterDimensions` / `allowMeasures` allow-lists
   - Cardinality & scan caps (`maxGroupBy`, `maxLimit`, `maxWindow`, `maxScanRows`, `maxRows`)
   - Causal enforcement (`requireCausal: true`), PII column redaction (`redactColumns: ["customer_email"]`), and `query_safe_plan` **disabled by default**
3. **LLM tool schema generation (`toLlmTools`):** Emits OpenAI, Anthropic, and Gemini tool definitions from the same semantic model and policy.
4. **In-process MCP & LLM tool dispatch (`createMcpServer`, `executeLlmToolCall`):** Handles `initialize`, `tools/list`, `resources/list`, `resources/read`, and `tools/call` offline — plus refuses unapproved `query_safe_plan` and out-of-policy requests cleanly.

## Run offline (Node 22.18+)

```bash
node index.ts
```

## Launch as a live MCP stdio server for Claude Desktop / Cursor / IDEs

```bash
npx @chdf/chdf mcp --url https://play.clickhouse.com --user play \
  --max-scan-rows 10000000 --max-rows 100 --require-causal
```
