// Offline runnable example: Parquet on Amazon S3 Tables via DataLakeCatalog.
// Run with: node examples/object-storage/s3-tables.ts

import { t } from "@chdf/chdf";
import { s3Tables, s3TablesCatalogDDL } from "@chdf/chdf/sources";

const setupDdl = s3TablesCatalogDDL({
  database: "retail_s3tables",
  region: "us-east-1",
  warehouseArn: "arn:aws:s3tables:us-east-1:123456789012:bucket/retail-analytics",
});

const purchases = s3Tables({
  database: "retail_s3tables",
  namespace: "retail",
  table: "purchases",
  columns: {
    purchased_at: t.DateTime64(3, "UTC"),
    product_id: t.String,
    sales_amount: t.Decimal(18, 2),
  },
});

const dailySales = purchases
  .filter((r) => r.purchased_at.ge("2026-01-01T00:00:00Z"))
  .groupBy((r) => ({
    perf_date: r.purchased_at.dt.floor("1d"),
    product_id: r.product_id,
  }))
  .agg((r) => ({
    gross_sales: r.sales_amount.sum(),
  }));

console.log("Setup DDL:\n", setupDdl);
console.log("\nQuery SQL:\n", dailySales.sql().sql);
