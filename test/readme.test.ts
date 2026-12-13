// Verify README code examples against the compiler and documented SQL/error output.

import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { test } from "node:test";
import { ChdfError, t, tableRef } from "../src/index.ts";

const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
const example = /(?:^|\n)## Example\n([\s\S]*?)(?:\n## |$)/.exec(readme)?.[1] ?? "";
const block = (language: string): string => new RegExp("```" + language + "\\n([\\s\\S]*?)```").exec(example)?.[1] ?? "";

test("README: example query compiles to the documented SQL", async () => {
  const code = block("ts").replace(/\nbought\.bind\(/, "\nexport default bought.bind(");
  assert.match(code, /export default/, "the example should end by compiling the chain");
  const dir = new URL("../.scratch/", import.meta.url);
  mkdirSync(dir, { recursive: true });
  writeFileSync(new URL("readme-example.ts", dir), code);
  const compiled = ((await import(new URL("readme-example.ts", dir).href)) as { default: { sql: string } }).default;
  assert.equal(compiled.sql, block("sql").trim().replace(/\s*\n\s*/g, " "));
});

test("README: documented error examples match thrown ChdfErrors", () => {
  const trades = tableRef("market", "trades", { side: t.Enum("BUY", "SELL"), price: t.Float64, ts: t.DateTime64(3, "UTC"), tags: t.Array(t.String) });
  const shown = /```\n\s*(E-VALUE[\s\S]*?)```/.exec(example)?.[1]?.trim().split("\n").map((line) => line.trim()) ?? [];
  const raised = [
    () => trades.filter((r) => r.side.eq("HOLD" as never)),
    () => trades.select("prise" as never),
    // Joining on an array key is permanently refused at compile time (S27, decision 0094): the server compares arrays by raw bits.
    () => trades.join(trades, { on: "tags" }).sql(),
  ].map((attempt) => {
    try {
      attempt();
      return "no error";
    } catch (error) {
      return error instanceof ChdfError ? error.message : String(error);
    }
  });
  assert.equal(shown.length, 3);
  shown.forEach((line, i) => assert.ok(raised[i]!.startsWith(line), `${raised[i]} does not start with ${line}`));
});

test("§3.2, §4.6 [fixture]: README 5-minute quickstart compiles and type-checks against src/index.ts and generated catalog.d.ts", async () => {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join, resolve } = await import("node:path");
  const ts = (await import("ts-floor")).default;
  const { runCli } = await import("../src/cli.ts");

  const quickstart = /(?:^|\n)## 5-minute quickstart\n([\s\S]*?)(?:\n## |$)/.exec(readme)?.[1] ?? "";
  const snippet = /```ts\n([\s\S]*?)```/.exec(quickstart)?.[1] ?? "";
  assert.match(snippet, /play\.clickhouse\.com/);
  assert.match(snippet, /connect<Chdf>/);
  assert.match(snippet, /catalog<Chdf>/);
  assert.match(snippet, /\.collect\(\)/);
  assert.match(snippet, /table\.rows\(\)/);

  const dir = mkdtempSync(join(tmpdir(), "chdf-readme-qs-"));
  try {
    const ROOT = resolve(import.meta.dirname, "..");
    assert.equal(await runCli(["init", "--dir", dir, "--now", "2026-12-13T00:00:00Z"], { stdout: () => {}, stderr: () => {} }), 0);
    const queryFile = join(dir, "query.ts");
    writeFileSync(queryFile, snippet, "utf8");
    const parsed = ts.convertCompilerOptionsFromJson(
      {
        target: "ES2022",
        module: "ESNext",
        moduleResolution: "Bundler",
        strict: true,
        noEmit: true,
        allowImportingTsExtensions: true,
        skipLibCheck: true,
        typeRoots: [resolve(ROOT, "node_modules/@types")],
        types: ["node"],
        baseUrl: dir,
        paths: { "@chdf/chdf": [resolve(ROOT, "src/index.ts")] },
      },
      dir,
    );
    assert.deepEqual(parsed.errors, []);
    const program = ts.createProgram([queryFile, join(dir, "catalog.d.ts")], parsed.options);
    const diags = ts.getPreEmitDiagnostics(program, program.getSourceFile(queryFile)).map((d) =>
      ts.flattenDiagnosticMessageText(d.messageText, "\n"),
    );
    assert.deepEqual(diags, [], `README quickstart failed type-checking:\n${diags.join("\n")}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
