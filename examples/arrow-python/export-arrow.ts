import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { connect, count, desc, t, tableRef } from "@chdf/chdf";
import "@chdf/chdf/arrow";
import { fromRows } from "@chdf/chdf/io";
import type { Table } from "@chdf/chdf";

/**
 * Exports any materialized `chdf` `Table` into Apache Arrow IPC Stream bytes (`table.toArrow()`),
 * ready for zero-copy ingestion by Python (`pyarrow`, `polars`, `pandas`).
 */
export function encodeTableAsArrowIpc(table: Table, outputPath?: string): Uint8Array {
  const arrowStreamBytes: Uint8Array = table.toArrow();
  if (outputPath !== undefined) {
    writeFileSync(outputPath, arrowStreamBytes);
  }
  return arrowStreamBytes;
}

export async function exportPlayQueryToArrow(outputPath: string): Promise<Uint8Array> {
  const ch = await connect({
    url: "https://play.clickhouse.com",
    auth: { basic: { user: "play", password: "" } },
  });
  try {
    const query = tableRef("default", "uk_price_paid", {
      town: t.String,
      type: t.String,
      price: t.UInt32,
    })
      .filter((r) => r.type.eq("detached"))
      .groupBy("town")
      .agg((r) => ({
        sales: count(),
        medianPrice: r.price.quantile(0.5),
      }))
      .sortBy(desc("sales"))
      .limit(25);

    const table = await ch.attach(query).collect();
    return encodeTableAsArrowIpc(table, outputPath);
  } finally {
    await ch.disconnect();
  }
}

export function exportSampleTableToArrow(outputPath: string): Uint8Array {
  const sample = fromRows(
    [
      { town: "LONDON", sales: 1420, medianPrice: 925_000 },
      { town: "MANCHESTER", sales: 810, medianPrice: 380_000 },
      { town: "EDINBURGH", sales: 640, medianPrice: 445_000 },
    ],
    {
      columns: {
        town: t.String,
        sales: t.UInt32,
        medianPrice: t.Float64,
      },
    },
  );
  return encodeTableAsArrowIpc(sample, outputPath);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const outPath = process.argv[2] ?? "./metrics.arrow";
  const useLive = process.argv.includes("--live");
  const bytes = useLive ? await exportPlayQueryToArrow(outPath) : exportSampleTableToArrow(outPath);
  console.log(`Wrote ${bytes.byteLength} Arrow IPC stream bytes to ${outPath}.`);
}
