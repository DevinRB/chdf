// E7: every candidate that has an independent implementation must agree with it,
// on every tail length. Run: node experiments/E7/vectors.mjs
import { readFileSync } from "node:fs";
import { candidates } from "./candidates.mjs";

const rows = JSON.parse(readFileSync(new URL("./reference-vectors.json", import.meta.url), "utf8"));
let checked = 0;
const wrong = [];
for (const row of rows) {
  const data = Uint8Array.from({ length: row.length }, (_, i) => (i * 7 + 3) & 255);
  for (const [name, expected] of Object.entries(row)) {
    if (name === "length") continue;
    const actual = candidates[name](data);
    checked++;
    if (actual !== expected) wrong.push(`${name} at length ${row.length}: ${actual}, reference ${expected}`);
  }
}
// The published FNV-1a 64 test vector for "a" (the first pass of the placeholder).
if (!candidates.fnv1a64x2(new TextEncoder().encode("a")).startsWith("af63dc4c8601ec8c")) wrong.push("fnv1a64x2: the first pass is not FNV-1a 64");
if (wrong.length) {
  console.error(wrong.slice(0, 20).join("\n"));
  process.exit(1);
}
console.log(`vectors: ${checked} reference values agree (murmur3x86, murmur3x64, xxh32x4, sha256x128; lengths 0 to 80, 255, 256, 1000). fnv1a32x4 and cyrb128 have no independent reference.`);
