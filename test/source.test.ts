// Canonical source (spec §5.4, decisions 0060 and 0061; issues #39 and #218): a plan has one source text, and the text is the plan.
//
//   - parseSource(toSource(p)) is p, and toSource of what parseSource read is the text it read: on generated plans, over
//     hostile names and values and with joins, on the plan of every member's use, and on every plan the permalink corpus
//     holds that loads. The published grammar, spec/source.ebnf, reads each of those texts.
//   - The grammar and the reader read the same texts: those of spec/source.corpus as they are marked, and texts made by
//     changing texts toSource writes.
//   - What parseSource reads is handed to loadPlan, so safe mode refuses what loadPlan refuses, and the limits are its.
//   - A text that is not a plan's is E-IR, with where.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import * as core from "../src/index.ts";
import { ChdfError, canonicalize, loadPlan, planHash, t, tableRef } from "../src/index.ts";
import * as sourceEntry from "../src/source.ts";
import { parseSource, toSource } from "../src/source.ts";
import { bundleEntry } from "../tools/budgets.ts";
import type { Plan } from "../spec/contracts.ts";
import { uses } from "../dogfood/uses.ts";
import { planData, sample, joinSample } from "./differential.ts";
import { permalinks } from "./permalinks.ts";
import { grammar, reads } from "./ebnf.ts";
import { rng } from "./generate.ts";
import { BINARY, KERNELS, RANKED, UNARY } from "../src/expr.ts";

const GRAMMAR = readFileSync(new URL("../spec/source.ebnf", import.meta.url), "utf8");
const rules = grammar(GRAMMAR, "spec/source.ebnf");
/** Whether the published grammar reads a text as a source. */
const grammarReads = (text: string): boolean => reads(rules, "source", text);

const SAFE = { mode: "safe" } as const;
const TRUSTED = { mode: "trusted" } as const;
const ANY = { mode: "trusted", maxNodes: 1e9, maxDepth: 1e6 } as const;
const code = (run: () => unknown): string => {
  try {
    run();
    return "read";
  } catch (error) {
    assert.ok(error instanceof ChdfError, String(error));
    return error.code;
  }
};
/** What is wrong with a plan's round trip through its text, or nothing. */
function roundTrip(plan: Plan, options: Parameters<typeof parseSource>[1] = ANY): string | undefined {
  const text = toSource(plan);
  if (!grammarReads(text)) return `spec/source.ebnf does not read the text:\n${text}`;
  let read: Plan;
  try {
    read = parseSource(text, options);
  } catch (error) {
    return `its text is refused (${String(error)}):\n${text}`;
  }
  if (canonicalize(read) !== canonicalize(plan)) return `its text reads as another plan:\n${text}\n${canonicalize(read)}\n${canonicalize(plan)}`;
  if (planHash(read) !== planHash(plan)) return "its text reads as a plan with another hash";
  if (toSource(read) !== text) return `the text of what it read is not the text it read:\n${text}\n${toSource(read)}`;
  return undefined;
}

test("L15 [property]: canonical source (§5.4): parseSource(toSource(p)) is p on generated plans, ordinary, over hostile names and values, and with joins, and the text of what it read is the text", () => {
  let [plans, characters] = [0, 0];
  for (let seed = 1; seed <= 300; seed++) {
    for (const c of [sample(seed), sample(seed, { names: ["it's", "a`b", "select", "true", "fn", "2024", "_x", "né", "a b", "v0"], strings: ["'; DROP TABLE t; --", "a''b", "`x`", "\\", "\n", ""] }, "hostile"), joinSample(seed)]) {
      if (!c) continue;
      const plan = planData(c) as unknown as Plan;
      const wrong = roundTrip(plan);
      if (wrong) assert.fail(`seed ${seed}: ${wrong}`);
      plans++;
      characters += toSource(plan).length;
    }
  }
  assert.ok(plans > 700, `${plans} plans`);
  assert.ok(characters / plans > 80, `${Math.round(characters / plans)} characters a plan`);
});

test("§5.4 [fixture]: every member's use writes a plan whose text reads back as it, and every plan of the permalink corpus that loads does too", () => {
  let count = 0;
  for (const [member, use] of Object.entries(uses)) {
    const plan = use().toIR() as unknown as Plan;
    const wrong = roundTrip(plan as never);
    if (wrong) assert.fail(`${member}: ${wrong}`);
    count++;
  }
  assert.ok(count > 130, `${count} uses`);
  // Plans that arrived as data: whatever a builder does not write, such as a decimal quotient that truncates, is spelt too.
  let loaded = 0;
  for (const { plan } of permalinks) {
    if (typeof plan !== "string" || plan.length > 100_000) continue;
    let read: Plan;
    try {
      read = loadPlan(plan, TRUSTED);
    } catch {
      continue;
    }
    const wrong = roundTrip(read, TRUSTED);
    if (wrong) assert.fail(wrong);
    loaded++;
  }
  assert.ok(loaded >= 4, `${loaded} plans of the corpus load`);
  // A decimal quotient that truncates, which only a plan that arrived as data says (S13), and a list whose entries are parameters.
  const decimals = tableRef("x", "y", { a: t.Decimal(18, 4), b: t.Decimal(9, 2), f: t.Float64 }) as any;
  const built = decimals.select((r: any) => ({ q: r.a.div(r.b), i: r.f.eq(1) })).toIR();
  const data = JSON.parse(canonicalize(built).replace('"half_away_from_zero"', '"truncate"').replace('{"kind":"bin","lhs":{"kind":"col","name":"f"},"op":"EQ","rhs":{"kind":"lit","type":"Float64","value":"1"}}', '{"arg":{"kind":"col","name":"f"},"kind":"in","values":[{"kind":"param","name":"p","type":"Float64"},{"kind":"lit","type":"Float64","value":"0"}]}'));
  assert.match(JSON.stringify(data), /"truncate"/);
  assert.match(JSON.stringify(data), /"kind":"in"/);
  const wrong = roundTrip(loadPlan(data, TRUSTED) as unknown as Plan, TRUSTED);
  if (wrong) assert.fail(wrong);
});

test("L11 [fixture]: what parseSource reads is loaded as loadPlan loads it: safe mode refuses a raw fragment and a call off the allow-list, and the limits refuse what is too large", () => {
  let trusted = 0;
  for (const permalink of permalinks) {
    if (!permalink.trusted || typeof permalink.plan !== "string") continue;
    const text = toSource(loadPlan(permalink.plan, TRUSTED));
    assert.equal(code(() => parseSource(text, SAFE)), "E-IR", permalink.what);
    assert.equal(code(() => parseSource(text, TRUSTED)), "read", permalink.what);
    trusted++;
  }
  assert.ok(trusted > 3, `${trusted} plans that only safe mode refuses`);
  const call = "chdf 0.5.0\nscan(market, trades)\n  .select(x: fn.round(price, 2:Int64))\n";
  assert.equal(code(() => parseSource(call, SAFE)), "E-IR");
  assert.equal(code(() => parseSource(call, { mode: "safe", allowFunctions: ["round"] })), "read");
  // Its limits are loadPlan's: a chain of four verbs is five nodes.
  const chain = "chdf 0.5.0\nscan(market, trades).limit(1).limit(1).limit(1).limit(1)";
  assert.equal(code(() => parseSource(chain, { mode: "safe", maxNodes: 5 })), "read");
  assert.equal(code(() => parseSource(chain, { mode: "safe", maxNodes: 4 })), "E-IR");
  // A text nested past any depth the loader would read stops before it runs out of stack.
  assert.equal(code(() => parseSource(`chdf 0.5.0\nscan(a, b).filter(${"[".repeat(5000)}${"]".repeat(5000)})`, SAFE)), "E-IR");
  // The version is in the text, and the loader says which it reads.
  assert.equal(code(() => parseSource("chdf 9.0.0\nscan(market, trades)", SAFE)), "E-IR");
});

test("§5.4 [fixture]: the text of a plan, as the owner chose it (decision 0060): a fluent chain, typed literals, parameters, sort keys, durations and records", () => {
  const trades = tableRef("market", "trades", { price: t.Float64, qty: t.UInt32, symbol: t.String, ts: t.DateTime64(3, "UTC"), seq: t.UInt64, "it's": t.Int32 }) as any;
  const frame = trades
    .filter((r: any) => [r.price.gt(10), r.symbol.isIn(["SPY", "QQQ"])])
    .assign((r: any) => ({ notional: r.price.mul(r.qty), "x y": r["it's"].add(1) }))
    .withRoles({ eventTime: "ts", tieBreakSeq: "seq" })
    .groupBy("symbol")
    .agg((r: any) => ({ v: r.notional.sum(), last: r.price.last(), big: r.qty.count().where(r.qty.gt(100)) }))
    .sortBy({ by: "v", dir: "desc", nulls: "first" }, "symbol")
    .limit(10, { offset: 5 });
  assert.equal(
    toSource(frame.toIR()),
    [
      "chdf 0.5.0",
      "scan(market, trades)",
      "  .filter(price.gt(10:Float64), symbol.isIn('SPY':String, 'QQQ':String))",
      "  .assign(notional: price.mul(qty), `x y`: `it's`.add(1:Int32))",
      "  .withRoles({ eventTime: 'ts', tieBreakSeq: 'seq' })",
      "  .groupBy(symbol: symbol).agg(v: notional.sum(), last: price.last(orderBy: [ts.asc(), seq.asc()]), big: qty.count().where(qty.gt(100:UInt32)))",
      "  .sortBy(v.desc().nullsFirst(), symbol.asc())",
      "  .limit(10, offset: 5)",
      "",
    ].join("\n"),
  );
});

test("§5.4 [fixture]: a text that is not a plan's is E-IR, and says where", () => {
  const refusal = (text: string): string => {
    try {
      parseSource(text, SAFE);
      return "read";
    } catch (error) {
      return (error as Error).message;
    }
  };
  assert.equal(refusal("scan(market, trades)"), "E-IR: The source was refused: the source begins with chdf and the IR version, at character 5. Pass the text toSource gives, which is the plan as one chain (spec §5.4).");
  assert.match(refusal("chdf 0.5.0\nscan(market, trades).filter(price.gt(10))"), /a literal needs its type: 10:Int64|E-IR/);
  assert.match(refusal("chdf 0.5.0\nscan(market, trades).fly()"), /^E-IR: The source was refused: no verb fly, at character \d+/);
  assert.match(refusal("chdf 0.5.0\nscan(market, trades).filter(price.fly(1:Int64))"), /no method fly/);
  assert.match(refusal("chdf 0.5.0\nscan(market, trades) extra"), /text after the plan/);
  assert.match(refusal("chdf 0.5.0\nscan(market, trades).filter('open)"), /a string that is not closed/);
  assert.match(refusal("chdf 0.5.0\nscan(market, trades).groupBy(s: s)"), /a plan expected|a grouping that agg\(\) does not finish/);
  // What the text spells is held to the loader: a node the loader refuses is refused, however it is spelt.
  assert.match(refusal("chdf 0.5.0\nscan(market, trades).limit(-1)"), /^E-IR: The plan was refused/);
  assert.equal(code(() => toSource({} as Plan)), "E-TYPE");
});

// ---- the published grammar (decision 0061) ----------------------------------------------------------------------------

/** Whether the reader reads a text: it may still be refused by the loader, whose refusal says the plan, not the source. */
function readerReads(text: string): boolean {
  try {
    parseSource(text, TRUSTED);
    return true;
  } catch (error) {
    assert.ok(error instanceof ChdfError, String(error));
    return !error.message.startsWith("E-IR: The source was refused");
  }
}
const unescape = (text: string): string => text.replace(/\\([tn\\])/g, (_, c: string) => (c === "t" ? "\t" : c === "n" ? "\n" : "\\"));
const corpus = readFileSync(new URL("../spec/source.corpus", import.meta.url), "utf8")
  .split("\n")
  .filter((line) => /^[+-] /.test(line))
  .map((line) => ({ valid: line[0] === "+", text: unescape(line.slice(2)) }));

test("§5.4 [fixture]: the published grammar of canonical source and the reader read the texts of the corpus as they are marked, and the grammar's methods are the reader's", () => {
  assert.ok(corpus.filter((c) => c.valid).length > 60 && corpus.filter((c) => !c.valid).length > 90, `${corpus.length} texts`);
  for (const { valid, text } of corpus) {
    assert.equal(grammarReads(text), valid, `spec/source.ebnf ${valid ? "does not read" : "reads"} ${JSON.stringify(text)}`);
    assert.equal(readerReads(text), valid, `src/source.ts ${valid ? "does not read" : "reads"} ${JSON.stringify(text)}`);
  }
  // A text the grammar reads can still be the loader's to refuse: a negative limit, a literal without its type.
  for (const text of ["chdf 0.5.0\nscan(market, trades).limit(-1)", "chdf 0.5.0\nscan(market, trades).filter(price.gt(10))"]) {
    assert.ok(grammarReads(text), text);
    assert.match(String(code(() => parseSource(text, TRUSTED))), /^E-IR$/);
  }
  // The operators and reductions the grammar lists are the ones the reader knows, which are the plan's.
  const listed = (rule: string): string[] => new RegExp(`\\n${rule}\\s*=([^;]*);`).exec(GRAMMAR)![1]!.match(/"[^"]+"/g)!.map((name) => name.slice(1, -1));
  assert.deepEqual([listed("binary").length, listed("unary").length], [BINARY.length, UNARY.length]);
  // A rank is a call, as count() is (decision 0073), and every other kernel a method.
  assert.deepEqual(listed("reduction"), Object.keys(KERNELS).filter((kernel) => !RANKED.test(kernel)));
  assert.deepEqual(listed("call").filter((name) => name.endsWith("(")).slice(0, 4), ["count(", ...Object.keys(KERNELS).filter((kernel) => RANKED.test(kernel)).map((kernel) => `${kernel}(`)]);
  for (const [rule, read] of [["binary", "bin"], ["unary", "unary"]] as const) {
    for (const op of listed(rule)) {
      const plan = parseSource(`chdf 0.5.0\nscan(a, b).select(v: x.${op}(${rule === "binary" ? "y" : ""}))`, TRUSTED) as unknown as { root: { exprs: [string, { kind: string }][] } };
      assert.equal(plan.root.exprs[0]![1].kind, read, op);
    }
  }
});

test("§5.4 [property]: on texts made by changing texts toSource writes, cutting, adding and copying a few characters or tokens, the published grammar and the reader read the same ones", () => {
  const bases = corpus.filter((c) => c.valid).map((c) => c.text);
  for (let seed = 1; seed <= 40; seed++) for (const c of [sample(seed), joinSample(seed)]) if (c) bases.push(toSource(planData(c) as unknown as Plan));
  const TOKENS = ["(", ")", ",", ".", ":", " ", "\n", "'", "`", "@left", "$p", "[]", "?", "1", "-", "5m", "x", "k: ", "true", "null", "[", "]", "{", "}", ".asc()", ".sum()", ".where(x)", ".distinct()", ".eq(1:Int8)", ".not()", "offset: 1", "else: 1", "params: []", "=>", "count()", ":Int8", ".nullsFirst()", ".dropNull()", ".agg(n: count())", ".groupBy(k: k)"];
  let [read, refused] = [0, 0];
  for (let seed = 1; seed <= 4000; seed++) {
    const next = rng(seed);
    const pick = <T>(from: readonly T[]): T => from[Math.floor(next() * from.length)]!;
    let text = pick(bases);
    for (let k = 1 + Math.floor(next() * 2); k > 0; k--) {
      const at = Math.floor(next() * (text.length + 1));
      const roll = next();
      if (roll < 0.35) text = text.slice(0, at) + text.slice(at + 1 + Math.floor(next() * 3));
      else if (roll < 0.8) text = text.slice(0, at) + pick(TOKENS) + text.slice(at);
      else {
        const from = Math.floor(next() * text.length);
        text = text.slice(0, at) + text.slice(from, from + 1 + Math.floor(next() * 12)) + text.slice(at);
      }
    }
    const said = grammarReads(text);
    assert.equal(readerReads(text), said, `spec/source.ebnf ${said ? "reads" : "does not read"} ${JSON.stringify(text)}, and src/source.ts does not agree`);
    if (said) read++;
    else refused++;
  }
  // Both ways, often enough to mean something.
  assert.ok(read > 300 && refused > 2000, `${read} read, ${refused} refused`);
});

test("§3.2: toSource and parseSource are the two exports of chdf/source, and the core entry point carries none of it", async () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { exports: Record<string, { types: string; import: string }> };
  assert.deepEqual(pkg.exports["./source"], { types: "./dist/source.d.ts", import: "./dist/source.js" });
  assert.deepEqual(Object.keys(sourceEntry).sort(), ["parseSource", "toSource"]);
  assert.equal(typeof sourceEntry.toSource, "function");
  assert.equal(typeof sourceEntry.parseSource, "function");
  assert.ok(!("toSource" in core), "toSource() is exported from chdf/source, not from chdf (decisions 0066, 0076)");
  assert.ok(!("parseSource" in core), "parseSource() is exported from chdf/source, not from chdf (decisions 0066, 0076)");
  const { metafile } = await bundleEntry("core");
  assert.ok(!Object.keys(metafile.inputs).some((path) => path.endsWith("src/source.ts")), "core bundle must not include src/source.ts");
});
