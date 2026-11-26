// Turns results/*.json into the tables of the README (results/tables.md) and
// records the machine (results/machine.json) and the datasets (results/datasets.json).

import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";

const here = new URL(".", import.meta.url).pathname;
const read = (name) => JSON.parse(readFileSync(`${here}results/${name}.json`, "utf8"));
const require = createRequire(import.meta.url);

// --- machine and datasets ---------------------------------------------------------
if (existsSync(`${here}data/meta.json`)) {
  writeFileSync(`${here}results/datasets.json`, readFileSync(`${here}data/meta.json`, "utf8").trimEnd() + "\n");
}
const cpuinfo = readFileSync("/proc/cpuinfo", "utf8");
const machine = {
  note: "A shared cloud container: other tenants and other jobs run on the same host, and timings vary run to run.",
  cpu: /model name\s*:\s*(.*)/.exec(cpuinfo)?.[1],
  logicalCores: os.cpus().length,
  cacheSize: /cache size\s*:\s*(.*)/.exec(cpuinfo)?.[1],
  memoryGiB: Math.round((os.totalmem() / 2 ** 30) * 10) / 10,
  kernel: `${os.type()} ${os.release()} ${os.arch()}`,
  node: process.version,
  v8: process.versions.v8,
  clickhouse: `${read("datasets").engine} (embedded, chdb ${require("chdb/package.json").version})`,
  chromium: read("chromium").runtime,
  packages: read("sizes").versions,
  measured: new Date().toISOString().slice(0, 10),
};
writeFileSync(`${here}results/machine.json`, JSON.stringify(machine, null, 2) + "\n");

// --- tables -------------------------------------------------------------------------
const node = read("node");
const chromium = read("chromium");
const sizes = read("sizes");
const datasets = read("datasets");
const kB = (bytes) => (bytes / 1000).toFixed(bytes < 10000 ? 2 : 1);
const MB = (bytes) => (bytes / 1e6).toFixed(1);
const MiB = (bytes) => (bytes === undefined ? "n/a" : (bytes / 2 ** 20).toFixed(0));
const ms = (x) => (x >= 100 ? x.toFixed(0) : x >= 10 ? x.toFixed(1) : x.toFixed(2));
const cellOf = (run, codec, rows) => run.cells.find((c) => c.codec === codec && c.rows === rows);
const spread = (s) => `${ms(s.median)} (${ms(s.min)}–${ms(s.max)})`;

const CODEC = {
  json: { label: "JSON, exact values to `BigInt`", format: "json", decoder: "json columns (this experiment)" },
  "json-text": { label: "JSON, exact values left as text", format: "json", decoder: "json columns (this experiment)" },
  rowbinary: { label: "RowBinary", format: "rowbinary", decoder: "rowbinary (this experiment)" },
  "rowbinary+batch": { label: "RowBinary, batched strings", format: "rowbinary", decoder: "rowbinary (this experiment)", plus: "batched strings (this experiment)" },
  "arrow-flechette": { label: "Arrow, Flechette", format: "arrow", decoder: "flechette, tableFromIPC only" },
  "arrow-flechette+batch": { label: "Arrow, Flechette, batched strings", format: "arrow", decoder: "flechette, tableFromIPC only", plus: "batched strings (this experiment)" },
  "arrow-js": { label: "Arrow, apache-arrow", format: "arrow", decoder: "apache-arrow, tableFromIPC only" },
};

let md = "";
const rowsList = Object.keys(datasets.datasets).map(Number);

md += "### Decode time, ms: median (min–max)\n\n";
md += "| Codec | Rows | Node: columns | Node: values | Chromium: columns | Chromium: values |\n| :-- | --: | --: | --: | --: | --: |\n";
for (const rows of rowsList) {
  for (const [codec, info] of Object.entries(CODEC)) {
    const a = cellOf(node, codec, rows);
    const b = cellOf(chromium, codec, rows);
    const show = (cell, stage) => (!cell ? "not run" : cell.failed ? "**failed**" : spread(cell[stage]));
    md += `| ${info.label} | ${rows.toExponential().replace("1e+", "10^")} | ${show(a, "columns")} | ${show(a, "values")} | ${show(b, "columns")} | ${show(b, "values")} |\n`;
  }
}

md += "\n### Ratios to JSON (medians; above 1 means faster than JSON with exact values to `BigInt`)\n\n";
md += "| Codec | Rows | Node: columns | Node: values | Chromium: columns | Chromium: values |\n| :-- | --: | --: | --: | --: | --: |\n";
for (const rows of rowsList) {
  for (const codec of Object.keys(CODEC).filter((name) => name !== "json")) {
    const ratio = (run, stage) => {
      const base = cellOf(run, "json", rows);
      const cell = cellOf(run, codec, rows);
      if (!base || !cell || base.failed || cell.failed) return "n/a";
      const r = base[stage].median / cell[stage].median;
      return r >= 10 ? `${r.toFixed(0)}×` : `${r.toFixed(1)}×`;
    };
    md += `| ${CODEC[codec].label} | ${rows.toExponential().replace("1e+", "10^")} | ${ratio(node, "columns")} | ${ratio(node, "values")} | ${ratio(chromium, "columns")} | ${ratio(chromium, "values")} |\n`;
  }
}

md += "\n### Peak memory of the first decode, MiB over the process with the payload loaded\n\n";
md += "| Codec | Rows | Payload | Node | Chromium renderer |\n| :-- | --: | --: | --: | --: |\n";
for (const rows of rowsList) {
  for (const [codec, info] of Object.entries(CODEC)) {
    const a = cellOf(node, codec, rows);
    const b = cellOf(chromium, codec, rows);
    const show = (cell) => (!cell ? "not run" : cell.failed ? "**failed**" : MiB(cell.peakRssBytes));
    md += `| ${info.label} | ${rows.toExponential().replace("1e+", "10^")} | ${MiB(datasets.datasets[rows].files[info.format].bytes)} | ${show(a)} | ${show(b)} |\n`;
  }
}

md += "\n### Payload, MB (10^6 bytes)\n\n";
md += "| Format | " + rowsList.map((r) => `${r.toExponential().replace("1e+", "10^")} rows: raw | gzip`).join(" | ") + " |\n| :-- |" + rowsList.map(() => " --: | --: |").join("") + "\n";
const FORMAT = {
  json: "`JSONCompactEachRowWithNamesAndTypes`, projected",
  json_plain: "the same, unprojected (inexact; for comparison)",
  rowbinary: "`RowBinaryWithNamesAndTypes`",
  arrow: "`ArrowStream`, uncompressed, dictionaries",
  arrow_default: "`ArrowStream`, engine defaults (LZ4 frame)",
};
for (const [format, label] of Object.entries(FORMAT)) {
  md += `| ${label} | ` + rowsList.map((r) => `${MB(datasets.datasets[r].files[format].bytes)} | ${MB(datasets.datasets[r].files[format].gzip)}`).join(" | ") + " |\n";
}

md += "\n### Decoder size, minified by esbuild\n\n| Decoder | Minified, bytes | gzip, kB |\n| :-- | --: | --: |\n";
for (const [name, entry] of Object.entries(sizes.entries)) md += `| ${name} | ${entry.minified} | ${kB(entry.gzip)} |\n`;

md += "\n### Headline\n\n";
md += "| Codec | Rows | Node, ms: columns / values | Chromium, ms: columns / values | Payload, MB: raw / gzip | Decoder, kB gzip |\n| :-- | --: | --: | --: | --: | --: |\n";
for (const rows of rowsList) {
  for (const [codec, info] of Object.entries(CODEC)) {
    const pair = (cell) => (!cell ? "not run" : cell.failed ? "**failed**" : `${ms(cell.columns.median)} / ${ms(cell.values.median)}`);
    const file = datasets.datasets[rows].files[info.format];
    md += `| ${info.label} | ${rows.toExponential().replace("1e+", "10^")} | ${pair(cellOf(node, codec, rows))} | ${pair(cellOf(chromium, codec, rows))} | ${MB(file.bytes)} / ${MB(file.gzip)} | ${kB(sizes.entries[info.decoder].gzip)}${info.plus ? " + " + kB(sizes.entries[info.plus].gzip) : ""} |\n`;
  }
}

writeFileSync(`${here}results/tables.md`, md);
console.log(md);
