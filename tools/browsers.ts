// The L1, L2 and L10 fixtures of the builder surface (test/builders.ts), run on
// the library as a browser gets it: one bundle, evaluated in Node, in headless
// Chromium and in headless Firefox.
//
//   npm run browsers               every runtime this machine has, as a table
//   npm run browsers -- --record   and write what was found to experiments/A4/results/browsers.json
//
// This is not a gate, and cannot be one: the CI runners have no browsers, and the
// gates are meant to take seconds. It is a run a person or an agent makes and
// records, as the experiments are (experiments/A4/README.md says when it was last
// made and on what). The same fixtures run in Node on every commit, in
// test/builders.test.ts.
//
// Neither browser is a dependency. Playwright is looked up where the machine has
// it. Firefox is the build CHDF_FIREFOX (or E1_FIREFOX) names, or
// experiments/E1/.scratch/firefox/firefox, driven over its remote debugging
// protocol by the client experiment E1 wrote. A runtime that is absent is
// skipped, and the table says so.

import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { build } from "esbuild";

interface Found {
  readonly L1: string[];
  readonly L2: string[];
  readonly L10: string[];
  /** The controls of L10 that were caught: builders that each need one forbidden thing. */
  readonly caught: string[];
  /** Forbidden names this runtime would not let the check replace, so that it could not see them touched. */
  readonly unguarded: string[];
  readonly frames: number;
}
interface Row {
  readonly runtime: string;
  readonly version: string;
  readonly found?: Found;
  readonly skipped?: string;
}

const CONTROLS = 9;
const root = new URL("../", import.meta.url);

/** The library and the fixtures as one script that leaves `chdfLaws()` on the global object. */
async function bundle(): Promise<string> {
  const out = await build({
    stdin: { contents: 'import { laws } from "./test/builders.ts";\nglobalThis.chdfLaws = laws;\n', resolveDir: root.pathname, loader: "ts" },
    bundle: true,
    format: "iife",
    target: "es2022",
    platform: "browser",
    write: false,
    logLevel: "silent",
  });
  return out.outputFiles[0]!.text;
}

async function inNode(script: string): Promise<Row> {
  // Indirect eval: the bundle is evaluated as a script, in this process, as a page would evaluate it.
  (0, eval)(script);
  const found = await (globalThis as unknown as { chdfLaws(): Promise<Found> }).chdfLaws();
  return { runtime: "Node", version: `${process.version} (V8 ${process.versions.v8})`, found };
}

async function inChromium(script: string, url: string): Promise<Row> {
  let playwright: { chromium: { launch(): Promise<any> } };
  try {
    playwright = createRequire(import.meta.url)("playwright") as typeof playwright;
  } catch {
    return { runtime: "Chromium", version: "", skipped: "Playwright is not installed on this machine" };
  }
  const browser = await playwright.chromium.launch();
  try {
    const page = await browser.newPage();
    await page.goto(url);
    await page.addScriptTag({ content: script });
    const found = (await page.evaluate("globalThis.chdfLaws()")) as Found;
    return { runtime: "Chromium", version: `${browser.version()}, headless`, found };
  } finally {
    await browser.close();
  }
}

async function inFirefox(script: string, url: string): Promise<Row> {
  const binary = [process.env["CHDF_FIREFOX"], process.env["E1_FIREFOX"], new URL("experiments/E1/.scratch/firefox/firefox", root).pathname].find((path) => path && existsSync(path));
  if (!binary) return { runtime: "Firefox", version: "", skipped: "no build at CHDF_FIREFOX, E1_FIREFOX or experiments/E1/.scratch/firefox/firefox" };
  const client = new URL("experiments/E1/rdp.mjs", root).href;
  const { firefox } = (await import(client)) as { firefox(binary: string, url: string): Promise<{ evaluate(text: string): Promise<{ result: unknown }>; close(): Promise<void> }> };
  const page = await firefox(binary, url);
  try {
    // Through the web console actor, which is where a person would paste it.
    await page.evaluate(`${script}; 0`);
    const version = String((await page.evaluate("navigator.userAgent")).result);
    await page.evaluate("globalThis.chdfLaws().then((found) => { globalThis.__laws = JSON.stringify(found); }, (error) => { globalThis.__laws = JSON.stringify({ L1: [String(error)], L2: [], L10: [], caught: [], unguarded: [], frames: 0 }); }); 0");
    let length = 0;
    for (let attempt = 0; attempt < 600 && !length; attempt++) {
      length = Number((await page.evaluate("(globalThis.__laws ?? '').length")).result);
      if (!length) await new Promise((resolve) => setTimeout(resolve, 100));
    }
    let text = "";
    // A long string comes back as a handle, so it is read in pieces that do not.
    for (let at = 0; at < length; at += 5000) text += String((await page.evaluate(`globalThis.__laws.slice(${at}, ${at + 5000})`)).result);
    return { runtime: "Firefox", version: `${/Firefox\/([\d.]+)/.exec(version)?.[1] ?? version}, headless, over its remote debugging protocol`, found: JSON.parse(text) as Found };
  } finally {
    await page.close();
  }
}

const verdict = (wrong: readonly string[]): string => (wrong.length ? `FAIL (${wrong.length})` : "pass");

const script = await bundle();
// A page with an origin of its own, so that storage exists to be taken away.
const server = createServer((_, response) => response.writeHead(200, { "content-type": "text/html" }).end("<!doctype html><title>chdf</title>"));
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;

const rows: Row[] = [];
try {
  rows.push(await inNode(script));
  rows.push(await inChromium(script, url));
  rows.push(await inFirefox(script, url));
} finally {
  server.close();
}

const table = [
  "| Runtime | Plans built | L1 | L2 | L10 | Controls caught | Not replaceable |",
  "| :-- | --: | :-- | :-- | :-- | --: | :-- |",
  ...rows.map(({ runtime, version, found, skipped }) =>
    found
      ? `| ${runtime} ${version} | ${found.frames} | ${verdict(found.L1)} | ${verdict(found.L2)} | ${verdict(found.L10)} | ${found.caught.length} of ${CONTROLS} | ${found.unguarded.join(", ") || "none"} |`
      : `| ${runtime} | | skipped | skipped | skipped | | ${skipped} |`,
  ),
];
console.log(table.join("\n"));
for (const { runtime, found } of rows) for (const [law, wrong] of Object.entries({ L1: found?.L1 ?? [], L2: found?.L2 ?? [], L10: found?.L10 ?? [] })) for (const line of wrong) console.log(`${runtime} ${law}: ${line}`);

if (process.argv.includes("--record")) {
  const dir = new URL("experiments/A4/results/", root);
  mkdirSync(dir, { recursive: true });
  writeFileSync(new URL("browsers.json", dir), `${JSON.stringify({ date: new Date().toISOString().slice(0, 10), bundleBytes: script.length, rows }, null, 2)}\n`);
  writeFileSync(new URL("browsers.md", dir), `${table.join("\n")}\n`);
}

const failed = rows.some(({ found }) => found && (found.L1.length || found.L2.length || found.L10.length || found.caught.length !== CONTROLS));
process.exitCode = failed ? 1 : 0;
