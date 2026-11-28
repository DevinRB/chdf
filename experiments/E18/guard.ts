// E18, second part: a test against a list beside an argument that can be NULL, where the list may be empty.
//
//   node --no-warnings experiments/E18/guard.ts                                              the embedded engine
//   CHDF_ENGINE_URL=http://127.0.0.1:28123 node --no-warnings experiments/E18/guard.ts       a server
//
// S27: the empty list holds nothing, NULL included, and against any other list a NULL argument is unknown.
// `x IN l` alone is NULL for a NULL argument whatever the list, so the test needs a guard. Seven spellings of it,
// each in six positions, with the list empty and with the list [2], on a Memory and a MergeTree table of three
// rows (n is NULL, 2, 3) and on empty twins of them, under both values of `enable_analyzer`, and all of it once
// more with every expression compiled at first sight (`min_count_to_compile_expression = 0`). What comes back is
// compared with rows worked out from the rule. The database `e18g` is created, and dropped first if it is there.

import { mkdirSync, writeFileSync } from "node:fs";
import { Engine } from "../../dogfood/engine.ts";

const N = "_chdf_0.`n`";
const L = "{l:Array(Int8)}";
const SPELLINGS: readonly { readonly id: string; readonly sql: string }[] = [
  { id: "(notEmpty(l) AND (n IN l))", sql: `(notEmpty(${L}) AND (${N} IN ${L}))` },
  { id: "((n IN l) AND notEmpty(l))", sql: `((${N} IN ${L}) AND notEmpty(${L}))` },
  { id: "if(notEmpty(l), (n IN l), 0)", sql: `if(notEmpty(${L}), (${N} IN ${L}), 0)` },
  { id: "((n IN l) AND ((n IS NOT NULL) OR notEmpty(l)))", sql: `((${N} IN ${L}) AND ((${N} IS NOT NULL) OR notEmpty(${L})))` },
  { id: "((n IN l) AND materialize(notEmpty(l)))", sql: `((${N} IN ${L}) AND materialize(notEmpty(${L})))` },
  { id: "(materialize(notEmpty(l)) AND (n IN l))", sql: `(materialize(notEmpty(${L})) AND (${N} IN ${L}))` },
  { id: "ifNull((n IN l), if(empty(l), 0, NULL))", sql: `ifNull((${N} IN ${L}), if(empty(${L}), 0, NULL))` },
];
/** What the test is for n = NULL, 2 and 3, by the rule. */
const VALUE: Readonly<Record<string, readonly (string | null)[]>> = { "[]": ["0", "0", "0"], "[2]": [null, "1", "0"] };
const ROWS = [null, 2, 3] as const;
const rank = (v: string | null): number => (v === null ? -1 : Number(v));

interface Position { readonly id: string; readonly sql: (s: string, table: string) => string; readonly full: (v: readonly (string | null)[]) => unknown; readonly none: (v: readonly (string | null)[]) => unknown }
const POSITIONS: readonly Position[] = [
  { id: "an output", sql: (s, t) => `SELECT ${s} AS \`v\` FROM ${t} AS _chdf_0 ORDER BY _chdf_0.\`c\` ASC, ${N} ASC NULLS FIRST`, full: (v) => v.map((x) => ({ v: x })), none: () => [] },
  { id: "the whole WHERE, under count()", sql: (s, t) => `SELECT count() AS \`k\` FROM ${t} AS _chdf_0 WHERE ${s}`, full: (v) => [{ k: String(v.filter((x) => x === "1").length) }], none: () => [{ k: "0" }] },
  {
    id: "a group key beside a measure that reads the argument",
    sql: (s, t) => `SELECT ${s} AS \`b\`, avgOrNull(${N}) AS \`m\`, count() AS \`k\` FROM ${t} AS _chdf_0 GROUP BY ${s} ORDER BY ${s} ASC NULLS FIRST`,
    full: (v) => [...new Set(v)].sort((a, b) => rank(a) - rank(b)).map((b) => {
      const mine = ROWS.filter((_, i) => v[i] === b);
      const held = mine.filter((x): x is 2 | 3 => x !== null);
      return { b, m: held.length ? String(held.reduce((p: number, q) => p + q, 0) / held.length) : null, k: String(mine.length) };
    }),
    none: () => [],
  },
  { id: "a sort key", sql: (s, t) => `SELECT ${N} AS \`n\` FROM ${t} AS _chdf_0 ORDER BY ${s} ASC NULLS FIRST, ${N} ASC NULLS FIRST`, full: (v) => [0, 1, 2].sort((i, j) => rank(v[i]!) - rank(v[j]!) || i - j).map((i) => ({ n: ROWS[i] === null ? null : String(ROWS[i]) })), none: () => [] },
  // The rows with c = 1 are n = NULL and n = 2. A row passes where the test is false.
  { id: "its NOT as a conjunct of WHERE, beside itself as an output", sql: (s, t) => `SELECT ${s} AS \`v\` FROM ${t} AS _chdf_0 WHERE ((NOT ${s}) AND (_chdf_0.\`c\` = 1)) ORDER BY ${N} ASC NULLS FIRST`, full: (v) => [0, 1].filter((i) => v[i] === "0").map(() => ({ v: "0" })), none: () => [] },
  // Over the largest n, which is 3, and over no rows, where it is NULL.
  { id: "the measure of a grouping with no key, over a reduction", sql: (s, t) => `SELECT ${s.replaceAll(N, `maxOrNull(${N})`)} AS \`z\` FROM ${t} AS _chdf_0`, full: (v) => [{ z: v[2] }], none: (v) => [{ z: v[0] }] },
];

const TABLES = [
  { id: "Memory, three rows", name: "mem", engine: "Memory", rows: true },
  { id: "Memory, empty", name: "mem_empty", engine: "Memory", rows: false },
  { id: "MergeTree, three rows", name: "mt", engine: "MergeTree ORDER BY `c`", rows: true },
  { id: "MergeTree, empty", name: "mt_empty", engine: "MergeTree ORDER BY `c`", rows: false },
] as const;

const db = new Engine();
db.exec("DROP DATABASE IF EXISTS `e18g`");
db.exec("CREATE DATABASE `e18g`");
for (const table of TABLES) {
  db.exec(`CREATE TABLE \`e18g\`.\`${table.name}\` (\`n\` Nullable(Int8), \`c\` Int8) ENGINE = ${table.engine}`);
  if (table.rows) db.exec(`INSERT INTO \`e18g\`.\`${table.name}\` VALUES (NULL, 1), (2, 1), (3, 2)`);
}
const ask = (sql: string, list: string, want: unknown): string => {
  try {
    const got = JSON.stringify(db.query(sql, { l: list }));
    return got === JSON.stringify(want) ? "right" : `rows ${got.slice(0, 200)}`;
  } catch (error) {
    return /Code: \d+\. DB::Exception: .{0,170}/.exec(String((error as Error).message))?.[0] ?? String(error).slice(0, 220);
  }
};
/** The server's own settings, and every expression compiled the first time it is met: what a server that has met a statement before does (compiled.ts). */
const COMPILED = ["", ", min_count_to_compile_expression = 0"] as const;
const runs = COMPILED.flatMap((compiled) => [0, 1].flatMap((analyzer) => Object.keys(VALUE).map((list) => ({
  enable_analyzer: analyzer,
  compiled: compiled !== "",
  list,
  positions: POSITIONS.map((position) => ({
    id: position.id,
    // For each spelling, each table's verdict: "right", or what came back instead.
    spellings: Object.fromEntries(SPELLINGS.map((s) => [s.id, Object.fromEntries(TABLES.map((table) => [table.id, ask(`${position.sql(s.sql, `\`e18g\`.\`${table.name}\``)} SETTINGS enable_analyzer = ${analyzer}${compiled}`, list, table.rows ? position.full(VALUE[list]!) : position.none(VALUE[list]!))]))])),
  })),
}))));

const out = { experiment: "E18, the guard", version: db.version(), engine: db.target.url ? "server" : "embedded", runs };
db.exec("DROP DATABASE IF EXISTS `e18g`");
mkdirSync(new URL("results/", import.meta.url), { recursive: true });
writeFileSync(new URL(`results/guard-${out.engine === "embedded" ? "embedded" : out.version}.json`, import.meta.url), `${JSON.stringify(out, null, 2)}\n`);

console.log(`ClickHouse ${out.version} (${out.engine})`);
for (const run of runs) {
  const wrong = run.positions.flatMap((position) => Object.entries(position.spellings).flatMap(([id, tables]) => Object.entries(tables).filter(([, verdict]) => verdict !== "right").map(([table, verdict]) => `    ${id.padEnd(50)} ${position.id}, ${table}: ${verdict.slice(0, 70)}`)));
  console.log(`\nenable_analyzer ${run.enable_analyzer}${run.compiled ? ", compiled at first sight" : ""}, the list ${run.list}: ${wrong.length ? "" : `all ${run.positions.length * SPELLINGS.length * TABLES.length} right`}`);
  for (const line of wrong) console.log(line);
}
