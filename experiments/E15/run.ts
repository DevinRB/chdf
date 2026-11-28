// E15: a computed output that takes the name of one of its stage's input columns.
//
//   node --no-warnings experiments/E15/run.ts                                                     the embedded engine
//   CHDF_ENGINE_URL=http://127.0.0.1:28123 node --no-warnings experiments/E15/run.ts              a server
//
// The server is the image the nightly workflow runs, started as experiments/lib/ch.mjs says:
//   docker run -d --name exp-ch268 -e CLICKHOUSE_SKIP_USER_SETUP=1 -p 28123:8123 clickhouse/clickhouse-server:26.8
//
// Each statement is one SELECT over four rows, written as the printer writes a stage: every input column
// qualified by the stage's alias, and no reference by an output alias. It is asked under both values of
// `enable_analyzer` and of `prefer_column_name_to_alias`, and what comes back is compared with rows worked
// out by hand. The database `e15` is created, and dropped first if it is there: a test server only.
//
//   hidden      a computed output named after an input column that it does not read, with the column read
//               somewhere else in the statement, or nowhere
//   itself      one that reads the column whose name it takes
//   two stages  the first group's failures as decision 0039 stages them: the names given by one more stage
//   main        the same two chains as the printer staged them before decision 0039

import { mkdirSync, writeFileSync } from "node:fs";
import { Engine } from "../../dogfood/engine.ts";

const T = "`e15`.`trades` AS _chdf_0";
const c = (name: string): string => `_chdf_0.\`${name}\``;
const [id, symbol, price, qty, fee] = [c("id"), c("symbol"), c("price"), c("qty"), c("fee")];
/** A float as a key of DISTINCT (S5): every NaN one value, and -0 the value 0. */
const key = (x: string): string => `if(isNaN(${x}), nan, ${x} + 0)`;

interface Probe { readonly group: string; readonly id: string; readonly sql: string; readonly rows: readonly (readonly string[])[]; readonly params?: Record<string, string> }
const probes: readonly Probe[] = [
  // ---- hidden: the output does not read the column whose name it takes ----
  { group: "hidden", id: "two reductions that swap names; nothing else reads either column", sql: `SELECT ${symbol} AS \`side\`, ifNull(sum(${qty}), 0) AS \`price\`, maxOrNull(${price}) AS \`qty\` FROM ${T} GROUP BY ${symbol} ORDER BY ${symbol} ASC`, rows: [["QQQ", "5", "40"], ["SPY", "6", "20"]] },
  { group: "hidden", id: "the same, and HAVING reads the hidden column", sql: `SELECT ${symbol} AS \`side\`, ifNull(sum(${qty}), 0) AS \`price\`, maxOrNull(${price}) AS \`qty\` FROM ${T} GROUP BY ${symbol} HAVING (maxOrNull(${price}) < 30) ORDER BY ${symbol} ASC`, rows: [["SPY", "6", "20"]] },
  { group: "hidden", id: "the two reductions the other way round", sql: `SELECT ${symbol} AS \`side\`, maxOrNull(${price}) AS \`qty\`, ifNull(sum(${qty}), 0) AS \`price\` FROM ${T} GROUP BY ${symbol} ORDER BY ${symbol} ASC`, rows: [["QQQ", "40", "5"], ["SPY", "20", "6"]] },
  { group: "hidden", id: "no grouping: the column is read by a computed output after it", sql: `SELECT (${qty} * 2) AS \`price\`, (${price} + 1) AS \`total\` FROM ${T} ORDER BY ${id} ASC`, rows: [["10", "11"], ["2", "21"], ["4", "31"], ["6", "41"]] },
  { group: "hidden", id: "no grouping: the column is read by a computed output before it", sql: `SELECT (${price} + 1) AS \`total\`, (${qty} * 2) AS \`price\` FROM ${T} ORDER BY ${id} ASC`, rows: [["11", "10"], ["21", "2"], ["31", "4"], ["41", "6"]] },
  { group: "hidden", id: "two computed outputs that swap names", sql: `SELECT (${qty} + 0) AS \`price\`, (${price} + 0) AS \`qty\` FROM ${T} ORDER BY ${id} ASC`, rows: [["5", "10"], ["1", "20"], ["2", "30"], ["3", "40"]] },
  { group: "hidden", id: "the column is read in WHERE alone", sql: `SELECT (${qty} * 2) AS \`price\` FROM ${T} WHERE (${price} > 15) ORDER BY ${id} ASC`, rows: [["2"], ["4"], ["6"]] },
  { group: "hidden", id: "the column is read in ORDER BY alone", sql: `SELECT (${qty} * 2) AS \`price\` FROM ${T} ORDER BY ${price} DESC`, rows: [["6"], ["4"], ["2"], ["10"]] },
  { group: "hidden", id: "the column is read as an input column under another name, after it", sql: `SELECT (${qty} * 2) AS \`price\`, ${price} AS \`was\` FROM ${T} ORDER BY ${id} ASC`, rows: [["10", "10"], ["2", "20"], ["4", "30"], ["6", "40"]] },
  { group: "hidden", id: "the column is read as an input column under another name, before it", sql: `SELECT ${price} AS \`was\`, (${qty} * 2) AS \`price\` FROM ${T} ORDER BY ${id} ASC`, rows: [["10", "10"], ["20", "2"], ["30", "4"], ["40", "6"]] },
  { group: "hidden", id: "a computed group key named after a column a reduction reads", sql: `SELECT (${price} > 15) AS \`qty\`, ifNull(sum(${qty}), 0) AS \`n\` FROM ${T} GROUP BY (${price} > 15) ORDER BY (${price} > 15) ASC`, rows: [["0", "5"], ["1", "6"]] },
  { group: "hidden", id: "a reduction named after the group key's column", sql: `SELECT ${symbol} AS \`s\`, ifNull(sum(${qty}), 0) AS \`symbol\` FROM ${T} GROUP BY ${symbol} ORDER BY ${symbol} ASC`, rows: [["QQQ", "5"], ["SPY", "6"]] },
  { group: "hidden", id: "two float input columns under each other's names, each then written as its S5 key under DISTINCT", sql: `SELECT DISTINCT ${key(price)} AS \`fee\`, ${key(fee)} AS \`price\` FROM ${T} ORDER BY ${key(price)} ASC`, rows: [["10", "0.5"], ["20", "0.25"], ["30", "0.5"], ["40", "0.5"]] },
  { group: "hidden", id: "nothing reads the column at all", sql: `SELECT ${symbol} AS \`symbol\`, (${qty} * 2) AS \`price\` FROM ${T} WHERE ((${qty} * 2) > 2) ORDER BY (${qty} * 2) ASC`, rows: [["QQQ", "4"], ["QQQ", "6"], ["SPY", "10"]] },
  // ---- itself: the output reads the column whose name it takes ----
  { group: "itself", id: "another output reads the column after it", sql: `SELECT (${price} * 2) AS \`price\`, (${price} + ${qty}) AS \`total\` FROM ${T} ORDER BY ${id} ASC`, rows: [["20", "15"], ["40", "21"], ["60", "32"], ["80", "43"]] },
  { group: "itself", id: "another output reads the column before it", sql: `SELECT (${price} + ${qty}) AS \`total\`, (${price} * 2) AS \`price\` FROM ${T} ORDER BY ${id} ASC`, rows: [["15", "20"], ["21", "40"], ["32", "60"], ["43", "80"]] },
  { group: "itself", id: "reductions as people write them, with HAVING and ORDER BY on one", sql: `SELECT ${symbol} AS \`symbol\`, maxOrNull(${price}) AS \`price\`, ifNull(sum(${qty}), 0) AS \`qty\` FROM ${T} GROUP BY ${symbol} HAVING (maxOrNull(${price}) > 15) ORDER BY maxOrNull(${price}) DESC`, rows: [["QQQ", "40", "5"], ["SPY", "20", "6"]] },
  { group: "itself", id: "two reductions, each reading both columns", sql: `SELECT ${symbol} AS \`symbol\`, maxOrNull(${price} * ${qty}) AS \`price\`, ifNull(sum(${qty} + ${price}), 0) AS \`qty\` FROM ${T} GROUP BY ${symbol} ORDER BY ${symbol} ASC`, rows: [["QQQ", "120", "75"], ["SPY", "50", "36"]] },
  { group: "itself", id: "it reads the column only in the condition of a reduction", sql: `SELECT ${symbol} AS \`symbol\`, ifNull(sum(if((${price} > 15), ${qty}, NULL)), 0) AS \`price\`, maxOrNull(${price}) AS \`top\` FROM ${T} GROUP BY ${symbol} ORDER BY ${symbol} ASC`, rows: [["QQQ", "5", "40"], ["SPY", "1", "20"]] },
  { group: "itself", id: "a swap in which each output reads both columns", sql: `SELECT (${qty} + (${price} * 0)) AS \`price\`, (${price} + (${qty} * 0)) AS \`qty\` FROM ${T} ORDER BY ${id} ASC`, rows: [["5", "10"], ["1", "20"], ["2", "30"], ["3", "40"]] },
  // ---- two stages: the names given by one more stage ----
  { group: "two stages", id: "two reductions that swap names, over internal names", sql: "SELECT _chdf_1.`_chdf_a0` AS `side`, ifNull(sum(_chdf_1.`_chdf_a1`), 0) AS `price`, maxOrNull(_chdf_1.`_chdf_a2`) AS `qty` FROM (SELECT " + `${symbol} AS \`_chdf_a0\`, ${qty} AS \`_chdf_a1\`, ${price} AS \`_chdf_a2\` FROM ${T}` + ") AS _chdf_1 GROUP BY _chdf_1.`_chdf_a0` ORDER BY _chdf_1.`_chdf_a0` ASC", rows: [["QQQ", "5", "40"], ["SPY", "6", "20"]] },
  { group: "two stages", id: "no grouping: a reader after it, over internal names", sql: "SELECT (_chdf_1.`_chdf_a2` * 2) AS `price`, (_chdf_1.`_chdf_a1` + 1) AS `total` FROM (SELECT " + `${id} AS \`_chdf_a0\`, ${price} AS \`_chdf_a1\`, ${qty} AS \`_chdf_a2\` FROM ${T}` + ") AS _chdf_1 ORDER BY _chdf_1.`_chdf_a0` ASC", rows: [["10", "11"], ["2", "21"], ["4", "31"], ["6", "41"]] },
  // ---- main: as the printer staged before decision 0039, each verb in a stage whose outputs have the user's names ----
  { group: "main", id: "select, groupBy and agg with the swapped reductions, then a filter on the key", sql: "SELECT _chdf_2.`side` AS `side`, _chdf_2.`price` AS `price`, _chdf_2.`qty` AS `qty` FROM (SELECT _chdf_1.`side` AS `side`, ifNull(sum(_chdf_1.`qty`), 0) AS `price`, maxOrNull(_chdf_1.`price`) AS `qty` FROM (SELECT _chdf_0.`symbol` AS `side`, _chdf_0.`qty` AS `qty`, _chdf_0.`price` AS `price` FROM `e15`.`trades` AS _chdf_0) AS _chdf_1 GROUP BY _chdf_1.`side`) AS _chdf_2 WHERE (_chdf_2.`side` = {_chdf_p0:String})", params: { _chdf_p0: "QQQ" }, rows: [["QQQ", "5", "40"]] },
  { group: "main", id: "select, then assign({ price: qty * 2, total: price + qty })", sql: "SELECT _chdf_1.`id` AS `id`, (_chdf_1.`qty` * {_chdf_p0:UInt32}) AS `price`, _chdf_1.`qty` AS `qty`, (_chdf_1.`price` + _chdf_1.`qty`) AS `total` FROM (SELECT _chdf_0.`id` AS `id`, _chdf_0.`price` AS `price`, _chdf_0.`qty` AS `qty` FROM `e15`.`trades` AS _chdf_0) AS _chdf_1", params: { _chdf_p0: "2" }, rows: [["1", "10", "5", "15"], ["2", "2", "1", "21"], ["3", "4", "2", "32"], ["4", "6", "3", "43"]] },
];

const db = new Engine();
db.exec("DROP DATABASE IF EXISTS `e15`");
db.exec("CREATE DATABASE `e15`");
db.exec("CREATE TABLE `e15`.`trades` (`id` UInt8, `symbol` String, `side` String, `price` Float64, `qty` UInt32, `fee` Float64) ENGINE = MergeTree ORDER BY `id`");
db.load("`e15`.`trades`", [
  { id: 1, symbol: "SPY", side: "BUY", price: 10, qty: 5, fee: 0.5 },
  { id: 2, symbol: "SPY", side: "SELL", price: 20, qty: 1, fee: 0.25 },
  { id: 3, symbol: "QQQ", side: "BUY", price: 30, qty: 2, fee: 0.5 },
  { id: 4, symbol: "QQQ", side: "BUY", price: 40, qty: 3, fee: 0.5 },
]);

/** Whether `enable_analyzer = 0` is the old analyzer here, which cannot explain a query tree, or is accepted and ignored. */
const oldAnalyzer = ((): boolean => {
  try {
    db.query("EXPLAIN QUERY TREE SELECT 1 SETTINGS enable_analyzer = 0");
    return false;
  } catch {
    return true;
  }
})();

const SETTINGS = [0, 1].flatMap((analyzer) => [0, 1].map((prefer) => ({ enable_analyzer: analyzer, prefer_column_name_to_alias: prefer })));
const results = probes.map((probe) => ({
  group: probe.group,
  id: probe.id,
  sql: probe.sql,
  expected: probe.rows,
  under: SETTINGS.map((settings) => {
    const tail = Object.entries(settings).map(([name, value]) => `${name} = ${value}`).join(", ");
    try {
      // The main group's second statement has no ORDER BY, as the printer wrote none: its rows are compared in the order of id, its first column.
      const got = db.query(`${probe.sql} SETTINGS ${tail}`, probe.params ?? {}).map((row) => Object.values(row).map(String));
      const rows = probe.id.startsWith("select, then assign") ? [...got].sort((a, b) => Number(a[0]) - Number(b[0])) : got;
      const right = JSON.stringify(rows) === JSON.stringify(probe.rows);
      return { ...settings, verdict: right ? "right" : "wrong", ...(right ? {} : { rows }) };
    } catch (error) {
      const text = String((error as Error).message);
      return { ...settings, verdict: "error", error: (/Code: \d+\. DB::Exception: [^(]*\([A-Z_]+\)/.exec(text)?.[0] ?? text).slice(0, 400) };
    }
  }),
}));

const out = { experiment: "E15", version: db.version(), engine: db.target.url ? "server" : "embedded", oldAnalyzer, results };
db.exec("DROP DATABASE IF EXISTS `e15`");
const name = out.engine === "embedded" ? "embedded" : out.version;
mkdirSync(new URL("results/", import.meta.url), { recursive: true });
writeFileSync(new URL(`results/${name}.json`, import.meta.url), `${JSON.stringify(out, null, 2)}\n`);

// One line a statement: its verdict under (analyzer, prefer) = (0,0) (0,1) (1,0) (1,1).
console.log(`ClickHouse ${out.version} (${out.engine}); enable_analyzer = 0 is ${oldAnalyzer ? "the old analyzer" : "accepted and ignored"}`);
let group = "";
for (const r of results) {
  if (r.group !== group) console.log(`\n${(group = r.group)}`);
  console.log(`  ${r.under.map((u) => u.verdict.padEnd(5)).join(" ")}  ${r.id}`);
  for (const text of new Set(r.under.flatMap((u) => ("error" in u ? [u.error] : "rows" in u ? [`rows ${JSON.stringify(u.rows)}`] : [])))) console.log(`        ${text}`);
}
