// E7: runs the benchmark in Node and in headless Chromium, and writes what it
// measured to results/bench.json.
//
//   node experiments/E7/run.mjs            both runtimes
//   node experiments/E7/run.mjs node       one of them: node | chromium
//
// Playwright is not a dependency of this repository. It is looked up where the
// machine has it (`require("playwright")`); without it the Chromium run is
// skipped, and says so.

import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import { build } from "esbuild";

const here = new URL(".", import.meta.url).pathname;
const wanted = process.argv.slice(2);
const want = (name) => wanted.length === 0 || wanted.includes(name);
const options = { batchMs: 120, rounds: 9 };

const bundle = await build({ entryPoints: [`${here}browser-entry.mjs`], bundle: true, format: "iife", target: "es2022", platform: "neutral", write: false, logLevel: "silent" });
const script = bundle.outputFiles[0].text;

const cpu = readFileSync("/proc/cpuinfo", "utf8");
const machine = {
  cpu: /^model name\s*:\s*(.+)$/m.exec(cpu)?.[1] ?? os.cpus()[0]?.model,
  logicalCores: os.cpus().length,
  memoryGiB: Math.round(os.totalmem() / 2 ** 30),
  os: `${os.type()} ${os.release()} ${os.arch()}`,
  hypervisor: /^flags\s*:.*\bhypervisor\b/m.test(cpu),
  commit: execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd: here }).toString().trim(),
  date: new Date().toISOString().slice(0, 10),
};

const out = { machine, options, runtimes: {} };
try {
  Object.assign(out.runtimes, JSON.parse(readFileSync(`${here}results/bench.json`, "utf8")).runtimes);
} catch {
  // No earlier run to keep the other runtime from.
}

if (want("node")) {
  console.error("node: running");
  (0, eval)(script);
  out.runtimes.node = { version: `Node ${process.version} (V8 ${process.versions.v8})`, ...globalThis.E7(options) };
}

if (want("chromium")) {
  let chromium;
  try {
    ({ chromium } = createRequire(import.meta.url)("playwright"));
  } catch {
    console.error("chromium: skipped, playwright is not installed on this machine");
  }
  if (chromium) {
    console.error("chromium: running");
    const browser = await chromium.launch();
    const page = await browser.newPage();
    page.setDefaultTimeout(0);
    await page.addScriptTag({ content: script });
    const result = await page.evaluate((o) => ({ userAgent: navigator.userAgent, crossOriginIsolated: globalThis.crossOriginIsolated, ...globalThis.E7(o) }), options);
    out.runtimes.chromium = { version: `Chromium ${browser.version()} headless (Playwright ${createRequire(import.meta.url)("playwright/package.json").version})`, ...result };
    await browser.close();
  }
}

mkdirSync(`${here}results`, { recursive: true });
writeFileSync(`${here}results/bench.json`, `${JSON.stringify(out, null, 1)}\n`);
console.error("wrote results/bench.json. Tables: node experiments/E7/report.mjs");
