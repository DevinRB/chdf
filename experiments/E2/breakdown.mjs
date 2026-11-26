// Where the "values" stage goes, column by column, in Node: the time for
// Flechette's column.toArray() on each column of the 10^5-row stream, median of
// 15 after 5 warm-ups. Strings are the story. Writes results/breakdown.json.

import { readFileSync, writeFileSync } from "node:fs";
import * as flechette from "@uwdata/flechette";
import { decodeRowBinary } from "./rowbinary.mjs";
import { stats } from "./bench-core.mjs";

const dir = new URL("./data/", import.meta.url).pathname;
const meta = JSON.parse(readFileSync(`${dir}meta.json`, "utf8"));
const N = 100000;
const out = { rows: N, runtime: `Node ${process.version}`, columns: {} };

const arrow = flechette.tableFromIPC(readFileSync(`${dir}arrow-${N}.bin`), { useBigInt: true, useDecimalInt: true, useDate: false });
const rowbinary = decodeRowBinary(readFileSync(`${dir}rowbinary-${N}.bin`));
meta.columns.forEach(({ name, type }, i) => {
  const time = (f) => {
    const samples = [];
    for (let k = 0; k < 20; k++) {
      const t = performance.now();
      f();
      if (k >= 5) samples.push(performance.now() - t);
    }
    return stats(samples).median;
  };
  const column = arrow.getChildAt(i);
  out.columns[name] = { type, arrowBatches: column.data.length, flechetteToArrayMs: time(() => column.toArray()) };
  if (rowbinary.columns[i].strings) out.columns[name].rowbinaryStringsMs = time(() => rowbinary.columns[i].strings());
  console.log(name, type, JSON.stringify(out.columns[name]));
});
const total = Object.values(out.columns).reduce((sum, c) => sum + c.flechetteToArrayMs, 0);
const strings = Object.values(out.columns).filter((c) => /String/.test(c.type)).reduce((sum, c) => sum + c.flechetteToArrayMs, 0);
out.flechette = { totalMs: Math.round(total * 100) / 100, stringColumnsMs: Math.round(strings * 100) / 100, stringShare: Math.round((strings / total) * 100) / 100 };
console.log(JSON.stringify(out.flechette));
writeFileSync(new URL("./results/breakdown.json", import.meta.url).pathname, JSON.stringify(out, null, 2) + "\n");
