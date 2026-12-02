// The README's example is run, not trusted: its code block is executed and its
// SQL block is compared with what the compiler returns.

import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { test } from "node:test";
import { ChdfError, t, tableRef } from "../src/index.ts";

const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
const block = (language: string): string => new RegExp("```" + language + "\\n([\\s\\S]*?)```").exec(readme)?.[1] ?? "";

test("README: the example compiles to the SQL shown", async () => {
  const code = block("ts").replace(/\nbought\.bind\(/, "\nexport default bought.bind(");
  assert.match(code, /export default/, "the example ends by compiling the chain");
  const dir = new URL("../.scratch/", import.meta.url);
  mkdirSync(dir, { recursive: true });
  writeFileSync(new URL("readme-example.ts", dir), code);
  const compiled = ((await import(new URL("readme-example.ts", dir).href)) as { default: { sql: string } }).default;
  assert.equal(compiled.sql, block("sql").trim().replace(/\s*\n\s*/g, " "));
});

test("README: the errors shown are the errors raised", () => {
  const trades = tableRef("market", "trades", { side: t.Enum("BUY", "SELL"), price: t.Float64, ts: t.DateTime64(3, "UTC"), tags: t.Array(t.String) });
  const shown = /```\n\s*(E-VALUE[\s\S]*?)```/.exec(readme)?.[1]?.trim().split("\n").map((line) => line.trim()) ?? [];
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
