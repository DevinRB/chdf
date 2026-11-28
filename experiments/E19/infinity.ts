// E19, second part: an infinity among the values of a statistic. Is the answer one value, or does it depend on the order in which
// the server meets the rows?
//
//   node --no-warnings experiments/E19/infinity.ts                                              the embedded engine
//   CHDF_ENGINE_URL=http://127.0.0.1:28123 node --no-warnings experiments/E19/infinity.ts       a server
//
// Four rows, (3, 3), (1.5, inf), (3, 3), (2, 7), in four physical arrangements: one insert with the infinity second, last and
// first, and one part for each row. Each arrangement on a Memory and a MergeTree table, read with one thread and with four.
// Every kernel the printer writes for var, std, cov, corr and wavg is asked over the column with the infinity, and what comes
// back is recorded as the server prints it. Nothing is compared: the question is whether the answers agree with each other.
// The database `e19i` is created, and dropped first if it is there.

import { mkdirSync, writeFileSync } from "node:fs";
import { Engine } from "../../dogfood/engine.ts";

const ROWS: readonly (readonly [string, string])[] = [["3", "3"], ["1.5", "inf"], ["3", "3"], ["2", "7"]];
const values = (rows: readonly (readonly [string, string])[]): string => rows.map(([x, y]) => `(${x}, ${y})`).join(", ");
const ARRANGEMENTS: readonly { readonly id: string; readonly inserts: readonly string[] }[] = [
  { id: "one insert, the infinity second", inserts: [values(ROWS)] },
  { id: "one insert, the infinity last", inserts: [values([ROWS[0]!, ROWS[2]!, ROWS[3]!, ROWS[1]!])] },
  { id: "one insert, the infinity first", inserts: [values([ROWS[1]!, ROWS[0]!, ROWS[2]!, ROWS[3]!])] },
  { id: "a part for each row", inserts: ROWS.map((row) => values([row])) },
];
const KERNELS = [
  "varSampStable(y)", "varPopStable(y)", "stddevSampStable(y)", "stddevPopStable(y)", "varSampStableDistinct(y)",
  "covarSampStable(x, y)", "covarPopStable(x, y)", "covarSampStableDistinct(x, y)",
  "corrStable(x, y)", "corrStableDistinct(x, y)",
  "avgWeightedOrNull(x, y)", "avgWeightedOrNull(y, x)",
] as const;

const db = new Engine();
db.exec("DROP DATABASE IF EXISTS `e19i`");
db.exec("CREATE DATABASE `e19i`");
const ask = (sql: string): string => {
  try {
    return String(Object.values(db.query(sql)[0] ?? { v: "no row" })[0]);
  } catch (error) {
    return /Code: \d+\. DB::Exception: .{0,100}/.exec(String((error as Error).message))?.[0] ?? String(error).slice(0, 140);
  }
};

let made = 0;
const runs = ["Memory", "MergeTree ORDER BY tuple()"].flatMap((engine) => ARRANGEMENTS.flatMap((arrangement) => {
  const table = `\`e19i\`.\`t${made++}\``;
  db.exec(`CREATE TABLE ${table} (\`x\` Float64, \`y\` Float64) ENGINE = ${engine}`);
  for (const insert of arrangement.inserts) db.exec(`INSERT INTO ${table} VALUES ${insert}`);
  return [1, 4].map((max_threads) => ({
    engine: engine.split(" ")[0]!,
    arrangement: arrangement.id,
    max_threads,
    // toString, so that the text is the server's own for nan and the infinities, which JSON has no word for.
    answers: Object.fromEntries(KERNELS.map((kernel) => [kernel, ask(`SELECT toString(${kernel}) AS \`v\` FROM ${table} SETTINGS max_threads = ${max_threads}`)])),
  }));
}));

/** For each kernel, every answer it gave over the same four rows. More than one is an answer that depends on the order. */
const answers = Object.fromEntries(KERNELS.map((kernel) => [kernel, [...new Set(runs.map((run) => run.answers[kernel]!))].sort()]));
const out = { experiment: "E19, an infinity among the values", version: db.version(), engine: db.target.url ? "server" : "embedded", answers, runs };
db.exec("DROP DATABASE IF EXISTS `e19i`");
mkdirSync(new URL("results/", import.meta.url), { recursive: true });
writeFileSync(new URL(`results/infinity-${out.engine === "embedded" ? "embedded" : out.version}.json`, import.meta.url), `${JSON.stringify(out, null, 2)}\n`);

console.log(`ClickHouse ${out.version} (${out.engine}): every answer each kernel gave over the same four rows, in ${runs.length} arrangements`);
for (const [kernel, seen] of Object.entries(answers)) console.log(`  ${kernel.padEnd(34)} ${seen.join(", ")}${seen.length > 1 ? "   <- by the order" : ""}`);
