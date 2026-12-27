// Offline runnable example: Direct Apache Iceberg on S3 with IAM role, time travel,
// role-defaulted `latestBy()` / `asofJoin()`, and curried multi-frame `macro.convertCurrency()`.
// Run with: node examples/object-storage/iceberg-s3-timetravel.ts

import { t } from "@chdf/chdf";
import { convertCurrency } from "@chdf/chdf/packs/macro";
import { icebergS3 } from "@chdf/chdf/sources";

const iceAuth = {
  kind: "iamRole",
  roleArn: "arn:aws:iam::123456789012:role/ClickHouseIcebergRead",
} as const;

const positions = icebergS3({
  url: "https://my-lakehouse.s3.us-east-1.amazonaws.com/warehouse/positions/",
  auth: iceAuth,
  timeTravel: { timestampMs: 1764633600000 },
  columns: {
    as_of_date: t.Date,
    account_id: t.String,
    currency: t.String,
    balance: t.Decimal(18, 2),
  },
}).withRoles({
  entityKeys: ["account_id"],
  eventTime: "as_of_date",
  uniqueOrder: true,
});

const fxRates = icebergS3({
  url: "https://my-lakehouse.s3.us-east-1.amazonaws.com/warehouse/fx_rates/",
  auth: iceAuth,
  columns: {
    quote_date: t.Date,
    currency: t.String,
    usd_rate: t.Float64,
  },
}).withRoles({
  entityKeys: ["currency"],
  eventTime: "quote_date",
  uniqueOrder: true,
});

// 1. Role-defaulted `latestBy()` (uses entityKeys + eventTime) + role-defaulted `asofJoin()` (matches as_of_date <= quote_date).
const latestValued = positions
  .latestBy()
  .asofJoin(fxRates, { on: "currency" });

// 2. Curried multi-frame pack (`macro.convertCurrency`) with role-defaulted time columns.
const usdByAccount = positions
  .filter((r) => r.as_of_date.eq("2026-12-01"))
  .pipe(
    convertCurrency(fxRates, {
      value: "balance",
      currency: "currency",
      spot: "usd_rate",
      baseCurrency: "USD",
    }),
  )
  .groupBy("account_id")
  .agg((r) => ({
    total_balance_usd: r.balance_usd.sum(),
  }));

const latestCompiled = latestValued.sql();
const compiled = usdByAccount.sql();
console.log("Latest ASOF SQL:\n", latestCompiled.sql);
console.log("\nUSD Converted SQL:\n", compiled.sql);
console.log("Settings:", compiled.settings);
console.log("Params:", compiled.params);
