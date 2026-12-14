import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { count, desc, t } from "@chdf/chdf";
import { connectLocal } from "@chdf/chdf/chdb";
import { file, fileExpr, snapshotFromSource } from "@chdf/chdf/sources";

/**
 * Local Parquet analytics using embedded ClickHouse (`@chdf/chdf/chdb`)
 * and zero-copy external table descriptors (`@chdf/chdf/sources`).
 *
 * Requires the optional `chdb` peer dependency (`npm install chdb`).
 */
export async function queryLocalParquet(parquetPath: string) {
  const ch = await connectLocal();
  try {
    // 1. Query the Parquet file with an explicit column contract.
    const trades = await file(ch, parquetPath, {
      columns: {
        symbol: t.String,
        ts: t.DateTime64(3, "UTC"),
        price: t.Float64,
        qty: t.Float64,
      },
    });

    const summary = await trades
      .groupBy("symbol")
      .agg((r) => ({
        trades: count(),
        volume: r.qty.sum(),
        vwap: r.price.wavg(r.qty),
      }))
      .sortBy(desc("volume"))
      .limit(20)
      .collect();

    // 2. Or introspect the Parquet schema into a portable `CatalogSnapshot`.
    const snapshot = await snapshotFromSource(ch, fileExpr(parquetPath), {
      table: "trades",
    });

    return {
      rows: [...summary.rows()],
      columnsDiscovered: (snapshot.tables[0]?.columns ?? []).map((c) => `${c.name}: ${c.dtype}`),
    };
  } finally {
    await ch.disconnect();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const target = process.argv[2] ?? "./trades.parquet";
  const result = await queryLocalParquet(target);
  console.log("Discovered schema:", result.columnsDiscovered);
  console.table(result.rows);
}
