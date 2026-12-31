import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { count, desc, t } from "@chdf/chdf";
import type { CatalogSnapshot } from "@chdf/chdf";
import { connectLocal } from "@chdf/chdf/chdb";
import { defineTable, planMigration, seedCatalog, snapshotFromTables, snapshotToDdl } from "@chdf/chdf/ddl";
import { synthesizeBackfill, synthesizeMv } from "@chdf/chdf/seal";

/**
 * Schema-as-code DDL (`@chdf/chdf/ddl`), typed writes (`conn.insert`, `frame.insertInto`, `conn.exec`),
 * local catalog seeding (`localConn.seedCatalog`, `seedCatalog`), Refreshable Materialized Views
 * (`synthesizeMv({ mode: "refreshable" })`), and atomic partition backfills (`synthesizeBackfill`).
 */
export const ordersV1 = defineTable({
  database: "analytics",
  name: "orders",
  engine: "MergeTree",
  partitionBy: "toYYYYMM(day)",
  orderBy: ["day", "region", "order_id"],
  codecs: { amount: "ZSTD(3)" },
  roles: { eventTime: "day" },
  columns: {
    order_id: t.UInt64,
    day: t.Date,
    region: t.LowCardinality(t.String),
    amount: t.Float64,
    legacy_note: t.String,
  },
});

export const ordersV2 = defineTable({
  database: "analytics",
  name: "orders",
  engine: "MergeTree",
  partitionBy: "toYYYYMM(day)",
  orderBy: ["day", "region", "order_id"],
  codecs: { amount: "ZSTD(3)" },
  roles: { eventTime: "day" },
  columns: {
    order_id: t.UInt64,
    day: t.Date,
    region: t.LowCardinality(t.String),
    channel: t.LowCardinality(t.String),
    amount: t.Float64,
  },
});

export const dailyRegionStats = defineTable({
  database: "analytics",
  name: "daily_region_stats",
  engine: "MergeTree",
  partitionBy: "toYYYYMM(day)",
  orderBy: ["day", "region"],
  columns: {
    day: t.Date,
    region: t.LowCardinality(t.String),
    orders: t.UInt64,
    revenue: t.Float64,
  },
});

export const dailyRegionQuery = ordersV2
  .groupBy(["day", "region"])
  .agg((r) => ({
    orders: count(),
    revenue: r.amount.sum(),
  }));

export function planOfflineArtifacts() {
  // 1. Safe migration diff: ADD COLUMN allowed, DROP COLUMN blocked until allowDestructive: true.
  const migration = planMigration([ordersV1], [ordersV2]);

  // 2. Simulate a pulled ClickHouse Cloud snapshot (`SharedMergeTree`) and map to local `MergeTree` DDL.
  const baseSnapshot = snapshotFromTables([ordersV2, dailyRegionStats]);
  const cloudSnapshot: CatalogSnapshot = {
    ...baseSnapshot,
    tables: baseSnapshot.tables.map((tbl) => ({ ...tbl, engine: "SharedMergeTree" })),
  };
  const localDdl = snapshotToDdl(cloudSnapshot, { localEngines: true });

  // 3. Refreshable Materialized View (`REFRESH EVERY 5 MINUTE`) + atomic REPLACE PARTITION backfill.
  const rmv = synthesizeMv(dailyRegionQuery, {
    mode: "refreshable",
    refresh: { every: "5 MINUTE", randomize: "30 SECOND" },
    database: "analytics",
    tableName: "daily_region_rmv_target",
    viewName: "daily_region_rmv",
    orderBy: ["day", "region"],
  });

  const backfill = synthesizeBackfill(dailyRegionQuery, "analytics.daily_region_stats", {
    partitionColumn: "day",
    partitionBy: "toYYYYMM(day)",
    partitions: [202601, 202602],
    mode: "replacePartition",
    stagingDatabase: "analytics",
    stagingTablePrefix: "daily_region_stg",
  });

  return { migration, cloudSnapshot, localDdl, rmv, backfill };
}

export async function runEndToEndLocalDemo() {
  const { migration, cloudSnapshot, localDdl, rmv, backfill } = planOfflineArtifacts();

  console.log("-- 1. Safe migration statements (v1 -> v2):\n");
  console.log(migration.sql);
  console.log("-- Blocked destructive changes:", migration.blocked.map((b) => `${b.kind}:${b.target}`).join(", "));

  console.log("\n-- 2. Cloud SharedMergeTree -> local MergeTree DDL:\n");
  console.log(localDdl.sql);

  console.log("-- 3. Refreshable Materialized View DDL:\n");
  console.log(rmv.viewDdl);

  console.log("\n-- 4. Atomic REPLACE PARTITION backfill step 0:\n");
  console.log(backfill.steps[0]?.sql ?? "");

  // 5. Dry-run standalone `seedCatalog()` offline, then seed & write live in embedded `chdb`.
  const drySeed = await seedCatalog({}, cloudSnapshot, { dryRun: true });
  console.log(`\n-- seedCatalog dry-run statements: ${drySeed.statements.length}`);

  const ch = await connectLocal();
  try {
    const seeded = await ch.seedCatalog(cloudSnapshot);
    console.log(`-- localConn.seedCatalog executed ${seeded.executed} DDL statements for: ${seeded.tables.join(", ")}`);

    // Typed insert validated against `ordersV2`'s schema (no auto-retry, invalidates cache).
    const insertRes = await ch.insert(ordersV2, [
      { order_id: 1n, day: "2026-01-10", region: "US", channel: "web", amount: 120.5 },
      { order_id: 2n, day: "2026-01-10", region: "US", channel: "api", amount: 80.0 },
      { order_id: 3n, day: "2026-01-10", region: "EU", channel: "web", amount: 195.25 },
      { order_id: 4n, day: "2026-01-11", region: "EU", channel: "partner", amount: 310.0 },
    ]);
    console.log(`-- ch.insert wrote ${insertRes.rowsWritten} rows (${insertRes.format})`);

    // Compile and execute a typed `INSERT INTO ... SELECT` via `frame.insertInto()` + `ch.exec()`.
    const insertIntoCompiled = dailyRegionQuery.insertInto(dailyRegionStats);
    console.log("\n-- 5. Compiled frame.insertInto() SQL:\n");
    console.log(insertIntoCompiled.format());

    const execRes = await ch.exec(insertIntoCompiled);
    console.log(`-- ch.exec invalidated cache tags: ${execRes.invalidatedTables.join(", ")}`);

    const summary = await ch.attach(dailyRegionStats).sortBy(desc("revenue")).collect();
    summary.show();
    return [...summary.rows()];
  } finally {
    await ch.disconnect();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await runEndToEndLocalDemo();
}
