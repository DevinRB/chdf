import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { catalog, connect, count, desc, param } from "@chdf/chdf";
import type { CatalogSnapshot } from "@chdf/chdf";
import type { Chdf } from "./catalog.d.ts";

/**
 * Node.js 22+ quickstart against ClickHouse Playground (`play.clickhouse.com`).
 *
 * Uses the `catalog.json` + `catalog.d.ts` files emitted by `chdf init` / `chdf pull`
 * so SQL compilation, parameter typing, and static advisories work offline before
 * connecting.
 */
const snapshot = JSON.parse(
  readFileSync(new URL("./catalog.json", import.meta.url), "utf8"),
) as CatalogSnapshot;

export const topTowns = catalog<Chdf>(snapshot)
  .db.default.uk_price_paid
  .filter((r) => [
    r.date.ge(param("fromDate")),
    r.town.eq(param.optional("town")),
    r.type.eq("detached"),
  ])
  .groupBy("town")
  .agg((r) => ({
    sales: count(),
    medianPrice: r.price.quantile(0.5),
    meanPrice: r.price.mean(),
  }))
  .sortBy(desc("sales"))
  .limit(10);

export function inspectOffline(fromDate: string, town?: string) {
  const bound = topTowns.bind({
    fromDate,
    ...(town !== undefined ? { town } : {}),
  });
  return {
    compiled: bound.sql(),
    advisories: bound.advise(),
  };
}

export async function runQuickstart(fromDate = "2024-01-01", town?: string) {
  const preview = inspectOffline(fromDate, town);
  console.log("Compiled SQL:", preview.compiled.sql);
  console.log("Plan hash:", preview.compiled.planHash);

  const ch = await connect<Chdf>({
    url: "https://play.clickhouse.com",
    auth: { basic: { user: "play", password: "" } },
    snapshot,
    budget: { maxScanRows: 100_000_000 },
  });

  try {
    const query = topTowns.bind({
      fromDate,
      ...(town !== undefined ? { town } : {}),
    });
    const table = await ch.attach(query).collect();
    return [...table.rows()];
  } finally {
    await ch.disconnect();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const rows = await runQuickstart("2024-01-01");
  console.table(rows);
}
