// Decode times and peak memory in headless Chromium, through Playwright.
// Each cell (codec x rows) gets a fresh browser, so a fresh renderer process.
// The same decoders and the same timing loop as bench-node.mjs, bundled by esbuild.
//
//   node bench-browser.mjs [rows...]      writes results/chromium.json
//
// Playwright is expected to be installed on the machine; it is not a dependency
// of this experiment or of the repository.

import { createReadStream, readFileSync, statSync, writeFileSync, mkdirSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { build } from "esbuild";
import { CODECS } from "./codecs.mjs";
import { CELLS, PLAN } from "./bench-core.mjs";
import { peakRss, resetPeak, rss } from "./proc.mjs";

const here = new URL(".", import.meta.url).pathname;
const { chromium } = createRequire(import.meta.url)("playwright");
const meta = JSON.parse(readFileSync(`${here}data/meta.json`, "utf8"));
const types = meta.columns.map((c) => c.type);

await build({ entryPoints: [`${here}browser-entry.mjs`], bundle: true, minify: true, format: "iife", globalName: "E2", target: "es2022", platform: "browser", outfile: `${here}dist/bench.js`, logLevel: "silent" });

const server = createServer((request, response) => {
  const path = request.url === "/" ? null : request.url.startsWith("/data/") ? `${here}${request.url.slice(1)}` : request.url === "/bench.js" ? `${here}dist/bench.js` : undefined;
  if (path === null) return response.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html><meta charset="utf-8"><title>E2</title><script src="/bench.js"></script>`);
  if (!path || path.includes("..")) return response.writeHead(404).end();
  response.writeHead(200, { "content-type": path.endsWith(".js") ? "text/javascript" : "application/octet-stream", "content-length": statSync(path).size });
  createReadStream(path).pipe(response);
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const origin = `http://127.0.0.1:${server.address().port}`;

/** The renderer holding the page: the largest renderer of this browser once the payload is loaded. */
async function rendererPid(browser) {
  const session = await browser.newBrowserCDPSession();
  const { processInfo } = await session.send("SystemInfo.getProcessInfo");
  await session.detach();
  const renderers = processInfo.filter((p) => p.type === "renderer").map((p) => p.id);
  return renderers.sort((a, b) => rss(b) - rss(a))[0];
}

async function cell(name, n) {
  const browser = await chromium.launch({ args: ["--js-flags=--expose-gc"] });
  try {
    const page = await browser.newPage();
    const errors = [];
    page.on("pageerror", (error) => errors.push(String(error)));
    page.on("crash", () => errors.push("the page crashed"));
    await page.goto(origin);
    const payloadBytes = await page.evaluate(([url, t]) => E2.load(url, t), [`/data/${CODECS[name].format}-${n}.bin`, types]);
    const collector = await page.evaluate(() => E2.hasCollector());
    const pid = await rendererPid(browser);
    let memory = {};
    let before;
    try {
      resetPeak(pid);
      before = rss(pid);
    } catch (error) {
      memory = { memoryNote: `renderer memory not readable: ${error.message}` };
    }
    const cold = await page.evaluate((codec) => E2.cold(codec), name);
    if (before !== undefined) memory = { peakRssBytes: peakRss(pid) - before };
    await page.evaluate(() => E2.drop());
    const result = await page.evaluate(([codec, plan]) => E2.run(codec, plan), [name, PLAN[n]]);
    if (errors.length) throw new Error(errors.join("; "));
    return { codec: name, rows: +n, payloadBytes, cold, ...memory, collector, ...result };
  } finally {
    await browser.close().catch(() => {});
  }
}

const sizes = process.argv.slice(2).map(Number).filter(Boolean);
const cells = [];
let version;
{
  const browser = await chromium.launch();
  version = browser.version();
  await browser.close();
}
for (const n of sizes.length ? sizes : Object.keys(PLAN)) {
  for (const name of CELLS) {
    try {
      const result = await cell(name, n);
      cells.push(result);
      console.log(`${name} ${n}: columns ${result.columns.median} ms, values ${result.values.median} ms [${result.values.min}..${result.values.max}], peak ${result.peakRssBytes === undefined ? "?" : (result.peakRssBytes / 2 ** 20).toFixed(0) + " MiB"}`);
    } catch (error) {
      cells.push({ codec: name, rows: +n, failed: String(error.message).split("\n")[0] });
      console.log(`${name} ${n}: FAILED ${cells.at(-1).failed}`);
    }
  }
}
server.close();
mkdirSync(`${here}results/`, { recursive: true });
writeFileSync(`${here}results/chromium.json`, JSON.stringify({ runtime: `Chromium ${version} headless, Playwright ${createRequire(import.meta.url)("playwright/package.json").version}`, flags: "--js-flags=--expose-gc", plan: PLAN, cells }, null, 2) + "\n");
