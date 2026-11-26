// E1: allocation and retained memory, in Node only. Writes results/alloc.json.
//
//   node experiments/E1/alloc.mjs        (it restarts itself with the V8 flags it needs)
//
// Three measurements, each said with its error in README.md:
//
//   bytes     Heap bytes allocated by one call. `process.memoryUsage().heapUsed` before and
//             after a run of calls that fits in the young generation, which is made 64 MB so
//             that no collection falls inside a run. Bump allocation makes the difference
//             exact up to the cost of the reading itself, which is measured and subtracted.
//             Eleven runs, median.
//   objects   Objects allocated by one call. V8's sampling heap profiler through
//             node:inspector, with a sampling interval of one byte, so that every allocation
//             is a sample, and with collected objects kept. It reports a count and a size
//             per allocation site. A second estimate of bytes comes with it.
//   retained  Heap bytes still held after a full collection, per value, with 200 (or, for
//             `db`, 3) values held.

import { spawnSync } from "node:child_process";
import inspector from "node:inspector";
import { fileURLToPath } from "node:url";

if (typeof globalThis.gc !== "function") {
  const run = spawnSync(process.execPath, ["--expose-gc", "--max-semi-space-size=64", "--min-semi-space-size=64", fileURLToPath(import.meta.url), ...process.argv.slice(2)], { stdio: "inherit" });
  process.exit(run.status ?? 1);
}

const lib = await import("../../src/index.ts");
const { Ex } = await import("../../src/expr.ts");
const { WIDTHS, TABLES, DESIGNS, verbs, chain } = await import("./bench.mjs");
const { columns, makeDb, makeDesigns } = await import("./designs.mjs");
const { machine, spread, writeResult } = await import("./common.mjs");

const designs = makeDesigns(Ex);
const gc = globalThis.gc;
const used = () => process.memoryUsage().heapUsed;
let sink = 0;

// ---- bytes per call ----------------------------------------------------------
const RUN_BYTES = 6 * 2 ** 20; // one run allocates about this much: well inside 64 MB
function reading() {
  const samples = [];
  for (let r = 0; r < 31; r++) {
    const before = used();
    samples.push(used() - before);
  }
  return spread(samples).median;
}
function bytesPerCall(fn) {
  for (let i = 0; i < 300; i++) sink ^= fn(i) === null ? 1 : 2; // warm: optimised code allocates differently
  const overhead = reading();
  // Size the run from a first estimate.
  gc();
  let before = used();
  for (let i = 0; i < 8; i++) sink ^= fn(i) === null ? 1 : 2;
  const estimate = Math.max(16, (used() - before - overhead) / 8);
  const n = Math.max(8, Math.min(200_000, Math.floor(RUN_BYTES / estimate)));
  const samples = [];
  for (let r = 0; r < 11; r++) {
    gc();
    before = used();
    for (let i = 0; i < n; i++) sink ^= fn(i) === null ? 1 : 2;
    samples.push((used() - before - overhead) / n);
  }
  return { ...spread(samples), callsPerRun: n };
}

// ---- objects per call --------------------------------------------------------
const session = new inspector.Session();
session.connect();
const post = (method, params) =>
  new Promise((resolve, reject) => session.post(method, params, (error, result) => (error ? reject(error) : resolve(result))));
async function objectsPerCall(fn, calls = 200) {
  for (let i = 0; i < 300; i++) sink ^= fn(i) === null ? 1 : 2;
  gc();
  await post("HeapProfiler.startSampling", { samplingInterval: 1, includeObjectsCollectedByMajorGC: true, includeObjectsCollectedByMinorGC: true });
  for (let i = 0; i < calls; i++) sink ^= fn(i) === null ? 1 : 2;
  const { profile } = await post("HeapProfiler.stopSampling");
  let bytes = 0;
  let objects = 0;
  const sizes = new Map();
  const walk = (node) => {
    for (const s of node.selfSize ? [node] : []) bytes += s.selfSize;
    for (const child of node.children ?? []) walk(child);
  };
  walk(profile.head);
  // `samples` has one entry per sampled allocation, with its size.
  for (const s of profile.samples ?? []) {
    objects++;
    sizes.set(s.size, (sizes.get(s.size) ?? 0) + 1);
  }
  const bySize = [...sizes].map(([size, count]) => ({ size, perCall: count / calls })).filter((s) => s.perCall >= 0.5).sort((a, b) => b.perCall * b.size - a.perCall * a.size);
  return { objects: objects / calls, bytes: bytes / calls, calls, largestShares: bySize.slice(0, 6) };
}

// ---- retained ----------------------------------------------------------------
function retained(make, count = 200) {
  const samples = [];
  for (let r = 0; r < 5; r++) {
    const held = new Array(count).fill(null);
    gc();
    gc();
    const before = used();
    for (let i = 0; i < count; i++) held[i] = make(i);
    gc();
    gc();
    samples.push((used() - before) / count);
    sink ^= held.length;
  }
  return spread(samples);
}

// ---- the method, checked on allocations whose size is known ---------------------
// A plain object with two in-object fields is 40 bytes on a 64-bit V8 without pointer
// compression: three header words and two fields.
const hundred = (i) => {
  const out = [];
  for (let k = 0; k < 100; k++) out.push({ a: i, b: k });
  return out;
};
const large = () => new Array(12290);
const calibration = {
  "100 objects {a, b} pushed to an array: 4 000 B and the array": { heap: bytesPerCall(hundred), sampled: await objectsPerCall(hundred, 500) },
  // One array of 12 290 holes is 16 bytes and a 98 336-byte store: the size of the dictionary
  // behind a 1 600-column namespace. This is where the two methods part.
  "one array of 12 290 holes: 98 352 B": { heap: bytesPerCall(large), sampled: await objectsPerCall(large, 500) },
};
console.error("calibration", JSON.stringify(calibration));

const out = { machine: machine(), node: `Node ${process.version} (V8 ${process.versions.v8})`, flags: process.execArgv, calibration, widths: {}, db: {} };

for (const w of WIDTHS) {
  console.error(`width ${w}`);
  const record = columns(lib.t, w);
  const frame = lib.tableRef("bench", `wide_${w}`, record);
  const cols = frame.cols;
  const names = cols.map((col) => col.name);
  const plus = Object.freeze([...cols, Object.freeze({ name: "added", rt: lib.t.Float64.rt })]);
  const at = (out.widths[w] = { verbs: {}, designs: {} });

  const tasks = { tableRef: () => lib.tableRef("bench", `wide_${w}`, record), chain: (i) => chain(frame, i) };
  for (const [name, verb] of Object.entries(verbs)) tasks[name] = (i) => verb(frame, i);
  for (const [name, fn] of Object.entries(tasks)) {
    at.verbs[name] = { bytes: bytesPerCall(fn), sampled: await objectsPerCall(fn), retained: retained(fn) };
  }
  for (const design of DESIGNS) {
    const make = designs[design];
    const base = make(cols);
    const readAll = (c) => {
      for (let k = 0; k < names.length; k++) sink ^= c[names[k]].grain.length;
      return c;
    };
    const fresh = () => make(cols);
    const plus1 = () => make(plus, base);
    at.designs[design] = {
      fresh: { bytes: bytesPerCall(fresh), sampled: await objectsPerCall(fresh), retained: retained(fresh) },
      plus1: { bytes: bytesPerCall(plus1), sampled: await objectsPerCall(plus1), retained: retained(plus1) },
      freshReadAll: { retained: retained(() => readAll(make(cols))) },
    };
  }
}

for (const n of TABLES) {
  console.error(`db ${n}`);
  out.db[n] = {};
  for (const [id, kind, per] of [["eager20", "eager", 20], ["eager100", "eager", 100], ["handles", "handles", 0], ["proxy", "proxy", 20]]) {
    out.db[n][id] = { retained: retained(() => makeDb(lib, n, per, kind), 3) };
  }
}

out.sink = sink;
writeResult("alloc.json", out);
session.disconnect();
