// E17: nunique of a column that can be NULL, over a stage grouped by it.
//
//   node --no-warnings experiments/E17/run.ts                                              the embedded engine
//   CHDF_ENGINE_URL=http://127.0.0.1:28123 node --no-warnings experiments/E17/run.ts       a server
//
// The server is the image the nightly workflow runs, started as experiments/lib/ch.mjs says:
//   docker run -d --name exp-ch268 -e CLICKHOUSE_SKIP_USER_SETUP=1 -p 28123:8123 clickhouse/clickhouse-server:26.8
//
// Five rows whose key `k` is NULL, NULL, 3, 3, -1, whose text `s` is NULL, NULL, 'a', 'a', 'b' and whose float `f` is
// NULL, NULL, 0.5, 0.5, 2: two values are distinct in each, and NULL is not a value (S3). Each statement counts them, under both values of
// `enable_analyzer` and of `optimize_uniq_to_count`. The database `e17` is created, and dropped first if it
// is there: a test server only.

import { mkdirSync, writeFileSync } from "node:fs";
import { Engine } from "../../dogfood/engine.ts";

const T = "`e17`.`t` AS _chdf_0";
const GROUPED = `(SELECT _chdf_0.\`k\` AS \`_chdf_a0\`, count() AS \`_chdf_a1\` FROM ${T} GROUP BY _chdf_0.\`k\`) AS _chdf_1`;
const K = "_chdf_1.`_chdf_a0`";
const STATEMENTS: readonly { readonly id: string; readonly sql: string; readonly want: string }[] = [
  { id: "uniqExact(k) over a stage grouped by k", sql: `SELECT uniqExact(${K}) AS \`n\` FROM ${GROUPED}`, want: "2" },
  { id: "the same, the grouped stage sorted", sql: `SELECT uniqExact(${K}) AS \`n\` FROM (SELECT _chdf_0.\`k\` AS \`_chdf_a0\`, count() AS \`_chdf_a1\` FROM ${T} GROUP BY _chdf_0.\`k\` ORDER BY count() DESC NULLS LAST, _chdf_0.\`k\` ASC NULLS LAST) AS _chdf_1`, want: "2" },
  { id: "uniqExact(k) over SELECT DISTINCT k", sql: `SELECT uniqExact(${K}) AS \`n\` FROM (SELECT DISTINCT _chdf_0.\`k\` AS \`_chdf_a0\` FROM ${T}) AS _chdf_1`, want: "2" },
  { id: "uniqExact(s), a String, over a stage grouped by s", sql: `SELECT uniqExact(${K}) AS \`n\` FROM (SELECT _chdf_0.\`s\` AS \`_chdf_a0\` FROM ${T} GROUP BY _chdf_0.\`s\`) AS _chdf_1`, want: "2" },
  { id: "uniqExact(k) with a key of its own, over a stage grouped by k", sql: `SELECT uniqExact(${K}) AS \`n\` FROM ${GROUPED} GROUP BY (_chdf_1.\`_chdf_a1\` > 100)`, want: "2" },
  { id: "uniqExact(k) over a stage grouped by k and s", sql: `SELECT uniqExact(${K}) AS \`n\` FROM (SELECT _chdf_0.\`k\` AS \`_chdf_a0\`, _chdf_0.\`s\` AS \`_chdf_a1\` FROM ${T} GROUP BY _chdf_0.\`k\`, _chdf_0.\`s\`) AS _chdf_1`, want: "2" },
  { id: "uniqExact(k) in the stage that reads the table", sql: `SELECT uniqExact(_chdf_0.\`k\`) AS \`n\` FROM ${T}`, want: "2" },
  { id: "count(k) over a stage grouped by k", sql: `SELECT count(${K}) AS \`n\` FROM ${GROUPED}`, want: "2" },
  { id: "uniqExact(x), which cannot be NULL, over a stage grouped by x", sql: `SELECT uniqExact(${K}) AS \`n\` FROM (SELECT _chdf_0.\`x\` AS \`_chdf_a0\` FROM ${T} GROUP BY _chdf_0.\`x\`) AS _chdf_1`, want: "5" },
  { id: "uniqExactIf(k, k IS NOT NULL) over a stage grouped by k", sql: `SELECT uniqExactIf(${K}, ${K} IS NOT NULL) AS \`n\` FROM ${GROUPED}`, want: "2" },
  { id: "uniqExactIf(k, k IS NOT NULL) over SELECT DISTINCT k", sql: `SELECT uniqExactIf(${K}, ${K} IS NOT NULL) AS \`n\` FROM (SELECT DISTINCT _chdf_0.\`k\` AS \`_chdf_a0\` FROM ${T}) AS _chdf_1`, want: "2" },
  { id: "uniqExact(toNullable(k)) over a stage grouped by k", sql: `SELECT uniqExact(toNullable(${K})) AS \`n\` FROM ${GROUPED}`, want: "2" },
  { id: "uniqExact of the S5 key of f, a float, over a stage grouped by that key", sql: `SELECT uniqExact(if(isNaN(${K}), nan, ${K} + 0)) AS \`n\` FROM (SELECT if(isNaN(_chdf_0.\`f\`), nan, _chdf_0.\`f\` + 0) AS \`_chdf_a0\` FROM ${T} GROUP BY if(isNaN(_chdf_0.\`f\`), nan, _chdf_0.\`f\` + 0)) AS _chdf_1`, want: "2" },
  { id: "uniqExact(if(a1 > 0, k, NULL)), a reduction with a where, over a stage grouped by k", sql: `SELECT uniqExact(if((_chdf_1.\`_chdf_a1\` > 0), ${K}, NULL)) AS \`n\` FROM ${GROUPED}`, want: "2" },
];

const db = new Engine();
db.exec("DROP DATABASE IF EXISTS `e17`");
db.exec("CREATE DATABASE `e17`");
db.exec("CREATE TABLE `e17`.`t` (`k` Nullable(Int16), `s` Nullable(String), `f` Nullable(Float64), `x` Int8) ENGINE = MergeTree ORDER BY `x`");
db.exec("INSERT INTO `e17`.`t` VALUES (NULL, NULL, NULL, 1), (NULL, NULL, NULL, 2), (3, 'a', 0.5, 3), (3, 'a', 0.5, 4), (-1, 'b', 2, 5)");

const has = new Set(db.query("SELECT name FROM system.settings WHERE name IN ('optimize_uniq_to_count', 'enable_analyzer')").map((row) => row["name"]));
const oldAnalyzer = ((): boolean => {
  try {
    db.query("EXPLAIN QUERY TREE SELECT 1 SETTINGS enable_analyzer = 0");
    return false;
  } catch {
    return true;
  }
})();
const ask = (sql: string): string => {
  try {
    return db.query(sql).map((row) => Object.values(row).join(",")).join(" ");
  } catch (error) {
    return String(error).slice(0, 200);
  }
};

const runs = [0, 1].flatMap((analyzer) => (has.has("optimize_uniq_to_count") ? [1, 0] : [undefined]).map((rewrite) => {
  const settings = `enable_analyzer = ${analyzer}${rewrite === undefined ? "" : `, optimize_uniq_to_count = ${rewrite}`}`;
  return { enable_analyzer: analyzer, optimize_uniq_to_count: rewrite ?? null, statements: STATEMENTS.map((q) => ({ id: q.id, want: q.want, got: ask(`${q.sql} SETTINGS ${settings}`) })) };
}));

// Over no rows, and under the setting that turns every aggregate into its OrNull form: both spellings are 0, and UInt64.
const empty = [0, 1].map((orNull) => ({
  aggregate_functions_null_for_empty: orNull,
  got: ask(`SELECT uniqExact(_chdf_0.\`k\`) AS \`plain\`, uniqExactIf(_chdf_0.\`k\`, _chdf_0.\`k\` IS NOT NULL) AS \`if\`, toTypeName(uniqExactIf(_chdf_0.\`k\`, _chdf_0.\`k\` IS NOT NULL)) AS \`type\` FROM ${T} WHERE (_chdf_0.\`x\` > 100) SETTINGS aggregate_functions_null_for_empty = ${orNull}`),
}));

const out = { experiment: "E17", version: db.version(), engine: db.target.url ? "server" : "embedded", oldAnalyzer, runs, empty };
db.exec("DROP DATABASE IF EXISTS `e17`");
mkdirSync(new URL("results/", import.meta.url), { recursive: true });
writeFileSync(new URL(`results/${out.engine === "embedded" ? "embedded" : out.version}.json`, import.meta.url), `${JSON.stringify(out, null, 2)}\n`);

console.log(`ClickHouse ${out.version} (${out.engine}); enable_analyzer = 0 is ${oldAnalyzer ? "the old analyzer" : "accepted and ignored"}`);
for (const run of runs) {
  const wrong = run.statements.filter((q) => q.got !== q.want);
  console.log(`\nenable_analyzer ${run.enable_analyzer}, optimize_uniq_to_count ${run.optimize_uniq_to_count}: ${wrong.length ? "" : `all ${run.statements.length} right`}`);
  for (const q of wrong) console.log(`  WRONG ${q.got} for ${q.want}: ${q.id}`);
}
console.log(`\nover no rows: ${JSON.stringify(empty)}`);
