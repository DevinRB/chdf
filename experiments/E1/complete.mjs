// E1: asks each runtime's own completer about the namespaces, and records what it
// offered, how long it took and what it did. Writes results/complete.json.
//
//   node experiments/E1/complete.mjs                      every runtime this machine has
//   node experiments/E1/complete.mjs node chromium        some of: node | chromium | firefox
//
// The completers, and how each is reached:
//
//   node-repl        `repl.start(...).completer(line, callback)`: the function Tab calls in
//                    Node's REPL. One question is also asked by typing it and pressing Tab.
//   node-inspector   the DevTools console's calls (cdp.mjs) over the inspector WebSocket of a
//                    second Node process: what Chrome DevTools attached to Node would send.
//   chromium         the same calls over a CDP session of a page in headless Chromium.
//   firefox          the `autocomplete` request of Firefox's web console actor, over the
//                    Remote Debugging Protocol (rdp.mjs): the request the Firefox console
//                    sends as a person types.
//
// For every question: the instruments of subjects.mjs are read, the completer is asked
// seven times, and the instruments are read again.

import { spawn } from "node:child_process";
import repl from "node:repl";
import { PassThrough } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import util from "node:util";
import { devtoolsComplete, devtoolsPrint, liveInstances } from "./cdp.mjs";
import { bundle, firefoxBinary, here, machine, playwright, readResult, spread, writeResult } from "./common.mjs";
import { firefox } from "./rdp.mjs";
import { difference, questions, verdict } from "./subjects.mjs";

const wanted = process.argv.slice(2);
const want = (name) => wanted.length === 0 || wanted.includes(name);
const REPEATS = 7;
const script = await bundle();
const SETUP = "globalThis.__s = globalThis.E1.subjects(); Object.assign(globalThis, globalThis.__s.values); 0";

// The subjects are needed here too, for their names: the same deterministic construction.
(0, eval)(script);
(0, eval)(SETUP);
const names = globalThis.__s.names;
const asked = [
  ...questions(names),
  { subject: "f400", text: "f400.", form: "dot", expected: null },
  { subject: "f400.c", text: "f400.c.", form: "dot", expected: questions({ c400: names.c400 })[0].expected },
  { subject: "db300", text: "db300.", form: "dot", expected: ["db_00"] },
  { subject: "db3000.db_00.table_0001.c", text: "db3000.db_00.table_0001.c.", form: "dot", expected: Object.keys(globalThis.db3000.db_00.table_0001.c) },
];
const PRINTED = ["c400", "g400", "p400", "pl400", "c1600", "db3000.db_00"];

/** Splits a question into what the DevTools front end passes on: the object expression, the quote, the typed prefix. */
function parts(text) {
  const bracket = text.lastIndexOf("[");
  if (bracket >= 0 && bracket > text.lastIndexOf(".")) return { expression: text.slice(0, bracket), quoted: text[bracket + 1] ?? "'", prefix: "" };
  const dot = text.lastIndexOf(".");
  return { expression: text.slice(0, dot), quoted: undefined, prefix: text.slice(dot + 1) };
}

const round = (s) => ({ median: Number(s.median.toFixed(2)), min: Number(s.min.toFixed(2)), max: Number(s.max.toFixed(2)) });

async function examine(runtime) {
  const rows = [];
  const protocol = {};
  for (const question of asked) {
    const before = await runtime.reading();
    const times = [];
    let answer;
    for (let i = 0; i < REPEATS; i++) {
      const started = performance.now();
      answer = await runtime.complete(question);
      times.push(performance.now() - started);
    }
    const effects = difference(before, await runtime.reading());
    const { names: offered, calls, ...detail } = answer;
    if (calls) protocol[question.form] ??= calls;
    const quiet = Object.keys(effects.probes).length + Object.keys(effects.env).length + effects.broken.length === 0;
    rows.push({
      text: question.text,
      form: question.form,
      ...(question.expected ? verdict(offered, question.expected) : { offered: offered.length, offeredNames: offered }),
      ms: round(spread(times)),
      effects: quiet ? "none" : effects,
      ...detail,
    });
  }
  const printed = [];
  for (const expression of PRINTED) {
    const before = await runtime.reading();
    const started = performance.now();
    const shown = await runtime.print(expression);
    const ms = performance.now() - started;
    const effects = difference(before, await runtime.reading());
    const quiet = Object.keys(effects.probes).length + Object.keys(effects.env).length + effects.broken.length === 0;
    printed.push({ expression, ms: Number(ms.toFixed(2)), shown, effects: quiet ? "none" : effects });
  }
  // The instruments must be able to see something: read one column of each lazy namespace.
  const before = await runtime.reading();
  await runtime.touch();
  const control = difference(before, await runtime.reading());
  return { ...(Object.keys(protocol).length ? { protocol } : {}), rows, printed, control };
}

const out = { machine: machine(), repeats: REPEATS, runtimes: readResult("complete.json").runtimes ?? {} };
const withLive = (text, more) => JSON.stringify({ ...JSON.parse(text), env: { ...JSON.parse(text).env, ...more } });

// ---- Node ----------------------------------------------------------------------
if (want("node")) {
  console.error("node: repl");
  const server = repl.start({ input: new PassThrough(), output: new PassThrough(), terminal: false, useGlobal: true, prompt: "" });
  const ask = (line) => new Promise((resolve, reject) => server.completer(line, (error, result) => (error ? reject(error) : resolve(result))));
  const replRuntime = {
    reading: async () => globalThis.__s.reading(),
    touch: async () => globalThis.__s.touch(),
    async complete(question) {
      const [list, fragment] = await ask(question.text);
      const { expression } = parts(question.text);
      // The REPL answers with whole expressions, `c50.col_0000`, in groups divided by "".
      const lead = `${expression}.`;
      return { names: list.filter((item) => item !== "").map((item) => (item.startsWith(lead) ? item.slice(lead.length) : item)), fragment, groups: list.filter((item) => item === "").length + 1 };
    },
    // What the REPL prints for a value.
    print: async (expression) => util.inspect((0, eval)(expression)).slice(0, 200),
  };
  out.runtimes["node-repl"] = { version: `Node ${process.version} (V8 ${process.versions.v8})`, how: "repl.REPLServer.completer", ...(await examine(replRuntime)) };
  server.close();

  // The same question by keystrokes, in a REPL that believes it has a terminal.
  const input = new PassThrough();
  const output = new PassThrough();
  let screen = "";
  output.on("data", (chunk) => (screen += chunk));
  const typed = repl.start({ input, output, terminal: true, useGlobal: true, prompt: "> ", preview: true });
  const beforeTyping = globalThis.__s.reading();
  input.write("c1600.th");
  await sleep(300);
  input.write("\t");
  await sleep(1500);
  out.runtimes["node-repl"].typed = { keys: "c1600.th<Tab>", line: typed.line, effects: difference(beforeTyping, globalThis.__s.reading()) };
  typed.close();

  console.error("node: inspector");
  // Another Node process, with a debugger attached from outside, as DevTools attaches.
  const child = spawn(process.execPath, ["--inspect=127.0.0.1:0", `${here}inspected.mjs`], { stdio: ["ignore", "ignore", "pipe"] });
  const url = await new Promise((resolve, reject) => {
    let text = "";
    let address;
    child.stderr.on("data", (chunk) => {
      text += chunk;
      address ??= /ws:\/\/\S+/.exec(text)?.[0];
      if (address && text.includes("E1 ready")) resolve(address);
    });
    child.once("exit", () => reject(new Error(`the inspected process stopped: ${text}`)));
  });
  const socket = new WebSocket(url);
  await new Promise((resolve, reject) => {
    socket.onopen = resolve;
    socket.onerror = reject;
  });
  const pending = new Map();
  let nextId = 0;
  socket.onmessage = (message) => {
    const packet = JSON.parse(message.data);
    const waiting = pending.get(packet.id);
    if (!waiting) return;
    pending.delete(packet.id);
    if (packet.error) waiting.reject(new Error(packet.error.message));
    else waiting.resolve(packet.result);
  };
  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = ++nextId;
      pending.set(id, { resolve, reject });
      socket.send(JSON.stringify({ id, method, params }));
    });
  const value = async (expression) => (await send("Runtime.evaluate", { expression, returnByValue: true })).result.value;
  out.runtimes["node-inspector"] = {
    version: `Node ${process.version} (V8 ${process.versions.v8})`,
    how: "the DevTools console's CDP calls, over the inspector WebSocket of a second Node process",
    ...(await examine(cdpRuntime(send, () => value("globalThis.__s.reading()"), () => value("globalThis.__s.touch()")))),
  };
  socket.close();
  child.removeAllListeners("exit");
  child.kill();
}

function cdpRuntime(send, read, touch) {
  return {
    reading: async () => withLive(await read(), { liveExpressions: await liveInstances(send, "globalThis.E1.Ex.prototype") }),
    touch,
    async complete(question) {
      const { expression, quoted, prefix } = parts(question.text);
      const answer = await devtoolsComplete(send, expression, quoted);
      // The front end filters by what has been typed; so does this.
      return { ...answer, names: answer.names.filter((name) => name.startsWith(prefix)), calls: answer.calls.join(", ") };
    },
    async print(expression) {
      const shown = await devtoolsPrint(send, expression);
      const preview = shown.result?.preview;
      return { description: shown.result?.description, previewProperties: preview?.properties?.length, overflow: preview?.overflow, firstProperties: preview?.properties?.slice(0, 3).map((p) => `${p.name}: ${p.type}${p.value ? ` ${p.value}` : ""}`) };
    },
  };
}

// ---- Chromium ---------------------------------------------------------------------
if (want("chromium")) {
  const pw = playwright();
  if (!pw) console.error("chromium: skipped, playwright is not installed on this machine");
  else {
    console.error("chromium: running");
    const browser = await pw.chromium.launch();
    const page = await browser.newPage();
    page.setDefaultTimeout(0);
    let requests = 0;
    page.on("request", () => requests++);
    await page.addScriptTag({ content: script });
    await page.evaluate(SETUP);
    const cdp = await page.context().newCDPSession(page);
    const send = (method, params) => cdp.send(method, params);
    const read = async () => withLive(await page.evaluate("globalThis.__s.reading()"), { pageRequests: requests });
    const userAgent = await page.evaluate("navigator.userAgent");
    out.runtimes.chromium = {
      version: `Chromium ${browser.version()} headless (Playwright ${pw.version})`,
      userAgent,
      how: "the DevTools console's CDP calls over a CDP session of the page",
      ...(await examine(cdpRuntime(send, read, () => page.evaluate("globalThis.__s.touch()")))),
    };
    await browser.close();
  }
}

// ---- Firefox ----------------------------------------------------------------------
if (want("firefox")) {
  const binary = firefoxBinary();
  if (!binary) console.error("firefox: skipped, no build at E1_FIREFOX or experiments/E1/.scratch/firefox/firefox");
  else {
    console.error("firefox: running");
    const ff = await firefox(binary, "about:blank");
    try {
      await ff.evaluate(`${script}; 0`);
      await ff.evaluate(SETUP);
      const userAgent = (await ff.evaluate("navigator.userAgent")).result;
      const text = async (expression) => {
        const { result } = await ff.evaluate(expression);
        if (typeof result === "string") return result;
        // A long string arrives as a handle with its first part: read it in pieces.
        let all = "";
        for (let at = 0; at < result.length; at += 5000) all += (await ff.evaluate(`(${expression}).slice(${at}, ${at + 5000})`)).result;
        return all;
      };
      const runtime = {
        reading: async () => withLive(await text("globalThis.__s.reading()"), { pageRequests: Number((await ff.evaluate("performance.getEntriesByType('resource').length")).result) }),
        touch: () => ff.evaluate("globalThis.__s.touch()"),
        async complete(question) {
          const answer = await ff.autocomplete(question.text);
          const unquote = (match) => (answer.isElementAccess && /^["'`]/.test(match) ? JSON.parse(`"${match.slice(1, -1)}"`) : match);
          return { names: (answer.matches ?? []).map(unquote), matchProp: answer.matchProp, isElementAccess: answer.isElementAccess, isUnsafeGetter: answer.isUnsafeGetter, getterPath: answer.getterPath };
        },
        async print(expression) {
          // What the console sends on Enter, and before it what it sends while typing (`eager`).
          const eager = await ff.evaluate(expression, { eager: true });
          const shown = await ff.evaluate(expression);
          const preview = shown.result?.preview;
          return { class: shown.result?.class, ownPropertiesLength: preview?.ownPropertiesLength, previewProperties: preview?.ownProperties ? Object.keys(preview.ownProperties).length : undefined, eagerClass: eager.result?.class ?? typeof eager.result };
        },
      };
      out.runtimes.firefox = { version: `Firefox ${/Firefox\/([\d.]+)/.exec(userAgent)?.[1]} headless`, userAgent, how: "the web console actor's `autocomplete` request over the Remote Debugging Protocol", ...(await examine(runtime)) };
    } finally {
      await ff.close();
    }
  }
}

writeResult("complete.json", out);
process.exit(0);
