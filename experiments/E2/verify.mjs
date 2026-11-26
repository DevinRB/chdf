// Before anything is timed: every codec must decode every dataset to the same
// values, and those values must be the ones the engine says it wrote.
// Writes results/verify.json and exits non-zero on any disagreement.

import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { CODECS, canon, hashColumn } from "./codecs.mjs";

const dir = new URL("./data/", import.meta.url).pathname;
const meta = JSON.parse(readFileSync(`${dir}meta.json`, "utf8"));
const types = meta.columns.map((c) => c.type);
const names = meta.columns.map((c) => c.name);
const out = { datasets: {} };
let failed = false;

for (const n of Object.keys(meta.datasets)) {
  const hashes = {};
  const rows = {};
  let engine;
  for (const name of Object.keys(CODECS)) {
    if (name === "json-text") continue; // the same parse as "json"; only the storage of exact values differs
    if (name.endsWith("+batch")) continue; // checked below, string by string
    const bytes = readFileSync(`${dir}${CODECS[name].format}-${n}.bin`);
    const table = canon(name, bytes, types);
    rows[name] = table.rows;
    hashes[name] = [];
    const sums = {};
    for (let i = 0; i < types.length; i++) {
      const column = table.column(i);
      hashes[name].push(hashColumn(column));
      if (name !== "rowbinary") continue;
      // Sums the engine computed over the same table, recomputed from the decoded values.
      const total = () => column.reduce((sum, v) => (v === "\0" ? sum : sum + BigInt(v)), 0n);
      if (names[i] === "i32") sums.sumI32 = String(total());
      if (names[i] === "i64") sums.sumI64 = String(total());
      if (names[i] === "dec") sums.sumDec = String(total());
      if (names[i] === "ns") sums.nullNs = String(column.filter((v) => v === "\0").length);
      if (names[i] === "arr") sums.sumArr = String(column.reduce((sum, v) => sum + (v === "[]" ? 0 : v.slice(1, -1).split(",").reduce((a, b) => a + +b, 0)), 0));
    }
    if (name === "rowbinary") {
      const says = meta.datasets[n].engineSays;
      // The engine prints the decimal sum with its point; compare scaled integers.
      const [whole, fraction = ""] = says.sumDec.split(".");
      const expected = { ...says, sumDec: String(BigInt(whole + fraction.padEnd(4, "0"))) };
      delete expected.rows;
      engine = { expected, decoded: sums, agree: JSON.stringify(expected) === JSON.stringify(sums) && String(table.rows) === says.rows };
      if (!engine.agree) failed = true;
    }
  }
  const reference = hashes.rowbinary;
  const agree = Object.fromEntries(Object.entries(hashes).map(([name, list]) => [name, list.every((h, i) => h === reference[i]) && rows[name] === rows.rowbinary]));
  if (Object.values(agree).some((ok) => !ok)) failed = true;
  out.datasets[n] = { rows, columnHashes: Object.fromEntries(names.map((name, i) => [name, Object.fromEntries(Object.entries(hashes).map(([codec, list]) => [codec, list[i]]))])), agree, engine };
  console.log(n, "rows", JSON.stringify(rows), "agree", JSON.stringify(agree), "engine", engine.agree);
  for (const [i, name] of names.entries()) {
    const set = new Set(Object.values(hashes).map((list) => list[i]));
    if (set.size > 1) console.log(`  ${name}: ${JSON.stringify(out.datasets[n].columnHashes[name])}`);
  }
}

// The "+batch" variants: every string they produce must equal the one the plain variant produces.
for (const n of Object.keys(meta.datasets)) {
  const same = {};
  for (const [batched, plain] of [["rowbinary+batch", "rowbinary"], ["arrow-flechette+batch", "arrow-flechette"]]) {
    const bytes = readFileSync(`${dir}${CODECS[plain].format}-${n}.bin`);
    const a = CODECS[batched].values(CODECS[batched].open(bytes, types), types);
    const b = CODECS[plain].values(CODECS[plain].open(bytes, types), types);
    let wrong = a.length === b.length ? 0 : 1;
    let compared = 0;
    for (let c = 0; c < a.length && !wrong; c++) {
      if (typeof b[c][0] !== "string" && b[c][0] !== null) continue;
      if (a[c].length !== b[c].length) wrong++;
      for (let i = 0; i < b[c].length; i++, compared++) if (a[c][i] !== b[c][i]) wrong++;
    }
    same[batched] = { stringsCompared: compared, different: wrong };
    if (wrong || !compared) failed = true;
  }
  out.datasets[n].batchedStrings = same;
  console.log(n, "batched strings", JSON.stringify(same));
}

// What the projection is for: the same format, unprojected, under the engine's defaults.
{
  const n = Object.keys(meta.datasets)[0];
  const plain = readFileSync(`${dir}json_plain-${n}.bin`, "utf8").trimEnd().split("\n").slice(2).map((line) => JSON.parse(line));
  const exact = canon("rowbinary", readFileSync(`${dir}rowbinary-${n}.bin`), types);
  const lost = {};
  for (const name of ["id", "i64", "dec", "f64"]) {
    const c = names.indexOf(name);
    const truth = exact.column(c);
    let wrong = 0;
    for (let i = 0; i < plain.length; i++) {
      const v = plain[i][c];
      const text = name === "dec" ? (v === null ? "\0" : String(Math.round(v * 10000))) : v === null ? "\0" : Object.is(v, -0) ? "-0" : String(v);
      if (text !== truth[i]) wrong++;
    }
    lost[name] = wrong;
  }
  out.unprojectedJson = { rows: plain.length, valuesNotRecovered: lost, settings: meta.settings };
  console.log("unprojected JSON, values not recovered of", plain.length, JSON.stringify(lost));
}

mkdirSync(new URL("./results/", import.meta.url).pathname, { recursive: true });
writeFileSync(new URL("./results/verify.json", import.meta.url).pathname, JSON.stringify(out, null, 2) + "\n");
if (failed) {
  console.error("DISAGREEMENT: do not trust any timing");
  process.exit(1);
}
