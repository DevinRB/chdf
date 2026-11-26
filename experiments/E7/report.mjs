// E7: the tables of README.md, from results/bench.json and results/quality.json.
// Run: node experiments/E7/report.mjs
import { readFileSync } from "node:fs";

const read = (name) => JSON.parse(readFileSync(new URL(`./results/${name}`, import.meta.url), "utf8"));
const bench = read("bench.json");
const quality = read("quality.json");
const sizes = read("size.json");
const names = Object.keys(sizes);
const SIZES = [10, 100, 1000];

/** Nanoseconds, to three significant figures, with thousands separated. */
const ns = (value) => Number(value.toPrecision(3)).toLocaleString("en-US");
const row = (cells) => `| ${cells.join(" | ")} |`;
const table = (head, rows, align = head.map((_, i) => (i ? "--:" : ":--"))) => [row(head), row(align), ...rows.map(row)].join("\n");

console.log(`Machine: ${JSON.stringify(bench.machine)}\n`);
for (const [runtime, run] of Object.entries(bench.runtimes)) {
  console.log(`${runtime}: ${run.version}${run.userAgent ? `, ${run.userAgent}` : ""}`);
  console.log(`  plans: ${JSON.stringify(run.shape)}; node bytes ${JSON.stringify(run.nodeBytes)}; sample ${JSON.stringify(run.sample)}\n`);
}
const runtimes = Object.keys(bench.runtimes);
const get = (runtime, id) => bench.runtimes[runtime].results[id];

console.log("### Headline: ns per hash of the canonical bytes (median of rounds)\n");
console.log(
  table(
    ["Candidate", "gzip B", ...runtimes.flatMap((r) => SIZES.map((s) => `${r} ${s}`)), "128-bit pairs", "64-bit pairs", "32-bit pairs, per word"],
    names.map((name) => [
      name,
      sizes[name].gzip,
      ...runtimes.flatMap((r) => SIZES.map((s) => ns(get(r, `hash/${name}/${s}`).median))),
      quality.collisions.results[name].bits128,
      quality.collisions.results[name].bits64,
      quality.collisions.results[name].bits32.join(", "),
    ]),
  ),
);

console.log("\n### Spread: fastest and slowest round, as a fraction of the median\n");
console.log(
  table(
    ["Candidate", ...runtimes.flatMap((r) => SIZES.map((s) => `${r} ${s}`))],
    names.map((name) => [name, ...runtimes.flatMap((r) => SIZES.map((s) => { const v = get(r, `hash/${name}/${s}`); return `${(v.min / v.median).toFixed(2)}–${(v.max / v.median).toFixed(2)}`; }))]),
  ),
);

console.log("\n### One plan node, everything included (ns)\n");
console.log(
  table(
    ["", ...runtimes],
    [
      ...names.map((name) => [`node/${name}`, ...runtimes.map((r) => ns(get(r, `node/${name}`).median))]),
      ["node/json (canonical JSON alone)", ...runtimes.map((r) => ns(get(r, "node/json").median))],
      ["node/encode (UTF-8 alone)", ...runtimes.map((r) => ns(get(r, "node/encode").median))],
      ["one verb built (build/100 ÷ 99)", ...runtimes.map((r) => ns(get(r, "build/100").median / 99))],
      ["one node compiled (sql/100 ÷ 100)", ...runtimes.map((r) => ns(get(r, "sql/100").median / 100))],
    ],
  ),
);

console.log("\n### The library, before and after (ns per call)\n");
const ids = ["build", "canonicalize", "encode", "sql", "placeholder", "planHash/cold", "planHash/plusOne"];
console.log(
  table(
    ["", ...runtimes.flatMap((r) => SIZES.map((s) => `${r} ${s}`))],
    ids.map((id) => [id, ...runtimes.flatMap((r) => SIZES.map((s) => ns(get(r, `${id}/${s}`).median)))]),
  ),
);

const c = quality.collisions;
console.log(`\n### Collisions: ${c.plans.toLocaleString("en-US")} distinct plans (${c.duplicatesDiscarded.toLocaleString("en-US")} duplicates discarded, mean ${c.meanBytes} bytes)\n`);
console.log(`Expected colliding pairs in one 32-bit word: ${c.expectedPairsAt32Bits} (one sigma ${c.oneSigma}).\n`);
console.log(
  table(
    ["Hash", "128 bits", "first 64 bits", "word 0", "word 1", "word 2", "word 3"],
    Object.entries(c.results).map(([name, r]) => [name, r.bits128.toLocaleString("en-US"), r.bits64.toLocaleString("en-US"), ...r.bits32.map((n) => n.toLocaleString("en-US"))]),
  ),
);

const a = quality.avalanche;
console.log(`\n### Avalanche: ${a.trials.toLocaleString("en-US")} single-bit flips per cell (one sigma of a rate: ${a.oneSigmaOfARate})\n`);
console.log(
  table(
    ["Candidate", ...["anywhere", "first 8 bytes", "last 8 bytes"].flatMap((w) => [`${w}: mean bits`, "fewest", "bit rates"])],
    Object.entries(a.results).map(([name, r]) => [name, ...[r.any, r.first, r.last].flatMap((x) => [x.meanBitsFlipped, x.fewestBitsFlipped, `${x.minRate}–${x.maxRate}`])]),
  ),
);
