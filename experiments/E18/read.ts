// E18, fourth part: what each spelling of the guard leaves of the index, and how many rows the server reads.
//
//   node --no-warnings experiments/E18/read.ts                                              the embedded engine
//   CHDF_ENGINE_URL=http://127.0.0.1:28123 node --no-warnings experiments/E18/read.ts       a server
//
// Two MergeTree tables of 100 000 rows, eight to a granule, one row in a thousand NULL in `n`: `key`, sorted by `n`
// (which takes `allow_nullable_key`), and `skip`, sorted by `c` with a minmax index on `n`. Each spelling is the
// whole WHERE under `count()`, with the list [4242, 7] and with the list empty, as it stands and under NOT, under
// both values of `enable_analyzer`. Recorded: the granules `EXPLAIN indexes = 1` says each index leaves, the rows
// `EXPLAIN ESTIMATE` says the server expects to read, the rows the query log says it read (a server has one, the
// embedded engine does not), and the count. The database `e18r` is created, and dropped first if it is there.

import { mkdirSync, writeFileSync } from "node:fs";
import { Engine } from "../../dogfood/engine.ts";

const N = "_chdf_0.`n`";
const L = "{l:Array(Int32)}";
const SPELLINGS: readonly { readonly id: string; readonly sql: string }[] = [
  { id: "(n IN l), no guard", sql: `(${N} IN ${L})` },
  { id: "(notEmpty(l) AND (n IN l))", sql: `(notEmpty(${L}) AND (${N} IN ${L}))` },
  { id: "((n IN l) AND ((n IS NOT NULL) OR notEmpty(l)))", sql: `((${N} IN ${L}) AND ((${N} IS NOT NULL) OR notEmpty(${L})))` },
  { id: "((n IN l) AND materialize(notEmpty(l)))", sql: `((${N} IN ${L}) AND materialize(notEmpty(${L})))` },
  { id: "(materialize(notEmpty(l)) AND (n IN l))", sql: `(materialize(notEmpty(${L})) AND (${N} IN ${L}))` },
  { id: "ifNull((n IN l), if(empty(l), 0, NULL))", sql: `ifNull((${N} IN ${L}), if(empty(${L}), 0, NULL))` },
];
const TABLES = [
  { id: "the argument is the table's key", name: "key" },
  { id: "the argument has a minmax index", name: "skip" },
] as const;
const LISTS = [{ id: "[4242, 7]", sent: "[4242,7]" }, { id: "[]", sent: "[]" }] as const;
const ROWS = 100_000;

const db = new Engine();
db.exec("DROP DATABASE IF EXISTS `e18r`");
db.exec("CREATE DATABASE `e18r`");
db.exec("CREATE TABLE `e18r`.`key` (`n` Nullable(Int32), `c` Int32) ENGINE = MergeTree ORDER BY `n` SETTINGS allow_nullable_key = 1, index_granularity = 8");
db.exec("CREATE TABLE `e18r`.`skip` (`n` Nullable(Int32), `c` Int32, INDEX `i` `n` TYPE minmax GRANULARITY 1) ENGINE = MergeTree ORDER BY `c` SETTINGS index_granularity = 8");
for (const { name } of TABLES) db.exec(`INSERT INTO \`e18r\`.\`${name}\` SELECT if(number % 1000 = 0, NULL, number), number FROM numbers(${ROWS})`);

/** What the query log is asked by: a comment no other query carries. */
let asked = 0;
const stamp = `e18r-${process.pid}-${Date.now()}`;
let logged: boolean | undefined;
const readRows = (sql: string, list: string): string => {
  const comment = `${stamp}-${asked++}`;
  db.query(`${sql}, log_comment = '${comment}'`, { l: list });
  if (logged === false) return "no query log";
  try {
    db.exec("SYSTEM FLUSH LOGS");
    const row = db.query(`SELECT read_rows FROM system.query_log WHERE log_comment = '${comment}' AND type = 'QueryFinish' ORDER BY event_time_microseconds DESC LIMIT 1`)[0];
    logged = true;
    return row ? String(row["read_rows"]) : "not logged";
  } catch {
    logged = false;
    return "no query log";
  }
};
/** What EXPLAIN says each index leaves: under `Indexes:`, a name one step in and its `Granules:` below it. */
const left = (plan: string): string => {
  const found: string[] = [];
  let within = -1;
  let index = "";
  for (const line of plan.split("\n")) {
    const indent = line.search(/\S/);
    const text = line.trim();
    if (text === "Indexes:") within = indent;
    else if (within >= 0 && indent === within + 2 && /^\w+$/.test(text)) index = text;
    const granules = /^Granules: (\d+\/\d+)$/.exec(text);
    if (within >= 0 && granules) found.push(`${index} ${granules[1]}`);
  }
  return found.length ? found.join(", ") : /ReadFromMergeTree/.test(plan) ? "no index is named" : "nothing is read";
};
const measure = (sql: string, list: string): { granules: string; to_read: string; rows_read: string; count: string } => {
  try {
    const plan = db.query(`EXPLAIN indexes = 1 ${sql}`, { l: list }).map((line) => String(Object.values(line)[0])).join("\n");
    const granules = left(plan);
    // What the server expects to read, which every engine can be asked: no row of the answer is a table it reads nothing of.
    const to_read = String(db.query(`EXPLAIN ESTIMATE ${sql}`, { l: list }).reduce((sum, line) => sum + Number(line["rows"]), 0));
    const count = String(Object.values(db.query(sql, { l: list })[0]!)[0]);
    return { granules, to_read, rows_read: readRows(sql, list), count };
  } catch (error) {
    const said = /Code: \d+\. DB::Exception: .{0,120}/.exec(String((error as Error).message))?.[0] ?? String(error).slice(0, 160);
    return { granules: said, to_read: said, rows_read: said, count: said };
  }
};

const runs = TABLES.flatMap((table) => LISTS.flatMap((list) => [false, true].flatMap((negated) => [0, 1].map((analyzer) => ({
  table: table.id,
  list: list.id,
  negated,
  enable_analyzer: analyzer,
  spellings: SPELLINGS.map((s) => ({ id: s.id, ...measure(`SELECT count() FROM \`e18r\`.\`${table.name}\` AS _chdf_0 WHERE ${negated ? `(NOT ${s.sql})` : s.sql} SETTINGS enable_analyzer = ${analyzer}`, list.sent) })),
})))));

const out = { experiment: "E18, what the guard leaves of the index", version: db.version(), engine: db.target.url ? "server" : "embedded", rows: ROWS, runs };
db.exec("DROP DATABASE IF EXISTS `e18r`");
mkdirSync(new URL("results/", import.meta.url), { recursive: true });
writeFileSync(new URL(`results/read-${out.engine === "embedded" ? "embedded" : out.version}.json`, import.meta.url), `${JSON.stringify(out, null, 2)}\n`);

console.log(`ClickHouse ${out.version} (${out.engine}), ${ROWS} rows, 12 500 granules`);
for (const run of runs) {
  console.log(`\n${run.table}, the list ${run.list}${run.negated ? ", under NOT" : ""}, enable_analyzer ${run.enable_analyzer}`);
  for (const s of run.spellings) console.log(`    ${s.id.padEnd(50)} count ${s.count.padEnd(7)} to read ${s.to_read.padEnd(7)} read ${s.rows_read.padEnd(13)} ${s.granules}`);
}
