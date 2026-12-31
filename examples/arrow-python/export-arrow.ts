import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { connect, count, desc, t, tableRef, toLocal } from "@chdf/chdf";
import "@chdf/chdf/arrow";
import type { Table } from "@chdf/chdf";
import { fromRows } from "@chdf/chdf/io";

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

export async function exportPlayQueryToArrow(outputPath?: string): Promise<Uint8Array> {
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

    console.log("-- ClickHouse SQL:\n");
    console.log(query.sql().format());

    const table = await ch.attach(query).collect();
    table.show();
    return encodeTableAsArrowIpc(table, outputPath);
  } finally {
    await ch.disconnect();
  }
}

export function exportSampleTableToArrow(outputPath?: string): Uint8Array {
  // Zero-schema auto-hydration: infer column types from plain JS rows via `fromRows()`,
  // slice in memory with `toLocal()`, preview with `.show()`, and export Arrow IPC bytes.
  const hydrated = fromRows([
    { town: "EDINBURGH", sales: 640, medianPrice: 445_000 },
    { town: "LONDON", sales: 1420, medianPrice: 925_000 },
    { town: "MANCHESTER", sales: 810, medianPrice: 380_000 },
  ]);

  const sample = toLocal(hydrated)
    .filter((r) => r.sales.ge(500))
    .sortBy(desc("sales"))
    .collect();

  sample.show();
  return encodeTableAsArrowIpc(sample, outputPath);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const args = process.argv.slice(2);
  const useLive = args.includes("--live");
  const outPath = args.find((a) => !a.startsWith("-"));
  const bytes = useLive ? await exportPlayQueryToArrow(outPath) : exportSampleTableToArrow(outPath);
  console.log(
    outPath
      ? `Wrote ${bytes.byteLength} Arrow IPC stream bytes to ${outPath}.`
      : `Encoded ${bytes.byteLength} Arrow IPC stream bytes in memory (pass an output path to write a file).`,
  );
}
