// E18, third part: when error 44 begins. The server folds `x IS NULL` by the type where `x` cannot hold NULL, and with the
// analyzer off the statement fails once the server has compiled the expression (`compile_expressions`, on by default), which
// it does after meeting it `min_count_to_compile_expression` times (3 by default). So what a statement does depends on what
// the server has run before, and this script is for a server that has run nothing:
//
//   docker run -d --name e18-fresh -e CLICKHOUSE_SKIP_USER_SETUP=1 -p 28129:8123 clickhouse/clickhouse-server:26.8
//   CHDF_ENGINE_URL=http://127.0.0.1:28129 node --no-warnings experiments/E18/compiled.ts     results/compiled-26.8.49.6.json
//   node --no-warnings experiments/E18/compiled.ts                                            the embedded engine
//
// One statement, the position of run.ts where `(x IS NULL)` fails: its NOT as a conjunct of WHERE beside itself as an
// output. It is asked several times in a row of a table for each type, on Memory tables of three rows, and what comes
// back each time is compared with the two rows that are right. The database `e18c` is created, and dropped first if it
// is there.

import { mkdirSync, writeFileSync } from "node:fs";
import { Engine } from "../../dogfood/engine.ts";

const db = new Engine();
db.exec("DROP DATABASE IF EXISTS `e18c`");
db.exec("CREATE DATABASE `e18c`");

/** A table for each type of `b`: three rows, `c` is 1, 1, 2. No table is asked under two rows of the plan below, so each row meets a server that has not seen its expression. */
const TYPES: readonly { readonly name: string; readonly type: string; readonly values: readonly string[] }[] = [
  { name: "i8", type: "Int8", values: ["1", "2", "3"] },
  { name: "i8_off", type: "Int16", values: ["1", "2", "3"] },
  { name: "u16", type: "UInt16", values: ["1", "2", "3"] },
  { name: "f32", type: "Float32", values: ["1", "2", "3"] },
  { name: "dt", type: "DateTime64(3)", values: ["'2026-01-01 00:00:00'", "'2026-01-01 00:00:01'", "'2026-01-01 00:00:02'"] },
  { name: "i32", type: "Int32", values: ["1", "2", "3"] },
  { name: "i64", type: "Int64", values: ["1", "2", "3"] },
  { name: "str", type: "String", values: ["'a'", "'b'", "'c'"] },
  { name: "arr", type: "Array(Int8)", values: ["[1]", "[2]", "[3]"] },
  { name: "map", type: "Map(String, Int8)", values: ["{'a': 1}", "{'b': 2}", "{'c': 3}"] },
  { name: "tup", type: "Tuple(Int8, Int8)", values: ["(1, 1)", "(2, 2)", "(3, 3)"] },
  { name: "u32", type: "UInt32", values: ["1", "2", "3"] },
  { name: "u64", type: "UInt64", values: ["1", "2", "3"] },
];
for (const { name, type, values } of TYPES) {
  db.exec(`CREATE TABLE \`e18c\`.\`${name}\` (\`b\` ${type}, \`c\` Int8) ENGINE = Memory`);
  db.exec(`INSERT INTO \`e18c\`.\`${name}\` VALUES (${values[0]}, 1), (${values[1]}, 1), (${values[2]}, 2)`);
}

const B = "_chdf_0.`b`";
const AS_IT_STANDS = `(${B} IS NULL)`;
const OVER_TO_NULLABLE = `(toNullable(${B}) IS NULL)`;
const RIGHT = JSON.stringify([{ z: "1" }, { z: "1" }]);
const ask = (table: string, test: string, settings: string): string => {
  try {
    const got = JSON.stringify(db.query(`SELECT (NOT ${test}) AS \`z\` FROM \`e18c\`.\`${table}\` AS _chdf_0 WHERE ((NOT ${test}) AND (_chdf_0.\`c\` = {p:Int8})) SETTINGS ${settings}`, { p: "1" }));
    return got === RIGHT ? "right" : `rows ${got.slice(0, 120)}`;
  } catch (error) {
    return /Code: \d+\. DB::Exception: .{0,130}/.exec(String((error as Error).message))?.[0] ?? String(error).slice(0, 160);
  }
};
const times = (n: number, table: string, test: string, settings: string): string[] => Array.from({ length: n }, () => ask(table, test, settings));

const OFF = "enable_analyzer = 0";
const rows: { readonly what: string; readonly type: string; readonly test: string; readonly settings: string; readonly verdicts: string[] }[] = [];
const row = (what: string, table: string, test: string, settings: string, n: number): void => {
  rows.push({ what, type: TYPES.find((t) => t.name === table)!.type, test, settings, verdicts: times(n, table, test, settings) });
};

// The server's own settings, as they stand.
const settings = db.query("SELECT name, value, changed FROM system.settings WHERE name IN ('compile_expressions', 'min_count_to_compile_expression', 'enable_analyzer') ORDER BY name");

row("as it stands, the server's defaults, eight times in a row", "i8", AS_IT_STANDS, OFF, 8);
row("the same table again, compile_expressions = 0, three times", "i8", AS_IT_STANDS, `${OFF}, compile_expressions = 0`, 3);
row("the same table again, the server's defaults, once", "i8", AS_IT_STANDS, OFF, 1);
row("as it stands, compile_expressions = 0 from the first, eight times", "i8_off", AS_IT_STANDS, `${OFF}, compile_expressions = 0`, 8);
row("as it stands, min_count_to_compile_expression = 0, three times", "u16", AS_IT_STANDS, `${OFF}, min_count_to_compile_expression = 0`, 3);
row("as it stands, the server's defaults, six times", "f32", AS_IT_STANDS, OFF, 6);
row("as it stands, the server's defaults, six times", "dt", AS_IT_STANDS, OFF, 6);
row("as it stands, the analyzer on, min_count_to_compile_expression = 0, six times", "i32", AS_IT_STANDS, "enable_analyzer = 1, min_count_to_compile_expression = 0", 6);
row("as it stands, the analyzer on, the server's defaults, six times", "i64", AS_IT_STANDS, "enable_analyzer = 1", 6);
// What the server does not compile, and what cannot be made Nullable.
row("as it stands, min_count_to_compile_expression = 0, six times", "str", AS_IT_STANDS, `${OFF}, min_count_to_compile_expression = 0`, 6);
row("as it stands, min_count_to_compile_expression = 0, six times", "arr", AS_IT_STANDS, `${OFF}, min_count_to_compile_expression = 0`, 6);
row("as it stands, min_count_to_compile_expression = 0, six times", "map", AS_IT_STANDS, `${OFF}, min_count_to_compile_expression = 0`, 6);
row("as it stands, min_count_to_compile_expression = 0, six times", "tup", AS_IT_STANDS, `${OFF}, min_count_to_compile_expression = 0`, 6);
row("over toNullable, which the server refuses for this type, once", "arr", OVER_TO_NULLABLE, OFF, 1);
row("over toNullable, which the server refuses for this type, once", "map", OVER_TO_NULLABLE, OFF, 1);
row("over toNullable, which the server refuses for this type, once", "tup", OVER_TO_NULLABLE, OFF, 1);
// The spelling decision 0040 writes.
row("over toNullable, the server's defaults, eight times in a row", "u32", OVER_TO_NULLABLE, OFF, 8);
row("over toNullable, min_count_to_compile_expression = 0, six times", "u64", OVER_TO_NULLABLE, `${OFF}, min_count_to_compile_expression = 0`, 6);
row("over toNullable, min_count_to_compile_expression = 0, on the table that failed, six times", "i8", OVER_TO_NULLABLE, `${OFF}, min_count_to_compile_expression = 0`, 6);
row("over toNullable, min_count_to_compile_expression = 0, six times", "str", OVER_TO_NULLABLE, `${OFF}, min_count_to_compile_expression = 0`, 6);
row("over toNullable, min_count_to_compile_expression = 0, six times", "dt", OVER_TO_NULLABLE, `${OFF}, min_count_to_compile_expression = 0`, 6);

const out = { experiment: "E18, when error 44 begins", version: db.version(), engine: db.target.url ? "server" : "embedded", settings, rows };
db.exec("DROP DATABASE IF EXISTS `e18c`");
mkdirSync(new URL("results/", import.meta.url), { recursive: true });
writeFileSync(new URL(`results/compiled-${out.engine === "embedded" ? "embedded" : out.version}.json`, import.meta.url), `${JSON.stringify(out, null, 2)}\n`);

console.log(`ClickHouse ${out.version} (${out.engine}) ${JSON.stringify(settings)}`);
const short = (v: string): string => (v === "right" ? "right" : (/Code: \d+/.exec(v)?.[0] ?? v.slice(0, 24)));
for (const r of rows) console.log(`${r.type.padEnd(18)} ${r.what.padEnd(84)} ${r.verdicts.map(short).join(" ")}`);
