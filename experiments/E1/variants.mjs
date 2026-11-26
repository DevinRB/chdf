// E1: three ways to write the one loop in `namespace()` of src/frame.ts, in Node.
// Writes results/variants.json.
//
//   node experiments/E1/variants.mjs     (it restarts itself with the V8 flags it needs)
//
// alloc.mjs found one 40-byte object per column in every namespace built, which is
// neither an expression nor its node. This asks where it comes from and what the
// dictionary's growth costs:
//
//   forOf     `for (const col of cols)`, as src/frame.ts had it before this experiment
//   indexed   `for (let i = 0; i < cols.length; i++)`, as it has it now
//   clone     assign only: `{ __proto__: null, ...reuse }`, then the changed columns set
//
// each over a frozen `cols` array, as the library's is, and over one that is not.

import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

if (typeof globalThis.gc !== "function") {
  const run = spawnSync(process.execPath, ["--expose-gc", "--max-semi-space-size=64", "--min-semi-space-size=64", fileURLToPath(import.meta.url)], { stdio: "inherit" });
  process.exit(run.status ?? 1);
}

const lib = await import("../../src/index.ts");
const { Ex } = await import("../../src/expr.ts");
const { WIDTHS } = await import("./bench.mjs");
const { columns } = await import("./designs.mjs");
const { machine, spread, writeResult } = await import("./common.mjs");

const ref = (col) => new Ex(Object.freeze({ kind: "col", name: col.name }), "row", col.rt);

const variants = {
  forOf(cols, reuse) {
    const c = Object.create(null);
    for (const col of cols) {
      const before = reuse?.[col.name];
      c[col.name] = before && before.rt === col.rt && before.node.kind === "col" ? before : ref(col);
    }
    return Object.freeze(c);
  },
  indexed(cols, reuse) {
    const c = Object.create(null);
    for (let i = 0; i < cols.length; i++) {
      const col = cols[i];
      const before = reuse?.[col.name];
      c[col.name] = before && before.rt === col.rt && before.node.kind === "col" ? before : ref(col);
    }
    return Object.freeze(c);
  },
  /** Sound only when every column of `reuse` survives in place, which is `assign`. */
  clone(cols, reuse) {
    const c = { __proto__: null, ...reuse };
    for (let i = 0; i < cols.length; i++) {
      const col = cols[i];
      const before = c[col.name];
      if (!(before && before.rt === col.rt && before.node.kind === "col")) c[col.name] = ref(col);
    }
    return Object.freeze(c);
  },
};

let sink = 0;
const used = () => process.memoryUsage().heapUsed;
function bytes(fn) {
  for (let i = 0; i < 500; i++) sink ^= fn() === null ? 1 : 2;
  const samples = [];
  for (let r = 0; r < 11; r++) {
    globalThis.gc();
    const before = used();
    for (let i = 0; i < 20; i++) sink ^= fn() === null ? 1 : 2;
    samples.push((used() - before) / 20);
  }
  return spread(samples).median;
}
function nanoseconds(fn) {
  let n = 1;
  const time = () => {
    const started = performance.now();
    for (let i = 0; i < n; i++) sink ^= fn() === null ? 1 : 2;
    return performance.now() - started;
  };
  for (;;) {
    const ms = time();
    if (ms >= 120) break;
    n = Math.max(n * 2, Math.ceil((n * 144) / Math.max(ms, 0.5)));
  }
  const samples = [];
  for (let r = 0; r < 9; r++) samples.push((time() * 1e6) / n);
  return spread(samples);
}

const out = { machine: machine(), node: `Node ${process.version} (V8 ${process.versions.v8})`, widths: {} };
for (const w of WIDTHS) {
  const frame = lib.tableRef("bench", `wide_${w}`, columns(lib.t, w));
  const added = Object.freeze({ name: "added", rt: lib.t.Float64.rt });
  const inputs = { frozen: Object.freeze([...frame.cols, added]), plain: [...frame.cols, added] };
  const at = (out.widths[w] = {});
  for (const [kind, cols] of Object.entries(inputs)) {
    for (const [name, make] of Object.entries(variants)) {
      const built = make(cols, frame.c);
      // Same keys in the same order, the same shared expressions, frozen, no prototype.
      const same = Object.keys(built).join() === cols.map((col) => col.name).join() && Object.keys(frame.c).every((k) => built[k] === frame.c[k]) && Object.isFrozen(built) && Object.getPrototypeOf(built) === null;
      at[`${name}/${kind}`] = { correct: same, plus1: { ns: nanoseconds(() => make(cols, frame.c)), bytes: bytes(() => make(cols, frame.c)) } };
      if (name !== "clone") at[`${name}/${kind}`].fresh = { ns: nanoseconds(() => make(cols)), bytes: bytes(() => make(cols)) };
    }
  }
  console.error(w, JSON.stringify(Object.fromEntries(Object.entries(at).map(([k, v]) => [k, [v.correct, Math.round(v.plus1.ns.median), Math.round(v.plus1.bytes), v.fresh && Math.round(v.fresh.ns.median), v.fresh && Math.round(v.fresh.bytes)]]))));
}
out.sink = sink;
writeResult("variants.json", out);
