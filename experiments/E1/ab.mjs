// E1: src/frame.ts before this experiment and after it, in one process and in
// the same rounds, so that the load on the machine falls on both. Writes
// results/ab.json.
//
//   node experiments/E1/ab.mjs            (it restarts itself with the V8 flags it needs)
//   E1_BASE=<commit> node experiments/E1/ab.mjs
//
// "Before" is src/ as committed at E1_BASE (331aa2f, the commit this experiment
// started from), exported to .scratch/. Both are bundled the same way.

import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import inspector from "node:inspector";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

if (typeof globalThis.gc !== "function") {
  const run = spawnSync(process.execPath, ["--expose-gc", "--max-semi-space-size=64", "--min-semi-space-size=64", fileURLToPath(import.meta.url)], { stdio: "inherit" });
  process.exit(run.status ?? 1);
}

const { WIDTHS, chain, verbs } = await import("./bench.mjs");
const { columns } = await import("./designs.mjs");
const { here, machine, spread, writeResult } = await import("./common.mjs");

const base = process.env.E1_BASE ?? "331aa2f";
const root = `${here}../../`;
const old = `${here}.scratch/before/`;
rmSync(old, { recursive: true, force: true });
mkdirSync(old, { recursive: true });
execFileSync("sh", ["-c", `git -C "${root}" archive ${base} src spec | tar -x -C "${old}"`]);

async function load(dir) {
  const out = await build({ stdin: { contents: `import * as lib from ${JSON.stringify(`${dir}src/index.ts`)}; globalThis.__lib = lib;`, resolveDir: dir, loader: "js" }, bundle: true, format: "iife", target: "es2022", platform: "neutral", write: false, logLevel: "silent" });
  (0, eval)(out.outputFiles[0].text);
  return globalThis.__lib;
}
const libs = { before: await load(old), after: await load(root) };

let sink = 0;
const tasks = [];
for (const w of WIDTHS) {
  for (const [which, lib] of Object.entries(libs)) {
    const record = columns(lib.t, w);
    const frame = lib.tableRef("bench", `wide_${w}`, record);
    const add = (name, fn) => tasks.push({ id: `${name}/${w}/${which}`, fn, iterations: 1, samples: [] });
    add("tableRef", () => lib.tableRef("bench", `wide_${w}`, record));
    for (const name of ["assign", "rename", "drop", "select3", "filter"]) add(name, (i) => verbs[name](frame, i));
    add("chain", (i) => chain(frame, i));
  }
}

const time = (task) => {
  const started = performance.now();
  for (let i = 0; i < task.iterations; i++) sink ^= task.fn(i).cols.length;
  return performance.now() - started;
};
for (const task of tasks) {
  for (;;) {
    const ms = time(task);
    if (ms >= 120) break;
    task.iterations = Math.max(task.iterations * 2, Math.ceil((task.iterations * 144) / Math.max(ms, 0.5)));
  }
}
const ROUNDS = 11;
for (let round = 0; round < ROUNDS; round++) {
  for (let i = 0; i < tasks.length; i++) {
    const task = tasks[(i + round * 5) % tasks.length];
    task.samples.push((time(task) * 1e6) / task.iterations);
  }
}

const used = () => process.memoryUsage().heapUsed;
function bytes(fn) {
  for (let i = 0; i < 300; i++) sink ^= fn(i).cols.length;
  const samples = [];
  for (let r = 0; r < 11; r++) {
    globalThis.gc();
    const before = used();
    for (let i = 0; i < 10; i++) sink ^= fn(i).cols.length;
    samples.push((used() - before) / 10);
  }
  return spread(samples).median;
}

// Objects per call, as alloc.mjs counts them: every allocation sampled.
const session = new inspector.Session();
session.connect();
const post = (method, params) => new Promise((resolve, reject) => session.post(method, params, (error, result) => (error ? reject(error) : resolve(result))));
async function objects(fn, calls = 200) {
  for (let i = 0; i < 300; i++) sink ^= fn(i).cols.length;
  globalThis.gc();
  await post("HeapProfiler.startSampling", { samplingInterval: 1, includeObjectsCollectedByMajorGC: true, includeObjectsCollectedByMinorGC: true });
  for (let i = 0; i < calls; i++) sink ^= fn(i).cols.length;
  const { profile } = await post("HeapProfiler.stopSampling");
  return (profile.samples ?? []).length / calls;
}

const results = {};
for (const task of tasks) results[task.id] = { ns: spread(task.samples), bytes: bytes(task.fn), objects: await objects(task.fn) };
session.disconnect();
writeResult("ab.json", { machine: machine(), node: `Node ${process.version} (V8 ${process.versions.v8})`, base, rounds: ROUNDS, load: machine().loadAverage, sink, results });
