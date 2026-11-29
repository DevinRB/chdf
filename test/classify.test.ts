// Classified strings: the four grammars a string must pass to reach SQL text
// (spec §3.1 rule 8, L8), against the injection corpus.

import assert from "node:assert/strict";
import { test } from "node:test";
import { fnName, ident, paramName, typeText } from "../src/classify.ts";
import { ChdfError, aggFn, build, fn, param, t, tableRef } from "../src/index.ts";
import { quote } from "../src/sql.ts";
import { corpus } from "./corpus.ts";
import { trades } from "./fixture.ts";

const code = (fn: () => unknown): string => {
  try {
    fn();
  } catch (error) {
    if (error instanceof ChdfError) return error.code;
    throw error;
  }
  return "no error";
};

/** A backtick-quoted name read the way the server reads one: the name, and where the token ended. */
function readQuoted(sql: string): { name: string; end: number } | null {
  if (sql[0] !== "`") return null;
  let name = "";
  for (let i = 1; i < sql.length; i++) {
    if (sql[i] === "\\") name += sql[++i] ?? "";
    else if (sql[i] === "`") return { name, end: i + 1 };
    else name += sql[i];
  }
  return null;
}

test("L8 [fixture]: §3.1 rule 8: the function, parameter and type grammars reject the injection corpus", () => {
  for (const entry of corpus) {
    const shown = JSON.stringify(entry);
    assert.equal(code(() => fnName(entry)), "E-NAME", `function name ${shown}`);
    assert.equal(code(() => paramName(entry)), "E-NAME", `parameter name ${shown}`);
    assert.equal(code(() => typeText(entry)), "E-TYPE", `type ${shown}`);
  }
});

test("L8 [fixture]: §3.1 rule 8: an identifier from the corpus is refused, or quoted into one token that reads back as itself", () => {
  let quoted = 0;
  for (const entry of corpus) {
    const shown = JSON.stringify(entry);
    if (code(() => ident(entry)) === "E-NAME") {
      assert.equal(code(() => quote(entry)), "E-NAME", `${shown} is not a name, so it is not quoted either`);
      continue;
    }
    const sql = quote(entry);
    assert.deepEqual(readQuoted(sql), { name: entry, end: sql.length }, `${shown} quoted as ${sql}`);
    quoted++;
  }
  // What is refused: nothing, a NUL, and text with no UTF-8 encoding. Everything else is a name.
  assert.deepEqual(corpus.filter((entry) => code(() => ident(entry)) === "E-NAME"), ["", "x\0", "\ud800", "x\udfff"]);
  assert.equal(quoted, corpus.length - 4);
});

test("L8 [fixture]: the grammars refuse what is not a string", () => {
  for (const value of [undefined, null, 1, {}, ["x"], Symbol.iterator]) {
    assert.equal(code(() => ident(value)), "E-NAME");
    assert.equal(code(() => fnName(value)), "E-NAME");
    assert.equal(code(() => paramName(value)), "E-NAME");
    assert.equal(code(() => typeText(value)), "E-TYPE");
  }
});

test("L8 [fixture]: §3.1 rule 8: the corpus cannot enter through the public surface", () => {
  for (const entry of corpus) {
    const shown = JSON.stringify(entry);
    assert.equal(code(() => param(entry)), "E-NAME", `param(${shown})`);
    assert.equal(code(() => param.optional(entry, t.String)), "E-NAME", `param.optional(${shown})`);
    assert.equal(code(() => t.opaque(entry)), "E-TYPE", `t.opaque(${shown})`);
    // A time-zone name has a grammar of its own, wider than a word. What it lets through is still one type.
    if (code(() => t.DateTime(entry)) !== "E-TYPE") assert.equal(typeText(t.DateTime(entry).text), `DateTime('${entry}')`);
    assert.equal(code(() => build.fnName(entry)), "E-NAME", `build.fnName(${shown})`);
    // A server function is named by a word: anything else is no property of fn or aggFn (§5.5).
    assert.equal(code(() => (fn as unknown as Record<string, unknown>)[entry]), "E-NAME", `fn[${shown}]`);
    assert.equal(code(() => (aggFn as unknown as Record<string, unknown>)[entry]), "E-NAME", `aggFn[${shown}]`);
    // As a value it is a parameter, whatever it holds: the SQL text is the same for every entry.
    if (code(() => trades.filter((r) => r.symbol.eq(entry))) === "no error") {
      const q = trades.filter((r) => r.symbol.eq(entry)).sql();
      assert.equal(q.sql, trades.filter((r) => r.symbol.eq("SPY")).sql().sql, `the value ${shown} is not in the SQL text`);
      assert.equal(q.params[0]?.value, entry);
    }
  }
  assert.equal(build.ident("http.route"), "http.route");
  assert.equal(build.fnName("toStartOfInterval"), "toStartOfInterval");
  assert.equal(code(() => build.ident("")), "E-NAME");
});

test("L8 [fixture]: every type the builder can write passes the type grammar, and so do the server's own spellings", () => {
  const hostile = corpus.filter((entry) => entry !== "");
  const built = [
    ...Object.values(t).filter((value) => typeof value === "object"),
    t.Decimal(76, 38), t.FixedString(16), t.DateTime(), t.DateTime("Europe/Berlin"), t.DateTime64(9, "Etc/GMT+5"), t.DateTime64(3),
    t.Enum("BUY", "SELL"), t.Enum(...(hostile as [string, ...string[]])), t.Hint("a", "b"),
    t.Nullable(t.Decimal(18, 4)), t.LowCardinality(t.Nullable(t.String)), t.Array(t.Nullable(t.DateTime64(3, "UTC"))), t.Map(t.String, t.Array(t.UInt8)),
  ];
  for (const type of built) assert.equal(typeText(type.text), type.text);
  for (const text of [
    "JSON", "Tuple(Int8, String)", "Tuple(a Int8, b Nullable(String))", "Nested(id UInt32, tags Array(String))", "Variant(String, UInt8)",
    "AggregateFunction(quantiles(0.5, 0.9), UInt64)", "SimpleAggregateFunction(sum, Float64)", "Enum16('a' = -1, 'b' = 300)", "Object('json')", "Array ( String )",
  ]) {
    assert.equal(t.opaque(text).text, text);
  }
  // The compiler checks again where it writes a slot, so a type that did not come from `t` gets no further.
  const forged = tableRef("x", "y", { n: { text: "UInt8", rt: { kind: "int", nullable: false, text: "UInt8) OR (1", bits: 8, signed: false } } as never });
  assert.equal(code(() => forged.filter((r) => (r as { n: { eq(v: number): unknown } }).n.eq(1) as never).sql()), "E-TYPE");
});
