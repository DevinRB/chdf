// Canonical source round-trip and grammar tests (spec §5.4, decisions 0060/0061; issues #39, #218).
//
//   - parseSource(toSource(p)) round-trips generated plans, hostile identifiers/values, joins,
//     API member uses, and valid permalink corpus plans, and matches spec/source.ebnf.
//   - spec/source.ebnf and parseSource agree on spec/source.corpus and randomly mutated inputs.
//   - parseSource delegates to loadPlan for safe-mode restrictions and node/depth limits.
//   - Invalid canonical source fails with E-IR and reports the error position.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import * as core from "../src/index.ts";
import { ChdfError, canonicalize, law, lit, loadPlan, now, param, planHash, subquery, t, tableRef } from "../src/index.ts";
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
/** Whether the published grammar accepts a canonical source string. */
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
/** Check that a plan round-trips cleanly through canonical source; return an error string or undefined. */
function roundTrip(plan: Plan, options: Parameters<typeof parseSource>[1] = ANY): string | undefined {
  const text = toSource(plan);
  if (!grammarReads(text)) return `spec/source.ebnf rejected canonical source:\n${text}`;
  let read: Plan;
  try {
    read = parseSource(text, options);
  } catch (error) {
    return `parseSource rejected canonical source (${String(error)}):\n${text}`;
  }
  if (canonicalize(read) !== canonicalize(plan)) return `parseSource produced a different plan:\n${text}\n${canonicalize(read)}\n${canonicalize(plan)}`;
  if (planHash(read) !== planHash(plan)) return "parseSource produced a different planHash";
  if (toSource(read) !== text) return `toSource(parseSource(text)) did not match original source:\n${text}\n${toSource(read)}`;
  return undefined;
}

test("L15 [property]: canonical source (§5.4) round-trips generated plans, hostile identifiers/values, and joins identically", () => {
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

test("§5.4 [fixture]: every API member usage and every valid permalink corpus plan round-trips through canonical source", () => {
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

test("L11 [fixture]: parseSource enforces loadPlan safe-mode restrictions, allowFunctions, and node/depth limits", () => {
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

test("§5.4 [fixture]: toSource formats fluent chains, typed literals, parameters, sort keys, durations, and records (decision 0060)", () => {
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
      "  .withRoles(eventTime: 'ts', tieBreakSeq: 'seq')",
      "  .groupBy(symbol: symbol).agg(v: notional.sum(), last: price.last(orderBy: [ts.asc(), seq.asc()]), big: qty.count().where(qty.gt(100:UInt32)))",
      "  .sortBy(v.desc().nullsFirst(), symbol.asc())",
      "  .limit(10, offset: 5)",
      "",
    ].join("\n"),
  );
});

test("§5.4 [fixture]: malformed canonical source fails with E-IR and reports the error position", () => {
  const refusal = (text: string): string => {
    try {
      parseSource(text, SAFE);
      return "read";
    } catch (error) {
      return (error as Error).message;
    }
  };
  assert.equal(refusal("scan(market, trades)"), "E-IR: Invalid canonical source: source must begin with 'chdf <irVersion>' at character 5. Pass canonical plan source text as produced by toSource() (spec §5.4).");
  assert.match(refusal("chdf 0.5.0\nscan(market, trades).filter(price.gt(10))"), /literal requires a type annotation, e\.g\. 10:Int64|E-IR/);
  assert.match(refusal("chdf 0.5.0\nscan(market, trades).fly()"), /^E-IR: Invalid canonical source: unknown verb fly at character \d+/);
  assert.match(refusal("chdf 0.5.0\nscan(market, trades).filter(price.fly(1:Int64))"), /unknown method fly/);
  assert.match(refusal("chdf 0.5.0\nscan(market, trades) extra"), /unexpected trailing text after plan/);
  assert.match(refusal("chdf 0.5.0\nscan(market, trades).filter('open)"), /unclosed string literal/);
  assert.match(refusal("chdf 0.5.0\nscan(market, trades).groupBy(s: s)"), /expected a plan expression|incomplete grouping: expected \.agg\(\) after groupBy\(\)\/resample\(\)/);
  // Invalid IR nodes parsed from source are still rejected by loadPlan.
  assert.match(refusal("chdf 0.5.0\nscan(market, trades).limit(-1)"), /^E-IR: Invalid plan/);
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
    return !error.message.startsWith("E-IR: Invalid canonical source");
  }
}
const unescape = (text: string): string => text.replace(/\\([tn\\])/g, (_, c: string) => (c === "t" ? "\t" : c === "n" ? "\n" : "\\"));
const corpus = readFileSync(new URL("../spec/source.corpus", import.meta.url), "utf8")
  .split("\n")
  .filter((line) => /^[+-] /.test(line))
  .map((line) => ({ valid: line[0] === "+", text: unescape(line.slice(2)) }));

test("§5.4 [fixture]: spec/source.ebnf and parseSource agree on every corpus case and support the same operator/reduction lists", () => {
  assert.ok(corpus.filter((c) => c.valid).length > 60 && corpus.filter((c) => !c.valid).length > 90, `${corpus.length} texts`);
  for (const { valid, text } of corpus) {
    assert.equal(grammarReads(text), valid, `spec/source.ebnf ${valid ? "rejected valid" : "accepted invalid"} input ${JSON.stringify(text)}`);
    assert.equal(readerReads(text), valid, `src/source.ts ${valid ? "rejected valid" : "accepted invalid"} input ${JSON.stringify(text)}`);
  }
  // A text the grammar reads can still be the loader's to refuse: a negative limit, a literal without its type.
  for (const text of ["chdf 0.5.0\nscan(market, trades).limit(-1)", "chdf 0.5.0\nscan(market, trades).filter(price.gt(10))"]) {
    assert.ok(grammarReads(text), text);
    assert.match(String(code(() => parseSource(text, TRUSTED))), /^E-IR$/);
  }
  // The operators and reductions the grammar lists are the ones the reader knows, which are the plan's.
  const listed = (rule: string): string[] => new RegExp(`\\n${rule}\\s*=([^;]*);`).exec(GRAMMAR)![1]!.match(/"[^"]+"/g)!.map((name) => name.slice(1, -1));
  assert.deepEqual([listed("binary").length, listed("unary").length], [BINARY.length, UNARY.length]);
  // A rank or windowFunnel is a call, as count() is (decisions 0073, 0193), and every other kernel a method.
  assert.deepEqual(listed("reduction"), Object.keys(KERNELS).filter((kernel) => !RANKED.test(kernel) && kernel !== "windowFunnel"));
  assert.deepEqual(listed("call").filter((name) => name.endsWith("(")).slice(0, 9), ["count(", ...Object.keys(KERNELS).filter((kernel) => RANKED.test(kernel)).map((kernel) => `${kernel}(`), "windowFunnel("]);
  for (const [rule, read] of [["binary", "bin"], ["unary", "unary"]] as const) {
    for (const op of listed(rule)) {
      const plan = parseSource(`chdf 0.5.0\nscan(a, b).select(v: x.${op}(${rule === "binary" ? "y" : ""}))`, TRUSTED) as unknown as { root: { exprs: [string, { kind: string }][] } };
      assert.equal(plan.root.exprs[0]![1].kind, read, op);
    }
  }
});

test("§5.4 [property]: spec/source.ebnf and parseSource agree on randomly mutated canonical source strings", () => {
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
    assert.equal(readerReads(text), said, `spec/source.ebnf ${said ? "accepted" : "rejected"} ${JSON.stringify(text)}, disagreeing with src/source.ts`);
    if (said) read++;
    else refused++;
  }
  // Both ways, often enough to mean something.
  assert.ok(read > 300 && refused > 2000, `${read} read, ${refused} refused`);
});

test("§3.2: toSource and parseSource are exported from core chdf, ./source subpath is removed, and chdf/sealed carries zero bytes of src/source.ts", async () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { exports: Record<string, { types: string; import: string }> };
  assert.equal(pkg.exports["./source"], undefined, "./source subpath was folded into core chdf (decision 0097)");
  assert.deepEqual(Object.keys(sourceEntry).sort(), ["parseSource", "toSource"]);
  assert.equal(typeof core.toSource, "function");
  assert.equal(typeof core.parseSource, "function");
  assert.equal(core.toSource, sourceEntry.toSource, "toSource() is exported from core chdf (decision 0097)");
  assert.equal(core.parseSource, sourceEntry.parseSource, "parseSource() is exported from core chdf (decision 0097)");
  const { metafile: sealedMeta } = await bundleEntry("sealed");
  assert.ok(!Object.keys(sealedMeta.inputs).some((path) => path.endsWith("src/source.ts")), "chdf/sealed bundle must not include src/source.ts");
});

test("§5.4, L15 [fixture]: canonical source prints now() and now(date:) instead of ago(0ns), parses legacy ago(0ns), and round-trips round/str.concat/dt.diff (decision 0107)", () => {
  const ev = tableRef("market", "ev", {
    n: t.UInt32,
    px: t.Float64,
    s: t.String,
    ts: t.DateTime64(3, "UTC"),
    d: t.Date,
  });
  // last('7d') prints now(), not ago(0ns), and matches now() IR/planHash.
  const viaLast = ev.withRoles({ eventTime: "ts" }).last("7d");
  const srcLast = toSource(viaLast.toIR());
  assert.ok(srcLast.includes("ts.lt(now())"), `expected now() in canonical source:\n${srcLast}`);
  assert.ok(!srcLast.includes("ago(0ns)"), `must not emit ago(0ns):\n${srcLast}`);
  assert.equal(planHash(parseSource(srcLast, SAFE)), planHash(viaLast.toIR()));
  // Legacy ago(0ns) parses to the exact same IR as now().
  const legacy = srcLast.replace("now()", "ago(0ns)");
  assert.equal(planHash(parseSource(legacy, SAFE)), planHash(viaLast.toIR()));

  // Relative date zero-offset prints now(date: 'UTC') and accepts legacy ago(0ns, date: 'UTC').
  const viaDateToday = parseSource("chdf 0.5.0\nscan(market, ev).filter(d.eq(ago(0ns, date: 'UTC')))", SAFE);
  const printedDateToday = toSource(viaDateToday);
  assert.ok(printedDateToday.includes("now(date: 'UTC')"), printedDateToday);
  assert.equal(planHash(parseSource(printedDateToday, SAFE)), planHash(viaDateToday));

  // round(), ln(), exp(), sqrt(), erf(), erfc(), str.concat(), dt.diff() round-trip cleanly.
  const rich = ev.select((r) => ({
    age: now().dt.diff(r.ts, "h").round(2),
    r0: r.px.round(),
    rn: r.px.round(-1),
    l: r.px.ln(),
    e: r.px.exp(),
    sq: r.px.sqrt(),
    ef: r.px.erf(),
    efc: r.px.erfc(),
    ref: lit("#", t.String).str.concat(r.n.cast(t.String), "-", r.s),
  }));
  const srcRich = toSource(rich.toIR());
  assert.ok(srcRich.includes("now().dt.diff(ts, unit: 'h').round(decimals: 2)"), srcRich);
  assert.ok(srcRich.includes("px.round()"), srcRich);
  assert.ok(srcRich.includes("px.round(decimals: -1)"), srcRich);
  assert.ok(srcRich.includes("px.ln()"), srcRich);
  assert.ok(srcRich.includes("px.exp()"), srcRich);
  assert.ok(srcRich.includes("px.sqrt()"), srcRich);
  assert.ok(srcRich.includes("px.erf()"), srcRich);
  assert.ok(srcRich.includes("px.erfc()"), srcRich);
  assert.ok(srcRich.includes("str.concat("), srcRich);
  assert.ok(grammarReads(srcRich), `spec/source.ebnf rejected:\n${srcRich}`);
  assert.equal(planHash(parseSource(srcRich, SAFE)), planHash(rich.toIR()));
});

test("L11, L15 [fixture]: canonical source (§5.4) round-trips dictGet (single key, composite key, orNull, default) in safe mode (O-20, decision 0111)", () => {
  const cases = [
    "chdf 0.5.0\nscan(market, trades)\n  .select(label: dictGet('ref.venues', 'name', venue_id))\n",
    "chdf 0.5.0\nscan(market, trades)\n  .select(label: dictGet('ref.venues', 'name', venue_id, orNull: true))\n",
    "chdf 0.5.0\nscan(market, trades)\n  .select(label: dictGet('ref.venues', 'name', venue_id, default: 'unknown':String))\n",
    "chdf 0.5.0\nscan(market, trades)\n  .select(rate: dictGet('ref.fx', 'rate', [ccy, day], default: $fallback:Float64))\n",
  ];
  for (const text of cases) {
    assert.ok(grammarReads(text), `spec/source.ebnf rejected:\n${text}`);
    const parsed = parseSource(text, SAFE);
    assert.equal(toSource(parsed), text);
    assert.equal(roundTrip(parsed, SAFE), undefined);
  }
  // Safe mode rejects combining orNull and default on the same dictGet node.
  assert.equal(code(() => parseSource("chdf 0.5.0\nscan(market, trades).select(v: dictGet('d', 'a', k, orNull: true, default: 'x':String))", SAFE)), "E-IR");
  assert.equal(code(() => parseSource("chdf 0.5.0\nscan(market, trades).select(v: dictGet('d', 'a', []))", SAFE)), "E-IR");
});

test("§5.4, §8.3, L11 [fixture]: Decision 0131 (#396) canonical source round-trips withRoles({ assumptions }) in safe mode with identical planHash", () => {
  const frame = tableRef("market", "trades", { sym: t.String, px: t.Float64 }).withRoles({
    entityKeys: ["sym"],
    assumptions: [
      "qf.volTargetWeights: diagonal (zero-correlation) portfolio volatility proxy used for targetVol scaling",
      "futures.panamaAdjust: backward additive roll shift uses future roll gaps (non-causal display series)",
    ],
  });
  const ir = frame.toIR();
  const src = toSource(ir);
  assert.ok(src.includes("assumptions:"), src);
  assert.ok(grammarReads(src), `spec/source.ebnf rejected:\n${src}`);
  const parsed = parseSource(src, SAFE);
  assert.equal(planHash(parsed), planHash(ir));
  assert.equal(toSource(parsed), src);
  // Empty assumption strings are refused in safe mode.
  assert.equal(code(() => parseSource("chdf 0.5.0\nscan(market, trades).withRoles({ assumptions: [''] })", SAFE)), "E-IR");
});

test("§5.4, L11, L15 [fixture]: canonical source round-trips lit(null, type), parametric aggFn.*.with(), and scan.final() (decision 0136)", () => {
  const { aggFn } = core;
  const ev = tableRef("market", "trades", {
    symbol: t.String,
    price: t.Decimal(18, 4),
    qty: t.UInt32,
  });

  // 1. scan(..., final: true) + typed null literals (scalar Nullable)
  const withNullsAndFinal = ev.final().select((r) => ({
    symbol: r.symbol,
    nInt: lit(null, t.Int64),
    nDec: lit(null, t.Decimal(18, 4)),
    nStr: lit(null, t.Nullable(t.String)),
  }));
  const srcNullFinal = toSource(withNullsAndFinal.toIR());
  assert.ok(srcNullFinal.includes("scan(market, trades, final: true)"), srcNullFinal);
  assert.ok(srcNullFinal.includes("null:Nullable(Int64)"), srcNullFinal);
  assert.ok(srcNullFinal.includes("null:Nullable(Decimal(18, 4))"), srcNullFinal);
  assert.ok(srcNullFinal.includes("null:Nullable(String)"), srcNullFinal);
  assert.ok(grammarReads(srcNullFinal), `spec/source.ebnf rejected:\n${srcNullFinal}`);
  assert.equal(roundTrip(withNullsAndFinal.toIR(), SAFE), undefined);
  assert.equal(toSource(parseSource(srcNullFinal, SAFE)), srcNullFinal);

  // 2. Parametric aggFn.*.with(...) round-trips in safe mode when allowlisted and in trusted mode
  const paramAgg = ev.groupBy("symbol").agg((r) => ({
    top: aggFn.topK.with(3)(r.symbol),
    qs: aggFn.quantiles.with(0.5, 0.9)(r.price),
  }));
  const srcParam = toSource(paramAgg.toIR());
  assert.ok(srcParam.includes("aggFn.topK(symbol, params: [3:Int64])"), srcParam);
  assert.ok(srcParam.includes("aggFn.quantiles(price, params: [0.5:Float64, 0.9:Float64])"), srcParam);
  assert.ok(grammarReads(srcParam), `spec/source.ebnf rejected:\n${srcParam}`);
  const safeAllow = { mode: "safe" as const, allowFunctions: ["topK", "quantiles"] };
  assert.equal(roundTrip(paramAgg.toIR(), safeAllow), undefined);
  assert.equal(roundTrip(paramAgg.toIR(), TRUSTED), undefined);

  // 3. Rejections in safe mode: non-nullable null literal, non-scalar null literal, non-constant aggFn param
  assert.equal(code(() => parseSource("chdf 0.5.0\nscan(market, trades).select(x: null:Int64)", SAFE)), "E-IR");
  assert.equal(code(() => parseSource("chdf 0.5.0\nscan(market, trades).select(x: null:Nullable(Array(Int64)))", SAFE)), "E-IR");
  assert.equal(code(() => parseSource("chdf 0.5.0\nscan(market, trades).agg(x: aggFn.topK(symbol, params: [qty]))", safeAllow)), "E-IR");
});

test("§5.1, §5.2, §5.4, S19, L8, L15 [fixture]: canonical source round-trips Wave C3 array builtins, explode(), jsonPath(), tupleAt(), windowed filter/sortBy, and collate (decision 0139)", () => {
  const { desc, rowNumber } = core;
  const tbl = tableRef("market", "c3_src", {
    sym: t.String,
    px: t.Decimal(18, 4),
    tags: t.Array(t.String),
    nested: t.Array(t.Array(t.Int32)),
    payload: t.JSON,
    pair: t.Tuple(t.String, t.Nullable(t.Int64)),
  });

  const q = tbl
    .assign((r) => ({
      hasUrgent: r.tags.arr.exists((s) => s.eq("urgent")),
      allNonEmpty: r.tags.arr.all((s) => s.str.len().gt(0)),
      uniqTags: r.tags.arr.distinct(),
      sortedTags: r.tags.arr.sort(),
      flat: r.nested.arr.flatten(),
      age: r.payload.jsonPath("user.age", t.Int64),
      first: r.pair.tupleAt(1),
      second: r.pair.tupleAt(2),
    }))
    .explode("uniqTags", { as: "tag", outer: true })
    .filter((r) => rowNumber({ orderBy: [desc("px"), { by: "sym", collate: "en" }] }).over({ by: r.sym }).le(2))
    .sortBy({ by: "sym", dir: "asc", nulls: "last", collate: "en" });

  const src = toSource(q.toIR());
  assert.ok(src.includes("arr.exists"), src);
  assert.ok(src.includes("arr.all"), src);
  assert.ok(src.includes("arr.distinct"), src);
  assert.ok(src.includes("arr.sort"), src);
  assert.ok(src.includes("arr.flatten"), src);
  assert.ok(src.includes("jsonPath"), src);
  assert.ok(src.includes("tupleAt"), src);
  assert.ok(src.includes(".explode(uniqTags, as: 'tag', outer: true)"), src);
  assert.ok(src.includes(".collate('en')"), src);
  assert.ok(grammarReads(src), `spec/source.ebnf rejected:\n${src}`);
  assert.equal(roundTrip(q.toIR(), SAFE), undefined);
  assert.equal(toSource(parseSource(src, SAFE)), src);

  // Reject hostile collation and hostile jsonPath in safe mode
  assert.equal(code(() => parseSource("chdf 0.5.0\nscan(market, c3_src).sortBy(sym.asc().collate('en; DROP TABLE x'))", SAFE)), "E-IR");
  assert.equal(code(() => parseSource("chdf 0.5.0\nscan(market, c3_src).select(x: payload.jsonPath(path: 'a.1bad', type: 'Int64'))", SAFE)), "E-IR");
  assert.equal(code(() => parseSource("chdf 0.5.0\nscan(market, c3_src).select(x: pair.tupleAt(index: 0))", SAFE)), "E-IR");
});

test("§5.1, §5.4 [fixture]: toSource/parseSource and spec/source.ebnf round-trip scalar subquery() (#495)", () => {
  const acct = tableRef("market", "acct_src", { account_no: t.String, period: t.UInt32, balance: t.Int64 });
  const q = acct
    .filter((r) => [r.period.eq(subquery(acct.agg((x) => ({ m: x.period.max() })))), r.account_no.eq(param("n"))])
    .select("account_no", "period", "balance");
  const src = toSource(q.toIR());
  assert.ok(src.includes("subquery("), src);
  assert.ok(grammarReads(src), `spec/source.ebnf rejected:\n${src}`);
  assert.equal(roundTrip(q.toIR(), SAFE), undefined);
  assert.equal(toSource(parseSource(src, SAFE)), src);

  const qLimit = acct
    .assign((r) => ({ top_bal: subquery(acct.sortBy("balance").select("balance").limit(1)) }))
    .select("account_no", "top_bal");
  const srcLimit = toSource(qLimit.toIR());
  assert.ok(grammarReads(srcLimit), `spec/source.ebnf rejected:\n${srcLimit}`);
  assert.equal(roundTrip(qLimit.toIR(), SAFE), undefined);
});

test("§5.1, §5.4 [fixture]: toSource/parseSource and spec/source.ebnf round-trip calendar and period-end date primitives (#510)", () => {
  const cal = tableRef("market", "cal_src_510", {
    d: t.Date,
    d32: t.Date32,
    ts: t.DateTime64(3, "America/New_York"),
    n: t.Int32,
  });
  const q = cal
    .filter((r) => [
      r.d32.ge(lit("2026-03-31", t.Date32).addMonths(-1)),
      r.d.isEndOfMonth(),
    ])
    .select((r) => ({
      ldm_d: r.d.lastDayOfMonth(),
      soq_d: r.d.startOfQuarter(),
      ldm_d32: r.d32.lastDayOfMonth(),
      eom_d32: r.d32.isEndOfMonth(),
      soq_d32: r.d32.startOfQuarter(),
      ldm_ts: r.ts.lastDayOfMonth(),
      ldm_utc: r.ts.lastDayOfMonth({ tz: "UTC" }),
      eom_utc: r.ts.isEndOfMonth({ tz: "UTC" }),
      soq_utc: r.ts.startOfQuarter({ tz: "UTC" }),
      am_param: r.d32.addMonths(param("m")),
      ad_col: r.ts.addDays(r.n),
    }));
  const src = toSource(q.toIR());
  assert.ok(src.includes("lastDayOfMonth("), src);
  assert.ok(src.includes("isEndOfMonth("), src);
  assert.ok(src.includes("addMonths("), src);
  assert.ok(src.includes("addDays("), src);
  assert.ok(src.includes("startOfQuarter("), src);
  assert.ok(grammarReads(src), `spec/source.ebnf rejected:\n${src}`);
  assert.equal(roundTrip(q.toIR(), SAFE), undefined);
  assert.equal(toSource(parseSource(src, SAFE)), src);

  // Unknown option or malformed tz fails cleanly with E-IR.
  assert.equal(code(() => parseSource("chdf 0.5.0\nscan(market, cal_src_510).select(x: d.lastDayOfMonth(foo: 'bar'))", SAFE)), "E-IR");
  assert.equal(code(() => parseSource("chdf 0.5.0\nscan(market, cal_src_510).select(x: ts.isEndOfMonth(tz: 'Not A Zone'))", SAFE)), "E-IR");
});

test("§5.4, §8.1, §8.2, L11, L15 [fixture]: toSource/parseSource and spec/source.ebnf round-trip dual-clock recordedAt, recordedAsOf, vintagePolicy, and asofJoin options", () => {
  const left = tableRef("market", "dc_l_src", {
    sym: t.String,
    ts: t.DateTime64(3, "UTC"),
    rec_at: t.DateTime64(3, "UTC"),
    decision_rec: t.DateTime64(3, "UTC"),
    px: t.Float64,
  }).withRoles({ eventTime: "ts", knownAt: { column: "ts" }, recordedAt: { column: "rec_at", collapsed: true } });

  const right = tableRef("market", "dc_r_src", {
    sym: t.String,
    ts: t.DateTime64(3, "UTC"),
    r_rec: t.DateTime64(3, "UTC"),
    seq: t.UInt64,
    bid: t.Float64,
  }).withRoles({ eventTime: "ts", knownAt: { column: "ts" }, recordedAt: { column: "r_rec" } });

  const causalChain = left
    .expect(law.causal({ granularity: "time", recordedAsOf: "decision_rec", vintagePolicy: "allowBackfill" }), { assume: true });
  const joinChain = left.leftJoin(right, { on: "sym", knownAt: "later", recordedAt: "later", suffix: "_r" });
  const asofPairChain = left.asofJoin(right, {
    on: "sym",
    time: ["ts", "ts"],
    tieBreak: "seq",
    recordedAt: { left: "rec_at", right: "r_rec", allowExact: false },
    suffix: "_r",
  });
  const asofCutoffChain = left.asofJoin(right, {
    on: "sym",
    time: ["ts", "ts"],
    tieBreak: "unique",
    recordedAt: { right: "r_rec", cutoff: param("rec_cutoff"), allowExact: true },
    suffix: "_r",
  });

  for (const frame of [causalChain, joinChain, asofPairChain, asofCutoffChain]) {
    const src = toSource(frame.toIR());
    assert.ok(grammarReads(src), `spec/source.ebnf rejected:\n${src}`);
    assert.equal(roundTrip(frame.toIR(), SAFE), undefined);
    assert.equal(toSource(parseSource(src, SAFE)), src);
  }

  assert.match(toSource(causalChain.toIR()), /recordedAt: \{ collapsed: true, column: 'rec_at' \}/);
  assert.match(toSource(causalChain.toIR()), /vintagePolicy: 'allowBackfill'/);
  assert.match(toSource(joinChain.toIR()), /recordedAt: \['rec_at', 'r_rec'\]/);
  assert.match(toSource(asofPairChain.toIR()), /recordedAt: \{ allowExact: false, left: 'rec_at', right: 'r_rec' \}/);
  assert.match(toSource(asofCutoffChain.toIR()), /recordedAt: \{ allowExact: true, cutoff: \$rec_cutoff, right: 'r_rec' \}/);
});

test("§5.1, §5.4, §8.3 [fixture]: toSource/parseSource and spec/source.ebnf round-trip matches(), concordance: true, law.between, and law.matches (#513)", () => {
  const pos = tableRef("fin", "positions", { fund_id: t.Brand("fund"), rate: t.Float64 });
  const q = pos
    .withRoles({ concordance: true })
    .filter((r) => r.fund_id.matches("^fund:[a-z0-9_.-]+$").and(r.rate.gt(0)).and(r.rate.le(0.25)))
    .expect(core.law.between("rate", 0, 0.25, { minExclusive: true }))
    .expect(core.law.matches("fund_id", "^fund:[a-z0-9_.-]+$"));
  const src = toSource(q.toIR());
  assert.ok(src.includes("str.match"), src);
  assert.ok(src.includes("concordance: true"), src);
  assert.ok(src.includes("law.between('rate', 0, 0.25, minExclusive: true)"), src);
  assert.ok(src.includes("law.matches('fund_id', '^fund:[a-z0-9_.-]+$')"), src);
  assert.ok(grammarReads(src), `spec/source.ebnf rejected:\n${src}`);
  assert.equal(roundTrip(q.toIR(), SAFE), undefined);
  assert.equal(toSource(parseSource(src, SAFE)), src);
});

test("§5.1, §5.3 [fixture]: toSource/parseSource and spec/source.ebnf round-trip single and tuple argMax/argMin with .where() (#511)", () => {
  const quotes = tableRef("market", "quotes_src_511", {
    loan_id: t.String,
    series_id: t.String,
    as_of_date: t.Date32,
    ingested_at: t.DateTime64(3, "UTC"),
    ltv: t.Nullable(t.Float64),
    rate: t.Nullable(t.Decimal(18, 4)),
  });
  const q = quotes.groupBy("loan_id").agg((r) => ({
    latest_ltv: r.ltv.argMax(r.as_of_date).where(r.ltv.gt(0)),
    earliest_ltv: r.ltv.argMin(r.as_of_date),
    best_rate: r.rate.argMax([r.series_id.eq("DGS10"), r.ingested_at]),
    worst_rate: r.rate.argMin([r.series_id.eq("DGS10"), r.ingested_at]).where(r.rate.notNull()),
  }));
  const src = toSource(q.toIR());
  assert.ok(src.includes(".argMax(as_of_date)"), src);
  assert.ok(src.includes(".argMax([series_id.eq('DGS10':String), ingested_at])"), src);
  assert.ok(src.includes(".argMin([series_id.eq('DGS10':String), ingested_at]).where(rate.isNull().not())"), src);
  assert.ok(grammarReads(src), `spec/source.ebnf rejected:\n${src}`);
  assert.equal(roundTrip(q.toIR(), SAFE), undefined);
  assert.equal(toSource(parseSource(src, SAFE)), src);

  // Empty tuple or missing arg fails parseSource with E-IR / E-TYPE.
  assert.notEqual(code(() => parseSource("chdf 0.5.0\nscan(market, quotes_src_511).groupBy(loan_id).agg(x: ltv.argMax([]))", SAFE)), "ok");
  assert.notEqual(code(() => parseSource("chdf 0.5.0\nscan(market, quotes_src_511).groupBy(loan_id).agg(x: ltv.argMax())", SAFE)), "ok");
});

test("§5.1, §5.4, S15 [fixture]: (#529) toSource/parseSource and spec/source.ebnf round-trip remaining calendar primitives, tz-aware shifts, calendar dt.diff, and safe temporal casts", () => {
  const cal = tableRef("market", "cal_src_529", {
    d: t.Date,
    d32: t.Date32,
    ts: t.DateTime64(3, "America/New_York"),
    unz: t.DateTime(),
    n: t.Int32,
  });
  const q = cal.select((r) => ({
    sow_d: r.d.startOfWeek(),
    som_d: r.d.startOfMonth(),
    soy_d: r.d.startOfYear(),
    eoq_d32: r.d32.endOfQuarter(),
    eoy_d32: r.d32.endOfYear(),
    ay_d: r.d.addYears(1),
    aw_d: r.d32.addWeeks(r.n),
    sow_ts: r.ts.startOfWeek({ tz: "UTC" }),
    eoy_ts: r.ts.endOfYear({ tz: "UTC" }),
    am_tz: r.unz.addMonths(-1, { tz: "UTC" }),
    ad_tz: r.unz.addDays(7, { tz: "America/New_York" }),
    ay_tz: r.ts.addYears(2, { tz: "UTC" }),
    aw_tz: r.ts.addWeeks(-3, { tz: "UTC" }),
    diff_d: r.d.dt.diff(lit("2026-01-01", t.Date), "mo"),
    diff_ts: r.ts.dt.diff(now(), "y", { tz: "UTC" }),
    c_d32: r.ts.cast(t.Date32),
    c_ts64: r.d32.cast(t.DateTime64(6, "UTC")),
  }));
  const src = toSource(q.toIR());
  for (const needle of ["startOfWeek(", "startOfMonth(", "startOfYear(", "endOfQuarter(", "endOfYear(", "addYears(", "addWeeks(", "tz: 'UTC'", ".dt.diff("]) {
    assert.ok(src.includes(needle), `${needle} missing from:\n${src}`);
  }
  assert.ok(grammarReads(src), `spec/source.ebnf rejected:\n${src}`);
  assert.equal(roundTrip(q.toIR(), SAFE), undefined);
  assert.equal(toSource(parseSource(src, SAFE)), src);
  assert.equal(code(() => parseSource("chdf 0.5.0\nscan(market, cal_src_529).select(x: d.startOfWeek(foo: 'bar'))", SAFE)), "E-IR");
  assert.equal(code(() => parseSource("chdf 0.5.0\nscan(market, cal_src_529).select(x: ts.addMonths(1, tz: 'Not A Zone'))", SAFE)), "E-IR");
});

test("§5.4, §8.1 [fixture]: unbrand() round-trips through toSource, spec/source.ebnf, and parseSource (#530)", () => {
  const tbl = tableRef("erp", "src_530", { id: t.Brand("fund") });
  const q = tbl.select((r) => ({ raw: r.id.unbrand() }));
  const src = toSource(q.toIR());
  assert.ok(src.includes(".unbrand()"), src);
  assert.ok(grammarReads(src), `spec/source.ebnf rejected:\n${src}`);
  assert.equal(roundTrip(q.toIR(), SAFE), undefined);
  assert.equal(toSource(parseSource(src, SAFE)), src);
});

test("L11 [fixture]: toSource/parseSource and spec/source.ebnf round-trip groupArray, groupUniqArray, stringAgg, any, anyLast, and isIn(frame) (§5.1, §5.3, #531)", () => {
  const items = tableRef("market", "items_src_531", { grp: t.String, tag: t.Nullable(t.String), flag: t.Bool });
  const allowed = tableRef("market", "allowed_src_531", { grp: t.String });
  const q = items
    .filter((r) => r.grp.isIn(allowed.select("grp")).or(r.flag.eq(true)))
    .groupBy("grp")
    .agg((r) => ({
      ga: r.tag.groupArray().where(r.flag),
      gua: r.tag.groupUniqArray(),
      sa: r.tag.stringAgg(",").distinct(),
      a1: r.tag.any(),
      a2: r.tag.anyLast(),
    }));
  const src = toSource(q.toIR());
  for (const needle of [".isIn(scan(market, allowed_src_531)", ".groupArray().where(flag)", ".groupUniqArray()", ".stringAgg(sep: ',').distinct()", ".any()", ".anyLast()"]) {
    assert.ok(src.includes(needle), `${needle} missing from:\n${src}`);
  }
  assert.ok(grammarReads(src), `spec/source.ebnf rejected:\n${src}`);
  assert.equal(roundTrip(q.toIR(), SAFE), undefined);
  assert.equal(toSource(parseSource(src, SAFE)), src);
});

test("§5.1, §5.2, §5.4 [fixture]: toSource/parseSource, loadPlan, and spec/source.ebnf round-trip unionByName(), dedup(), and qualify() (#533, decision 0178)", () => {
  const a = tableRef("market", "u533_a", { id: t.Int32, s: t.String });
  const b = tableRef("market", "u533_b", { s: t.Nullable(t.String), id: t.Int64 });
  const q1 = a.unionByName(b).dedup("id").qualify((r) => r.id.gt(0));
  const src1 = toSource(q1.toIR());
  assert.ok(src1.includes(".unionByName("), src1);
  assert.ok(grammarReads(src1), `spec/source.ebnf rejected:\n${src1}`);
  assert.equal(roundTrip(q1.toIR(), SAFE), undefined);
  assert.equal(toSource(parseSource(src1, SAFE)), src1);

  const q2 = a.unionByName(b, { allowMissing: false });
  const src2 = toSource(q2.toIR());
  assert.ok(src2.includes("allowMissing: false"), src2);
  assert.ok(grammarReads(src2), `spec/source.ebnf rejected:\n${src2}`);
  assert.equal(roundTrip(q2.toIR(), SAFE), undefined);
  assert.equal(toSource(parseSource(src2, SAFE)), src2);

  // loadPlan rejects allowMissing without byName: true
  assert.equal(code(() => parseSource("chdf 0.5.0\nscan(market, u533_a).unionByName()", SAFE)), "E-IR");
  assert.equal(code(() => parseSource("chdf 0.5.0\nscan(market, u533_a).unionByName(scan(market, u533_b), badOpt: true)", SAFE)), "E-IR");
});

test("L11, L15 [fixture]: readable toSource() DSL for withRoles, expect, window scopes, sort-key argMax/argMin, and legacy compatibility (#539)", () => {
  const tbl = tableRef("erg", "src539", {
    id: t.Int64,
    sym: t.String,
    law: t.Int64,
    ts: t.DateTime64(3, "UTC"),
    px: t.Float64,
    mp: t.Map(t.String, t.Int64),
    xs: t.Array(t.Int64),
    j: t.JSON,
    tup: t.Tuple({ a: t.Int64, b: t.String }),
  });

  // 1. Readable .withRoles(...), .expect(law.*...), .over(...), .cum(...), .roll(...), and column named `law`
  const q1 = tbl
    .withRoles({ eventTime: "ts", tieBreakSeq: "id", entityKeys: ["sym"] })
    .filter((r) => r.law.gt(0))
    .expect(core.law.unique("sym", "ts", "id"), { assume: true })
    .expect(core.law.notNull("sym"), { check: true })
    .expect(core.law.between("px", { min: 0, minExclusive: true }), { check: true })
    .expect(core.law.in("sym", ["A", "B"]), { check: true })
    .assign((r) => ({
      ov: r.px.sum().over({ by: r.sym }),
      cm: r.px.sum().cum({ by: r.sym, orderBy: [r.ts.asc(), r.id.asc()] }),
      rl: r.px.mean().roll({ window: "1h", on: r.ts, by: r.sym }),
      rr: r.px.mean().roll({ rows: 3, orderBy: [r.ts.asc(), r.id.asc()] }),
      ni: r.px.nullIf(0),
      cl: r.px.clamp(0, 100),
      mv: r.mp.map.values(),
      mc: r.mp.map.contains("k"),
      ml: r.mp.map.len(),
      as: r.xs.arr.sort({ dir: "desc" }),
      tf: r.tup.tupleField("a"),
      jh: r.j.jsonHas("a.b"),
      jk: r.j.jsonKeys("a"),
    }));
  const src1 = toSource(q1.toIR());
  assert.ok(src1.includes(".withRoles(entityKeys: ['sym'], eventTime: 'ts', tieBreakSeq: 'id')"), src1);
  assert.ok(src1.includes("law.unique('sym', 'ts', 'id').assume()"), src1);
  assert.ok(src1.includes("law.notNull('sym').check()"), src1);
  assert.ok(src1.includes("law.between('px', min: 0, minExclusive: true).check()"), src1);
  assert.ok(src1.includes("law.in('sym', ['A', 'B']).check()"), src1);
  assert.ok(src1.includes(".over(by: [sym])"), src1);
  assert.ok(src1.includes(".cum(by: [sym], orderBy: [ts.asc(), id.asc()])"), src1);
  assert.ok(src1.includes(".roll(window: 1h, on: ts, by: [sym])"), src1);
  assert.ok(src1.includes(".roll(rows: 3, orderBy: [ts.asc(), id.asc()], by: [sym])"), src1);
  assert.ok(!src1.includes(".window({"), `expected readable over/cum/roll instead of .window({}):\n${src1}`);
  assert.ok(grammarReads(src1), `spec/source.ebnf rejected:\n${src1}`);
  assert.equal(roundTrip(q1.toIR(), SAFE), undefined);
  assert.equal(toSource(parseSource(src1, SAFE)), src1);

  // 2. Sort-key argMax/argMin round-trip
  const q2 = tbl.groupBy("sym").agg((r) => ({
    best: r.px.argMax(r.ts.desc({ nulls: "first" }), r.id.asc()),
    worst: r.px.argMin([r.ts.asc(), r.id.desc()]),
  }));
  const src2 = toSource(q2.toIR());
  assert.ok(src2.includes(".argMax(orderBy: [ts.desc().nullsFirst(), id.asc()])"), src2);
  assert.ok(src2.includes(".argMin(orderBy: [ts.asc(), id.desc()])"), src2);
  assert.ok(grammarReads(src2), `spec/source.ebnf rejected:\n${src2}`);
  assert.equal(roundTrip(q2.toIR(), SAFE), undefined);
  assert.equal(toSource(parseSource(src2, SAFE)), src2);

  // 3. Legacy JSON-blob withRoles / expect / window syntax remains parseable and canonicalizes to identical IR
  const legacy =
    "chdf 0.5.0\nscan(erg, src539)" +
    ".withRoles({ eventTime: 'ts', tieBreakSeq: 'id' })" +
    ".expect([{ atLeast: 'checked', law: { column: 'sym', kind: 'in', values: ['A', 'B'] } }])" +
    ".select(ov: px.sum().window({ by: [sym], kind: 'over', support: 'joint' }))";
  assert.ok(grammarReads(legacy), legacy);
  const parsedLegacy = parseSource(legacy, SAFE);
  const printedLegacy = toSource(parsedLegacy);
  assert.ok(printedLegacy.includes(".withRoles(eventTime: 'ts', tieBreakSeq: 'id')"), printedLegacy);
  assert.ok(printedLegacy.includes(".expect(law.in('sym', ['A', 'B']).check())"), printedLegacy);
  assert.ok(printedLegacy.includes(".over(by: [sym])"), printedLegacy);
  assert.equal(planHash(parseSource(printedLegacy, SAFE)), planHash(parsedLegacy));
});

test("L11, L15, S8 [fixture]: (decision 0184, #574) canonical source round-trips eqNullSafe, isFinite/isInfinite/finiteOrNull, tryCast, str.icontains, str.concatWs, dt.toUnixTimestamp, endOfWeek, and agoDate", () => {
  const tbl = tableRef("erg", "src574", {
    id: t.Int32,
    opt_i32: t.Nullable(t.Int32),
    px: t.Float64,
    opt_px: t.Nullable(t.Float64),
    s: t.String,
    opt_s: t.Nullable(t.String),
    d: t.Date,
    ts: t.DateTime64(3, "UTC"),
    tags: t.Array(t.String),
  });
  const q = tbl
    .filter((r) =>
      core.all(
        r.d.ge(core.agoDate("7d", { tz: "UTC" })),
        r.opt_px.eqNullSafe(r.px),
        r.s.notIn(["bad"]),
        r.tags.arr.contains(r.s),
        r.s.str.icontains(r.opt_s),
        undefined,
      ),
    )
    .assign((r) => ({
      tc: r.s.tryCast(t.Float64),
      fin: r.px.isFinite(),
      inf: r.px.isInfinite(),
      fin_null: r.px.finiteOrNull(),
      div_n: r.px.divOrNull(r.id),
      div_z: r.px.divOrZero(r.id),
      r_sub: r.id.rsub(100),
      r_div: r.id.rdiv(1),
      c_all: core.concat("#", r.id, r.s),
      c_ws: core.concatWs("-", r.opt_s, r.s, r.id),
      eow_d: r.d.endOfWeek(),
      eow_ts: r.ts.dt.endOfWeek({ tz: "UTC" }),
      eom_ts: r.ts.endOfMonth({ tz: "UTC" }),
      ux: r.ts.dt.toUnixTimestamp("ms"),
      w3: core.when(r.px.gt(0), "pos", "nonpos"),
      widened: r.opt_i32.fillNull(r.px),
    }));
  const src = toSource(q.toIR());
  assert.ok(src.includes(".eqNullSafe("), src);
  assert.ok(src.includes(".isFinite()"), src);
  assert.ok(src.includes(".isInfinite()"), src);
  assert.ok(src.includes(".finiteOrNull()"), src);
  assert.ok(src.includes(".tryCast("), src);
  assert.ok(src.includes(".endOfWeek("), src);
  assert.ok(src.includes(".dt.toUnixTimestamp("), src);
  assert.ok(src.includes(".str.icontains("), src);
  assert.ok(src.includes(".str.concatWs("), src);
  assert.ok(grammarReads(src), `spec/source.ebnf rejected:\n${src}`);
  assert.equal(roundTrip(q.toIR(), SAFE), undefined);
  assert.equal(toSource(parseSource(src, SAFE)), src);
});

test("L11, L15 [fixture]: (decision 0193, #580) canonical source & spec/source.ebnf round-trip centered/forward roll, sample, quantiles, topK, windowFunnel, unpivot, withRollup, and withCube", () => {
  const tbl = tableRef("erg", "src580", {
    sym: t.String,
    venue: t.String,
    ts: t.DateTime64(3, "UTC"),
    id: t.UInt64,
    px: t.Float64,
    bid: t.Float64,
    step1: t.Bool,
    step2: t.Bool,
  });

  // 1. scan sample + centered/forward row & time roll + quantiles + topK + windowFunnel + withRollup
  const q1 = tbl
    .sample(0.25, { offset: 0.5 })
    .assign((r) => ({
      c_rows: r.px.mean().roll({ preceding: 2, following: 2, by: "sym", orderBy: ["ts", "id"] }),
      f_rows: r.px.mean().roll({ preceding: 0, following: 3, by: "sym", orderBy: ["ts", "id"] }),
      c_time: r.px.mean().roll({ preceding: "1h", following: "30m", on: "ts", by: "sym" }),
      f_time: r.px.mean().roll({ preceding: "0ns", following: "1h", on: "ts", by: "sym", closed: "both" }),
    }))
    .groupBy("sym", "venue")
    .withRollup()
    .agg((r) => ({
      qs: r.px.quantiles([0.5, 0.9, 0.99]),
      qsa: r.px.quantiles([0.5], { approx: true }),
      top: r.venue.topK(3, { loadFactor: 5 }),
      wf1: core.windowFunnel("1h", r.ts, r.step1, r.step2),
      wf2: core.windowFunnel({ window: 100, on: r.id, conditions: [r.step1, r.step2], mode: "strict_once" }),
    }));
  const src1 = toSource(q1.toIR());
  assert.ok(src1.includes("sample: { k: 0.25, offset: 0.5 }"), src1);
  assert.ok(src1.includes("preceding: 2, following: 2"), src1);
  assert.ok(src1.includes("preceding: 0, following: 3"), src1);
  assert.ok(src1.includes("preceding: 1h, following: 30m"), src1);
  assert.ok(src1.includes("preceding: 0ns, following: 1h"), src1);
  assert.ok(src1.includes(".withRollup().agg("), src1);
  assert.ok(src1.includes(".quantiles("), src1);
  assert.ok(src1.includes(".topK("), src1);
  assert.ok(src1.includes("windowFunnel("), src1);
  assert.ok(grammarReads(src1), `spec/source.ebnf rejected:\n${src1}`);
  assert.equal(roundTrip(q1.toIR(), SAFE), undefined);
  assert.equal(toSource(parseSource(src1, SAFE)), src1);

  // 2. scan integer sample + final + withCube + unpivot
  const q2 = tbl
    .final()
    .sample(10000)
    .unpivot({ columns: ["px", "bid"], nameAs: "quote_side", valueAs: "val" })
    .groupBy("sym", "quote_side")
    .withCube()
    .agg((r) => ({ total: r.val.sum() }));
  const src2 = toSource(q2.toIR());
  assert.ok(src2.includes("final: true, sample: { k: 10000 }"), src2);
  assert.ok(src2.includes(".unpivot(columns: ['px', 'bid'], nameAs: 'quote_side', valueAs: 'val')"), src2);
  assert.ok(src2.includes(".withCube().agg("), src2);
  assert.ok(grammarReads(src2), `spec/source.ebnf rejected:\n${src2}`);
  assert.equal(roundTrip(q2.toIR(), SAFE), undefined);
  assert.equal(toSource(parseSource(src2, SAFE)), src2);
});



