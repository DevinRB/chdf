// Prints the README's tables from results/results.json.
//   node experiments/E8/report.mjs > experiments/E8/results/tables.md

import { readFileSync } from "node:fs";
import { table, n } from "../lib/ch.mjs";

const r = JSON.parse(readFileSync(new URL("./results/results.json", import.meta.url), "utf8"));
const ids = Object.keys(r.servers);
const settingsText = (s) => Object.entries(s).map(([k, v]) => `${k}=${v}`).join(", ") || "defaults";
const cell = (p) => (!p ? "—" : p.code !== undefined || p.ok === false ? `error ${p.code}` : `${n(p.read_rows)} rows, ${p.marks ?? "?"} marks`);

console.log("## Servers\n");
console.log(table(["", "Version", "Parts", "Rows", "Marks"], ids.map((id) => [id, r.servers[id].version ?? "not run", r.servers[id].parts?.parts ?? "—", n(r.servers[id].parts?.rows), n(r.servers[id].parts?.marks)]), ["l", "l", "r", "r", "r"]));

for (const id of ids) {
  const profiles = [...new Set(r.index.filter((x) => x.server === id).map((x) => settingsText(x.settings)))];
  for (const profile of profiles) {
    console.log(`\n## Index use: ${id} (${r.servers[id].version}), ${profile}\n`);
    const list = r.index.filter((x) => x.server === id && settingsText(x.settings) === profile);
    console.log(table(["Form", "Parameter", "Flagged form", "Specialised form", "Same marks", "Same result", "PrimaryKey condition, flagged"], list.map((x) => [`\`${r.forms[x.form]}\`${x.note ? ` (${x.note})` : ""}`, x.set === 1 ? "set" : x.set === 0 ? "omitted" : x.set, cell(x.flagged), cell(x.specialised), x.same_marks ? "yes" : "**no**", x.same_result ? "yes" : "**no**", x.flagged.key ? `\`${x.flagged.key}\`` : "no key condition"]), ["l", "l", "r", "r", "l", "l", "l"]));
  }
}

console.log("\n## Summary: forms that select the specialised form's marks, by server and analyzer\n");
const forms = [...new Set(r.index.map((x) => x.form))];
const columns = [...new Set(r.index.map((x) => `${x.server}, ${settingsText(x.settings)}`))];
console.log(table(["Form", ...columns], forms.map((form) => {
  return [`\`${r.forms[form]}\``, ...columns.map((column) => {
    const list = r.index.filter((x) => x.form === form && `${x.server}, ${settingsText(x.settings)}` === column);
    if (!list.length) return "—";
    if (list.some((x) => x.flagged.code !== undefined)) return `error ${list.find((x) => x.flagged.code !== undefined).flagged.code}`;
    return list.every((x) => x.same_marks && x.same_result) ? "folds" : list.every((x) => x.same_result) ? `**no**: ${list.filter((x) => !x.same_marks).map((x) => `${x.set === 1 ? "set" : x.set === 0 ? "omitted" : x.set} ${x.flagged.marks} vs ${x.specialised.marks} marks`).join("; ")}` : "**wrong result**";
  })];
})));

console.log("\n## The form of spec §10 on each seal target\n");
const targetIds = [...new Set(r.targets.map((t) => t.server))];
const cases = [...new Set(r.targets.map((t) => t.case))];
for (const id of targetIds) {
  console.log(`\n${id} (${r.servers[id].version})\n`);
  console.log(table(["Target", ...cases], [...new Set(r.targets.map((t) => t.target))].map((target) => [target, ...cases.map((c) => cell(r.targets.find((t) => t.server === id && t.target === target && t.case === c)))]), ["l", ...cases.map(() => "r")]));
}

console.log("\n## An unset substitution\n");
const whats = [...new Set(r.rejections.map((x) => `${x.target}|${x.what}`))];
console.log(table(["Target", "Request", ...ids], whats.map((key) => {
  const [target, what] = key.split("|");
  return [target, what, ...ids.map((id) => {
    const x = r.rejections.find((y) => y.server === id && y.target === target && y.what === what);
    return !x ? "—" : x.rejected ? `error ${x.code}` : "accepted";
  })];
})));
console.log("\nMessages:\n");
const messages = new Map();
for (const x of r.rejections) if (x.rejected) messages.set(`${x.server} ${x.target} ${x.code}: ${x.error.replace(/\s*\(version.*$/, "")}`, 1);
for (const m of messages.keys()) console.log(`- ${m}`);
