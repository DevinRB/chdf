// E1: runs the timing benchmark in Node, headless Chromium and headless Firefox,
// and writes what it measured to results/bench.json.
//
//   node experiments/E1/run.mjs                 every runtime this machine has
//   node experiments/E1/run.mjs node firefox    some of them: node | chromium | firefox
//   E1_FIREFOX=/path/to/firefox node experiments/E1/run.mjs firefox
//   E1_OUT=bench-before.json node experiments/E1/run.mjs node     another file under results/

import { bundle, firefoxBinary, machine, playwright, readResult, writeResult } from "./common.mjs";
import { firefox } from "./rdp.mjs";

const wanted = process.argv.slice(2);
const want = (name) => wanted.length === 0 || wanted.includes(name);
const options = { batchMs: Number(process.env.E1_BATCH_MS ?? 120), rounds: Number(process.env.E1_ROUNDS ?? 9) };
const file = process.env.E1_OUT ?? "bench.json";
const script = await bundle();

const out = { machine: machine(), options, runtimes: readResult(file).runtimes ?? {} };

if (want("node")) {
  console.error("node: running");
  (0, eval)(script);
  out.runtimes.node = { version: `Node ${process.version} (V8 ${process.versions.v8})`, load: machine().loadAverage, ...globalThis.E1.runBench(options) };
}

if (want("chromium")) {
  const pw = playwright();
  if (!pw) console.error("chromium: skipped, playwright is not installed on this machine");
  else {
    console.error("chromium: running");
    const browser = await pw.chromium.launch();
    const page = await browser.newPage();
    page.setDefaultTimeout(0);
    await page.addScriptTag({ content: script });
    const result = await page.evaluate((o) => ({ userAgent: navigator.userAgent, crossOriginIsolated: globalThis.crossOriginIsolated, ...globalThis.E1.runBench(o) }), options);
    out.runtimes.chromium = { version: `Chromium ${browser.version()} headless (Playwright ${pw.version})`, load: machine().loadAverage, ...result };
    await browser.close();
  }
}

if (want("firefox")) {
  const binary = firefoxBinary();
  if (!binary) console.error("firefox: skipped, no build at E1_FIREFOX or experiments/E1/.scratch/firefox/firefox");
  else {
    console.error("firefox: running");
    const ff = await firefox(binary, "about:blank");
    try {
      // Through the web console actor, which is where a person would paste it.
      await ff.evaluate(`${script}; 0`);
      const userAgent = (await ff.evaluate("navigator.userAgent")).result;
      const length = (await ff.evaluate(`globalThis.__e1 = JSON.stringify(globalThis.E1.runBench(${JSON.stringify(options)})); globalThis.__e1.length`)).result;
      let text = "";
      // A long string comes back as a handle, so it is read in pieces that do not.
      for (let at = 0; at < length; at += 5000) text += (await ff.evaluate(`globalThis.__e1.slice(${at}, ${at + 5000})`)).result;
      out.runtimes.firefox = { version: `Firefox ${/Firefox\/([\d.]+)/.exec(userAgent)?.[1]} headless, through the Remote Debugging Protocol`, userAgent, load: machine().loadAverage, ...JSON.parse(text) };
    } finally {
      await ff.close();
    }
  }
}

writeResult(file, out);
console.error("Tables: node experiments/E1/report.mjs");
