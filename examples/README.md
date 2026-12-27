# `chdf` Examples & Integration Guides

Runnable and CI-typechecked examples demonstrating `@chdf/chdf` across Node.js scripts, Next.js App Router sealed gateways, Cloudflare Workers, embedded `chdb` over local Parquet, Apache Arrow IPC interop with Python (`pyarrow` / `polars` / `pandas`), Grafana Infinity dashboards, and `dbt` coexistence.

Every `.ts` file under `examples/` is type-checked against the built `dist/*.d.ts` declarations on every pull request (`npm run check:examples`).

## Examples

| Example | Target Environment | Key APIs |
| :-- | :-- | :-- |
| [`node-quickstart/`](node-quickstart/) | Node.js 22+ CLI / Script | `catalog<Chdf>()`, `connect()`, `param.optional()`, `quantiles()`, `topK()`, `.sql()`, `.collect()` |
| [`nextjs-sealed-gateway/`](nextjs-sealed-gateway/) | Next.js App Router (Edge / Node) | `@chdf/chdf/seal` (`seal()`), `@chdf/chdf/sealed` (`createSealedHandler`, `createSealedClient`), `authorize()` tenant RLS, `endpoints.sig` HMAC signatures, `timeout`, `logComment` |
| [`cloudflare-worker/`](cloudflare-worker/) | Cloudflare Workers (WinterCG Web Fetch) | `@chdf/chdf/sealed` (`createSealedHandler`, `endpoints.sig`, zero compiler, zero Arrow, zero Node polyfills) |
| [`chdb-parquet/`](chdb-parquet/) | Local Embedded ClickHouse (`chdb`) | `@chdf/chdf/chdb` (`connectLocal()`), `@chdf/chdf/sources` (`file()`, `fileExpr()`, `snapshotFromSource()`), direct-mode `ts.ohlcv(frame, opts)`, zero-arg role-defaulted `latestBy()` |
| [`arrow-python/`](arrow-python/) | TypeScript -> Python (`pyarrow` / `polars` / `pandas`) | `toLocal(rows, schema)`, `@chdf/chdf/arrow`, `table.toArrow()` (Arrow IPC stream), `pyarrow.ipc.open_stream()`, `polars.read_ipc_stream()` |
| [`grafana-and-dbt/`](grafana-and-dbt/) | Grafana Infinity JSON + `dbt` | `createSealedHandler()` for Grafana, `chdf pull` on dbt marts, `windowFunnel()`, `synthesizeMv()`, `createModel()`, `summarize()`, `rollup()` |
| [`object-storage/`](object-storage/) | Amazon S3, Cloudflare R2, S3 Tables & Iceberg | `@chdf/chdf/sources` (`s3()`, `r2()`, `s3Tables()`, `icebergS3()`), role-defaulted `latestBy()` & `asofJoin()`, curried `macro.convertCurrency()` |

## Type-Checking & Running Locally

From the repository root:

```bash
npm run build           # emit dist/*.js and dist/*.d.ts
npm run check:examples  # type-check every TypeScript example against dist/*.d.ts
```

To run the Node.js quickstart directly against ClickHouse Playground (`play.clickhouse.com`, Node 22.18+ native TypeScript):

```bash
# In a standalone project with `npm install @chdf/chdf`:
node examples/node-quickstart/index.ts
```

See also the [Documentation Site](https://devinrb.github.io/chdf/) and the [Interactive Browser Playground](https://devinrb.github.io/chdf/play/).
