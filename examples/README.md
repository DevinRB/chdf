# `chdf` Examples & Integration Guides

Runnable and CI-typechecked examples demonstrating `@chdf/chdf` across Node.js scripts, Next.js App Router sealed gateways, Cloudflare Workers, embedded `chdb` over local Parquet, Apache Arrow IPC interop with Python (`pyarrow` / `polars` / `pandas`), Grafana Infinity dashboards, `dbt` coexistence, guardrailed AI/MCP agents, schema-as-code DDL & writes, and React/TanStack sealed cursors.

Every `.ts` file under `examples/` is type-checked against the built `dist/*.d.ts` declarations on every pull request, and every offline-runnable example is executed end-to-end (`npm run check:examples`).

## Examples

| Example | Target Environment | Key APIs |
| :-- | :-- | :-- |
| [`node-quickstart/`](node-quickstart/) | Node.js 22+ CLI / Script | Single-file `catalog.ts` (`connectCatalog`, `db`), `param.optional()`, `quantiles()`, `topK()`, `compiled.format()`, `table.show()` |
| [`mcp-analytics-agent/`](mcp-analytics-agent/) | Guardrailed AI & MCP Agents | `@chdf/chdf/mcp` (`createMcpServer`, `toLlmTools`, `executeLlmToolCall`), `createModel()`, `RequestPolicy` RLS, `maxScanRows`, `requireCausal`, `redactColumns` |
| [`ddl-and-writes/`](ddl-and-writes/) | Schema-as-Code DDL, Writes & MVs | `@chdf/chdf/ddl` (`defineTable`, `planMigration`, `snapshotToDdl`, `seedCatalog`), `localConn.seedCatalog()`, `conn.insert()`, `frame.insertInto()`, `conn.exec()`, `synthesizeMv({ mode: "refreshable" })`, `synthesizeBackfill()` |
| [`react-sealed-cursors/`](react-sealed-cursors/) | Sealed REST JSON/NDJSON & React | `Frame.after(cursor)`, `encodeCursor`/`decodeCursor`, `Table.nextCursor()`, `createSealedHandler()` JSON/NDJSON REST, `SealedClient.stream()`, `@chdf/chdf/react` (`sealedQueryKey`, `sealedQueryOptions`, `sealedInfiniteQueryOptions`, `createSealedResource`) |
| [`nextjs-sealed-gateway/`](nextjs-sealed-gateway/) | Next.js App Router (Edge / Node) | `@chdf/chdf/seal` (`seal()`), `@chdf/chdf/sealed` (`createSealedHandler`, `createSealedClient`), `authorize()` tenant RLS, `endpoints.sig` HMAC signatures, `timeout`, `logComment` |
| [`cloudflare-worker/`](cloudflare-worker/) | Cloudflare Workers (WinterCG Web Fetch) | `@chdf/chdf/sealed` (`createSealedHandler`, `endpoints.sig`, zero compiler, zero Arrow, zero Node polyfills) |
| [`chdb-parquet/`](chdb-parquet/) | Local Embedded ClickHouse (`chdb`) | `@chdf/chdf/chdb` (`connectLocal()`, `ch.file()` auto-DESCRIBE, `ch.loadTable()`), `@chdf/chdf/io` (`fromRows()`), `@chdf/chdf/sources` (`fileExpr()`, `snapshotFromSource()`), `compiled.format()`, `table.show()`, direct-mode `ts.ohlcv()`, zero-arg `latestBy()` |
| [`arrow-python/`](arrow-python/) | TypeScript -> Python (`pyarrow` / `polars` / `pandas`) | `@chdf/chdf/io` (`fromRows()`), `toLocal()`, `compiled.format()`, `table.show()`, `@chdf/chdf/arrow`, `table.toArrow()` (Arrow IPC stream), `pyarrow.ipc.open_stream()`, `polars.read_ipc_stream()` |
| [`grafana-and-dbt/`](grafana-and-dbt/) | Grafana Infinity JSON + `dbt` | `createSealedHandler()` for Grafana, `chdf pull` on dbt marts, `windowFunnel()`, `synthesizeMv()`, `createModel()`, `summarize()`, `rollup()` |
| [`object-storage/`](object-storage/) | Amazon S3, Cloudflare R2, S3 Tables & Iceberg | `@chdf/chdf/sources` (`s3()`, `r2()`, `s3Tables()`, `icebergS3()`), role-defaulted `latestBy()` & `asofJoin()`, curried `macro.convertCurrency()` |
| [`edge-lakehouse-parquet/`](edge-lakehouse-parquet/) | Edge / Browser Lakehouse, Parquet, Dual-Exec & Contracts | `@chdf/chdf/parquet` (`writeParquet`, `readParquetMetadata`, `parquetToLocal`), `@chdf/chdf/lake` (`openIcebergTable`, `adaptiveExecute`), `externalTable()`, `Frame.joinLocal()`, `@chdf/chdf/ossie`, `@chdf/chdf/contracts` (`toOdcs`, `fromOdcs`, `compileDataChecks`) |
| [`audience-and-mcp-apps/`](audience-and-mcp-apps/) | Audience Views, Mosaic, Static Bundles & MCP Apps | `@chdf/chdf/audience` (`defineAudienceView`, `renderAudienceHtml`), `@chdf/chdf/mosaic` (`createHybridPreaggConnector`, URL state), `seal({ target: "static" })` + `createStaticSealedClient()`, `@chdf/chdf/mcp` (`ui://chdf/explorer`, `toAiTools()`) |
| [`receipts-and-incremental/`](receipts-and-incremental/) | Cryptographic Receipts & Feldera/DBSP Incrementalization | `@chdf/chdf/receipt` (`createReceiptLedger`, `verifyReceiptChain`, `verifyReceiptChainAsync`, Ed25519 + HMAC-SHA256), `@chdf/chdf/seal` (`planIncrementalization`, `emitFelderaSql`) |
| [`geo-spatial/`](geo-spatial/) | Spatial Analytics, H3 Indexing & GeoParquet 1.1 | Core `t.Point`/`t.Polygon`/`t.H3Index` & `geo.*`, `@chdf/chdf/geo` (`guardCoords`, `safeToH3`, `spatialJoin`, `geoCrosswalk`, `distanceDecay`, `parseWkb`/`toWkb`, `parseWkt`/`toWkt`, `geoBboxFilter`), `@chdf/chdf/parquet` GeoParquet 1.1 `bbox` pruning |

## Type-Checking & Running Locally

From the repository root:

```bash
npm run build           # emit dist/*.js and dist/*.d.ts
npm run check:examples  # type-check every example and execute offline examples against dist/
```

To run examples directly (Node 22.18+ native TypeScript in a project with `npm install @chdf/chdf`):

```bash
node examples/node-quickstart/index.ts          # offline SQL preview (pass --live for play.clickhouse.com)
node examples/mcp-analytics-agent/index.ts      # offline MCP JSON-RPC + LLM tool schemas + RLS SQL
node examples/ddl-and-writes/index.ts           # DDL, migrations, RMV, backfill & in-memory chdb writes
node examples/react-sealed-cursors/index.ts     # .after(cursor), JSON/NDJSON REST, RowBinary stream & React adapters
node examples/edge-lakehouse-parquet/index.ts   # pure-JS Parquet, Iceberg v2 edge reader, joinLocal & ODCS checks
node examples/audience-and-mcp-apps/index.ts    # static bundle, Audience HTML, Mosaic hybrid & MCP Apps
node examples/receipts-and-incremental/index.ts # HMAC/Ed25519 receipt chains & Feldera/DBSP incrementalization
node examples/geo-spatial/index.ts              # core geo.*, @chdf/chdf/geo WKB/WKT/crosswalk & GeoParquet 1.1 bbox
```

See also the [Documentation Site](https://devinrb.github.io/chdf/) and the [Interactive Browser Playground](https://devinrb.github.io/chdf/play/).
