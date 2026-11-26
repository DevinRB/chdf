// E1: what an editor waits for after `frame.c.` on a wide table. Writes
// results/editor.json.
//
//   node experiments/E1/editor.mjs
//
// A file that declares a table of w columns with `tableRef` and ends in `f.c.` is
// written to .scratch/, typed against spec/contracts.ts (the public types), and
// each compiler the repository pins is asked for completions at the end:
//
//   floor    TypeScript 5.0.4 (`ts-floor`): its language service, in this process.
//            `getCompletionsAtPosition` on a new service whose program was never checked
//            (cold), and again after each of five edits that type one more character (warm).
//   current  TypeScript 7 (`typescript`): its language server, `tsc --lsp --stdio`,
//            asked `textDocument/completion` the same way.
//
// This is completion latency only. What a wide catalog costs to type-check is E11.

import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { WIDTHS } from "./bench.mjs";
import { here, machine, spread, writeResult } from "./common.mjs";

const require = createRequire(import.meta.url);
const scratch = `${here}.scratch/editor/`;
mkdirSync(scratch, { recursive: true });
const contracts = `${here}../../spec/contracts.ts`;
const TYPES = ["t.Float64", "t.String", "t.UInt32", 't.DateTime64(3, "UTC")', "t.Int64", "t.Bool"];

function source(w) {
  const cols = Array.from({ length: w }, (_, i) => `  col_${String(i).padStart(4, "0")}: ${TYPES[i % TYPES.length]},`).join("\n");
  return `import { t, tableRef } from ${JSON.stringify(contracts)};\nconst f = tableRef("bench", "wide_${w}", {\n${cols}\n});\nexport const x = f.c.`;
}
const round = (s) => ({ median: Number(s.median.toFixed(1)), min: Number(s.min.toFixed(1)), max: Number(s.max.toFixed(1)) });
const options = { noEmit: true, strict: true, target: "es2022", lib: ["es2022", "dom"], types: [], allowImportingTsExtensions: true };
const out = { machine: machine(), options, widths: {} };

// ---- floor: the language service ------------------------------------------------
{
  const ts = require("ts-floor");
  out.floor = `TypeScript ${ts.version}, language service in process`;
  // The first pass warms this process up and is thrown away: the compiler is JavaScript.
  for (const w of [WIDTHS[0], ...WIDTHS]) {
    const file = `${scratch}wide_${w}.ts`;
    let text = source(w);
    let version = 1;
    writeFileSync(file, text);
    const host = {
      getScriptFileNames: () => [file],
      getScriptVersion: (name) => (name === file ? String(version) : "1"),
      getScriptSnapshot: (name) => (name === file ? ts.ScriptSnapshot.fromString(text) : ts.sys.fileExists(name) ? ts.ScriptSnapshot.fromString(ts.sys.readFile(name)) : undefined),
      getCurrentDirectory: () => scratch,
      getCompilationSettings: () => ({ noEmit: true, strict: true, target: ts.ScriptTarget.ES2022, lib: ["lib.es2022.d.ts", "lib.dom.d.ts"], types: [], allowImportingTsExtensions: true, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler }),
      getDefaultLibFileName: (o) => ts.getDefaultLibFilePath(o),
      fileExists: ts.sys.fileExists,
      readFile: ts.sys.readFile,
      readDirectory: ts.sys.readDirectory,
      directoryExists: ts.sys.directoryExists,
      getDirectories: ts.sys.getDirectories,
    };
    const service = ts.createLanguageService(host, ts.createDocumentRegistry());
    const ask = () => {
      const started = performance.now();
      const found = service.getCompletionsAtPosition(file, text.length, { triggerCharacter: "." });
      return { ms: performance.now() - started, entries: found?.entries ?? [] };
    };
    const cold = ask();
    const warm = [];
    for (const key of "col_0") {
      text += key;
      version++;
      warm.push(ask().ms);
    }
    const names = cold.entries.map((e) => e.name);
    out.widths[w] = { floor: { offered: names.filter((n) => n.startsWith("col_")).length, others: names.filter((n) => !n.startsWith("col_")).slice(0, 5), coldMs: Number(cold.ms.toFixed(1)), warmMs: round(spread(warm)) } };
    console.error(`floor ${w}`, JSON.stringify(out.widths[w].floor));
    service.dispose();
  }
}

// ---- current: the language server -------------------------------------------------
{
  const tsc = require.resolve("typescript/package.json").replace(/package\.json$/, "bin/tsc");
  out.current = `TypeScript ${require("typescript/package.json").version}, tsc --lsp --stdio`;
  writeFileSync(`${scratch}tsconfig.json`, JSON.stringify({ compilerOptions: { ...options, module: "esnext", moduleResolution: "bundler" }, include: ["*.ts"] }));
  for (const w of WIDTHS) {
    const file = `${scratch}wide_${w}.ts`;
    const uri = pathToFileURL(file).href;
    let text = source(w);
    writeFileSync(file, text);
    const server = spawn(process.execPath, [tsc, "--lsp", "--stdio"], { cwd: scratch, stdio: ["pipe", "pipe", "ignore"] });
    let buffer = Buffer.alloc(0);
    const pending = new Map();
    server.stdout.on("data", (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      for (;;) {
        const head = buffer.indexOf("\r\n\r\n");
        if (head < 0) return;
        const length = Number(/Content-Length: (\d+)/i.exec(buffer.subarray(0, head).toString())?.[1]);
        if (buffer.length < head + 4 + length) return;
        const message = JSON.parse(buffer.subarray(head + 4, head + 4 + length).toString());
        buffer = buffer.subarray(head + 4 + length);
        if (message.id !== undefined && message.method === undefined) pending.get(message.id)?.(message);
        // A request from the server (configuration, registration) is answered with nothing.
        else if (message.id !== undefined) write({ jsonrpc: "2.0", id: message.id, result: null });
      }
    });
    const write = (message) => {
      const body = JSON.stringify(message);
      server.stdin.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
    };
    let id = 0;
    const request = (method, params) =>
      new Promise((resolve, reject) => {
        const mine = ++id;
        const timer = setTimeout(() => reject(new Error(`${method}: no answer in 120 s`)), 120_000);
        pending.set(mine, (message) => (clearTimeout(timer), message.error ? reject(new Error(`${method}: ${message.error.message}`)) : resolve(message.result)));
        write({ jsonrpc: "2.0", id: mine, method, params });
      });
    const notify = (method, params) => write({ jsonrpc: "2.0", method, params });
    try {
      await request("initialize", { processId: process.pid, rootUri: pathToFileURL(scratch).href, capabilities: { textDocument: { completion: { completionItem: {} } } }, workspaceFolders: [{ uri: pathToFileURL(scratch).href, name: "e1" }] });
      notify("initialized", {});
      let version = 1;
      notify("textDocument/didOpen", { textDocument: { uri, languageId: "typescript", version, text } });
      const lines = () => text.split("\n");
      const ask = async () => {
        const position = { line: lines().length - 1, character: lines().at(-1).length };
        const started = performance.now();
        const found = await request("textDocument/completion", { textDocument: { uri }, position, context: { triggerKind: 2, triggerCharacter: "." } });
        return { ms: performance.now() - started, items: Array.isArray(found) ? found : (found?.items ?? []) };
      };
      const cold = await ask();
      const warm = [];
      for (const key of "col_0") {
        const position = { line: lines().length - 1, character: lines().at(-1).length };
        text += key;
        notify("textDocument/didChange", { textDocument: { uri, version: ++version }, contentChanges: [{ range: { start: position, end: position }, text: key }] });
        warm.push((await ask()).ms);
      }
      const names = cold.items.map((item) => item.label);
      out.widths[w].current = { offered: names.filter((n) => n.startsWith("col_")).length, others: names.filter((n) => !n.startsWith("col_")).slice(0, 5), coldMs: Number(cold.ms.toFixed(1)), warmMs: round(spread(warm)) };
    } catch (error) {
      out.widths[w].current = { notMeasured: String(error.message ?? error) };
    }
    console.error(`current ${w}`, JSON.stringify(out.widths[w].current));
    server.kill();
  }
}

writeResult("editor.json", out);
process.exit(0);
