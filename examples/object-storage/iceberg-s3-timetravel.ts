// Offline runnable example: Direct Apache Iceberg on S3 with IAM role and time travel.
// Run with: node examples/object-storage/iceberg-s3-timetravel.ts

import { t } from "@chdf/chdf";
import { icebergS3 } from "@chdf/chdf/sources";

const positions = icebergS3({
  url: "https://my-lakehouse.s3.us-east-1.amazonaws.com/warehouse/positions/",
  auth: {
    kind: "iamRole",
    roleArn: "arn:aws:iam::123456789012:role/ClickHouseIcebergRead",
  },
  timeTravel: { timestampMs: 1764633600000 },
  columns: {
    as_of_date: t.Date,
    account_id: t.String,
    balance: t.Decimal(18, 2),
  },
});

const asOfDec1 = positions
  .filter((r) => r.as_of_date.eq("2026-12-01"))
  .groupBy("account_id")
  .agg((r) => ({
    total_balance: r.balance.sum(),
  }));

const compiled = asOfDec1.sql();
console.log("SQL:\n", compiled.sql);
console.log("Settings:", compiled.settings);
console.log("Params:", compiled.params);
