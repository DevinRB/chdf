// Prints the README's tables from results/results.json.
//   node experiments/E5/report.mjs

import { readFileSync } from "node:fs";
import { table, n } from "../lib/ch.mjs";

const r = JSON.parse(readFileSync(new URL("./results/results.json", import.meta.url), "utf8"));
const ids = Object.keys(r.servers);
const settingsText = (s) => Object.entries(s).map(([k, v]) => `${k}=${v}`).join(", ") || "defaults";
const cell = (m) => (!m ? "—" : m.ok ? n(m.read_rows) : `error ${m.code}`);
const pick = (group, shape, bound, settings, id) => r.measurements.find((m) => m.server === id && m.group === group && m.shape === shape && m.bound === bound && settingsText(m.settings) === settings);

console.log("## Servers\n");
console.log(table(["", "Version", "Parts", "Rows", "Marks", "`max_threads`"], ids.map((id) => [id, r.servers[id].version, r.servers[id].parts.parts, n(r.servers[id].parts.rows), n(r.servers[id].parts.marks), r.servers[id].max_threads_default ?? "—"]), ["l", "l", "r", "r", "r", "l"]));

const groupTable = (title, group, lead) => {
  console.log(`\n## ${title}\n`);
  const keys = [];
  for (const m of r.measurements) if (m.group === group) {
    const key = JSON.stringify([m.shape, m.bound, settingsText(m.settings)]);
    if (!keys.includes(key)) keys.push(key);
  }
  console.log(table([...lead, ...ids.map((id) => `${id}: rows read`), "Rows delivered"], keys.map((key) => {
    const [shape, bound, settings] = JSON.parse(key);
    const first = ids.map((id) => pick(group, shape, bound, settings, id)).find((m) => m?.ok);
    return [shape, bound === null ? "none" : n(bound), settings, ...ids.map((id) => cell(pick(group, shape, bound, settings, id))), first ? n(first.seen) : "—"];
  }), ["l", "r", "l", ...ids.map(() => "r"), "r"]));
};

groupTable("Every shape, by bound", "shape", ["Shape", "Bound", "Settings"]);
groupTable("Settings that could move the stopping point", "setting", ["Shape", "Bound", "Settings"]);
groupTable("A criterion inside the bound", "narrowed", ["Criterion", "Bound", "Settings"]);
console.log("\n## The same query ten times\n");
console.log(table(["Bound", ...ids.map((id) => `${id}: least / median / most`), "Most, over the bound"], [100_000, 1_000_000, 10_000_000].map((bound) => {
  let worst = 0;
  const cells = ids.map((id) => {
    const reads = r.measurements.filter((m) => m.server === id && m.group === "spread" && m.bound === bound).map((m) => m.read_rows).sort((a, b) => a - b);
    worst = Math.max(worst, reads.at(-1));
    return `${n(reads[0])} / ${n(reads[Math.floor(reads.length / 2)])} / ${n(reads.at(-1))}`;
  });
  return [n(bound), ...cells, `${n(worst - bound)} (${(worst / bound).toFixed(2)}×)`];
}), ["r", ...ids.map(() => "r"), "r"]));
const bounded = r.measurements.filter((m) => m.ok && m.bound !== null && ["shape", "setting", "spread"].includes(m.group));
const worstOf = (bound) => bounded.filter((m) => m.bound === bound).reduce((a, m) => (m.read_rows > a.read_rows ? m : a));
console.log("\nMost rows read by any unfiltered bounded read, any shape, server and setting:\n");
console.log(table(["Bound", "Most rows read", "Over the bound", "Where"], [1_000, 100_000, 1_000_000, 10_000_000].map((bound) => { const m = worstOf(bound); return [n(bound), n(m.read_rows), n(m.read_rows - bound), `${m.server}, ${m.shape}, ${settingsText(m.settings)}`]; }), ["r", "r", "r", "l"]));
console.log(`\nBounded reads that delivered a row count other than the bound: ${bounded.filter((m) => m.seen !== m.bound).length} of ${bounded.length}`);

groupTable("An order inside the bound", "ordered", ["Order", "Bound", "Settings"]);
groupTable("With and without max_rows_to_read", "max_rows_to_read", ["Form", "Bound", "Settings"]);

console.log("\n## Errors seen\n");
const errors = new Map();
for (const m of [...r.measurements, ...r.privileges]) if (!m.ok) errors.set(`${m.server} ${m.code}`, m.error);
for (const [k, v] of errors) console.log(`- ${k}: ${v}`);

console.log("\n## Which identity may run which form\n");
const servers = [...new Set(r.privileges.map((p) => p.server))];
const forms = [...new Set(r.privileges.map((p) => p.form))];
const users = [...new Set(r.privileges.map((p) => p.user))];
for (const server of servers) {
  console.log(`\n${server} (${r.servers[server].version})\n`);
  console.log(table(["Form", ...users.map((u) => `\`${u.replace("exp_e5_", "")}\``)], forms.map((form) => [form, ...users.map((user) => cell({ ...r.privileges.find((p) => p.server === server && p.user === user && p.form === form) }))]), ["l", ...users.map(() => "r")]));
}
console.log("\nHTTP summary header read_rows for values at 1 000 000:", servers.map((s) => `${s} ${n(r.servers[s].http_summary_read_rows)}`).join(", "));
