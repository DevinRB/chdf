// Offline runnable example: Hive-partitioned Parquet on Amazon S3 with virtual columns.
// Run with: node examples/object-storage/s3-parquet.ts

import { t } from "@chdf/chdf";
import { s3 } from "@chdf/chdf/sources";

const loans = s3({
  auth: { kind: "namedCollection", name: "s3_analytics" },
  url: "https://my-bucket.s3.us-east-1.amazonaws.com/loans/date=*/region=*/*.parquet",
  format: "Parquet",
  hivePartitioning: true,
  includeVirtualColumns: true,
  columns: {
    date: t.Date,
    region: t.String,
    notional: t.Decimal(18, 2),
  },
});

const summary = loans
  .filter((r) => r.date.ge("2026-01-01"), (r) => r.region.eq("US-NE"))
  .groupBy(["date", "region"])
  .agg((r) => ({
    total_notional: r.notional.sum(),
    source_files: r._file.nunique(),
  }));

const compiled = summary.sql();
console.log("SQL:\n", compiled.sql);
console.log("Settings:", compiled.settings);
console.log("Params:", compiled.params);
