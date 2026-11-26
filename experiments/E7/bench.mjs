// E7: the benchmark. One script, bundled once by run.mjs, and the same bytes run
// in Node and in headless Chromium. Nothing here knows which runtime it is in.
//
// What is timed, each as nanoseconds per operation:
//
//   hash/<candidate>/<n>      one candidate over the canonical bytes of an n-node plan (bytes ready)
//   node/<candidate>          one plan node, everything included: its canonical JSON with the child's
//                             hash in place of the child, UTF-8 encoding, and the hash. This is what
//                             "one hash per verb" costs.
//   node/json, node/encode    the two parts of that which do not depend on the candidate
//   build/<n>                 building the n-node chain through the library's verbs (replayed steps)
//   canonicalize/<n>, encode/<n>, sql/<n>
//                             context: the library's canonicalize(), TextEncoder, and sql()
//   placeholder/<n>           what src/plan.ts did before E7: fnv1a64x2 over canonicalize(plan), flat
//   planHash/cold/<n>         the library's planHash() on a plan it has never seen
//   planHash/plusOne/<n>      the library's planHash() after one more verb on a plan already hashed
//
// Method. Every task is first calibrated to a batch of at least `batchMs`, which
// also warms it up. Then `rounds` rounds run every task once, in an order rotated
// per round, so that drift on a shared machine spreads over all tasks instead of
// landing on one. The table reports the median round, with the fastest and slowest.
// Each task hashes a rotating set of different plans, never one input, and feeds
// every result into a sink so that no call can be optimised away.

import { candidates } from "./candidates.mjs";
import { chain, nodesOf, replay, rng, table } from "./plans.mjs";

export const SIZES = [10, 100, 1000];
const PLANS_PER_SIZE = 8;

const sorted = (value) => {
  if (Array.isArray(value)) return value.map(sorted);
  if (value !== null && typeof value === "object") {
    const out = {};
    for (const key of Object.keys(value).sort()) out[key] = sorted(value[key]);
    return out;
  }
  return value;
};

/** A plan node's own canonical bytes, as text: its child is replaced by the child's hash. */
const nodeJson = (node, childHash) => JSON.stringify(sorted(childHash === undefined ? node : { ...node, source: childHash }));

/** A plan the library has never seen: the same chain in new node objects, sharing the expressions. */
function freshCopy(nodes) {
  let copy;
  for (const node of nodes) copy = Object.freeze(copy ? { ...node, source: copy } : { ...node });
  return copy;
}

export function runBench(lib, options = {}) {
  const batchMs = options.batchMs ?? 120;
  const rounds = options.rounds ?? 9;
  const encoder = new TextEncoder();
  let sink = 0;

  // ---- inputs ----------------------------------------------------------------
  const inputs = {};
  for (const size of SIZES) {
    const plans = [];
    for (let p = 0; p < PLANS_PER_SIZE; p++) {
      const built = chain(lib, rng(size * 1000 + p), size - 1);
      const plan = built.frame.toIR();
      const text = lib.canonicalize(plan);
      plans.push({ ...built, plan, text, bytes: encoder.encode(text), nodes: nodesOf(plan.root) });
    }
    inputs[size] = plans;
  }
  // Per-node inputs: every node of the 100-node plans, with its child's hash as the Merkle form has it.
  const perNode = [];
  for (const { nodes } of inputs[100]) {
    let childHash;
    for (const node of nodes) {
      const text = nodeJson(node, childHash);
      const bytes = encoder.encode(text);
      perNode.push({ node, childHash, text, bytes });
      childHash = candidates.murmur3x86(bytes);
    }
  }

  // ---- tasks -----------------------------------------------------------------
  // A task is run(n, prepared). prepare(n), when present, is not timed.
  const tasks = [];
  const add = (id, run, prepare) => tasks.push({ id, run, prepare, iterations: 1, samples: [] });

  for (const size of SIZES) {
    const plans = inputs[size];
    for (const [name, hash] of Object.entries(candidates)) {
      add(`hash/${name}/${size}`, (n) => {
        for (let i = 0; i < n; i++) sink ^= hash(plans[i % PLANS_PER_SIZE].bytes).charCodeAt(i & 31);
      });
    }
    add(`build/${size}`, (n) => {
      for (let i = 0; i < n; i++) sink ^= replay(plans[i % PLANS_PER_SIZE].start, plans[i % PLANS_PER_SIZE].steps).cols.length;
    });
    add(`canonicalize/${size}`, (n) => {
      for (let i = 0; i < n; i++) sink ^= lib.canonicalize(plans[i % PLANS_PER_SIZE].plan).length;
    });
    add(`encode/${size}`, (n) => {
      for (let i = 0; i < n; i++) sink ^= encoder.encode(plans[i % PLANS_PER_SIZE].text).length;
    });
    add(`sql/${size}`, (n) => {
      for (let i = 0; i < n; i++) sink ^= plans[i % PLANS_PER_SIZE].frame.sql().sql.length;
    });
    add(`placeholder/${size}`, (n) => {
      for (let i = 0; i < n; i++) sink ^= candidates.fnv1a64x2(encoder.encode(lib.canonicalize(plans[i % PLANS_PER_SIZE].plan))).charCodeAt(i & 31);
    });
    add(
      `planHash/cold/${size}`,
      (n, fresh) => {
        for (let i = 0; i < n; i++) sink ^= lib.planHash(fresh[i]).charCodeAt(i & 31);
      },
      (n) => Array.from({ length: n }, (_, i) => Object.freeze({ irVersion: plans[0].plan.irVersion, root: freshCopy(plans[i % PLANS_PER_SIZE].nodes) })),
    );
    add(
      `planHash/plusOne/${size}`,
      (n, fresh) => {
        for (let i = 0; i < n; i++) sink ^= lib.planHash(fresh[i]).charCodeAt(i & 31);
      },
      (n) => {
        for (const { plan } of plans) lib.planHash(plan);
        return Array.from({ length: n }, (_, i) =>
          Object.freeze({ irVersion: plans[0].plan.irVersion, root: Object.freeze({ kind: "limit", source: plans[i % PLANS_PER_SIZE].plan.root, n: i, offset: 0 }) }),
        );
      },
    );
  }
  for (const [name, hash] of Object.entries(candidates)) {
    add(`node/${name}`, (n) => {
      for (let i = 0; i < n; i++) {
        const at = perNode[i % perNode.length];
        sink ^= hash(encoder.encode(nodeJson(at.node, at.childHash))).charCodeAt(i & 31);
      }
    });
  }
  add("node/json", (n) => {
    for (let i = 0; i < n; i++) {
      const at = perNode[i % perNode.length];
      sink ^= nodeJson(at.node, at.childHash).length;
    }
  });
  add("node/encode", (n) => {
    for (let i = 0; i < n; i++) sink ^= encoder.encode(perNode[i % perNode.length].text).length;
  });

  // ---- measurement -----------------------------------------------------------
  const time = (task) => {
    const prepared = task.prepare ? task.prepare(task.iterations) : undefined;
    const started = performance.now();
    task.run(task.iterations, prepared);
    return performance.now() - started;
  };
  for (const task of tasks) {
    for (;;) {
      const ms = time(task);
      if (ms >= batchMs) break;
      task.iterations = Math.max(task.iterations * 2, Math.ceil((task.iterations * batchMs * 1.2) / Math.max(ms, 0.5)));
    }
  }
  for (let round = 0; round < rounds; round++) {
    for (let i = 0; i < tasks.length; i++) {
      const task = tasks[(i + round * 7) % tasks.length];
      task.samples.push((time(task) * 1e6) / task.iterations);
    }
  }

  const results = {};
  for (const task of tasks) {
    const s = [...task.samples].sort((a, b) => a - b);
    results[task.id] = { median: s[s.length >> 1], min: s[0], max: s[s.length - 1], iterations: task.iterations };
  }
  const shape = {};
  for (const size of SIZES) {
    const plans = inputs[size];
    const mean = (f) => plans.reduce((sum, p) => sum + f(p), 0) / plans.length;
    shape[size] = { plans: plans.length, planNodes: size, bytes: Math.round(mean((p) => p.bytes.length)), exprNodes: Math.round(mean((p) => (p.text.match(/"kind"/g) ?? []).length - size)) };
  }
  const nodeBytes = perNode.map((p) => p.bytes.length).sort((a, b) => a - b);
  return {
    options: { batchMs, rounds, plansPerSize: PLANS_PER_SIZE },
    shape,
    nodeBytes: { count: nodeBytes.length, median: nodeBytes[nodeBytes.length >> 1], mean: Math.round(nodeBytes.reduce((a, b) => a + b, 0) / nodeBytes.length), max: nodeBytes[nodeBytes.length - 1] },
    // What the library's planHash() returned for the first 10-node plan, so the two runtimes can be seen to agree.
    sample: { planHash: lib.planHash(inputs[10][0].plan), murmur3x86: candidates.murmur3x86(inputs[10][0].bytes) },
    sink,
    results,
  };
}

export { table };
