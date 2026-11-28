// E16: a filter the server folds to a constant, on a table with a column named like one.
//
//   node --no-warnings experiments/E16/run.ts                                              the embedded engine
//   CHDF_ENGINE_URL=http://127.0.0.1:28123 node --no-warnings experiments/E16/run.ts       a server
//
// The server is the image the nightly workflow runs, started as experiments/lib/ch.mjs says:
//   docker run -d --name exp-ch268 -e CLICKHOUSE_SKIP_USER_SETUP=1 -p 28123:8123 clickhouse/clickhouse-server:26.8
//
// One table for each column name tried, of three rows, the named column 1 in every row. Every predicate is
// false for every row, so the right answer is no row, and a filter that reads the named column instead
// returns all three. Each statement is asked with the analyzer off and on. The database `e16` is created,
// and dropped first if it is there: a test server only.
//
//   one stage        SELECT <column>, x FROM <table> AS _chdf_0 WHERE <predicate>
//   internal names   the same filter over a stage that only moves the table's columns to internal names, the column
//                    named 0 once a UInt8, which can be a filter, and once a String, which cannot
//   having           a filter after a grouping by the column named 0, in one stage and over internal names,
//                    and after a count() of every row
//   no key           on a table with ordinary names: a filter after a grouping with no key, as HAVING and as a
//                    stage of its own. HAVING false there should leave no row

import { mkdirSync, writeFileSync } from "node:fs";
import { Engine } from "../../dogfood/engine.ts";

const NAMES = ["0", "1", "false", "true", "NULL", "nan", "''", "_CAST(0, 'UInt8')", "CAST(false, 'Bool')", "equals(1, 2)", "zero"] as const;
/** A predicate over `x`, the column that is not the named one, with the parameters it is sent with. */
const PREDICATES: readonly { readonly id: string; readonly sql: string; readonly params: Record<string, string> }[] = [
  { id: "false", sql: "false", params: {} },
  { id: "CAST(false AS Bool)", sql: "CAST(false AS Bool)", params: {} },
  { id: "a parameter that is false", sql: "{p:Bool}", params: { p: "false" } },
  { id: "a comparison of two parameters, 1 = 2", sql: "({a:Int8} = {b:Int8})", params: { a: "1", b: "2" } },
  { id: "(x > 0) AND false", sql: "(X > {v:Int8}) AND false", params: { v: "0" } },
  { id: "x IS NULL, of a column that cannot be", sql: "(X IS NULL)", params: {} },
  { id: "the flag form beside an or, ({f} = 1 AND x > 0), the flag at 0", sql: "({f:UInt8} = 1 AND (X > {v:Int8}))", params: { f: "0", v: "0" } },
  { id: "a list bound empty beside a nullable: notEmpty(l) AND x IN l", sql: "(notEmpty({l:Array(Int8)}) AND (X IN {l:Array(Int8)}))", params: { l: "[]" } },
  { id: "a list bound empty: x IN l", sql: "(X IN {l:Array(Int8)})", params: { l: "[]" } },
  { id: "NULL", sql: "NULL", params: {} },
];

const db = new Engine();
db.exec("DROP DATABASE IF EXISTS `e16`");
db.exec("CREATE DATABASE `e16`");
const tick = (name: string): string => `\`${name.replace(/[\\`]/g, "\\$&")}\``;
NAMES.forEach((name, i) => {
  db.exec(`CREATE TABLE \`e16\`.\`t${i}\` (${tick(name)} UInt8, \`x\` Int8) ENGINE = MergeTree ORDER BY \`x\``);
  db.exec(`INSERT INTO \`e16\`.\`t${i}\` VALUES (1, 10), (1, 20), (1, 30)`);
});

const oldAnalyzer = ((): boolean => {
  try {
    db.query("EXPLAIN QUERY TREE SELECT 1 SETTINGS enable_analyzer = 0");
    return false;
  } catch {
    return true;
  }
})();

/** How many rows a statement returns, or the server's error code. */
const rows = (sql: string, params: Record<string, string>): number | string => {
  try {
    return db.query(sql, params).length;
  } catch (error) {
    return /Code: \d+\. DB::Exception: [^(]*\([A-Z_]+\)/.exec(String((error as Error).message))?.[0].slice(0, 200) ?? String(error).slice(0, 200);
  }
};

const oneStage = [0, 1].map((analyzer) => ({
  enable_analyzer: analyzer,
  predicates: PREDICATES.map((p) => ({
    id: p.id,
    rows: Object.fromEntries(NAMES.map((name, i) => [name, rows(`SELECT _chdf_0.${tick(name)} AS \`v\`, _chdf_0.\`x\` AS \`x\` FROM \`e16\`.\`t${i}\` AS _chdf_0 WHERE ${p.sql.replaceAll("X", "_chdf_0.`x`")} SETTINGS enable_analyzer = ${analyzer}`, p.params)])),
  })),
}));

// The table with the column named 0, read by a stage that only moves its columns: once with that column a UInt8, which
// can be a filter, and once a String, which cannot.
db.exec("CREATE TABLE `e16`.`s0` (`0` String, `x` Int8) ENGINE = MergeTree ORDER BY `x`");
db.exec("INSERT INTO `e16`.`s0` VALUES ('a', 10), ('b', 20), ('c', 30)");
const inner = (table: string): string => `(SELECT _chdf_0.\`0\` AS \`_chdf_a0\`, _chdf_0.\`x\` AS \`_chdf_a1\` FROM \`e16\`.\`${table}\` AS _chdf_0) AS _chdf_1`;
const INNER = inner("t0");
const internalNames = (["t0", "s0"] as const).flatMap((table) => [0, 1].flatMap((analyzer) => [0, 1].map((prefer) => ({
  column: table === "t0" ? "UInt8" : "String",
  enable_analyzer: analyzer,
  prefer_column_name_to_alias: prefer,
  predicates: PREDICATES.map((p) => ({ id: p.id, rows: rows(`SELECT _chdf_1.\`_chdf_a0\` AS \`v\`, _chdf_1.\`_chdf_a1\` AS \`x\` FROM ${inner(table)} WHERE ${p.sql.replaceAll("X", "_chdf_1.`_chdf_a1`")} SETTINGS enable_analyzer = ${analyzer}, prefer_column_name_to_alias = ${prefer}`, p.params) })),
}))));

const having = [0, 1].map((analyzer) => ({
  enable_analyzer: analyzer,
  "grouped by the column named 0, one stage": rows(`SELECT _chdf_0.\`0\` AS \`k\`, count() AS \`n\` FROM \`e16\`.\`t0\` AS _chdf_0 GROUP BY _chdf_0.\`0\` HAVING CAST(false AS Bool) SETTINGS enable_analyzer = ${analyzer}`, {}),
  "grouped by it, over internal names": rows(`SELECT _chdf_1.\`_chdf_a0\` AS \`k\`, count() AS \`n\` FROM ${INNER} GROUP BY _chdf_1.\`_chdf_a0\` HAVING CAST(false AS Bool) SETTINGS enable_analyzer = ${analyzer}`, {}),
  "count() of every row, one stage": rows(`SELECT count() AS \`n\` FROM \`e16\`.\`t0\` AS _chdf_0 HAVING CAST(false AS Bool) SETTINGS enable_analyzer = ${analyzer}`, {}),
  "count() of every row, over internal names": rows(`SELECT count() AS \`n\` FROM ${INNER} HAVING CAST(false AS Bool) SETTINGS enable_analyzer = ${analyzer}`, {}),
}));

// A filter after a grouping with no key, on a table whose columns have ordinary names. `want` is the rows that are right.
db.exec("CREATE TABLE `e16`.`plain` (`a` UInt8, `x` Int8) ENGINE = MergeTree ORDER BY `x`");
db.exec("INSERT INTO `e16`.`plain` VALUES (1, 10), (1, 20), (1, 30)");
const GROUPED = "(SELECT count() AS `_chdf_a0` FROM `e16`.`plain` AS _chdf_0) AS _chdf_1";
const NO_KEY: readonly { readonly id: string; readonly sql: string; readonly params: Record<string, string>; readonly want: number }[] = [
  { id: "one stage: HAVING false", sql: "SELECT count() AS `n` FROM `e16`.`plain` AS _chdf_0 HAVING false", params: {}, want: 0 },
  { id: "one stage: HAVING (count() IS NULL)", sql: "SELECT count() AS `n` FROM `e16`.`plain` AS _chdf_0 HAVING (count() IS NULL)", params: {}, want: 0 },
  { id: "one stage: HAVING (count() > 5)", sql: "SELECT count() AS `n` FROM `e16`.`plain` AS _chdf_0 HAVING (count() > {v:UInt64})", params: { v: "5" }, want: 0 },
  { id: "one stage: HAVING (count() > 2)", sql: "SELECT count() AS `n` FROM `e16`.`plain` AS _chdf_0 HAVING (count() > {v:UInt64})", params: { v: "2" }, want: 1 },
  { id: "one stage: HAVING ({f} = 0 OR (count() > 5)), the flag at 0", sql: "SELECT count() AS `n` FROM `e16`.`plain` AS _chdf_0 HAVING ({f:UInt8} = 0 OR (count() > {v:UInt64}))", params: { f: "0", v: "5" }, want: 1 },
  { id: "one stage: HAVING ({f} = 0 OR (count() > 5)), the flag at 1", sql: "SELECT count() AS `n` FROM `e16`.`plain` AS _chdf_0 HAVING ({f:UInt8} = 0 OR (count() > {v:UInt64}))", params: { f: "1", v: "5" }, want: 0 },
  { id: "one stage, a key: GROUP BY a HAVING false", sql: "SELECT _chdf_0.`a` AS `a`, count() AS `n` FROM `e16`.`plain` AS _chdf_0 GROUP BY _chdf_0.`a` HAVING false", params: {}, want: 0 },
  { id: "a stage of its own: WHERE false", sql: `SELECT _chdf_1.\`_chdf_a0\` AS \`n\` FROM ${GROUPED} WHERE false`, params: {}, want: 0 },
  { id: "a stage of its own: WHERE a parameter that is false", sql: `SELECT _chdf_1.\`_chdf_a0\` AS \`n\` FROM ${GROUPED} WHERE {p:Bool}`, params: { p: "false" }, want: 0 },
  { id: "a stage of its own: WHERE a parameter that is true", sql: `SELECT _chdf_1.\`_chdf_a0\` AS \`n\` FROM ${GROUPED} WHERE {p:Bool}`, params: { p: "true" }, want: 1 },
  { id: "a stage of its own: WHERE (n IS NULL)", sql: `SELECT _chdf_1.\`_chdf_a0\` AS \`n\` FROM ${GROUPED} WHERE (_chdf_1.\`_chdf_a0\` IS NULL)`, params: {}, want: 0 },
  { id: "a stage of its own: WHERE (n > 5)", sql: `SELECT _chdf_1.\`_chdf_a0\` AS \`n\` FROM ${GROUPED} WHERE (_chdf_1.\`_chdf_a0\` > {v:UInt64})`, params: { v: "5" }, want: 0 },
  { id: "a stage of its own: WHERE (n > 2)", sql: `SELECT _chdf_1.\`_chdf_a0\` AS \`n\` FROM ${GROUPED} WHERE (_chdf_1.\`_chdf_a0\` > {v:UInt64})`, params: { v: "2" }, want: 1 },
  { id: "a stage of its own: WHERE false, then ORDER BY and LIMIT", sql: `SELECT _chdf_1.\`_chdf_a0\` AS \`n\` FROM ${GROUPED} WHERE false ORDER BY _chdf_1.\`_chdf_a0\` ASC LIMIT 5`, params: {}, want: 0 },
];
const noKey = [0, 1].flatMap((analyzer) => [0, 1].map((prefer) => ({
  enable_analyzer: analyzer,
  prefer_column_name_to_alias: prefer,
  statements: NO_KEY.map((q) => ({ id: q.id, want: q.want, rows: rows(`${q.sql} SETTINGS enable_analyzer = ${analyzer}, prefer_column_name_to_alias = ${prefer}`, q.params) })),
})));

// What the old analyzer makes of one of them, in its own words.
const explain = (kind: string): string[] => {
  try {
    return db.query(`EXPLAIN ${kind} SELECT _chdf_0.\`0\` AS \`v\` FROM \`e16\`.\`t0\` AS _chdf_0 WHERE (_chdf_0.\`x\` IS NULL) SETTINGS enable_analyzer = 0`).map((row) => String(Object.values(row)[0]));
  } catch (error) {
    return [String(error).slice(0, 200)];
  }
};
const said = {
  syntax: explain("SYNTAX"),
  plan: explain("PLAN actions = 1"),
  /** The filter over the stage that reads the table: where the old analyzer puts it. */
  down: ((): string[] => {
    try {
      return db.query(`EXPLAIN SYNTAX SELECT _chdf_1.\`_chdf_a1\` AS \`x\` FROM ${inner("t0")} WHERE (0 = 1) SETTINGS enable_analyzer = 0`).map((row) => String(Object.values(row)[0]));
    } catch (error) {
      return [String(error).slice(0, 200)];
    }
  })(),
  noKey: ((): string[] => {
    try {
      return db.query("EXPLAIN SYNTAX SELECT count() AS `n` FROM `e16`.`plain` AS _chdf_0 HAVING false SETTINGS enable_analyzer = 0").map((row) => String(Object.values(row)[0]));
    } catch (error) {
      return [String(error).slice(0, 200)];
    }
  })(),
};

const out = { experiment: "E16", version: db.version(), engine: db.target.url ? "server" : "embedded", oldAnalyzer, names: NAMES, oneStage, internalNames, having, noKey, said };
db.exec("DROP DATABASE IF EXISTS `e16`");
mkdirSync(new URL("results/", import.meta.url), { recursive: true });
writeFileSync(new URL(`results/${out.engine === "embedded" ? "embedded" : out.version}.json`, import.meta.url), `${JSON.stringify(out, null, 2)}\n`);

console.log(`ClickHouse ${out.version} (${out.engine}); enable_analyzer = 0 is ${oldAnalyzer ? "the old analyzer" : "accepted and ignored"}`);
for (const run of oneStage) {
  console.log(`\none stage, enable_analyzer = ${run.enable_analyzer}: rows returned, where none is right ("." is none)`);
  console.log(`  ${"".padEnd(64)}${NAMES.map((name) => name.slice(0, 8).padEnd(9)).join("")}`);
  for (const p of run.predicates) console.log(`  ${p.id.padEnd(64)}${NAMES.map((name) => String(p.rows[name] === 0 ? "." : typeof p.rows[name] === "number" ? p.rows[name] : "error").padEnd(9)).join("")}`);
}
console.log("\nover internal names, the column named 0 a UInt8 and a String: rows returned for each predicate, or the error's code");
for (const run of internalNames) console.log(`  ${run.column.padEnd(6)} analyzer ${run.enable_analyzer}, prefer_column_name_to_alias ${run.prefer_column_name_to_alias}: ${run.predicates.map((p) => (typeof p.rows === "number" ? p.rows : /Code: (\d+)/.exec(p.rows)?.[1] ?? "error")).join(" ")}`);
console.log(`\nEXPLAIN SYNTAX of the filter over the stage that reads the table, analyzer off:\n  ${said.down.join("\n  ")}`);
console.log("\nhaving:");
for (const run of having) console.log(`  ${JSON.stringify(run)}`);
console.log("\nno key, ordinary names: rows returned, and the rows that are right");
for (const run of noKey) {
  const wrong = run.statements.filter((q) => q.rows !== q.want);
  console.log(`  analyzer ${run.enable_analyzer}, prefer_column_name_to_alias ${run.prefer_column_name_to_alias}: ${wrong.length ? wrong.map((q) => `WRONG ${q.id}: ${q.rows} for ${q.want}`).join("; ") : `all ${run.statements.length} right`}`);
}
console.log(`\nEXPLAIN SYNTAX, analyzer off:\n  ${said.syntax.join("\n  ")}\n  ---\n  ${said.noKey.join("\n  ")}`);
