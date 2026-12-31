# Grafana & `dbt` Coexistence Examples

`chdf` pairs cleanly with BI dashboards (Grafana) and SQL transformation pipelines (`dbt`) without duplicating business logic or credentials.

## 1. Grafana Infinity JSON Datasource + Sealed Gateway

Direct browser-side Grafana plugins expose raw SQL or database credentials when queries are edited client-side. Instead, pair:

1. [`createSealedHandler`](../nextjs-sealed-gateway/route.ts) (ClickHouse credentials, RLS via `authorize()`, SHA-256 query allowlist, structured `log_comment` attribution).
2. [`grafana-proxy.ts`](grafana-proxy.ts) — a thin adapter calling `createSealedClient(...).run(...)` and returning JSON `{ columns, rows }` for Grafana.
3. [`grafana-infinity-query.json`](grafana-infinity-query.json) — a panel query config for Grafana's Infinity datasource (`yesoreyeram-infinity-datasource`) targeting `/api/grafana/daily-revenue`.

## 2. `dbt` Coexistence (`chdf pull` + `synthesizeMv()` + Semantic Models)

Let `dbt` own ingestion, staging, schema tests, and warehouse DDL in ClickHouse, while `chdf` gives applications typed queries, sealed APIs, causal checks, and automatic `AggregatingMergeTree` synthesis:

1. Run your `dbt build` models in ClickHouse (e.g. `analytics.fct_orders`).
2. Introspect the built tables with `chdf pull`:
   ```bash
   npx @chdf/chdf pull --url "$CHDF_URL" --databases analytics \
     --out catalog.json --types catalog.d.ts --type-name Analytics
   ```
3. Commit `catalog.json` + `catalog.d.ts` so CI catches schema drift between `dbt` migrations and TypeScript query callers (`chdf check`).
4. Use [`mv-synthesis.ts`](mv-synthesis.ts) (`synthesizeMv` from `@chdf/chdf/seal`) to generate deterministic `AggregatingMergeTree` + `MATERIALIZED VIEW` DDL (`mv.tableDdl`, `mv.viewDdl`, `mv.backfillSql`, and `mv.rollupReadSql`), or define additive & ratio-safe semantic measures with `createModel` + `summarize` + `rollup`.

Run the offline DDL + SQL synthesis example directly (Node 22.18+):

```bash
node examples/grafana-and-dbt/mv-synthesis.ts
```
