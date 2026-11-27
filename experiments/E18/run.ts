// E18: a lowering that drops its argument. A null test of what cannot be NULL, and a test against an empty list,
// written as the constant they are, against the same two written over their argument.
//
//   node --no-warnings experiments/E18/run.ts                                              the embedded engine
//   CHDF_ENGINE_URL=http://127.0.0.1:28123 node --no-warnings experiments/E18/run.ts       a server
//
// The server is the image the nightly workflow runs, started as experiments/lib/ch.mjs says:
//   docker run -d --name exp-ch268 -e CLICKHOUSE_SKIP_USER_SETUP=1 -p 28123:8123 clickhouse/clickhouse-server:26.8
//
// Four tables of the same two columns, `b` and `c`, both Int8: a Memory table and a MergeTree table, each with three
// rows and each with none. A fifth has a column named `0` besides, which no statement names: a column the frame
// does not declare. Every statement is asked under both values of `enable_analyzer`, and on the MergeTree table
// with rows also with `optimize_move_to_prewhere = 0`. What comes back is compared with rows worked out by hand.
// The database `e18` is created, and dropped first if it is there: a test server only.
//
// Every statement is asked with `min_count_to_compile_expression = 0`, so that the server compiles each expression
// the first time it meets it. Under its defaults a server compiles an expression once it has met it three times, and
// error 44 begins there (compiled.ts): asked as the server stands, a statement would be right or wrong by what the
// server had run before. With the setting, what is recorded is what a server that keeps running does.
//
//   spellings of `b.isNull()`, b an Int8      as it stands `(b IS NULL)`, which the server folds by the type;
//                                             the constant `(0 = 1)`; over its argument `(toNullable(b) IS NULL)`
//   spellings of `b.isIn([])`                 a bare `false`; `CAST(false AS Bool)`; the bound empty list
//                                             `(b IN {l:Array(Int8)})` with `l` sent empty
//   positions                                 where each spelling is put: see POSITIONS

import { mkdirSync, writeFileSync } from "node:fs";
import { Engine } from "../../dogfood/engine.ts";

/** A spelling of a test that is false for every row, over an argument. `value` says what it is where it is selected. */
interface Spelling { readonly id: string; readonly of: string; readonly sql: (x: string, type: string) => string; readonly params: Record<string, string>; readonly value: string }
const SPELLINGS: readonly Spelling[] = [
  { id: "(x IS NULL)", of: "isNull()", sql: (x) => `(${x} IS NULL)`, params: {}, value: "0" },
  { id: "(0 = 1)", of: "isNull()", sql: () => "(0 = 1)", params: {}, value: "0" },
  { id: "(toNullable(x) IS NULL)", of: "isNull()", sql: (x) => `(toNullable(${x}) IS NULL)`, params: {}, value: "0" },
  { id: "false", of: "isIn([])", sql: () => "false", params: {}, value: "false" },
  { id: "CAST(false AS Bool)", of: "isIn([])", sql: () => "CAST(false AS Bool)", params: {}, value: "false" },
  { id: "(x IN {l:Array(T)}), l empty", of: "isIn([])", sql: (x, type) => `(${x} IN {l:Array(${type})})`, params: { l: "[]" }, value: "0" },
];

const B = "_chdf_0.`b`";
const C = "_chdf_0.`c`";
const SUM = `ifNull(sum(${B}), 0)`;
/** A position: the statement for a spelling, and the rows that are right on a table of the three rows and on an empty one. */
interface Position { readonly id: string; readonly sql: (s: Spelling, table: string) => string; readonly params: Record<string, string>; readonly full: (s: Spelling) => string; readonly none: (s: Spelling) => string }
const POSITIONS: readonly Position[] = [
  { id: "its NOT as a conjunct of WHERE, beside the same text as an output", sql: (s, t) => `SELECT (NOT ${s.sql(B, "Int8")}) AS \`z\` FROM ${t} AS _chdf_0 WHERE ((NOT ${s.sql(B, "Int8")}) AND (${C} = {p:Int8}))`, params: { p: "2" }, full: (s) => (s.value === "false" ? '[{"z":"true"}]' : '[{"z":"1"}]'), none: () => "[]" },
  { id: "the whole WHERE beside the same text as an output", sql: (s, t) => `SELECT ${s.sql(B, "Int8")} AS \`z\` FROM ${t} AS _chdf_0 WHERE ${s.sql(B, "Int8")}`, params: {}, full: () => "[]", none: () => "[]" },
  { id: "an output beside a WHERE that folds to false another way", sql: (s, t) => `SELECT ${s.sql(B, "Int8")} AS \`z\` FROM ${t} AS _chdf_0 WHERE ((${C} > {p:Int8}) AND ({q:Int8} = {r:Int8}))`, params: { p: "0", q: "1", r: "2" }, full: () => "[]", none: () => "[]" },
  { id: "the measure of a grouping with no key, over a reduction", sql: (s, t) => `SELECT ${s.sql(SUM, "Int64")} AS \`z\` FROM ${t} AS _chdf_0`, params: {}, full: (s) => `[{"z":"${s.value}"}]`, none: (s) => `[{"z":"${s.value}"}]` },
  { id: "HAVING beside the same text as an output, over a reduction, with a key", sql: (s, t) => `SELECT ${C} AS \`c\`, ${s.sql(SUM, "Int64")} AS \`z\` FROM ${t} AS _chdf_0 GROUP BY ${C} HAVING (NOT ${s.sql(SUM, "Int64")}) ORDER BY ${C} ASC`, params: {}, full: (s) => `[{"c":"1","z":"${s.value}"},{"c":"2","z":"${s.value}"}]`, none: () => "[]" },
  { id: "a key of GROUP BY and of ORDER BY", sql: (s, t) => `SELECT ${s.sql(B, "Int8")} AS \`k\`, count() AS \`n\` FROM ${t} AS _chdf_0 GROUP BY ${s.sql(B, "Int8")} ORDER BY ${s.sql(B, "Int8")} ASC`, params: {}, full: (s) => `[{"k":"${s.value}","n":"3"}]`, none: () => "[]" },
];

const TABLES = [
  { id: "Memory, three rows", name: "mem_rows", engine: "Memory", rows: true },
  { id: "Memory, empty", name: "mem_empty", engine: "Memory", rows: false },
  { id: "MergeTree, three rows", name: "mt_rows", engine: "MergeTree ORDER BY `c`", rows: true },
  { id: "MergeTree, empty", name: "mt_empty", engine: "MergeTree ORDER BY `c`", rows: false },
] as const;

const db = new Engine();
db.exec("DROP DATABASE IF EXISTS `e18`");
db.exec("CREATE DATABASE `e18`");
for (const table of TABLES) {
  db.exec(`CREATE TABLE \`e18\`.\`${table.name}\` (\`b\` Int8, \`c\` Int8) ENGINE = ${table.engine}`);
  if (table.rows) db.exec(`INSERT INTO \`e18\`.\`${table.name}\` VALUES (1, 1), (2, 1), (3, 2)`);
}
// A column named 0 that no statement names: 1, 0, 1. A filter that takes it lets two rows through.
db.exec("CREATE TABLE `e18`.`undeclared` (`0` UInt8, `b` Int8, `c` Int8) ENGINE = MergeTree ORDER BY `c`");
db.exec("INSERT INTO `e18`.`undeclared` VALUES (1, 1, 1), (0, 2, 1), (1, 3, 2)");

const oldAnalyzer = ((): boolean => {
  try {
    db.query("EXPLAIN QUERY TREE SELECT 1 SETTINGS enable_analyzer = 0");
    return false;
  } catch {
    return true;
  }
})();
const hasPrewhere = db.query("SELECT count() AS n FROM system.settings WHERE name = 'optimize_move_to_prewhere'")[0]?.["n"] === "1";

/** Compile each expression at first sight: what a server does from the fourth time it meets one (compiled.ts). */
const COMPILED = ", min_count_to_compile_expression = 0";

/** "right", or what came back instead: the rows, or the server's error. */
const ask = (sql: string, params: Record<string, string>, want: string): string => {
  try {
    const got = JSON.stringify(db.query(sql, params));
    return got === want ? "right" : `rows ${got.slice(0, 200)}`;
  } catch (error) {
    return /Code: \d+\. DB::Exception: .{0,170}/.exec(String((error as Error).message))?.[0] ?? String(error).slice(0, 220);
  }
};

const positions = POSITIONS.map((position) => ({
  id: position.id,
  spellings: SPELLINGS.map((s) => ({
    id: s.id,
    of: s.of,
    under: [0, 1].flatMap((analyzer) => [
      ...TABLES.map((table) => ({ enable_analyzer: analyzer, table: table.id, verdict: ask(`${position.sql(s, `\`e18\`.\`${table.name}\``)} SETTINGS enable_analyzer = ${analyzer}${COMPILED}`, { ...position.params, ...s.params }, table.rows ? position.full(s) : position.none(s)) })),
      ...(hasPrewhere ? [{ enable_analyzer: analyzer, table: "MergeTree, three rows, optimize_move_to_prewhere = 0", verdict: ask(`${position.sql(s, "`e18`.`mt_rows`")} SETTINGS enable_analyzer = ${analyzer}, optimize_move_to_prewhere = 0${COMPILED}`, { ...position.params, ...s.params }, position.full(s)) }] : []),
    ]),
  })),
}));

// The table with the column named 0 that nothing names. `count()` names no column, so whether the statement names one is up to the filter.
const U = "`e18`.`undeclared` AS _chdf_0";
const UNDECLARED: readonly { readonly id: string; readonly sql: string; readonly params: Record<string, string>; readonly want: string }[] = [
  ...SPELLINGS.map((s) => ({ id: `count() WHERE ${s.id}`, sql: `SELECT count() AS \`n\` FROM ${U} WHERE ${s.sql(B, "Int8")}`, params: s.params, want: '[{"n":"0"}]' })),
  { id: "count() WHERE a comparison of two parameters, 1 = 2", sql: `SELECT count() AS \`n\` FROM ${U} WHERE ({q:Int8} = {r:Int8})`, params: { q: "1", r: "2" }, want: '[{"n":"0"}]' },
  { id: "count() WHERE the flag form beside an or, the flag at 0", sql: `SELECT count() AS \`n\` FROM ${U} WHERE ({f:UInt8} = 1 AND (${B} > {v:Int8}))`, params: { f: "0", v: "0" }, want: '[{"n":"0"}]' },
  { id: "a parameter as the only output, WHERE CAST(false AS Bool)", sql: `SELECT {p:Int8} AS \`one\` FROM ${U} WHERE CAST(false AS Bool)`, params: { p: "1" }, want: "[]" },
  { id: "b as an output, WHERE CAST(false AS Bool)", sql: `SELECT ${B} AS \`b\` FROM ${U} WHERE CAST(false AS Bool)`, params: {}, want: "[]" },
  { id: "count() and max(b), WHERE CAST(false AS Bool)", sql: `SELECT count() AS \`n\`, maxOrNull(${B}) AS \`m\` FROM ${U} WHERE CAST(false AS Bool)`, params: {}, want: '[{"n":"0","m":null}]' },
];
const undeclared = UNDECLARED.map((q) => ({ id: q.id, under: [0, 1].map((analyzer) => ({ enable_analyzer: analyzer, verdict: ask(`${q.sql} SETTINGS enable_analyzer = ${analyzer}${COMPILED}`, q.params, q.want) })) }));

const out = { experiment: "E18", version: db.version(), engine: db.target.url ? "server" : "embedded", oldAnalyzer, positions, undeclared };
db.exec("DROP DATABASE IF EXISTS `e18`");
mkdirSync(new URL("results/", import.meta.url), { recursive: true });
writeFileSync(new URL(`results/${out.engine === "embedded" ? "embedded" : out.version}.json`, import.meta.url), `${JSON.stringify(out, null, 2)}\n`);

console.log(`ClickHouse ${out.version} (${out.engine}); enable_analyzer = 0 is ${oldAnalyzer ? "the old analyzer" : "accepted and ignored"}`);
const short = (verdict: string): string => (verdict === "right" ? "right" : verdict.startsWith("rows") ? "WRONG" : `error ${/Code: (\d+)/.exec(verdict)?.[1] ?? "?"}`);
for (const analyzer of [0, 1]) {
  console.log(`\nenable_analyzer = ${analyzer}: Memory rows | Memory empty | MergeTree rows | MergeTree empty | MergeTree rows, no PREWHERE`);
  for (const position of positions) {
    console.log(`  ${position.id}`);
    for (const s of position.spellings) console.log(`    ${s.id.padEnd(30)} ${s.under.filter((u) => u.enable_analyzer === analyzer).map((u) => short(u.verdict).padEnd(9)).join(" | ")}`);
  }
  console.log("  the table with a column named 0 that nothing names");
  for (const q of undeclared) console.log(`    ${q.id.padEnd(60)} ${q.under.filter((u) => u.enable_analyzer === analyzer).map((u) => (u.verdict === "right" ? "right" : u.verdict.slice(0, 60))).join("")}`);
}
