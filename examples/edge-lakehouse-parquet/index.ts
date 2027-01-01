import { count, externalTable, t, tableRef } from "@chdf/chdf";
import { compileDataChecks, fromOdcs, toOdcs } from "@chdf/chdf/contracts";
import { fromRows } from "@chdf/chdf/io";
import { adaptiveExecute, openIcebergTable } from "@chdf/chdf/lake";
import { fromOssie, toOssie } from "@chdf/chdf/ossie";
import { parquetToLocal, readParquetMetadata, writeParquet } from "@chdf/chdf/parquet";

// 1. Pure-JS Parquet write, metadata inspection, and local slicing (0 server, 0 Wasm)
const tradesTable = fromRows([
  { symbol: "SPY", side: "BUY", price: 510.25, qty: 10 },
  { symbol: "QQQ", side: "SELL", price: 445.5, qty: 4 },
  { symbol: "SPY", side: "BUY", price: 511.0, qty: 6 },
]);
const parquetBytes = writeParquet(tradesTable, { codec: "SNAPPY" });
const meta = await readParquetMetadata(parquetBytes);
const localSummary = (await parquetToLocal(parquetBytes))
  .filter((r) => r["side"]!.eq("BUY"))
  .groupBy("symbol")
  .agg((r) => ({ trades: count(), totalQty: r["qty"]!.sum() }))
  .collect();
console.log(`Parquet metadata: ${meta.numRows} rows, ${meta.columns.length} cols`);
localSummary.show();

// 2. Pure-JS Iceberg v2 edge reader & adaptive execution over mock HTTP Range fetch
const emptyIcebergV2 = {
  "format-version": 2,
  "table-uuid": "00000000-0000-0000-0000-000000000001",
  location: "https://lake.example.invalid/warehouse/events",
  "last-sequence-number": 0,
  "last-updated-ms": 1767225600000,
  "last-column-id": 2,
  "current-schema-id": 0,
  schemas: [
    {
      type: "struct",
      "schema-id": 0,
      fields: [
        { id: 1, name: "id", required: true, type: "long" },
        { id: 2, name: "amount", required: true, type: "double" },
      ],
    },
  ],
  "default-spec-id": 0,
  "partition-specs": [{ "spec-id": 0, fields: [] }],
  "last-partition-id": 999,
  "default-sort-order-id": 0,
  "sort-orders": [{ "order-id": 0, fields: [] }],
};
const mockFetch: typeof fetch = async () =>
  new Response(JSON.stringify(emptyIcebergV2), {
    status: 200,
    headers: { "content-type": "application/json" },
  });

const lakeFrame = await openIcebergTable("https://lake.example.invalid/warehouse/events/metadata/v1.metadata.json", {
  fetch: mockFetch,
});
const adaptive = await adaptiveExecute(
  "https://lake.example.invalid/warehouse/events/metadata/v1.metadata.json",
  undefined,
  { fetch: mockFetch, onEscalate: "error" },
);
console.log(`Iceberg v${lakeFrame.formatVersion}: ${lakeFrame.rowCount} rows (adaptive mode: ${adaptive.mode})`);

// 3. Dual execution: externalTable() + Frame.joinLocal() compiled offline (L8 parameterized, L11 round-trip safe)
const orders = tableRef("analytics", "orders", {
  order_id: t.UInt64,
  symbol: t.String,
  amount: t.Float64,
});
const refExternal = externalTable("symbol_weights", [
  { symbol: "SPY", weight: 0.6 },
  { symbol: "QQQ", weight: 0.4 },
]);
const joined = orders.joinLocal(
  [
    { symbol: "SPY", tier: "core" },
    { symbol: "QQQ", tier: "growth" },
  ],
  "symbol",
);
console.log("externalTable SQL:", refExternal.sql().sql);
console.log("joinLocal SQL:", joined.sql().sql);

// 4. Apache Ossie / OSI semantic interchange & ODCS v3.2 data contracts + single-SELECT checks
const ossieDoc = toOssie([{ database: "analytics", table: "orders", roles: { eventTime: "order_date" } }], {
  name: "analytics_orders",
});
const ossieBack = fromOssie(ossieDoc);
const odcsDoc = toOdcs({
  database: "analytics",
  table: "orders",
  columns: { order_id: t.UInt64, symbol: t.String, amount: t.Float64 },
  primaryKey: ["order_id"],
});
const odcsBack = fromOdcs(odcsDoc);
const checks = compileDataChecks("analytics.orders", [
  { kind: "nullRate", column: "symbol", maxRate: 0.01 },
  { kind: "regex", column: "symbol", pattern: "^[A-Z]{1,5}$" },
]);
console.log(
  `Ossie datasets: ${ossieBack.datasets.length}, ODCS ${odcsBack.apiVersion} tables: ${odcsBack.tables.length}, check params: ${checks.params.length}`,
);
console.log("Compiled ODCS check SQL:\n" + checks.sql);
