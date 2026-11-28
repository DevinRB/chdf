// E20: a row the plan removes can still fail the query.
//
//   node --no-warnings experiments/E20/removed.ts                                            the embedded engine
//   CHDF_ENGINE_URL=http://127.0.0.1:28123 node --no-warnings experiments/E20/removed.ts     a server
//
// "Exact, or the query fails" is by a conversion that fails where a result is past its bits. The server may compute an
// expression for a row before a filter, a reduction's where or a limit discards it, and then the conversion fails the query
// for a row that is not in the answer. This writes down where: a table of two rows, the product of whose first row is past 128
// bits and whose second is 3, asked through the public surface in the ways a plan can remove the first row, on a Memory and on
// a MergeTree table, under the settings that decide when an expression is computed. A cell is the product that came back, or
// the error. The database `e20_removed` is created, and dropped first if it is there. Results go to
// results/removed-<version>.json.

import { mkdirSync, writeFileSync } from "node:fs";
import { Engine } from "../../dogfood/engine.ts";
import { t, tableRef } from "../../src/index.ts";

const db = new Engine();
db.exec("DROP DATABASE IF EXISTS e20_removed");
db.exec("CREATE DATABASE e20_removed");
const SETTINGS: readonly Record<string, string | number>[] = [{}, { short_circuit_function_evaluation: "disable" }, { enable_analyzer: 0 }, { query_plan_merge_expressions: 0 }, { optimize_move_to_prewhere: 0 }];
const label = (settings: Record<string, string | number>): string => Object.entries(settings).map(([k, v]) => `${k}=${v}`).join(",") || "defaults";
const results: { table: string; plan: string; under: Record<string, string> }[] = [];
for (const engine of ["Memory", "MergeTree ORDER BY k"]) {
  db.exec("DROP TABLE IF EXISTS e20_removed.x");
  db.exec(`CREATE TABLE e20_removed.x (k UInt8, a Decimal(38, 10), b Decimal(38, 10)) ENGINE = ${engine}`);
  db.exec("INSERT INTO e20_removed.x VALUES (1, '9999999999999999999999999999.9999999999', '9999999999999999999999999999.9999999999'), (2, '1.5', '2')");
  const x = tableRef("e20_removed", "x", { k: t.UInt8, a: t.Decimal(38, 10), b: t.Decimal(38, 10) });
  const plans: Record<string, { sql(): unknown }> = {
    "a filter, then the product": x.filter((r) => r.k.eq(2)).select((r) => ({ v: r.a.mul(r.b) })),
    "a filter, then the product, sorted by it": x.filter((r) => r.k.eq(2)).select((r) => ({ v: r.a.mul(r.b) })).sortBy("v"),
    "the product, then a filter on the key": x.select((r) => ({ k: r.k, v: r.a.mul(r.b) })).filter((r) => r.k.eq(2)).select("v"),
    "a filter, then a filter on the product": x.filter((r) => r.k.eq(2)).filter((r) => r.a.mul(r.b).gt(1)).select((r) => ({ v: r.a.mul(r.b) })),
    "the sum of the products where the key is 2": x.agg((r) => ({ v: r.a.mul(r.b).sum().where(r.k.eq(2)) })),
    "a filter, then the sum of the products": x.filter((r) => r.k.eq(2)).agg((r) => ({ v: r.a.mul(r.b).sum() })),
    "the wavg of one by the other where the key is 2": x.agg((r) => ({ v: r.a.wavg(r.b).where(r.k.eq(2)) })),
    "the second row by a sort and a limit, then the product": x.sortBy("k").limit(1, { offset: 1 }).select((r) => ({ v: r.a.mul(r.b) })),
  };
  for (const [plan, frame] of Object.entries(plans)) {
    const under: Record<string, string> = {};
    for (const settings of SETTINGS) {
      try {
        under[label(settings)] = String(db.run(frame as never, settings)[0]?.["v"] ?? "no row");
      } catch (error) {
        under[label(settings)] = `error ${/Code: (\d+)/.exec(String(error))?.[1] ?? "?"}`;
      }
    }
    results.push({ table: engine.split(" ")[0]!, plan, under });
    console.log(`${engine.slice(0, 9).padEnd(9)} ${plan.padEnd(56)} ${Object.values(under).join(" | ")}`);
  }
}
db.exec("DROP DATABASE e20_removed");
const embedded = !process.env["CHDF_ENGINE_URL"];
mkdirSync(new URL("results/", import.meta.url), { recursive: true });
writeFileSync(new URL(`results/removed-${embedded ? "embedded" : db.version()}.json`, import.meta.url), JSON.stringify({ engine: embedded ? `embedded ${db.version()}` : `ClickHouse ${db.version()}`, date: new Date().toISOString().slice(0, 10), settings: SETTINGS.map(label), results }, null, 1) + "\n");
