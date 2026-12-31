import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { count, desc, ts } from "@chdf/chdf";
import { connectLocal } from "@chdf/chdf/chdb";
import { fromRows } from "@chdf/chdf/io";
import { fileExpr, snapshotFromSource } from "@chdf/chdf/sources";

/**
 * Local Parquet & embedded analytics using `@chdf/chdf/chdb`, zero-schema
 * `ch.file(...)` auto-DESCRIBE, `fromRows()` auto-hydration, `compiled.format()`,
 * `table.show()`, direct-mode `ts.ohlcv(...)`, and role-defaulted `latestBy()`.
 *
 * Requires the optional `chdb` peer dependency (`npm install chdb`).
 */
export async function queryLocalParquet(parquetPath: string) {
  const ch = await connectLocal();
  try {
    // 1. Auto-discover the Parquet schema via `DESCRIBE TABLE file(...)` (zero manual `columns` spec).
    const trades = (await ch.file(parquetPath)).withRoles({
      entityKeys: ["symbol"],
      eventTime: "ts",
      uniqueOrder: true,
    });

    const summaryQuery = trades
      .groupBy("symbol")
      .agg((r) => ({
        trades: count(),
        volume: r.qty!.sum(),
        vwap: r.price!.wavg(r.qty!),
      }))
      .sortBy(desc("volume"))
      .limit(20);

    console.log("-- Parquet summary SQL:\n");
    console.log(summaryQuery.sql().format());

    const summary = await summaryQuery.collect();
    summary.show();

    // 2. Direct-mode time-series bars (`on` defaults from `eventTime`) + zero-arg role-defaulted `latestBy()`.
    const bars5m = await ts
      .ohlcv(trades, { every: "5m", price: "price", size: "qty", by: "symbol" })
      .limit(20)
      .collect();

    const latestBySymbol = await trades.latestBy().collect();

    // 3. Introspect the Parquet schema into a portable `CatalogSnapshot`.
    const snapshot = await snapshotFromSource(ch, fileExpr(parquetPath), {
      table: "trades",
    });

    return {
      rows: [...summary.rows()],
      bars5m: [...bars5m.rows()],
      latestBySymbol: [...latestBySymbol.rows()],
      columnsDiscovered: (snapshot.tables[0]?.columns ?? []).map((c) => `${c.name}: ${c.typeText}`),
    };
  } finally {
    await ch.disconnect();
  }
}

/**
 * Zero-file offline demo: auto-hydrate plain JS rows via `fromRows()` into an
 * in-memory `chdb` table, compile formatted SQL, and display results with `.show()`.
 */
export async function runInMemoryDemo() {
  const ch = await connectLocal();
  try {
    const sampleTable = fromRows([
      { symbol: "AAPL", ts: new Date("2026-01-05T14:30:00Z"), price: 228.4, qty: 120 },
      { symbol: "AAPL", ts: new Date("2026-01-05T14:32:00Z"), price: 229.1, qty: 80 },
      { symbol: "MSFT", ts: new Date("2026-01-05T14:31:00Z"), price: 441.5, qty: 150 },
      { symbol: "MSFT", ts: new Date("2026-01-05T14:36:00Z"), price: 442.2, qty: 50 },
    ]);

    const trades = (await ch.loadTable("trades", sampleTable)).withRoles({
      entityKeys: ["symbol"],
      eventTime: "ts",
      uniqueOrder: true,
    });

    const summaryQuery = trades
      .groupBy("symbol")
      .agg((r) => ({
        trades: count(),
        volume: r.qty.sum(),
        vwap: r.price.wavg(r.qty),
      }))
      .sortBy(desc("volume"));

    console.log("-- Embedded chdb SQL:\n");
    console.log(summaryQuery.sql().format());

    const summary = await summaryQuery.collect();
    summary.show();

    const latest = await trades.latestBy().collect();
    latest.show();

    return {
      summary: [...summary.rows()],
      latest: [...latest.rows()],
    };
  } finally {
    await ch.disconnect();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const target = process.argv[2];
  if (target) {
    const result = await queryLocalParquet(target);
    console.log("Discovered schema:", result.columnsDiscovered.join(", "));
  } else {
    await runInMemoryDemo();
  }
}
