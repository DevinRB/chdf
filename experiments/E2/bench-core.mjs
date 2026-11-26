// The timing loop, shared by Node and the browser page.

import { CODECS } from "./codecs.mjs";

export const PLAN = {
  100000: { warm: 5, reps: 21 },
  1000000: { warm: 2, reps: 9 },
};

export const CELLS = ["json", "json-text", "rowbinary", "rowbinary+batch", "arrow-flechette", "arrow-flechette+batch", "arrow-js"];

/** One decode, both stages, timed cumulatively. Returns the result so the caller decides how long it lives. */
export function once(name, bytes, types) {
  const codec = CODECS[name];
  const t0 = performance.now();
  const opened = codec.open(bytes, types);
  const t1 = performance.now();
  const values = codec.values(opened, types);
  const t2 = performance.now();
  return { columns: t1 - t0, values: t2 - t0, keep: [opened, values] };
}

export function stats(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  const at = (q) => sorted[Math.min(sorted.length - 1, Math.round(q * (sorted.length - 1)))];
  const round = (x) => Math.round(x * 100) / 100;
  return { median: round(at(0.5)), min: round(sorted[0]), p25: round(at(0.25)), p75: round(at(0.75)), max: round(sorted.at(-1)), n: sorted.length };
}

/** Warm-up runs, then timed runs, with a collection between runs and outside the timed region where the host offers one. */
export function timed(name, bytes, types, { warm, reps }, collect = () => {}) {
  for (let i = 0; i < warm; i++) once(name, bytes, types), collect();
  const columns = [];
  const values = [];
  for (let i = 0; i < reps; i++) {
    const run = once(name, bytes, types);
    columns.push(run.columns);
    values.push(run.values);
    run.keep = null;
    collect();
  }
  return { columns: stats(columns), values: stats(values) };
}
