# Audience Views, Mosaic Hybrid Connector, Static Sealed Bundles & MCP Apps

Offline runnable example combining:
- [`@chdf/chdf/audience`](https://devinrb.github.io/chdf/api/audience): `defineAudienceView()` and `renderAudienceHtml()` emitting a CSP-strict, zero-CDN, SHA-256 provenance-linked HTML report.
- [`@chdf/chdf/mosaic`](https://devinrb.github.io/chdf/api/mosaic): `createHybridPreaggConnector()` with ratio-safe rollups and URL state round-trip (`requestToSearchParams()` / `searchParamsToRequest()`).
- [`@chdf/chdf/seal`](https://devinrb.github.io/chdf/api/seal) & [`@chdf/chdf/sealed`](https://devinrb.github.io/chdf/api/sealed): `seal({ target: "static" })` + `createStaticSealedClient()`.
- [`@chdf/chdf/mcp`](https://devinrb.github.io/chdf/api/mcp): SEP-1865 MCP Apps (`ui://chdf/explorer`, `io.modelcontextprotocol/ui`, `chdf_app_drilldown`, and Vercel AI SDK `toAiTools()`).

## Run locally

```bash
node examples/audience-and-mcp-apps/index.ts
```
