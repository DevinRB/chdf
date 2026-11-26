// E1: what every script here shares: the bundle, the machine, the browsers.
//
// Playwright and Firefox are not dependencies of this repository. Playwright is
// looked up where the machine has it; Firefox is whatever build E1_FIREFOX
// points at. Without one, that runtime is skipped, and the script says so.

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import { build } from "esbuild";

export const here = new URL(".", import.meta.url).pathname;

export async function bundle() {
  const out = await build({ entryPoints: [`${here}entry.mjs`], bundle: true, format: "iife", target: "es2022", platform: "neutral", write: false, logLevel: "silent" });
  return out.outputFiles[0].text;
}

export function machine() {
  const cpu = readFileSync("/proc/cpuinfo", "utf8");
  return {
    cpu: /^model name\s*:\s*(.+)$/m.exec(cpu)?.[1] ?? os.cpus()[0]?.model,
    logicalCores: os.cpus().length,
    memoryGiB: Math.round(os.totalmem() / 2 ** 30),
    os: `${os.type()} ${os.release()} ${os.arch()}`,
    hypervisor: /^flags\s*:.*\bhypervisor\b/m.test(cpu),
    loadAverage: os.loadavg().map((x) => Number(x.toFixed(1))),
    commit: execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd: here }).toString().trim(),
    date: new Date().toISOString().slice(0, 10),
  };
}

export function playwright() {
  try {
    const require = createRequire(import.meta.url);
    return { chromium: require("playwright").chromium, version: require("playwright/package.json").version };
  } catch {
    return undefined;
  }
}

export function firefoxBinary() {
  const path = process.env.E1_FIREFOX ?? `${here}.scratch/firefox/firefox`;
  return existsSync(path) ? path : undefined;
}

/** Reads results/<name>, or `fallback` when there is none yet. */
export function readResult(name, fallback = {}) {
  try {
    return JSON.parse(readFileSync(`${here}results/${name}`, "utf8"));
  } catch {
    return fallback;
  }
}

/** JSON kept small: four significant figures, and one line for anything nested deeper than `depth`. */
function compact(value, depth, indent = "") {
  if (typeof value === "number") return String(Number.isInteger(value) ? value : Number(value.toPrecision(4)));
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  const entries = Array.isArray(value) ? value.map((v) => [undefined, v]) : Object.entries(value).filter(([, v]) => v !== undefined);
  const [open, close] = Array.isArray(value) ? "[]" : "{}";
  const cell = ([key, v], inner, next) => `${key === undefined ? "" : `${JSON.stringify(key)}:${inner ? " " : ""}`}${compact(v, next, `${indent} `)}`;
  if (depth <= 0 || entries.length === 0) return `${open}${entries.map((e) => cell(e, false, 0)).join(",")}${close}`;
  return `${open}\n${entries.map((e) => `${indent} ${cell(e, true, depth - 1)}`).join(",\n")}\n${indent}${close}`;
}

export function writeResult(name, value, depth = 4) {
  mkdirSync(`${here}results`, { recursive: true });
  writeFileSync(`${here}results/${name}`, `${compact(value, depth)}\n`);
  console.error(`wrote results/${name}`);
}

export const median = (values) => [...values].sort((a, b) => a - b)[values.length >> 1];
export const spread = (values) => ({ median: median(values), min: Math.min(...values), max: Math.max(...values) });
