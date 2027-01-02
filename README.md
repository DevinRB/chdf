# chdf

Typed data models and analytics over ClickHouse in TypeScript and JavaScript.

- **3-line zero-ceremony schema hydration.** Pull your ClickHouse schema into a single self-contained `catalog.ts` (`npx @chdf/chdf pull --url ... --module catalog.ts`), connect with `connectCatalog()`, and get full autocomplete, JSDoc, `.format()`, and `.show()` — plus `EXPLAIN ESTIMATE` scan budgets (`E-BUDGET`):

  ```ts
  // npx @chdf/chdf pull --url https://play.clickhouse.com --user play --module catalog.ts
  import { connectCatalog } from "./catalog.ts";
  const ch = await connectCatalog({ url: "https://play.clickhouse.com", auth: { basic: { user: "play", password: "" } } });
  (await ch.db.default.uk_price_paid.filter((r) => r.type.eq("detached")).limit(5).collect()).show();
  ```

- **1-line zero-schema data hydration.** Slice typed JavaScript arrays, CSV/JSON/Arrow strings, or local files with zero boilerplate — in memory or directly from the terminal:

  ```ts
  toLocal([{ price: 185.5, qty: 10 }, { price: 420.25, qty: 4 }]).filter((r) => r.qty.ge(5)).show();
  toLocal(fromCsv("type,sales\ndetached,250\nflat,90")).groupBy("type").agg((r) => ({ total: r.sales.sum() })).show();
  // Or from the shell: npx @chdf/chdf query --file trades.csv "df.filter(r => r.price.gt(10))"
  ```

- **Semantic correctness & sealed production.** Static checks catch look-ahead leakage (`checkCausal()`), unproved join fan-out (`advise()` → `A-FANOUT`), and ratio-averaging bugs (`rollup()`), then `chdf seal` freezes reviewed chains so browser apps import only `@chdf/chdf/sealed` (~63.0 kB gzipped, zero SQL or compiler):

  ```ts
  stock.assign((r) => ({ next: r.price.shift(-1, { by: "symbol", orderBy: "date" }) })).checkCausal();
  // { ok: false, violations: [{ reason: "shift(-1) reads 1 row(s) forward." }] }
  byCounty.pipe(rollup({ by: ["type"] })); // recomputes sum(price) / count(), not avg(avgPrice)
  ```

`0.5.0-beta.0` · beta · zero runtime dependencies · Node 22.18+ and browsers · [Documentation](https://devinrb.github.io/chdf/) · [`llms.txt`](https://devinrb.github.io/chdf/llms.txt) · [Interactive Playground](https://devinrb.github.io/chdf/play/) · [S3, R2, S3 Tables & Iceberg Guide](docs/object-storage-and-iceberg.md)

```bash
npm install @chdf/chdf
```

## 5-minute quickstart

Go from zero to typed ClickHouse query results against the public [ClickHouse Playground](https://play.clickhouse.com):

1. **Hydrate a single-file `catalog.ts` module** (or run `npx @chdf/chdf init` to scaffold `catalog.ts`, `chdf.example.ts`, and `tsconfig.json` offline — pass `--pull` to pull live):

   ```bash
   npx @chdf/chdf pull --url https://play.clickhouse.com --user play --module catalog.ts
   ```

2. **Compile offline and run a typed query (`query.ts`):**

   ```ts
   import { count, desc } from "@chdf/chdf";
   import { connectCatalog, db } from "./catalog.ts";

   const topTowns = db.default.uk_price_paid
     .filter((r) => [r.date.ge("2024-01-01"), r.type.eq("detached")])
     .groupBy("town")
     .agg((r) => ({
       sales: count(),
       medianPrice: r.price.quantile(0.5),
     }))
     .sortBy(desc("sales"))
     .limit(10);

   // Pure offline compile check (zero I/O):
   console.log(topTowns.sql().format());

   const ch = await connectCatalog({
     url: "https://play.clickhouse.com",
     auth: { basic: { user: "play", password: "" } },
   });

   try {
     const table = await ch.attach(topTowns).collect();
     table.show();
   } finally {
     await ch.disconnect();
   }
   ```

3. **Run with Node 22.18+** (native TypeScript execution):

   ```bash
   node query.ts
   ```

   See [`examples/`](examples/) for complete integrations (Node.js, MCP analytics agent, DDL & writes, React sealed cursors, Next.js sealed gateway, Cloudflare Workers, `chdb` Parquet, Arrow IPC to Python, Grafana, `dbt`, edge lakehouse/Parquet/ODCS, Audience Views/MCP Apps, receipts & Feldera/DBSP incrementalization, and spatial/H3/GeoParquet).

## Example

This chain compiles as written:

```ts
import { count, param, t, tableRef } from "@chdf/chdf";

const trades = tableRef("market", "trades", {
  symbol: t.LowCardinality(t.String),
  side: t.Enum("BUY", "SELL"),
  ts: t.DateTime64(3, "UTC"),
  price: t.Float64,
  qty: t.UInt32,
});

const bought = trades
  .filter((r) => [
    r.side.is.BUY,
    r.ts.inRange(param("from"), param("to")),
    r.symbol.isIn(param.optional("symbols")),
  ])
  .groupBy("symbol")
  .agg((r) => ({
    trades: count(),
    volume: r.qty.sum(),
    vwap: r.price.mul(r.qty).sum().div(r.qty.sum()),
  }));

const compiled = bought
  .bind({ from: "2026-10-05T00:00:00Z", to: "2026-10-06T00:00:00Z", symbols: undefined })
  .sql();

console.log(compiled.format());
```

`sql()` is pure: it performs no network or I/O calls, returns a single canonical deterministic line in `.sql` alongside bound parameters (L15), and pretty-prints via `compiled.format()` (or automatically when inspected in Node, Deno, or Jupyter):

```sql
SELECT
  _chdf_0.`symbol` AS `symbol`,
  count() AS `trades`,
  ifNull(sum(_chdf_0.`qty`), 0) AS `volume`,
  (toFloat64(ifNull(sum((_chdf_0.`price` * _chdf_0.`qty`)), 0)) / toFloat64(ifNull(sum(_chdf_0.`qty`), 0))) AS `vwap`
FROM `market`.`trades` AS _chdf_0
WHERE (_chdf_0.`side` = {_chdf_p0:String})
  AND ((_chdf_0.`ts` >= {from:DateTime64(3, 'UTC')}) AND (_chdf_0.`ts` < {to:DateTime64(3, 'UTC')}))
GROUP BY _chdf_0.`symbol`
```

What the compiler guarantees here:

- **Bound values, quoted identifiers (L8).** User input never enters SQL text.
- **Optional predicates disappear cleanly (S26).** `symbols: undefined` drops the `IN` predicate; binding `["SPY"]` emits ``AND (_chdf_0.`symbol` IN {symbols:Array(String)})``.
- **Parameter types come from the columns they meet (S25).** `from` and `to` inherit `DateTime64(3, 'UTC')` from `ts`.
- **Stable numeric semantics (S4, S14).** Empty sums return `0` and division is floating-point division regardless of server session settings.
- **Structured errors before any query runs.** Invalid values, misspelled columns, and unsupported operations fail at build or compile time with an error code and suggested fix:

  ```
  E-VALUE: "HOLD" is not a label of the column: BUY, SELL (S25).
  E-NAME: There is no column "prise". Did you mean "price"?
  E-CAPABILITY: Compiling a join on the key "tags", which is Array(String) is specified but not implemented yet.
  ```

`compiled.sql` stays a single canonical line for wire execution and cache keys; `compiled.format()` pretty-prints it for reading (pass `{ inlineParams: true }` for display-only parameter interpolation).

## What sets chdf apart

- **Live catalog types and pre-flight scan budgets.** `chdf pull` reads `system.tables`, `system.columns`, dictionaries, parameterized views, Iceberg REST catalogs (`--iceberg-rest`), and table constraints into a self-contained `catalog.ts` module (`--module catalog.ts`) or `catalog.json` + `.d.ts` declarations (emitted by default with `--out`; optional `--profile` bounded observations); `connectCatalog()` / `connect()` runs `EXPLAIN ESTIMATE` before touching MergeTree data parts and stops unbounded scans with `E-BUDGET`:

  ```ts
  // npx @chdf/chdf pull --url https://play.clickhouse.com --user play --module catalog.ts
  import { connectCatalog } from "./catalog.ts";

  const ch = await connectCatalog({ url: "https://play.clickhouse.com", budget: { maxScanRows: 50_000_000 } });
  ```

- **Compile-time causality, uniqueness, and role-safe roll-ups.** Provenance and static proofs propagate across joins, windows, and aggregations (L12), with `cols.*` column selectors, Malloy-style `nest()`, fanout-safe multi-fact CTEs, explicit overrides (`allowLookahead`), and `conn.withPlugin()` hooks (`camelCasePlugin`, `tenantRlsPlugin`) recorded in `ledger()`:

  ```ts
  import { law, rollup } from "@chdf/chdf";
  const checked = frame.expect(law.unique("id")).expect(law.causal());
  const hindsight = frame.expect(law.causal({ allowLookahead: ["nextPrice", "regret"] }));
  const byType = byCounty.pipe(rollup({ by: ["type"] })); // recomputes sum(num) / sum(den), not avg(avg)
  ```

- **Zero-copy Arrow streaming, dual execution, pure-JS Parquet & Iceberg.** Importing `"@chdf/chdf"` negotiates `ArrowStream` + LZ4 out of the box with lossless integers and decimals (L5). Query local Parquet/CSV/JSON/Arrow/SQLite via `@chdf/chdf/chdb` + `@chdf/chdf/sources`, join remote tables with in-memory data (`externalTable()`, `Frame.joinLocal()`), read/write Parquet purely in JS (`@chdf/chdf/parquet`, incl. pure-TS RFC 1952 `GZIP`), or query Apache Iceberg v1–v3 directly on the edge (`@chdf/chdf/lake`: `openIcebergTable()`, `adaptiveExecute()`, pure-TS RFC 1951 deflate Avro manifests, automatic ClickHouse escalation) — plus zero-network `toLocal()` slicing:

  ```ts
  import { count, toLocal } from "@chdf/chdf";
  import { fromCsv } from "@chdf/chdf/io";

  toLocal([{ price: 185.5, qty: 10 }, { price: 420.25, qty: 4 }]).filter((r) => r.qty.ge(5)).show();
  toLocal(fromCsv("type,sales\ndetached,250\nflat,90"))
    .filter((r) => r.sales.gt(100))
    .groupBy("type").agg((r) => ({ n: count(), total: r.sales.sum() })).show();
  ```

- **Consistent results across ClickHouse settings (L9).** Lowered `SELECT` queries normalize empty sums (`0`), floating-point division, NULL ordering, and join nullability regardless of session settings — verified weekly (and on demand for SQL-changing branches) across the 22 active server/profile cells covering ClickHouse 26.8 LTS and the newest release. Also supports strict/lax `conn.insert()` validation with pure-JS `CHECK` constraints, skip/quarantine/DLQ routing, `populateAtomically`, `checkMvLatencyGuard`, `planMvVde`, and role-aware incrementalization / Feldera/DBSP ANSI/Calcite SQL (`planIncrementalization`, `emitFelderaSql`).

- **Exploration, static bundles, and audience-proof reports.** Promote shared metrics with `createModel()`, interchange via Apache Ossie/OSI (`@chdf/chdf/ossie`) and ODCS v3.2 data contracts (`@chdf/chdf/contracts`), browse interactively with `chdf explore`/`studio` and `@chdf/chdf/mosaic` (`createHybridPreaggConnector`), freeze reviewed chains with `chdf seal` (including `--types` for typed `createSealedClient<Manifest>()` and `--target static` for zero-backend bundles), execute from `@chdf/chdf/sealed` (~63.0 kB gzipped, zero SQL or compiler), or render CSP-strict, SHA-256 provenance-linked HTML reports and `<chdf-explore>` Web Components via `@chdf/chdf/audience`:

  ```ts
  // npx @chdf/chdf seal ./queries.ts --target endpoints --out ./sealed
  import { createSealedClient } from "@chdf/chdf/sealed";
  const rows = await createSealedClient(manifest, { url: "/api/chdf" }).run("salesByType", { since: "2024-01-01" });
  ```

- **Guardrailed AI, MCP Apps (SEP-1865) & Cryptographic Receipts.** Expose catalogs, semantic models, and sealed queries to AI coding agents over MCP JSON-RPC 2.0 (`@chdf/chdf/mcp`, `npx @chdf/chdf mcp`, `2026-07-28` + `McpAuthContext`), emit OpenAI / Anthropic / Gemini / Vercel AI SDK tools (`toLlmTools()`, `toAiTools()`), ship interactive proof-carrying MCP App explorer views (`ui://chdf/explorer`, `chdf_app_drilldown`, Governance Ribbon), attach opt-in hash-chained HMAC-SHA256 / WebCrypto Ed25519 `ALLOW`/`REFUSE` receipts (`@chdf/chdf/receipt`, `chdf://receipts/chain`, `chdf verify-receipt`), evaluate VQR suites (`chdf eval`), and scaffold agent skills (`chdf init --skills`) — all with `RequestPolicy` tenant RLS, `EXPLAIN ESTIMATE` scan budgets, `requireCausal`, column redaction, and machine-readable [`llms.txt`](https://devinrb.github.io/chdf/llms.txt) and [`llms-full.txt`](https://devinrb.github.io/chdf/llms-full.txt).

## Entry points and CLI

All 759 / 759 contract members are built with zero runtime dependencies across the core entry points ([decisions 0097](decisions/0097-consolidate-entry-points.md), [0100](decisions/0100-guide-function-explanations.md), [0101](decisions/0101-scoped-npm-package-name.md)) and optional subpath packs/plugins ([0119](decisions/0119-pull-metadata-and-ts-plugin.md)–[0261](decisions/0261-domain-packs-l8-hardening-roles-and-new-primitives.md)). Gzipped sizes below match [`BUDGETS.md`](BUDGETS.md) (or standalone/chunk build output where noted).

| Entry point | Purpose | Gzipped |
| :-- | :-- | --: |
| `@chdf/chdf` | Core typed query DSL, SQL compiler, `connect()`, `ArrowStream` + LZ4/Zstd codec, native Geo (`t.Point`–`t.MultiPolygon`, `t.H3Index`, `geo.*`), `createModel`/`summarize`/`rollup`/`safeValidateRequest`/`fromRequest`, `toLocal`, `externalTable`/`joinLocal`, `cols.*`/`nest()`/multi-fact CTEs, `withPlugin`, strict/quarantine `insert()`, `toSource`/`parseSource`, `ts` (including `ewma`, log returns) & `exact` packs, `dictGet`, causal checks, and query ledger | ~520.8 kB full / ~337.8 kB typical (tree-shaken) |
| `@chdf/chdf/sealed` | Compiler-free, Arrow-free, Node-free runtime for v1.0/v1.1 sealed manifests, typed `createSealedClient<Manifest>()` (`assumeThrowOverflow`), `createStaticSealedClient`, built-in `cors` & `cacheableGet` (`maxResponseBytes`), HMAC/Ed25519 verification (`verifyKey`/`publicKey`), endpoint transport, and Web-Fetch server gateway (`createSealedHandler`) | ~63.0 kB |
| `@chdf/chdf/arrow` | Standalone `ArrowStream` codec (`@uwdata/flechette`) with framing checks and pure-TS LZ4 & Zstd decompression for opting `@chdf/chdf/sealed` into Arrow without pulling the compiler | ~44.2 kB |
| `@chdf/chdf/seal` | Build-time sealing & incrementalization (`seal`, `pruneHashes`, `sealedTypesOf`, `synthesizeMv`, `synthesizeBackfill`, `checkMvLatencyGuard`, `planMvVde`, `planIncrementalization`, `emitFelderaSql`, `lineageOf`, `planDiff`, `tableDiff`) emitting v1.0/v1.1 manifests, single or multi-target artifacts (`handlers`, `endpoints`, `views`, `direct`, `mv`, `static`), Feldera/DBSP ANSI/Calcite SQL, and detached `signature`/`endpointsSignature` (zero `node:*`) | build-time |
| `@chdf/chdf/guide` | Optional DSL reference & plain-English function explanations (`guide`, `help`, `functionDocs`, `lookupDoc`, `searchDocs`) covering core docs only, rendered from [`spec/data/`](spec/data/) (0 B in core) | ~60.5 kB |
| `@chdf/chdf/guide/packs` | Optional pack documentation catalog registering all 7 domain packs (`qf`, `macro`, `futures`, `otel`, `analytics`, `genai`, `ops`) into `@chdf/chdf/guide`'s `guide()`, `help()`, and `searchDocs()` | ~11.3 kB |
| `@chdf/chdf/packs/qf` | Quantitative finance, fixed-income, credit & portfolio analytics pack (`qf.*`: Black-Scholes, Greeks, IV/YTM/Z-spread solvers, bond duration/convexity, credit triangle/Merton PD & inversion, vol-target & risk-parity weights, portfolio returns, `rollingSharpe`, `exposure`, Brinson attribution, VaR/CVaR/CAGR, stress grids, drawdowns, Sharpe/Sortino/Calmar/IR) | ~76.5 kB |
| `@chdf/chdf/packs/macro` | Macro-fundamentals, regimes & debt-cycles pack (`macro.*`: dual-clock point-in-time vintage alignment, `periodEndSnapshot`, vintage/balance-sheet roles, macro surprises & 4-quadrant regimes, debt dynamics & BIS DSR, maturity walls, credit fundamentals, Fisher/breakeven inflation, CME FedWatch, FX carry & conversion) | ~50.9 kB |
| `@chdf/chdf/packs/futures` | Multi-expiry futures curves, commodity spreads & CME rates/Treasury basis pack (`futures.*`: roll/convenience yield, causal continuous returns, Panama display shift, crack/soybean/oilshare/cattle/spark/dark spreads, SOFR futures, Treasury basis & CTD, seasonal z-score, CFTC COT index) | ~46.3 kB |
| `@chdf/chdf/packs/otel` | OpenTelemetry traces and logs analytics pack (`otel.*` over `otel_traces`/`otel_logs`: RED metrics from spans, latency percentiles, slow/error spans, flat trace summaries with `trace_end`, service map, log correlation, `burnRateAlert`, `counterRate`, `histogramQuantiles`) | ~47.1 kB |
| `@chdf/chdf/packs/analytics` | Product, web & event analytics pack (`analytics.*`: `eventRoles`, `windowFunnel` conversion funnels, N-period cohort retention, causal `sessionize`, `dauMau` stickiness, causal `attribution`, two-sample proportion/Welch `abTest`, `userPaths`, `cohortLtv`) | ~50.5 kB |
| `@chdf/chdf/packs/genai` | OpenTelemetry GenAI / LLM telemetry analytics pack (`genai.*`: `genaiRoles`, `withGenAiAttrs`, `tokenUsage`, causal `costAttribution` via `asofJoin`, `latencyMetrics` TTFT/TPS, `evalSummary`, `agentTraceTree`, `retrievalMetrics`, `conversationSummary`) | ~48.8 kB |
| `@chdf/chdf/packs/ops` | ClickHouse `system.*` operational diagnostics pack (`ops.*`: `queryLogSummary`, `slowQueries`, `fullScanQueries`, `partHealth`, `columnCompression`, `stuckMutations`, `activeMerges`, `refreshableViewHealth`, `replicaHealth`, `diskCacheHealth`, `dictionaryHealth`, `liveQueries`, `queryErrors`, L8-parameterized `sealedQueryStats`) | ~50.0 kB |
| `@chdf/chdf/ts-plugin` | TypeScript Language Service plugin for VS Code / JetBrains / Neovim / Zed: schema-card `Frame` hovers + `@chdf/chdf/guide` summaries, ``expr``/``where`` completions, hovers, Go-to-Definition, `Cmd+.` Quick Fixes, semantic highlighting, opt-in inlay hints, and reloading `catalog.json` `fn.*`/`aggFn.*` IntelliSense | IDE plugin |
| `@chdf/chdf/chdb` | Embedded in-process ClickHouse transport (`createChdbTransport`, `connectLocal` with `.loadTable()`, `.seedCatalog()`, `.registerArrowTable()`, `.file()`, `.url()`, `.s3()`, `.r2()`, `.sqlite()`, `.postgres()`, `.mysql()`, `.iceberg()`, `.icebergS3()`, `.deltaLake()`, `.insert()`, `.exec()`, `.refresh()`) via optional peer `chdb` for zero-server local analytics in Node & CLI | Node (optional `chdb`) |
| `@chdf/chdf/sources` | L8-safe, schema-discovering local file, object-storage & federated DB source builders (`file`, `url`, `s3`, `r2`, `s3Tables`, `icebergS3`, `catalogTable`, `sqlite`, `postgres`, `mysql`, `iceberg`, `deltaLake`, `*Expr`, `openSource`, `describeSource`, `snapshotFromSource`), plus offline schema hydration (`fromDdl`, `fromStandardSchema`, `moduleOf`, `typesOf`, `typesDirOf`) | optional subpath |
| `@chdf/chdf/io` | Pure client-side & browser Table I/O (`fromCsv`, `fromTsv`, `fromJson`, `fromNdjson`, `fromRows`, `fromArrow`, `toCsv`, `toTsv`, `toJson`, `toNdjson`, `toMarkdown`, `toSerializableRows`, `toJsonSchema`) for `toLocal()`, lossless export, and JSON Schema generation | optional subpath |
| `@chdf/chdf/parquet` | Pure-JS, zero-`node:*`, zero-Wasm Parquet reader/writer (`readParquet`, `readParquetMetadata`, `parquetToLocal`, `writeParquet`) with GeoParquet 1.1 `bbox` metadata/row-group pruning and pure-TS LZ4, Zstd, and RFC 1952 GZIP decompression (`src/compress.ts`) for browsers, workers, and Node | ~9.6 kB entry (~62.6 kB standalone) |
| `@chdf/chdf/lake` | Pure-JS edge/browser Apache Iceberg v1–v3 engine (`openIcebergTable`, `adaptiveExecute`) with pure-TS RFC 1951 deflate Avro manifests, REST catalogs, vended creds, WebCrypto AWS SigV4/Bearer/OAuth2, lossless 64-bit time travel, manifest/partition/bounds/row-group pruning, and transparent ClickHouse escalation | ~30.6 kB entry |
| `@chdf/chdf/geo` | Zero-dependency spatial analytics, H3 indexing & pure-JS WKB/WKT/GeoJSON codecs (`spatialJoin`, `nearestNeighbors`, `geoCrosswalk`, `distanceDecay`, `spatialAccessibility`, `weightedCentroid`, `hotspotsGetisOrd`, `mvtTileQuery`, `parseWkb`/`toWkb`, `parseWkt`/`toWkt`, `geoBboxFilter`) | optional subpath |
| `@chdf/chdf/mosaic` | Cross-filtering hybrid pre-aggregation connector (`createHybridPreaggConnector`), deterministic URL state codecs (`requestToSearchParams`/`searchParamsToRequest`), and zero-CDN Tufte-slate explore handler (`createExploreHandler`) | ~22.3 kB entry |
| `@chdf/chdf/ossie` | Bidirectional Apache Ossie / OSI v0.1–v0.2 semantic-layer interchange (`fromOssie`, `toOssie`) preserving roles, dialects, and chdf extensions | ~9.8 kB entry |
| `@chdf/chdf/contracts` | Bidirectional Open Data Contract Standard (ODCS v3.2) import/export (`fromOdcs`, `toOdcs`) plus single-`SELECT` statistical data-quality check compiler/runner (`compileDataChecks`, `runDataChecks`) | ~13.4 kB entry |
| `@chdf/chdf/audience` | Provenance-linked, CSP-strict (SHA-256 hash, zero `'unsafe-inline'`, zero CDN) HTML report renderer (`defineAudienceView`, `renderAudienceHtml`) and SSR-safe Shadow-DOM `<chdf-explore>` Web Component (`defineChdfExploreElement`) | ~22.7 kB entry |
| `@chdf/chdf/receipt` | Runtime-neutral, zero-`node:*` cryptographic analytical receipts (`canonicalJson`, `hashPayload`, `createReceipt`, `createReceiptAsync`, `verifyReceipt`, `verifyReceiptAsync`, `verifyReceiptChain`, `verifyReceiptChainAsync`, `createReceiptLedger`) with HMAC-SHA256 and WebCrypto Ed25519 hash-chained `ALLOW`/`REFUSE` proofs | ~9.7 kB standalone |
| `@chdf/chdf/mcp` | Zero-dependency, runtime-neutral guardrailed MCP JSON-RPC 2.0 server (`createMcpServer`, `serveMcpStdio`, `createMcpHandler`, `McpAuthContext`, `2026-07-28`), opt-in `receipts` audit profile (`chdf://receipts/chain`), SEP-1865 MCP Apps (`ui://chdf/explorer`, `chdf_app_drilldown`), and OpenAI/Anthropic/Gemini/Vercel AI SDK adapters (`toLlmTools`, `toAiTools`, `executeLlmToolCall`) | optional subpath |
| `@chdf/chdf/ddl` | Zero-dependency, runtime-neutral schema-as-code DDL builders (`defineTable`, `snapshotFromTables`), L8-quoted migration planner (`planMigration`), Cloud-to-local engine mapper (`mapToLocalEngine`, `snapshotToDdl`), and catalog seeder (`seedCatalog`, `executeDdlStatements`) | optional subpath |
| `@chdf/chdf/react` | Zero-dependency structural descriptor factories for TanStack Query v5, TanStack DB, SWR, and React 19 `use()` (`sealedQueryKey`, `sealedQueryOptions`, `sealedInfiniteQueryOptions`, `createSealedResource`) | ~5.1 kB entry |

**CommonJS:** All 28 entry points ship without top-level `await` and expose a `"default"` condition alongside `"import"` (plus `"require"` on `@chdf/chdf/ts-plugin`), so `require("@chdf/chdf")` and `require("@chdf/chdf/sealed")` work directly from CommonJS modules on Node `>= 22.18`:

```js
const { tableRef, t } = require("@chdf/chdf");
const { createSealedClient } = require("@chdf/chdf/sealed");
```

For TypeScript `< 5.8`, `"moduleResolution": "node16"`, or older CommonJS loaders, `await import("@chdf/chdf")` / `await import("@chdf/chdf/sealed")` works universally.

Enable IDE IntelliSense inside ``expr`...` `` / ``where`...` ``, schema-card hovers, `Cmd+.` Quick Fixes, and optional schema-diff inlay hints via the zero-config VS Code / Cursor companion extension in [`editors/vscode/`](editors/vscode/) (bundles `@chdf/chdf/ts-plugin`, TextMate formula syntax highlighting, side-by-side **Preview SQL** & **Preview Rows** CodeLens + webview, and a `catalog.json` status bar — no `tsconfig.json` edits needed), or configure `tsconfig.json` directly for JetBrains / Neovim / Zed / Workspace-TS VS Code (see [`docs/ide.md`](docs/ide.md) for the editor & TypeScript 7 `tsgo` support matrix and troubleshooting):

```json
{
  "compilerOptions": {
    "plugins": [{ "name": "@chdf/chdf/ts-plugin", "catalog": "./catalog.json", "inlayHints": true }]
  }
}
```

Optionally import `@chdf/chdf/guide` in REPLs, notebooks, or custom analyst workspaces to add plain-English explanations for every `chdf` function (and your own `pipe()` helpers) without adding bytes to core `@chdf/chdf`:

```ts
import { help, lookupDoc, searchDocs } from "@chdf/chdf/guide";

console.log(help("wavg"));         // plain-English summary, signature & example
searchDocs("rolling");             // [roll, ts.rollingStats, ts.zscore, ts.vwap, ...]
help("cleanTicks", { cleanTicks: "Drop zero-volume and out-of-hours ticks." });
```

CLI commands (`src/cli.ts`, shipped as `chdf`, or run via `npx @chdf/chdf <command>`):

| Command | Purpose |
| :-- | :-- |
| `chdf init [--dir <path>] [--url <url>] [--pull] [--skills [--agent claude\|cursor\|codex\|all]] [--force] [--dry-run]` | Scaffold a starter project (`catalog.ts`, `chdf.example.ts`, `tsconfig.json`) and optional AI agent skills (`--skills`); offline and non-destructive by default |
| `chdf eval <suite.json\|suite.ts> [--snapshot <file>] [--model <mod>] [--require-causal] [--json]` | Evaluate a Verified Query Repository (VQR) or golden eval suite offline against a catalog snapshot or semantic model |
| `chdf pull (--url <url> \| --local \| --ddl <file> \| --file <path> \| --iceberg-rest <url>) [--module <catalog.ts>]` | Pull a single-file `catalog.ts` module (`--module`) or `catalog.json` + default `.d.ts` declarations (`--no-types` to disable) from ClickHouse, DDL, embedded `chdb`, Iceberg REST catalogs, remote sources, or local files (`--table`/`--exclude`, `--merge`, `--watch`, `--overlay`, `--profile`) |
| `chdf diff <old> <new> [--json]` | Diff two catalog snapshots or pulled schemas to report added, removed, and changed tables and columns |
| `chdf migrate --from <prev.json\|url\|ddl.sql> --to <next.json\|url\|ddl.sql> [--apply --url <ch> \| --local]` | Plan (or apply with `--apply`) L8-quoted `CREATE`/`ALTER TABLE` migrations, gating destructive drops behind `--allow-destructive` (`--json`) |
| `chdf seed --catalog <catalog.json\|ddl.sql> [--url <url> \| --local] [--database <db>] [--dry-run]` | Seed empty schema-identical local or dev tables from a pulled `catalog.json` or DDL file (mapping Cloud/replicated/distributed engines to local equivalents) |
| `chdf info [--snapshot <file> \| --url <url> \| --local \| --file <path>]` | Inspect databases, tables, columns, roles, and domains from a snapshot, live server, local `chdb`, or local file (`--table`, `--json`) |
| `chdf describe (--url <url> \| --local \| --file <path>) [--table <db.table>]` | Run bounded column profiling (nulls, distinct counts, min/max, top values) with `--columns`, `--top`, `--window`, `--scan`, and `--json` |
| `chdf head (--url <url> \| --local \| --file <path>) [--table <db.table>]` | Pretty-print sample rows (`--limit`, `--columns`, `--max-width`, `--json`, `--csv`, `--ndjson`) from a ClickHouse table, local `chdb`, or local file |
| `chdf query <expr\|module> [--file <path> \| --url <url> \| --local]` | Evaluate a JS/chdf expression or module export against a local file, snapshot, `chdb`, or ClickHouse server (`--format table\|markdown\|csv\|json\|sql`, `--param`, `--limit`) |
| `chdf repl [--file <path> \| --url <url> \| --local] [--catalog <file>]` | Start an interactive chdf REPL preloaded with DSL builders, `fromCsv`/`fromRows`/`toLocal`, `formatSql`, and optional catalog/file bindings (`.help`, `.tables`, `.sql`, `.exit`) |
| `chdf dev [--port 8124] [--url <remote>] [--ddl <schema.sql>] [--queries <queries.ts>] [--mcp] [--guard]` | Run a local watch loop and localhost HTTP proxy backed by embedded `connectLocal()` with optional MCP endpoint and MV latency guards |
| `chdf explore [--port 8125] [--url <url> \| --local \| --file <path> \| --bundle <static-bundle.json>]` | Launch a zero-CDN, CSP-safe Tufte-slate interactive explorer (Datasette facets, metrics, code, and ops tabs) |
| `chdf studio [--port 8125] [--url <url> \| --local \| --file <path> \| --bundle <static-bundle.json>]` | Alias for `chdf explore --tab ops` opening directly on the Drizzle-Studio catalog and ops workspace |
| `chdf audience build <view.ts\|.json> --data <bundle.json> --out <report.html> [--strict]` | Render a provenance-linked, zero-CDN, CSP-strict single-file Tufte-slate HTML report from an `AudienceView` spec |
| `chdf incremental <module> [export] [--format plan\|feldera\|json]` | Route exported frames to ClickHouse incremental MVs, refreshable MVs, or Feldera/DBSP ANSI/Calcite SQL with inferred clock-role `LATENESS` |
| `chdf verify-receipt <file\|-> [--hmac-key-env <VAR> \| --public-key-file <path>]` | Verify single JSON, array JSON, ledger export, or NDJSON cryptographic analytical receipt chains (exit `0` valid, `1` invalid) |
| `chdf mcp [--url <url> \| --local \| --file <path>] [--snapshot <file>] [--model <mod>] [--manifest <m.json>]` | Start a guardrailed MCP JSON-RPC 2.0 server over stdio with SEP-1865 MCP Apps (`--allow-safe-plans`, `--max-scan-rows`, `--max-scan-bytes`, `--max-rows`, `--require-causal`) |
| `chdf run <module> [export]` | Execute an exported `Frame`, `LocalFrame`, or `Table` from a `.ts`/`.js` module and pretty-print results (`--url`, `--local`, `--param k=v`, `--limit`, `--json`, `--csv`, `--ndjson`, `--arrow`) |
| `chdf explain <module> [export] (--url <url> \| --local \| --file <path>) [--indexes] [--json]` | Run ClickHouse `EXPLAIN` against a live server or local `chdb` for an exported query (showing SQL, plan hash, and server execution plan) |
| `chdf top (--url <url> \| --local) [--sealed]` | Summarize hottest ClickHouse queries from `system.query_log` via `ops.queryLogSummary()` or sealed query stats (`--sealed`, `--window`, `--limit`, `--by hash\|chdf\|user`, `--chdf-only`, `--json`) |
| `chdf audit (--url <url> \| --local)` | Audit MergeTree part health (`ops.partHealth()`) and stuck mutations (`ops.stuckMutations()`) across `system.parts` and `system.mutations` (`--database`, `--warn-parts`, `--limit`, `--json`) |
| `chdf check <module>` | Compile every exported query offline against an optional `--snapshot`, printing plan hashes, unbound parameters, and advisories (`--require-causal`, `--no-assumptions`, `--fail-on-advisory`) |
| `chdf seal <module> --target <handlers\|endpoints\|views\|direct\|mv\|static> [--types <file>]` | Freeze queries into `manifest.json` (with `governance` metadata, optional `--types` declarations for `createSealedClient<Manifest>()`, optional `--sign-key-env` `manifest.sig`, and `--target static` / `--static-data` offline bundles) or server artifacts (`handlers.xml`, `endpoints.json`, `views.sql`, `direct.sql`, `mv.sql`, `mv-reads.sql`, `mv-catalog.json`) |
| `chdf doctor (--url <url> \| --local)` | Probe a ClickHouse server (or embedded `chdb`) and print its version, settings, and capability report |
| `chdf guide [name] [--search <q>]` | Print the full DSL guide, explain a specific function (`chdf guide wavg`), or search functions in plain English |

## Interactive Playground

Try the [live interactive Playground](https://devinrb.github.io/chdf/play/) in your browser (with `#code=`/`#lesson=` shareable permalinks, **Share**, **Explain SQL**, and **Download `.sql`**), or run it locally with Monaco TypeScript autocomplete (backed by `chdf pull` declarations), an 11-step walkthrough (**Explore & Research → Declarative → Stamp & Publish → Domain Packs**) plus 37 standalone recipes covering Wave B–G auto-hydration (`fromRows`/`fromCsv` + `toLocal`), pure-JS Parquet (`@chdf/chdf/parquet`), dual execution (`externalTable()`/`joinLocal()` + `withPlugin()`), ODCS v3.2 contracts & Apache Ossie interchange (`@chdf/chdf/contracts`, `@chdf/chdf/ossie`), provenance-linked Audience Views & Mosaic hybrid rollups (`@chdf/chdf/audience`, `@chdf/chdf/mosaic`), cryptographic analytical receipts (`@chdf/chdf/receipt`), Feldera/DBSP incrementalization (`@chdf/chdf/seal`), spatial analytics, H3 & GeoParquet 1.1 (`geo.*`, `@chdf/chdf/geo`), keyset cursor pagination (`.after(cursor)` + `encodeCursor`), schema-as-code DDL & migrations (`defineTable`, `planMigration`), guardrailed MCP & LLM tool adapters (`createMcpServer`, `toLlmTools`), all 7 optional packs (**`@chdf/chdf/packs/qf`**, **`@chdf/chdf/packs/macro`**, **`@chdf/chdf/packs/futures`**, **`@chdf/chdf/packs/otel`**, **`@chdf/chdf/packs/analytics`**, **`@chdf/chdf/packs/genai`**, and **`@chdf/chdf/packs/ops`**, including Wave D4 macros), S3/R2/S3 Tables/Iceberg sources, and the bitemporal finance showcase, with live execution against the public [ClickHouse Playground](https://clickhouse.com/docs/get-started/sample-datasets/playground) (`uk_price_paid` 30.2M rows, `github_events` 11.2B rows, `stock` 14.9M rows, `hackernews` 37.2M rows):

```bash
npm run build
npm --prefix demo ci
npm run demo
```

The Playground also supports an offline snapshot mode with zero external network traffic, **client-side local file import** (drag-and-drop or **Open File…** for `.csv`, `.tsv`, `.json`, `.ndjson`, `.jsonl`, `.arrow`, and `.parquet` files straight into `toLocal()`, plus **CSV** / **JSON** result export), a local ClickHouse mode routed through `/ch-proxy`, and a live **Browser DevTools Console REPL** (`⌥⌘J` / `F12`) with `db`, `conn`, `geo`, `@chdf/chdf/geo` (all 24 spatial, H3, WKB/WKT, GeoJSON, hotspot & MVT helpers), `qf`, `macro`, `futures`, `otel`, `analytics`, `genai`, `ops`, `help("wavg")`, `searchDocs(...)`, `fromCsv`/`toCsv`, `writeParquet`/`readParquetMetadata`/`parquetToLocal`, `externalTable`, `toOdcs`/`fromOdcs`/`compileDataChecks`, `toOssie`/`fromOssie`, `defineAudienceView`/`renderAudienceHtml`, `createHybridPreaggConnector`, `createReceipt`/`verifyReceiptChain`/`createReceiptLedger`, `planIncrementalization`/`emitFelderaSql`, `formatSql`, `encodeCursor`/`decodeCursor`, `fromDdl`, `fromStandardSchema`, `defineTable`, `planMigration`, `createMcpServer`, `toLlmTools`, `chdf.lastTable`, and every DSL builder pre-bound on `window` and `window.chdf`. `demo/dist/` uses relative (`./`) asset paths and requires no backend, so the same static output works with `npx serve demo/dist`, on GitHub Pages ([`.github/workflows/pages.yml`](.github/workflows/pages.yml)), or as a single file via `node demo/build.ts --standalone`. See [`demo/README.md`](demo/README.md) for flags, DevTools Console examples, and Playwright end-to-end checks.

## Server compatibility

Engine tests, dogfood queries, the type table, and differential tests comparing the compiler against a reference interpreter run on every commit using embedded ClickHouse, and weekly (plus on-demand branch dispatch) over HTTP against baseline LTS and latest ClickHouse server containers under each settings profile ([`nightly.yml`](.github/workflows/nightly.yml), spec §14). The table below is generated from the recorded matrix and verified by tests; cells report observed results ("not run" means that profile has not been executed yet).

<!-- support: generated from test/support.json by `npm run support`. Do not edit by hand. -->
| Settings profile | Embedded (chdb)<br>26.11.1.1 | 26.8 LTS (baseline)<br>26.8.83.3 | Newest release<br>26.12.14.7 |
| :-- | :-- | :-- | :-- |
| server defaults | pass | pass | pass |
| `aggregate_functions_null_for_empty=0` | not run | pass | pass |
| `aggregate_functions_null_for_empty=1` | not run | pass | pass |
| `prefer_column_name_to_alias=0` | not run | pass | pass |
| `prefer_column_name_to_alias=1` | not run | pass | pass |
| `sql_compatible_division_for_integers=0` | not run | no such setting | pass |
| `sql_compatible_division_for_integers=1` | not run | no such setting | pass |
| `join_use_nulls=0` | not run | pass | pass |
| `join_use_nulls=1` | not run | pass | pass |
| `min_count_to_compile_expression=0` | not run | pass | pass |
| `min_count_to_compile_expression=0,min_count_to_compile_aggregate_expression=0` | not run | pass | pass |
| `compatibility=25.5` | not run | pass | pass |

- **Embedded (chdb)**: run on every commit, by `npm run gates`.
- **26.8 LTS (baseline)**: run on 2027-01-01 [by the nightly workflow](https://github.com/DevinRB/chdf/actions/runs/53169505867).
- **Newest release**: run on 2027-01-01 [by the nightly workflow](https://github.com/DevinRB/chdf/actions/runs/53169505867).
<!-- /support -->

## Development

Developed against a locked specification (v0.5) where specification changes require an architecture decision record:

- [`spec/`](spec/) — specification, public TypeScript contracts, grammars, normative data tables, and contract type tests checked on TypeScript 5.0 and 7.0.
- [`LAWS.md`](LAWS.md) — invariants and semantic rules paired with required test evidence.
- [`BUDGETS.md`](BUDGETS.md) — enforced gzipped bundle sizes and wide-catalog type-check budgets.
- [`decisions/`](decisions/) — architecture decision records.
- [`AGENTS.md`](AGENTS.md) and [`CONTRIBUTING.md`](CONTRIBUTING.md) — development loop, rules, and pull-request checks.
- [`GOVERNANCE.md`](GOVERNANCE.md) and [`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md) — maintainer model, ADR decision process, and community code of conduct.
- [`CHANGELOG.md`](CHANGELOG.md), [`docs/semver.md`](docs/semver.md), [`docs/ide.md`](docs/ide.md), [Known Limitations](docs/limitations.md), and [`SECURITY.md`](SECURITY.md) — release history, SemVer & deprecation policy, IDE/`ts-plugin`/`tsgo` guide, compile/runtime boundaries (`notYet()` / `E-CAPABILITY`) with workarounds, and deployment security model.
- `site/` — VitePress documentation site generator (`npm run docs:build`, live at [devinrb.github.io/chdf](https://devinrb.github.io/chdf/) with [`llms.txt`](https://devinrb.github.io/chdf/llms.txt) and [`llms-full.txt`](https://devinrb.github.io/chdf/llms-full.txt)).
- [`examples/`](examples/) — CI-typechecked integration examples (Node.js, MCP analytics agent, DDL & writes, React sealed cursors, Next.js sealed gateway, Cloudflare Workers, embedded `chdb` Parquet, Arrow IPC to Python, Grafana Infinity, `dbt`, edge lakehouse/Parquet/ODCS, Audience Views/MCP Apps, receipts & Feldera/DBSP incrementalization, and spatial/H3/GeoParquet).
- [`dogfood/`](dogfood/) — project tracking tables modeled and queried in `chdf` to generate the `status` report.

```bash
npm ci
npm run gates     # run all checks (4–6 minutes)
npm run status    # render the dogfood report against the fixture
```

Requires Node 22.18 or later. Local tests run against ClickHouse in-process via the [`chdb`](https://www.npmjs.com/package/chdb) dev dependency (the naming similarity is coincidental).

## License

Apache-2.0. See [`LICENSE`](LICENSE) and [`NOTICE`](NOTICE).

## Privacy and affiliation

`chdf` collects no telemetry.

`chdf` is not affiliated with ClickHouse, Inc.
