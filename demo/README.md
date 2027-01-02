# chdf Interactive Playground

Static browser playground for `chdf`, pairing Monaco Editor (wired to generated `chdf pull` `.d.ts` declarations for TypeScript autocomplete and diagnostics) with an 11-step lifecycle walkthrough (**Explore & Research → Declarative → Stamp & Publish → Domain Packs**, covering `qf`, `otel`, `macro`, and `futures`) and 37 standalone recipes covering Wave B–G auto-hydration (`fromRows`/`fromCsv` + `toLocal`), pure-JS Parquet (`@chdf/chdf/parquet`), `cols.*` & `nest()`, dual execution (`externalTable()`/`joinLocal()` + `withPlugin()`), ODCS v3.2 contracts & Apache Ossie interchange (`@chdf/chdf/contracts`, `@chdf/chdf/ossie`), provenance-linked Audience Views & Mosaic hybrid rollups (`@chdf/chdf/audience`, `@chdf/chdf/mosaic`), cryptographic execution receipts (`@chdf/chdf/receipt`), incrementalization & Feldera/DBSP routing (`planIncrementalization`, `emitFelderaSql`), geospatial H3/spatial analytics & GeoParquet 1.1 (`geo.*`, `@chdf/chdf/geo`), keyset cursor pagination (`.after(cursor)` + `encodeCursor`), schema-as-code DDL & migrations (`defineTable`, `planMigration`), guardrailed MCP & LLM tool adapters (`createMcpServer`, `toLlmTools`, `toAiTools`), all 7 optional packs (`@chdf/chdf/packs/qf`, `@chdf/chdf/packs/macro`, `@chdf/chdf/packs/futures`, `@chdf/chdf/packs/otel`, `@chdf/chdf/packs/analytics`, `@chdf/chdf/packs/genai`, and `@chdf/chdf/packs/ops`, including Wave D4 macros), S3/R2/S3 Tables/Iceberg sources, and bitemporal finance. Includes `#code=`/`#lesson=` shareable permalinks (preserving `#plan=` Safe Mode `L11` isolation), Share/Explain/Download `.sql` actions, and **Test Connection** for local ClickHouse servers.

## Running locally

From the repository root (requires Node 22.18+):

```bash
npm run build
npm --prefix demo ci
npm run demo
```

`npm run demo` builds `demo/dist/` if it is missing and serves the SPA at `http://127.0.0.1:4173/`.

Server flags (`demo/server.ts`):

| Flag | Default | Purpose |
| :-- | :-- | :-- |
| `-- --open` | off | Open the default browser when the server starts |
| `-- --port <n>` | `4173` (or `PORT`) | Listen on a custom port |
| `-- --host <addr>` | `127.0.0.1` (or `HOST`) | Bind address |
| `-- --base /chdf` | `/` | Mount the SPA under a subpath to test GitHub Pages hosting |
| `-- --allow-origin <origin>` | loopback only | Allow additional browser `Origin` headers on `/ch-proxy` (repeatable) |
| `-- --allow-target <host>` | loopback only | Allow additional upstream ClickHouse hosts on `/ch-proxy` (repeatable; cloud metadata and link-local addresses are always blocked) |

Example:

```bash
npm run demo -- --port 8080 --open
npm run demo -- --base /chdf
```

## Execution modes

Initial page load makes zero external network requests. Chains compile synchronously in-browser (<2 ms) as you edit, and queries run only when explicitly triggered (`L1`). Switch targets from the toolbar selector:

- **ClickHouse Playground (live)** — connects directly to `https://play.clickhouse.com` across curated public tables (`uk_price_paid` 30.2M rows, `github_events` 11.2B rows, `stock` 14.9M rows, `hackernews` 37.2M rows, and `hackernews_history`).
- **Offline Snapshot & Local Files** — compiles and inspects chains against the committed catalog (`demo/catalog/playground.catalog.json`) and pre-captured sample results (`demo/catalog/samples.json`) with zero network traffic. Drop any local `.csv`, `.tsv`, `.json`, `.ndjson`, `.jsonl`, `.arrow`, or `.parquet` file onto the Results pane (or click **Open File…**) to parse it purely client-side via `@chdf/chdf/io` or `@chdf/chdf/parquet`, filter/sort/slice it via `toLocal()`, and export results via **CSV** or **JSON**.
- **Local ClickHouse** — points the SPA at a local ClickHouse HTTP server (for example, `http://127.0.0.1:8123` or `http://127.0.0.1:28123`). When running via `npm run demo`, enable **Use `/ch-proxy`** to route requests through the local server's built-in CORS proxy without changing ClickHouse server headers.

## Browser DevTools Console

Open your browser's DevTools Console (`⌥⌘J` on Mac, `F12` / `Ctrl+Shift+J` on Windows & Linux) on the Playground page to interact with `chdf` directly. All DSL builders (`geo`, `cols`, `externalTable`, `camelCasePlugin`, `tenantRlsPlugin`, `formatSql`, `encodeCursor`/`decodeCursor`, `fromDdl`, `fromStandardSchema`), `db`, `conn`, `@chdf/chdf/geo` (all 24 spatial, H3, WKB/WKT, GeoJSON, accessibility, hotspot, and MVT helpers), `@chdf/chdf/receipt` (`hashPayload`, `createReceipt`, `verifyReceipt`, `verifyReceiptChain`, `createReceiptLedger`), `@chdf/chdf/ddl` (`defineTable`, `planMigration`, `snapshotToDdl`, `snapshotFromTables`, `mapToLocalEngine`), `@chdf/chdf/seal` (`seal`, `synthesizeMv`, `synthesizeBackfill`, `lineageOf`, `planDiff`, `planIncrementalization`, `emitFelderaSql`), `@chdf/chdf/parquet` (`writeParquet`, `readParquet`, `readParquetMetadata`, `parquetToLocal`), `@chdf/chdf/lake` (`openIcebergTable`, `adaptiveExecute`), `@chdf/chdf/mosaic` (`createHybridPreaggConnector`, `requestToSearchParams`, `searchParamsToRequest`), `@chdf/chdf/ossie` (`toOssie`, `fromOssie`), `@chdf/chdf/contracts` (`toOdcs`, `fromOdcs`, `compileDataChecks`), `@chdf/chdf/audience` (`defineAudienceView`, `renderAudienceHtml`), `@chdf/chdf/mcp` (`createMcpServer`, `toLlmTools`, `toAiTools`), `@chdf/chdf/react` (`sealedQueryKey`, `sealedQueryOptions`, `sealedInfiniteQueryOptions`, `createSealedResource`), all 7 domain packs (`qf`, `macro`, `futures`, `otel`, `analytics`, `genai`, and `ops` from `@chdf/chdf/packs/*`), `@chdf/chdf/io` helpers (`fromCsv`, `fromTsv`, `fromJson`, `fromNdjson`, `fromRows`, `fromArrow`, `toCsv`, `toTsv`, `toJson`, `toNdjson`, `toMarkdown`, `toJsonSchema`), and `@chdf/chdf/guide` helpers (`help`, `guide`, `searchDocs`, `lookupDoc`, `functionDocs`, with `@chdf/chdf/guide/packs` pre-registered) are pre-bound on `window` and under `window.chdf` (alongside live getters `chdf.lastTable`, `chdf.lastSql`, `chdf.lastPlan`, and `chdf.code`).

Because `chdf` frames are lazy (`L1` — `await frame` resolves to the frame itself without hitting the server), end any live query with an awaited terminal (while the Playground target dropdown is set to **ClickHouse Playground** or **Local ClickHouse**):

```js
// 1. Run live and print an aligned ASCII table directly in DevTools Console (also returns the Table):
await db.default.uk_price_paid
  .filter(r => r.type.eq("detached"))
  .select("date", "town", "price")
  .show(5)

// 2. Materialize plain JS row objects (or render DevTools' interactive grid):
const tbl = await db.default.uk_price_paid.limit(5).collect()
const rows = [...tbl.rows()]
console.table(rows)

// 3. Return a single scalar value:
await db.default.uk_price_paid.agg(() => ({ n: count() })).scalar()

// 4. Discovery, semantic models, offline SQL, local slicing/I/O & plain-English docs:
await db.default.uk_price_paid.values("town", { limit: 10 })
db.default.uk_price_paid.filter(r => r.type.eq("detached")).limit(5).sql() // 0 network
toLocal(chdf.lastTable).show(5)                                             // aligned table, 0 network
console.table([...toLocal(chdf.lastTable).collect().rows()])               // 0 network
toCsv(toLocal(fromCsv("sym,px\nAAPL,190.5")).collect())                    // 0 network
help("wavg")
searchDocs("rolling")
```

## Building static output and GitHub Pages

```bash
npm run demo:build               # emit demo/dist/ (index.html, assets/app.js, assets/app.css, Monaco workers, bundled fonts)
node demo/build.ts --standalone  # also emit self-contained demo/dist/standalone.html
npm run check:demo               # build demo/dist/ and type-check demo/tsconfig.json
```

`demo/dist/` uses relative (`./`) asset paths and requires no backend, so the same static directory runs locally (`npx serve demo/dist`), under a subpath (`/chdf/play/` or `/chdf/`), or on GitHub Pages at [`https://devinrb.github.io/chdf/play/`](https://devinrb.github.io/chdf/play/) alongside the [documentation site](https://devinrb.github.io/chdf/) via [`.github/workflows/pages.yml`](../.github/workflows/pages.yml).

To refresh the committed Playground catalog snapshot (`demo/catalog/playground.catalog.json`), generated declarations (`demo/catalog/playground.catalog.d.ts`), and offline samples (`demo/catalog/samples.json`) from `https://play.clickhouse.com`:

```bash
node demo/pull-playground.ts
```

## End-to-end verification

The Playwright test suite in [`demo/e2e.py`](e2e.py) verifies Monaco TypeScript autocomplete, zero unexpected diagnostics across all 11 lessons and 37 recipes, live ClickHouse Playground execution, offline behavior, and `/chdf` subpath hosting. Requires Python 3 and Playwright with Chromium:

```bash
python3 demo/e2e.py --offline           # deterministic checks with zero external network calls
python3 demo/e2e.py                     # full suite including live play.clickhouse.com queries
python3 demo/e2e.py --screenshots out/  # optional screenshot capture
```
