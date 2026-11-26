// Decode times and peak memory in Node. Each cell (codec x rows) runs in a
// fresh process, so no cell inherits another's heap or compiled code.
//
//   node bench-node.mjs                 every cell, writes results/node.json
//   node bench-node.mjs --cell json 100000   one cell, prints JSON (used by the above)

import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { CODECS } from "./codecs.mjs";
import { CELLS, PLAN, once, timed } from "./bench-core.mjs";
import { peakRss, resetPeak, rss } from "./proc.mjs";

const dir = new URL("./data/", import.meta.url).pathname;
const self = new URL(import.meta.url).pathname;

if (process.argv[2] === "--cell") {
  const [name, n] = process.argv.slice(3);
  const meta = JSON.parse(readFileSync(`${dir}meta.json`, "utf8"));
  const types = meta.columns.map((c) => c.type);
  const bytes = readFileSync(`${dir}${CODECS[name].format}-${n}.bin`);
  const collect = globalThis.gc;
  collect();
  // Peak memory of the first decode, over what the process held with the payload loaded.
  resetPeak(process.pid);
  const before = rss(process.pid);
  let cold = once(name, bytes, types);
  const peak = peakRss(process.pid) - before;
  collect();
  const retained = rss(process.pid) - before;
  const result = { codec: name, rows: +n, payloadBytes: bytes.length, cold: { columns: cold.columns, values: cold.values }, peakRssBytes: peak, retainedRssBytes: retained };
  cold = null;
  collect();
  Object.assign(result, timed(name, bytes, types, PLAN[n], collect));
  process.stdout.write(JSON.stringify(result));
} else {
  const sizes = process.argv.slice(2).map(Number).filter(Boolean);
  const cells = [];
  for (const n of sizes.length ? sizes : Object.keys(PLAN)) {
    for (const name of CELLS) {
      try {
        const out = execFileSync(process.execPath, ["--expose-gc", "--max-old-space-size=8192", self, "--cell", name, String(n)], { maxBuffer: 1 << 26, stdio: ["ignore", "pipe", "pipe"] });
        const cell = JSON.parse(out);
        cells.push(cell);
        console.log(`${name} ${n}: columns ${cell.columns.median} ms, values ${cell.values.median} ms [${cell.values.min}..${cell.values.max}], peak ${(cell.peakRssBytes / 2 ** 20).toFixed(0)} MiB`);
      } catch (error) {
        cells.push({ codec: name, rows: +n, failed: String(error.stderr || error.message).trim().split("\n").slice(-3).join(" | ") });
        console.log(`${name} ${n}: FAILED ${cells.at(-1).failed}`);
      }
    }
  }
  mkdirSync(new URL("./results/", import.meta.url).pathname, { recursive: true });
  writeFileSync(new URL("./results/node.json", import.meta.url).pathname, JSON.stringify({ runtime: `Node ${process.version} (V8 ${process.versions.v8})`, flags: "--expose-gc --max-old-space-size=8192", plan: PLAN, cells }, null, 2) + "\n");
}
