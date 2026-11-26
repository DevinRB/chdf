// Prints the README's tables from results/results.json.
//   node experiments/E9/report.mjs > experiments/E9/results/tables.md

import { readFileSync } from "node:fs";
import { table, n } from "../lib/ch.mjs";

const r = JSON.parse(readFileSync(new URL("./results/results.json", import.meta.url), "utf8"));
const ids = Object.keys(r.servers);

console.log("## Servers\n");
console.log(table(["", "Version", "One run of the subplan: rows read", "`enable_materialized_cte`", "`enable_scalar_subquery_optimization`", "`enable_analyzer`"], ids.map((id) => {
  const s = r.servers[id];
  const setting = (name) => (s.settings?.[name] ? `default ${s.settings[name].default}, ${s.settings[name].tier}${s.settings[name].obsolete ? ", obsolete" : ""}` : "—");
  return [id, s.version ?? "not run", n(s.one_run?.read_rows), setting("enable_materialized_cte"), setting("enable_scalar_subquery_optimization"), setting("enable_analyzer")];
}), ["l", "l", "r", "l", "l", "l"]));

const cell = (x) => (!x ? "—" : !x.ok ? `error ${x.code}` : `${x.times}×`);
for (const id of ids) {
  const list = r.runs.filter((x) => x.server === id);
  if (!list.length) continue;
  const columns = [...new Set(list.map((x) => `${x.form} / ${x.settings}`))];
  const uses = [...new Set(list.map((x) => x.use))];
  console.log(`\n## How many times the subplan ran: ${id} (${r.servers[id].version})\n`);
  console.log(table(["Form / settings", ...uses.map((u) => `${u} (${list.find((x) => x.use === u).uses})`)], columns.map((column) => [column, ...uses.map((u) => cell(list.find((x) => x.use === u && `${x.form} / ${x.settings}` === column)))]), ["l", ...uses.map(() => "r")]));
  const wrong = list.filter((x) => x.ok && x.result !== list.find((y) => y.use === x.use && y.ok).result);
  console.log(`\nRuns whose result differs from the first run of the same use: ${wrong.length} of ${list.filter((x) => x.ok).length}`);
}

console.log("\n## Rows read, defaults and the materialized form\n");
const pick = (id, use, form, settings) => r.runs.find((x) => x.server === id && x.use === use && x.form === form && x.settings === settings);
const rowsOf = (x) => (!x ? "—" : !x.ok ? `error ${x.code}` : n(x.read_rows));
const uses = [...new Set(r.runs.map((x) => x.use))];
for (const id of ids) {
  console.log(`\n${id}\n`);
  console.log(table(["Use", "Inlined", "CTE", "CTE, MATERIALIZED, setting off", "CTE, MATERIALIZED, `enable_materialized_cte = 1`"], uses.map((u) => [u, rowsOf(pick(id, u, "inlined", "defaults")), rowsOf(pick(id, u, "CTE", "defaults")), rowsOf(pick(id, u, "CTE, MATERIALIZED", "defaults")), rowsOf(pick(id, u, "CTE, MATERIALIZED", "enable_materialized_cte=1"))]), ["l", "r", "r", "r", "r"]));
}

console.log("\n## Extra stages that are not extra uses\n");
console.log(table(["Server", "Shape", "Rows read", "Times the subplan ran"], r.nested.map((x) => [x.server, x.shape, rowsOf(x), cell(x)]), ["l", "l", "r", "r"]));
console.log("\nThe compiler's own SQL for filter, aggregate, filter the aggregate, aggregate again:\n");
console.log(table(["Server", "SELECTs in the SQL", "Rows read", "Times the subplan ran"], r.compiled.map((x) => [x.server, x.selects, rowsOf(x), cell(x)]), ["l", "r", "r", "r"]));
if (r.compiled[0]) console.log(`\n\`\`\`sql\n${r.compiled[0].sql}\n\`\`\``);

console.log("\n## Who may turn the setting on\n");
const users = [...new Set(r.identities.map((x) => x.user))];
const hows = [...new Set(r.identities.map((x) => x.how))];
for (const id of [...new Set(r.identities.map((x) => x.server))]) {
  console.log(`\n${id}\n`);
  console.log(table(["Self-join over a MATERIALIZED CTE", ...users.map((u) => `\`${u.replace("exp_e9_", "")}\``)], hows.map((how) => [how, ...users.map((u) => cell(r.identities.find((x) => x.server === id && x.user === u && x.how === how)))]), ["l", ...users.map(() => "r")]));
}
const errors = new Map();
for (const x of [...r.identities, ...r.runs]) if (x.ok === false) errors.set(`${x.server} ${x.code}`, x.error);
console.log("");
for (const [k, v] of errors) console.log(`- ${k}: ${v}`);
