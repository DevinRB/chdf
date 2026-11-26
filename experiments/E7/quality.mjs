// E7: is each candidate good enough to be a fingerprint? Two tests, both able to fail.
//
//   node --max-old-space-size=8192 experiments/E7/quality.mjs [plans=2000000]
//
// Collisions. N distinct plans are built through the library: random chains of
// one to six verbs, and families that differ in one value only (a limit counting
// up, a literal counting up, a name counting up), which is where a weak hash
// gives way first. "Distinct" is decided by SHA-256 of the canonical text from
// node:crypto, an oracle that none of the candidates shares code with. Every
// candidate hashes every plan. Colliding pairs are counted at 128 bits, at the
// first 64, and for each of the four 32-bit words alone. At 32 bits the birthday
// bound expects N(N-1)/2^33 pairs, so a word is healthy when it lands near that
// number, and the test is seen to count: a test that reports zero everywhere
// could be a test that cannot see. `control32` is 32 bits written four times and
// must be reported as colliding at 128.
//
// Avalanche. One input bit is flipped and the output bits that change are
// counted. A good 128-bit hash flips 64 on average and every output bit half the
// time, wherever the flipped bit sits. It is run three ways: anywhere in the
// input, in the first eight bytes, and in the last eight.
//
// Writes results/quality.json.

import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import * as lib from "../../src/index.ts";
import { candidates, control32 } from "./candidates.mjs";
import { chain, rng, table } from "./plans.mjs";

const N = Number(process.argv[2] ?? 2_000_000);
const encoder = new TextEncoder();
const hashers = { ...candidates, control32 };
const names = [...Object.keys(hashers), "planHash"];

// ---- the plans ---------------------------------------------------------------
function* plans() {
  const start = table(lib);
  // Families: one base chain, one value counting up. A third of the set.
  const family = Math.floor(N / 24);
  const bases = [];
  for (let seed = 1; bases.length < 2; seed++) {
    const base = chain(lib, rng(seed), 3, start).frame;
    // The families write to `price` and `account`, so the base must still have them.
    if (base.cols.some((c) => c.name === "price" && c.rt.kind === "float") && base.cols.some((c) => c.name === "account")) bases.push(base);
  }
  for (const base of bases) {
    for (let i = 0; i < family; i++) yield base.limit(i);
    for (let i = 0; i < family; i++) yield base.filter((r) => r.price.gt(i));
    for (let i = 0; i < family; i++) yield base.filter((r) => r.account.eq(`A${i}`));
    for (let i = 0; i < family; i++) yield base.assign((r) => ({ [`c${i}`]: r.price.mul(2) }));
  }
  // Random chains for the rest, for as long as the caller keeps asking.
  const random = rng(7);
  for (;;) yield chain(lib, random, 1 + Math.floor(random() * 6), start).frame;
}

const words = Object.fromEntries(names.map((name) => [name, new Uint32Array(4 * N)]));
const put = (name, at, hex) => {
  const w = words[name];
  for (let k = 0; k < 4; k++) w[4 * at + k] = parseInt(hex.slice(8 * k, 8 * k + 8), 16);
};
const seen = new Set();
const sample = [];
let count = 0, generated = 0, bytesTotal = 0;
const started = performance.now();
for (const frame of plans()) {
  generated++;
  const plan = frame.toIR();
  const text = lib.canonicalize(plan);
  const id = createHash("sha256").update(text).digest("latin1");
  if (seen.has(id)) continue;
  seen.add(id);
  const bytes = encoder.encode(text);
  bytesTotal += bytes.length;
  for (const name in hashers) put(name, count, hashers[name](bytes));
  put("planHash", count, lib.planHash(plan));
  if (sample.length < 4000 && count % Math.floor(N / 4000) === 0) sample.push(bytes);
  if (++count === N) break;
  if (count % 250_000 === 0) console.error(`${count} plans, ${((performance.now() - started) / 1000).toFixed(0)}s`);
}
seen.clear();

// ---- collisions ---------------------------------------------------------------
const pairsIn = (sortedColumn) => {
  let pairs = 0;
  for (let i = 1, run = 1; i <= sortedColumn.length; i++) {
    if (i < sortedColumn.length && sortedColumn[i] === sortedColumn[i - 1]) run++;
    else { pairs += (run * (run - 1)) / 2; run = 1; }
  }
  return pairs;
};
function collisions(w) {
  // Sorted by all four words, so equal prefixes of 64 and 128 bits are runs.
  const order = new Uint32Array(N).map((_, i) => i);
  order.sort((a, b) => w[4 * a] - w[4 * b] || w[4 * a + 1] - w[4 * b + 1] || w[4 * a + 2] - w[4 * b + 2] || w[4 * a + 3] - w[4 * b + 3]);
  const runs = (width) => {
    let pairs = 0;
    for (let i = 1, run = 1; i <= N; i++) {
      let same = i < N;
      for (let k = 0; same && k < width; k++) same = w[4 * order[i] + k] === w[4 * order[i - 1] + k];
      if (same) run++;
      else { pairs += (run * (run - 1)) / 2; run = 1; }
    }
    return pairs;
  };
  const column = (k) => pairsIn(new Uint32Array(N).map((_, i) => w[4 * i + k]).sort());
  return { bits128: runs(4), bits64: runs(2), bits32: [0, 1, 2, 3].map(column) };
}
const expected32 = (N * (N - 1)) / 2 ** 33;
const collisionResults = {};
for (const name of names) {
  collisionResults[name] = collisions(words[name]);
  console.error(name, JSON.stringify(collisionResults[name]));
}

// ---- avalanche ----------------------------------------------------------------
const TRIALS = 100_000;
function avalanche(hash, where) {
  const random = rng(99);
  const flips = new Uint32Array(128);
  let total = 0, fewest = 128;
  for (let trial = 0; trial < TRIALS; trial++) {
    const input = sample[Math.floor(random() * sample.length)];
    const span = where === "any" ? input.length : 8;
    const byte = (where === "last" ? input.length - 8 : 0) + Math.floor(random() * span);
    const before = hash(input);
    const changed = input.slice();
    changed[byte] ^= 1 << Math.floor(random() * 8);
    const after = hash(changed);
    let changedBits = 0;
    for (let k = 0; k < 4; k++) {
      let x = parseInt(before.slice(8 * k, 8 * k + 8), 16) ^ parseInt(after.slice(8 * k, 8 * k + 8), 16);
      for (let bit = 0; bit < 32; bit++) if ((x >>> bit) & 1) { flips[32 * k + bit]++; changedBits++; }
    }
    total += changedBits;
    if (changedBits < fewest) fewest = changedBits;
  }
  const rates = [...flips].map((f) => f / TRIALS);
  return { meanBitsFlipped: +(total / TRIALS).toFixed(2), fewestBitsFlipped: fewest, minRate: +Math.min(...rates).toFixed(4), maxRate: +Math.max(...rates).toFixed(4) };
}
const avalancheResults = {};
for (const [name, hash] of Object.entries(candidates)) {
  avalancheResults[name] = { any: avalanche(hash, "any"), first: avalanche(hash, "first"), last: avalanche(hash, "last") };
  console.error(name, JSON.stringify(avalancheResults[name]));
}

const out = {
  node: process.version,
  collisions: {
    plans: N,
    generated,
    duplicatesDiscarded: generated - N,
    meanBytes: Math.round(bytesTotal / N),
    expectedPairsAt32Bits: +expected32.toFixed(1),
    oneSigma: +Math.sqrt(expected32).toFixed(1),
    results: collisionResults,
  },
  avalanche: { trials: TRIALS, inputs: sample.length, oneSigmaOfARate: +(0.5 / Math.sqrt(TRIALS)).toFixed(4), results: avalancheResults },
};
mkdirSync(new URL("./results/", import.meta.url), { recursive: true });
writeFileSync(new URL("./results/quality.json", import.meta.url), `${JSON.stringify(out, null, 1)}\n`);
console.error("wrote results/quality.json");
