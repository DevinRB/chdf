// The page side of bench-browser.mjs. Bundled by esbuild into dist/bench.js as the global `E2`.

import { once, timed } from "./bench-core.mjs";

let bytes;
let types;
let held;
const collect = () => globalThis.gc?.();

export async function load(url, columnTypes) {
  const response = await fetch(url);
  bytes = new Uint8Array(await response.arrayBuffer());
  types = columnTypes;
  collect();
  return bytes.length;
}

/** The first decode in this page. Its result stays alive until drop(), so the peak includes it. */
export function cold(name) {
  held = once(name, bytes, types);
  return { columns: held.columns, values: held.values };
}

export function drop() {
  held = null;
  collect();
}

export const run = (name, plan) => timed(name, bytes, types, plan, collect);
export const hasCollector = () => typeof globalThis.gc === "function";
