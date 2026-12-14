import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { count, createModel, desc, rollup, t, tableRef } from "@chdf/chdf";
import { synthesizeMv } from "@chdf/chdf/seal";

/**
 * dbt coexistence example:
 *
 * 1. Let `dbt` build & test upstream mart tables in ClickHouse (for example `analytics.fct_orders`).
 * 2. Run `chdf pull` to snapshot the dbt-owned schema into `catalog.json` + `catalog.d.ts`.
 * 3. Synthesize offline `AggregatingMergeTree` + `MATERIALIZED VIEW` DDL (`synthesizeMv`)
 *    for incremental rollups, or define ratio-safe semantic measures (`createModel`).
 */
const ordersTable = tableRef("analytics", "fct_orders", {
  day: t.Date,
  region: t.LowCardinality(t.String),
  order_id: t.UInt64,
  revenue: t.Float64,
  cost: t.Float64,
});

export const dailyRegionSummary = ordersTable
  .groupBy(["day", "region"])
  .agg((r) => ({
    revenue: r.revenue.sum(),
    cost: r.cost.sum(),
    orders: count(),
  }));

export function buildDbtMaterializedView() {
  return synthesizeMv(dailyRegionSummary, {
    database: "analytics",
    tableName: "fct_orders_daily_amt",
    viewName: "fct_orders_daily_mv",
    partitionBy: "day",
  });
}

export function buildRatioSafeSemanticQuery() {
  const model = createModel(
    { analytics: { fct_orders: ordersTable } },
    {
      analytics: {
        fct_orders: {
          roles: { eventTime: "day" },
          measures: (r) => ({
            revenue: { expr: r.revenue.sum(), role: { kind: "additive", currency: "USD" } },
            gross_margin: { expr: r.revenue.sub(r.cost).sum(), role: { kind: "additive", currency: "USD" } },
            gross_margin_pct: {
              kind: "derived",
              expr: (m) => m["gross_margin"].div(m["revenue"]).mul(100),
              role: { kind: "ratio", numerator: "gross_margin", denominator: "revenue", scale: 100 },
            },
          }),
        },
      },
    },
  );

  // Step 1: summarize by day + region, preserving additive & ratio denominator roles.
  const byDayRegion = model.db.analytics.fct_orders.summarize({
    by: ["day", "region"],
    measures: ["revenue", "gross_margin", "gross_margin_pct"],
    last: "30d",
  });

  // Step 2: roll up across days per region safely (computes sum(gross_margin) / sum(revenue) * 100).
  return rollup(byDayRegion, {
    by: "region",
    orderBy: desc("revenue"),
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const mv = buildDbtMaterializedView();
  console.log("-- Synthesized DDL (apply via dbt post-hook or migration):\n");
  console.log(mv.ddl);
  console.log("-- Normalized Merge()-state read query:\n");
  console.log(mv.rollupReadSql);
  console.log("\n-- Ratio-safe rollup SQL:\n");
  console.log(buildRatioSafeSemanticQuery().sql().sql);
}
