// Offline runnable example: Parquet files on Cloudflare R2 (compiles to ClickHouse s3()).
// Run with: node examples/object-storage/r2-parquet.ts

import { count, t } from "@chdf/chdf";
import { r2 } from "@chdf/chdf/sources";

const r2Events = r2({
  accountId: "abc123def456",
  bucket: "my-bucket",
  key: "events/2026/*/*.parquet",
  auth: { kind: "namedCollection", name: "r2_lake" },
  format: "Parquet",
  columns: {
    event_date: t.Date,
    user_id: t.UInt64,
  },
});

const dailyEvents = r2Events
  .filter((r) => r.event_date.ge("2026-01-01"))
  .groupBy("event_date")
  .agg((r) => ({
    events: count(),
    unique_users: r.user_id.nunique(),
  }));

const compiled = dailyEvents.sql();
console.log("SQL:\n", compiled.sql);
console.log("Params:", compiled.params);
