// loadPlan and the canonical form (spec §3.1, §12.3): a plan is plain data that
// loads safely from an untrusted source, and has one canonical form and one
// hash. L11, L13 and L15.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { types } from "node:util";
import * as chdf from "../src/index.ts";
import { ChdfError, count, loadPlan, param, t, type LoadOptions, type Plan } from "../src/index.ts";
import { parseSource, toSource } from "../src/source.ts";
import { MAX_DEPTH, MAX_NODES } from "../src/load.ts";
import { compile } from "../src/bind.ts";
import { quote, sourceKey, type Col } from "../src/sql.ts";
import { t as runtimeTypes } from "../src/types.ts";
import { corpus } from "./corpus.ts";
import { trades } from "./fixture.ts";
import { bindingsOf } from "./generate.ts";
import { chainText, enumReads, forged, honest, namesText, nestedText, permalinks, places, ran, reads, wideText } from "./permalinks.ts";
import { apply, generate, orders, sources as orderSources, ways, type Step, type Told } from "./ways.ts";
import { snapshotOf, table as snapshotTable } from "./snapshots.ts";

// Some plans here are plain data or come from the implementation's own frames, which the public types do not know.
const canonicalize = chdf.canonicalize as unknown as (plan: unknown) => string;
const planHash = chdf.planHash as unknown as (plan: unknown) => string;
type Row = Record<string, any>;

const SAFE: LoadOptions = { mode: "safe" };
const ANY_SIZE: LoadOptions = { mode: "safe", maxNodes: 1e9, maxDepth: 1e9 };
const tradeSources = new Map([[sourceKey("market", "trades"), (trades as unknown as { cols: readonly Col[] }).cols]]);

/** "loaded", or the code of the ChdfError. Anything else thrown is a failure of the test. */
function outcome(plan: unknown, options: LoadOptions = SAFE): string {
  try {
    loadPlan(plan, options);
  } catch (error) {
    if (error instanceof ChdfError) return error.code;
    throw error;
  }
  return "loaded";
}

/** The canonical form as it was before the writer wrote keys itself: a sorted copy, then JSON. Right wherever no key is integer-like. */
const sortedCopy = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(sortedCopy);
  if (value !== null && typeof value === "object") return Object.fromEntries(Object.keys(value).sort().map((key) => [key, sortedCopy((value as Record<string, unknown>)[key])]));
  return value;
};

/** The same data with the keys of every object in the opposite order. */
const reversed = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(reversed);
  if (value !== null && typeof value === "object") return Object.fromEntries(Object.keys(value).reverse().map((key) => [key, reversed((value as Record<string, unknown>)[key])]));
  return value;
};

const everyNode = (value: unknown, visit: (node: object) => void): void => {
  const todo = [value];
  for (let next = todo.pop(); todo.length || next !== undefined; next = todo.pop()) {
    if (next === null || typeof next !== "object") continue;
    visit(next);
    todo.push(...Object.values(next));
  }
};

// ---- L11: a plan from outside is data --------------------------------------------

/** The honest permalink, built by verbs. */
const built = trades
  .filter((r) => [r.symbol.eq("SPY"), r.side.eq(param.optional("side")), r.venue.isIn(["NYSE", "ARCA"]), r.fee.notNull(), r.ts.ge("2026-01-01T00:00:00Z"), r.qty.gt(1), r.price.lt(param("cap", t.Float64))])
  .assign((r) => ({ notional: r.price.mul(r.qty) }))
  .groupBy("symbol")
  .agg((r) => ({ rows: count(), volume: r.qty.sum().where(r.side.is.BUY), median: r.notional.median(), last_venue: r.venue.max() }))
  .drop("last_venue")
  .rename({ rows: "n" })
  .distinct()
  .sortBy({ by: "n", dir: "desc" })
  .limit(10);

test("L11 [fixture]: a loaded plan is the built plan: the same bytes, the same hash, the same SQL and parameters", () => {
  const plan = built.toIR();
  const bytes = canonicalize(plan);
  for (const [what, input] of [["canonical text", bytes], ["a hand-written object", honest], ["hand-written text", JSON.stringify(honest)], ["keys in another order", reversed(honest)], ["indented text", JSON.stringify(honest, null, 2)]] as const) {
    const loaded = loadPlan(input, SAFE);
    assert.equal(canonicalize(loaded), bytes, what);
    assert.equal(planHash(loaded), planHash(plan), what);
    const bindings = { side: "BUY", cap: 100 };
    assert.deepEqual(compile(loaded.root as never, tradeSources, new Map(Object.entries(bindings))), built.bind(bindings).sql() as unknown, what);
    assert.equal(loadPlan(loaded, { mode: "trusted" }) === loaded, false, "loading again makes another plan");
    assert.equal(canonicalize(loadPlan(loaded, { mode: "trusted" })), bytes, "and the same one");
  }
});

test("L11 [fixture]: every operator the builder writes loads: neg, abs, pow and widen compile the same from the loaded plan", () => {
  const frame = trades.assign((r) => ({ a: r.qty.neg().abs(), b: r.qty.pow(2), c: r.qty.widen() }));
  const plan = frame.toIR();
  const loaded = loadPlan(canonicalize(plan), SAFE);
  assert.equal(canonicalize(loaded), canonicalize(plan));
  assert.equal(planHash(loaded), planHash(plan));
  assert.deepEqual(compile(loaded.root as never, tradeSources, new Map()), frame.sql() as unknown);
  for (const hostile of ["DROP", "neg", ""]) {
    const bad = JSON.parse(canonicalize(plan).replace('"NEG"', JSON.stringify(hostile))) as unknown;
    assert.throws(() => loadPlan(bad, SAFE), /E-IR/);
  }
  assert.throws(() => loadPlan(JSON.parse(canonicalize(plan).replace(/"to":"[^"]+"/, '"to":"Int64); DROP TABLE t --"')) as unknown, SAFE), /E-IR|E-TYPE/);
});

test("L11 [fixture]: what loads is a new plan: frozen, plain, and deaf to what it was read from", () => {
  const source = JSON.parse(JSON.stringify(honest)) as { root: { n: number; source: object } };
  const loaded = loadPlan(new Proxy(source, {}), SAFE);
  const bytes = canonicalize(loaded);
  let nodes = 0;
  everyNode(loaded, (node) => {
    nodes++;
    assert.ok(Object.isFrozen(node));
    assert.equal(types.isProxy(node), false);
    assert.ok(Array.isArray(node) || Object.getPrototypeOf(node) === Object.prototype);
  });
  assert.equal(nodes, 71, "every object and list of the plan");
  everyNode(source, (node) => assert.equal(Object.isFrozen(node), false, "the input is left as it was"));
  source.root.n = 1_000_000;
  source.root.source = { kind: "rawQuery" };
  assert.equal(canonicalize(loaded), bytes);
  assert.throws(() => ((loaded.root as { n: number }).n = 1), TypeError);
});

test("L11, L13 [fixture]: every malicious permalink is E-IR: nothing else is thrown, nothing runs, nothing hangs", () => {
  assert.ok(permalinks.length > 1500, `the corpus has ${permalinks.length} entries`);
  const before = [Object.getOwnPropertyNames(Object.prototype), Object.getOwnPropertyNames(Array.prototype), Object.getOwnPropertyNames(Function.prototype)].map(String);
  const loaded: string[] = [];
  let slowest = 0;
  let big = 0;
  for (const { what, plan, big: onlyBig, trusted } of permalinks) {
    const value = typeof plan === "function" ? plan() : plan;
    ran.count = 0;
    // Text is finite, so it is also tried with the limits out of the way: what is only too big then loads, and
    // everything else is still refused. A value that contains itself has no end, and only the limits stop it.
    // The two modes agree on everything this version reads, so the large entries are tried in one.
    const modes = typeof plan === "string" && plan.length > 100_000 ? [SAFE] : [SAFE, { mode: "trusted" } as const];
    for (const options of typeof plan === "string" ? [...modes, ANY_SIZE] : modes) {
      const started = performance.now();
      const result = outcome(value, options);
      slowest = Math.max(slowest, performance.now() - started);
      const expected = (onlyBig && options === ANY_SIZE) || (trusted && options.mode === "trusted") ? "loaded" : "E-IR";
      if (result !== expected) loaded.push(`${what}: ${result}`);
    }
    if (onlyBig) big++;
    // A getter, a conversion or a method of the input would be its author's code. A proxy's traps cannot be avoided: reading it is running them.
    if (!what.startsWith("a proxy")) assert.equal(ran.count, 0, `${what}: loading ran code from the input`);
  }
  assert.deepEqual(loaded, []);
  assert.equal(big, 7);
  assert.ok(slowest < 20_000, `the slowest entry took ${slowest.toFixed(0)} ms`);
  assert.equal(({} as { polluted?: unknown }).polluted, undefined);
  assert.equal(([] as { polluted?: unknown }).polluted, undefined);
  assert.deepEqual([Object.getOwnPropertyNames(Object.prototype), Object.getOwnPropertyNames(Array.prototype), Object.getOwnPropertyNames(Function.prototype)].map(String), before);
});

test("L11 [fixture]: what left the malicious list because a builder now writes it loads as itself, and compiling it refuses by name", () => {
  assert.equal(reads.length, 6);
  for (const { what, plan } of reads) {
    const loaded = loadPlan(plan, SAFE);
    assert.equal(canonicalize(loaded), canonicalize(JSON.parse(plan as string)), what);
    assert.notEqual(canonicalize(loaded), canonicalize(honest), what);
    // A grid is beside the root, not in it (decision 0037): the honest plan's root, which compiles.
    if (what === "a quantize") assert.equal(canonicalize(loaded.root as never), canonicalize(honest["root"] as never), what);
    // A distinct reduction (decision 0041) and a bucket (T2, decision 0085) have lowerings, and compile.
    else if (what === "a distinct reduction" || what === "a bucket") assert.doesNotThrow(() => compile(loaded.root as never, tradeSources, new Map()), what);
    // The whole quotient and what it leaves have one since decision 0045. Here they stand where a comparison of text stood: a type error.
    else if (/_OR_NULL$/.test(what)) assert.throws(() => compile(loaded.root as never, tradeSources, new Map()), /E-TYPE: (floordiv|mod) needs numbers, not String/, what);
    // IS_NAN compiles since A18. Here it stands on a Bool predicate: a type error.
    else if (what === "the unary operator IS_NAN") assert.throws(() => compile(loaded.root as never, tradeSources, new Map()), /E-TYPE: isNaN needs a float, not Bool/, what);
    else assert.throws(() => compile(loaded.root as never, tradeSources, new Map()), /E-CAPABILITY: Compiling /, what);
  }
});

test("L11 [fixture]: an Enum as the server writes one, numbered another way than t numbers it, loads as itself: from 0, below 0, at the ends of its width, and an Enum16 of two labels (decision 0033)", () => {
  assert.equal(enumReads.length, 7);
  for (const { what, plan } of enumReads) {
    const loaded = loadPlan(plan, SAFE);
    assert.equal(canonicalize(loaded), canonicalize(JSON.parse(plan as string)), what);
    assert.equal(planHash(loaded), planHash(JSON.parse(plan as string)), what);
    assert.throws(() => compile(loaded.root as never, tradeSources, new Map()), /E-TYPE: UInt32 is not comparable with Enum/, what);
  }
});

/** SQL with every quoted name taken out, read as the server reads one: what is left is the text the compiler wrote. */
function skeleton(sql: string): { text: string; names: string[] } {
  let text = "";
  const names: string[] = [];
  for (let i = 0; i < sql.length; i++) {
    if (sql[i] !== "`") {
      text += sql[i];
      continue;
    }
    let name = "";
    for (i++; sql[i] !== "`"; i++) {
      assert.ok(i < sql.length, "a quoted name that does not end");
      name += sql[i] === "\\" ? sql[++i] : sql[i];
    }
    names.push(name);
    text += "?";
  }
  return { text, names };
}

test("L8, L11 [fixture]: SQL in any string of a plan is refused, or arrives as one quoted name or one bound value", () => {
  const HARMLESS = "zz_harmless";
  const bindings = new Map<string, unknown>([["side", "BUY"], ["cap", 100]]);
  /** What compiling gives: the text the compiler wrote, the names in it and the parameters, or the code it refused with. */
  const compiled = (plan: Plan): { text: string; names: string[]; params: unknown } | string => {
    let scan = plan.root as unknown as { source?: never; database: string; table: string };
    while (scan.source) scan = scan.source;
    try {
      const { sql, params } = compile(plan.root as never, new Map([[sourceKey(scan.database, scan.table), tradeSources.get(sourceKey("market", "trades"))!]]), bindings);
      return { ...skeleton(sql), params };
    } catch (error) {
      return (error as ChdfError).code;
    }
  };
  const strings = places().filter(({ value }) => typeof value === "string");
  assert.equal(strings.length, 105, "every string of the honest plan");
  const positions = new Set<string>();
  let [asName, asValue, refused] = [0, 0, 0];
  for (const { path } of strings) {
    // The same plan with a word nobody could object to in that place, if a word may stand there at all.
    let reference: ReturnType<typeof compiled> | undefined;
    try {
      reference = compiled(loadPlan(JSON.stringify(forged(path, HARMLESS)), SAFE));
    } catch {
      // Not a place for any text: a kind, an operator, a type, a number written as text.
    }
    for (const entry of corpus) {
      const shown = `${JSON.stringify(entry)} at ${path.join(".")}`;
      let loaded: Plan;
      try {
        loaded = loadPlan(JSON.stringify(forged(path, entry)), SAFE);
      } catch (error) {
        assert.equal((error as ChdfError).code, "E-IR", shown);
        refused++;
        continue;
      }
      // It loaded, so it is in a place where any text is data, and it arrived as itself.
      assert.notEqual(reference, undefined, `${shown} loaded where a harmless word does not`);
      let at: unknown = loaded;
      for (const key of path) at = (at as Record<string | number, unknown>)[key];
      assert.equal(at, entry, shown);
      const result = compiled(loaded);
      // A column that is not in the table is refused by name for the entry as for the harmless word.
      if (typeof result === "string" || typeof reference === "string") {
        assert.equal(result, reference, shown);
        assert.match(String(result), /^E-NAME$/, shown);
        continue;
      }
      // The text the compiler wrote is the same as for the harmless word: the entry is in no part of it.
      assert.equal(result.text, reference!.text, shown);
      const swap = (value: unknown): unknown => (value === entry ? HARMLESS : value);
      assert.deepEqual(result.names.map(swap), reference!.names, shown);
      assert.deepEqual((result.params as { name: string; type: string; value: unknown }[]).map((p) => ({ ...p, value: swap(p.value) })), reference!.params, shown);
      if (path.at(-1) === "value") asValue++;
      else asName++;
      positions.add(path.filter((key) => typeof key === "string").at(-1)!);
    }
  }
  // An alias that a later verb names (`notional`, `n`) cannot be changed without that verb failing by name, so it never gets as far as SQL.
  // Nor can a name a `drop` lists: pass 1 holds it to the columns of the frame, as the verb does (issue #96).
  assert.deepEqual([...positions].sort(), ["database", "keys", "measures", "table", "value"]);
  // 375 arrive as names now that a text in the names of a `drop` is refused by name: the floor was 500 while those were counted.
  assert.ok(asName > 350 && asValue > 200 && refused > 5000, `${asName} as names, ${asValue} as values, ${refused} refused`);
});

test("L11 [fixture]: an IR version of this major loads as it is written, and a newer major is E-IR (spec §3.1)", () => {
  const scan = { kind: "scan", database: "market", table: "trades", final: false };
  const hashes = ["0.5.0", "0.5.1", "0.6.0", "0.4.0", "0.0.0", "0.99.12"].map((irVersion) => {
    const loaded = loadPlan({ irVersion, root: scan }, SAFE);
    assert.equal(loaded.irVersion, irVersion);
    return planHash(loaded);
  });
  assert.equal(hashes[0], planHash(trades.toIR()));
  assert.equal(new Set(hashes).size, hashes.length, "the version is under the hash");
  for (const irVersion of ["1.0.0", "1.5.0", "2.0.0", "10.0.0"]) assert.equal(outcome({ irVersion, root: scan }), "E-IR", irVersion);
});

test("L11 [fixture]: loadPlan needs a mode, and both modes refuse what this version does not read", () => {
  for (const options of [null, {}, { mode: "unsafe" }, { mode: true }, { maxNodes: 5 }]) assert.equal(outcome(honest, options as never), "E-TYPE", JSON.stringify(options));
  assert.throws(() => (loadPlan as (json: unknown) => Plan)(honest), /E-TYPE: loadPlan needs a mode/);
  const call = forged(["root", "source", "source", "source", "source", "source", "source", "source", "predicates", 0], { kind: "call", fn: "sleep", params: [], args: [] });
  const raw = forged(["root", "source", "source", "source", "source", "source", "source", "source", "predicates", 0], { kind: "raw", parts: ["1"] });
  for (const mode of ["safe", "trusted"] as const) {
    assert.equal(outcome(honest, { mode }), "loaded");
    assert.equal(outcome({ irVersion: "0.5.0", root: { kind: "rawQuery", parts: ["SELECT 1"] } }, { mode, allowFunctions: ["sleep"] }), mode === "safe" ? "E-IR" : "loaded");
    // A call is read where its caller allows it, or the plan is trusted; a raw fragment only where the plan is trusted (L11).
    assert.equal(outcome(call, { mode, allowFunctions: ["sleep"] }), "loaded");
    assert.equal(outcome(call, { mode, allowFunctions: ["sleepy"] }), mode === "safe" ? "E-IR" : "loaded");
    assert.equal(outcome(raw, { mode, allowFunctions: ["sleep"] }), mode === "safe" ? "E-IR" : "loaded");
  }
  // The allow-list is a list of function names, and nothing else is.
  for (const allowFunctions of ["sleep", [1], ["sleep()"], [""]]) assert.equal(outcome(honest, { mode: "safe", allowFunctions } as never), allowFunctions === "sleep" ? "E-TYPE" : "E-NAME", JSON.stringify(allowFunctions));
});

test("L11 [fixture]: a name is any text the server can hold, __proto__ and 2024 included, and a value is any text", () => {
  // Names travel in lists of pairs, never as keys, so no name can collide with a key or move (spec §3.1 rule 2).
  for (const name of ["__proto__", "constructor", "prototype", "toString", "2024", "0", "-1", "a b", "sel`ect", "naïve", "日本", "x'; DROP TABLE market.canary; --"]) {
    const plan = { irVersion: "0.5.0", root: { kind: "project", mode: "select", exprs: [[name, { kind: "col", name }], ["b", { kind: "col", name: "b" }]], source: { kind: "scan", database: name, table: name, final: false } } };
    const loaded = loadPlan(JSON.stringify(plan), SAFE);
    assert.equal(canonicalize(loaded), JSON.stringify(sortedCopy(plan)), name);
    const cols = [name, "b"].map((n) => ({ name: n, rt: runtimeTypes.String.rt }));
    const { sql } = compile(loaded.root as never, new Map([[sourceKey(name, name), cols]]), new Map());
    // A name an expression could not have is read in the one stage; any other in a stage that only moves the columns (decision 0039, point 10).
    const safe = /^[A-Za-z_][A-Za-z0-9_]*$/.test(name);
    assert.equal(
      sql,
      safe
        ? `SELECT _chdf_0.${quote(name)} AS ${quote(name)}, _chdf_0.\`b\` AS \`b\` FROM ${quote(name)}.${quote(name)} AS _chdf_0`
        : `SELECT _chdf_1.\`_chdf_a0\` AS ${quote(name)}, _chdf_1.\`_chdf_a1\` AS \`b\` FROM (SELECT _chdf_0.${quote(name)} AS \`_chdf_a0\`, _chdf_0.\`b\` AS \`_chdf_a1\` FROM ${quote(name)}.${quote(name)} AS _chdf_0) AS _chdf_1`,
      name,
    );
  }
  for (const value of ["", "\0", "a\0b", "'", " ", "x".repeat(1_000_000)]) {
    const loaded = loadPlan(JSON.stringify(forged(["root", "source", "source", "source", "source", "source", "source", "source", "predicates", 0, "rhs", "value"], value)), SAFE);
    assert.ok(canonicalize(loaded).includes(JSON.stringify(value)));
  }
  // JSON has one zero for a count, and -0 is another way to write it.
  assert.equal(Object.is((loadPlan(JSON.stringify(honest).replace('"offset":0', '"offset":-0'), SAFE).root as { offset: number }).offset, 0), true);
});

// ---- L13: bounded ------------------------------------------------------------------

test("L13 [fixture]: an oversized plan is refused: at the node limit and the depth limit it loads, one over it is E-IR", () => {
  assert.deepEqual([MAX_NODES, MAX_DEPTH], [10_000, 256], "the defaults, which the spec does not give");
  // A chain of n limits over a scan is n + 1 nodes, n + 1 deep.
  assert.equal(outcome(chainText(MAX_DEPTH - 1)), "loaded");
  assert.equal(outcome(chainText(MAX_DEPTH)), "E-IR");
  // An expression under n NOTs in a filter over a scan is n + 2 deep.
  assert.equal(outcome(nestedText(MAX_DEPTH - 2)), "loaded");
  assert.equal(outcome(nestedText(MAX_DEPTH - 1)), "E-IR");
  // A filter with one `in` over n literals is n + 4 nodes.
  assert.equal(outcome(wideText(MAX_NODES - 4)), "loaded");
  assert.equal(outcome(wideText(MAX_NODES - 3)), "E-IR");
  // A name in a drop or a rename counts as a node: a drop of n names over a scan is n + 2.
  assert.equal(outcome(namesText(MAX_NODES - 2)), "loaded");
  assert.equal(outcome(namesText(MAX_NODES - 1)), "E-IR");

  // The caller's limits, either way.
  assert.equal(outcome(chainText(MAX_DEPTH), { mode: "safe", maxDepth: MAX_DEPTH + 1 }), "loaded");
  assert.equal(outcome(chainText(9), { mode: "safe", maxDepth: 10 }), "loaded");
  assert.equal(outcome(chainText(10), { mode: "safe", maxDepth: 10 }), "E-IR");
  assert.equal(outcome(chainText(9), { mode: "safe", maxNodes: 10 }), "loaded");
  assert.equal(outcome(chainText(10), { mode: "safe", maxNodes: 10 }), "E-IR");
  assert.equal(outcome(wideText(MAX_NODES), { mode: "trusted", maxNodes: MAX_NODES + 4 }), "loaded");
  assert.equal(outcome(chainText(0), { mode: "safe", maxNodes: 1, maxDepth: 1 }), "loaded");
  for (const limit of [0, -1, NaN, "many", null]) {
    assert.equal(outcome(chainText(0), { mode: "safe", maxNodes: limit as never }), "E-IR", `maxNodes: ${String(limit)}`);
    assert.equal(outcome(chainText(0), { mode: "safe", maxDepth: limit as never }), "E-IR", `maxDepth: ${String(limit)}`);
  }
  assert.equal(outcome(honest, { mode: "safe", maxNodes: 47 }), "E-IR");
  assert.equal(outcome(honest, { mode: "safe", maxNodes: 48, maxDepth: 11 }), "loaded", "the honest plan is 48 nodes, two of them names, and 11 deep");
  assert.equal(outcome(honest, { mode: "safe", maxDepth: 10 }), "E-IR");
});

test("L13 [fixture]: depth costs no stack: a plan 100 000 deep loads when the limits allow it, and has its bytes and its hash", () => {
  for (const text of [chainText(100_000), nestedText(100_000)]) {
    const loaded = loadPlan(text, ANY_SIZE);
    const bytes = canonicalize(loaded);
    assert.equal(bytes.length, text.length);
    assert.equal(canonicalize(JSON.parse(text) as Plan), bytes, "plain data has the same canonical form, and that too is written without recursion");
    assert.match(planHash(loaded), /^[0-9a-f]{32}$/);
    assert.equal(planHash(loadPlan(bytes, ANY_SIZE)), planHash(loaded));
  }
});

/** The time of the fastest of a few runs, in milliseconds. */
function fastest(run: () => void, runs = 7): number {
  let best = Infinity;
  for (let i = 0; i < runs; i++) {
    const started = performance.now();
    run();
    best = Math.min(best, performance.now() - started);
  }
  return best;
}

/**
 * Whether `large` takes no more than linear time beside `small`, which is `factor` times smaller. A step that is
 * quadratic takes `factor` times longer than a linear one, so a bound halfway between the two on a log scale
 * tells the two apart, with room for a machine that is busy: larger inputs also miss the cache more. Measured up to
 * three times, because one slow run proves nothing and three in a row do.
 */
function linear(what: string, factor: number, small: () => void, large: () => void): void {
  const slack = Math.sqrt(factor);
  let ratios = "";
  for (let attempt = 0; attempt < 3; attempt++) {
    // The small input is run several times over, so that its time is well above what the clock can resolve.
    const a = fastest(() => { for (let i = 0; i < 8; i++) small(); }) / 8;
    const b = fastest(large);
    if (b / a < factor * slack) return;
    ratios += ` ${a.toFixed(3)} ms then ${b.toFixed(3)} ms;`;
  }
  assert.fail(`${what} is not linear: for ${factor} times the nodes,${ratios} a linear step is ${factor} times and a quadratic one ${factor * factor}`);
}

/** A chain of `n` verbs of constant width: every node has the same few fields, whatever the length. */
function constantWidth(n: number): typeof trades {
  let frame = trades.filter((r) => r.qty.gt(0));
  for (let i = 1; i < n; i++) frame = i % 3 === 0 ? frame.filter((r) => r.qty.gt(i)) : i % 3 === 1 ? frame.sortBy({ by: "ts", dir: i % 2 ? "asc" : "desc" }) : frame.limit(i);
  return frame;
}

test("L13 [fixture]: canonicalize, planHash and loadPlan take time linear in the nodes of a constant-width chain", () => {
  const SMALL = 500;
  const FACTOR = 32;
  const small = constantWidth(SMALL).toIR();
  const large = constantWidth(SMALL * FACTOR).toIR();
  const text = [canonicalize(small), canonicalize(large)] as const;
  assert.ok(text[1].length / text[0].length < FACTOR * 1.05, "the bytes are linear in the nodes");

  // Work that can be counted. Every hash encodes its bytes once, and every node is an object that the loader makes and freezes.
  const counted = (run: () => void): { encoded: number; frozen: number } => {
    const { encode } = TextEncoder.prototype;
    const { freeze } = Object;
    const seen = { encoded: 0, frozen: 0 };
    TextEncoder.prototype.encode = function (this: TextEncoder, input?: string) {
      seen.encoded += input?.length ?? 0;
      return encode.call(this, input);
    } as typeof encode;
    Object.freeze = ((value: unknown) => (seen.frozen++, freeze(value))) as typeof freeze;
    try {
      run();
    } finally {
      TextEncoder.prototype.encode = encode;
      Object.freeze = freeze;
    }
    return seen;
  };
  // A plan no hash has been asked of: the same bytes, loaded again.
  const fresh = (i: 0 | 1): Plan => loadPlan(text[i], ANY_SIZE);
  const work = ([0, 1] as const).map((i) => {
    const plan = fresh(i);
    return { ...counted(() => planHash(plan)), load: counted(() => fresh(i)).frozen };
  });
  assert.ok(work[1]!.encoded / work[0]!.encoded < FACTOR * 1.05, `planHash encoded ${work[0]!.encoded} then ${work[1]!.encoded} characters`);
  assert.ok(work[1]!.load / work[0]!.load < FACTOR * 1.05, `loadPlan froze ${work[0]!.load} then ${work[1]!.load} objects`);

  // And time, where a quadratic step would not show in a count: a serialiser that searches its own stack at every
  // level, as JSON.stringify does for cycles, is linear in what it writes and quadratic in the depth.
  linear("canonicalize", FACTOR, () => canonicalize(small), () => canonicalize(large));
  linear("loadPlan", FACTOR, () => fresh(0), () => fresh(1));
  // A plan is hashed once and remembered node by node, so each run hashes a copy: the same nodes, made again.
  const again = (plan: Plan): Plan => {
    const nodes: { source?: unknown }[] = [];
    for (let node = plan.root as { source?: never } | undefined; node; node = node.source) nodes.push(node);
    let root: unknown;
    for (let node = nodes.pop(); node; node = nodes.pop()) root = root ? { ...node, source: root } : { ...node };
    return { ...plan, root } as Plan;
  };
  assert.equal(canonicalize(again(large)), text[1]);
  linear("planHash", FACTOR, () => planHash(again(small)), () => planHash(again(large)));
});

test("L13 [fixture]: sql() takes time linear in the nodes of a constant-width chain, where every verb is a stage of its own", () => {
  // A limit over a limit cannot share a stage, so n limits are n nested SELECTs: the text of the innermost is inside all
  // the others. Copying it once for each is quadratic. Deeper than a few thousand, compile() runs out of stack (issue #85).
  const chain = (n: number): typeof trades => {
    let frame = trades;
    for (let i = 0; i < n; i++) frame = i % 2 ? frame.limit(1000 - (i % 7)) : frame.sortBy("ts").limit(2000 + i);
    return frame;
  };
  const [small, large] = [chain(100), chain(1600)];
  assert.ok(large.sql().sql.length / small.sql().sql.length < 16 * 1.05, "the SQL text is linear in the nodes");
  assert.equal(large.sql().sql.split("SELECT").length - 1, 1600);
  linear("sql()", 16, () => small.sql(), () => large.sql());
});

/**
 * Every operator the guide lists on a row expression (spec/data/types.json), and how it is nested inside itself, or alternated
 * with another operator so that its result comes back to a type it takes. A lowering that writes an operand twice doubles the
 * text at every level of such nesting, which no bound on a computed column sees: it counts columns, not the depth of one
 * expression. A recipe that is refused today (E-CAPABILITY) is measured by itself the day it compiles.
 */
type Nest = { readonly from: string; readonly nest: (e: any, r: any, level: number) => any; readonly side?: "argument"; readonly asData?: true };
/** A recipe over the plan's own nodes, for what only a plan that arrived as data holds (a parameter inside a written list, S27). */
const asData = (from: string, nest: (node: object, level: number) => object): Nest => ({ from, nest, asData: true });
/** A recipe that nests on the argument: the expression so far is the operand an operator takes, beside a column as its receiver. */
const argument = (from: string, nest: Nest["nest"]): Nest => ({ from, nest, side: "argument" });
const NESTED: Readonly<Record<string, readonly Nest[]>> = {
  abs: [{ from: "f", nest: (e) => e.abs() }],
  neg: [{ from: "f", nest: (e) => e.neg() }],
  add: [{ from: "f", nest: (e, r) => e.add(r.f) }, { from: "d", nest: (e, r) => e.add(r.d) }, argument("f", (e, r) => r.f.add(e)), argument("d", (e, r) => r.d.add(e))],
  sub: [{ from: "f", nest: (e, r) => e.sub(r.f) }, { from: "d", nest: (e, r) => e.sub(r.d) }, argument("f", (e, r) => r.f.sub(e)), argument("d", (e, r) => r.d.sub(e))],
  // A product has the places of both operands (S13): by a decimal of none, and by an integer, it keeps its own at any depth.
  mul: [{ from: "f", nest: (e, r) => e.mul(r.f) }, { from: "d", nest: (e, r) => e.mul(r.z) }, { from: "d", nest: (e, r) => e.mul(r.i) }, argument("f", (e, r) => r.f.mul(e)), argument("d", (e, r) => r.z.mul(e)), argument("d", (e, r) => r.i.mul(e))],
  // S13 masks a divisor that is zero: a doubling there shows only on the argument side. A decimal quotient is written one of three
  // ways (decision 0045): in 128 bits (a Decimal(9, 2) by an integer), in 256 (d), and by divideDecimal (w, of 76 digits).
  div: [
    { from: "f", nest: (e, r) => e.div(r.f) }, { from: "d", nest: (e, r) => e.div(r.d) }, { from: "d", nest: (e, r) => e.div(r.i) }, { from: "w", nest: (e, r) => e.div(r.w) },
    argument("f", (e, r) => r.f.div(e)), argument("d", (e, r) => r.d.div(e)), argument("d", (e, r) => r.i.div(e)), argument("w", (e, r) => r.w.div(e)),
  ],
  mod: [{ from: "f", nest: (e, r) => e.mod(r.f) }, { from: "n", nest: (e, r) => e.mod(r.i) }, argument("f", (e, r) => r.f.mod(e)), argument("n", (e, r) => r.i.mod(e))],
  floordiv: [{ from: "f", nest: (e, r) => e.floordiv(r.f) }, { from: "n", nest: (e, r) => e.floordiv(r.i) }, argument("f", (e, r) => r.f.floordiv(e)), argument("n", (e, r) => r.i.floordiv(e))],
  pow: [{ from: "f", nest: (e, r) => e.pow(r.f) }, argument("f", (e, r) => r.f.pow(e))],
  // A type has a widest size: each widen is cast back, so the depth is not bounded by the sizes.
  widen: [{ from: "i", nest: (e) => e.widen().cast(t.Int32) }],
  cast: [{ from: "i", nest: (e) => e.cast(t.Int64).cast(t.Int32) }],
  as: [{ from: "f", nest: (e) => e.as(t.Float64) }],
  and: [{ from: "nb", nest: (e, r) => e.and(r.b) }, argument("nb", (e, r) => r.b.and(e))],
  or: [{ from: "nb", nest: (e, r) => e.or(r.b) }, argument("nb", (e, r) => r.b.or(e))],
  not: [{ from: "nb", nest: (e) => e.not() }],
  eq: [{ from: "nb", nest: (e, r) => e.eq(r.b) }, argument("nb", (e, r) => r.b.eq(e))],
  ne: [{ from: "nb", nest: (e, r) => e.ne(r.b) }, argument("nb", (e, r) => r.b.ne(e))],
  isIn: [
    { from: "nb", nest: (e) => e.isIn([]) },
    { from: "nb", nest: (e, _, level) => e.isIn(param(`l${level}`)) },
    { from: "nb", nest: (e) => e.isIn([true]) },
    { from: "b", nest: (e) => e.isIn([]) },
    // Beside a float a value that is not a literal is written as an equality with the argument (S27): the argument once more for each.
    // The builders refuse a parameter inside a written list (E-TYPE); a plan that arrived as data may hold one.
    ...["f", "nf"].map((from) => asData(from, (node, level) => ({ kind: "cast", to: "Float64", arg: { kind: "in", arg: node, values: [{ kind: "param", name: `v${level}`, type: "Float64" }] } }))),
  ],
  isNull: [{ from: "nb", nest: (e) => e.isNull() }, { from: "nb", nest: (e) => e.isNull().isIn([]) }],
  notNull: [{ from: "nb", nest: (e) => e.notNull() }],
  fillNull: [{ from: "nf", nest: (e, r) => e.fillNull(r.nf) }, { from: "nf", nest: (e) => e.fillNull(0).nanToNull() }, argument("nf", (e, r) => r.nf.fillNull(e))],
  nanToNull: [{ from: "nf", nest: (e) => e.nanToNull().fillNull(0) }],
  // A test of a number is a Bool, which a cast brings back to a number.
  isNaN: [{ from: "f", nest: (e) => e.isNaN().cast(t.Float64) }],
  ge: [{ from: "f", nest: (e, r) => e.ge(r.f).cast(t.Float64) }, argument("f", (e, r) => r.f.ge(e).cast(t.Float64))],
  gt: [{ from: "f", nest: (e, r) => e.gt(r.f).cast(t.Float64) }, argument("f", (e, r) => r.f.gt(e).cast(t.Float64))],
  le: [{ from: "f", nest: (e, r) => e.le(r.f).cast(t.Float64) }, argument("f", (e, r) => r.f.le(e).cast(t.Float64))],
  lt: [{ from: "f", nest: (e, r) => e.lt(r.f).cast(t.Float64) }, argument("f", (e, r) => r.f.lt(e).cast(t.Float64))],
  between: [{ from: "f", nest: (e) => e.between(0, 1).cast(t.Float64) }],
  plus: [{ from: "day", nest: (e) => e.plus("1d") }, { from: "at", nest: (e) => e.plus("1h") }],
  minus: [{ from: "day", nest: (e) => e.minus("1d") }, { from: "at", nest: (e) => e.minus("1h") }],
  dt: [{ from: "at", nest: (e) => e.dt.floor("1h") }],
  str: [{ from: "s", nest: (e) => e.str.lower() }, { from: "s", nest: (e) => e.str.slice(1, 3) }],
  bytes: [{ from: "s", nest: (e) => e.bytes.slice(1, 3) }],
  arr: [{ from: "a", nest: (e) => e.arr.map((x: any) => x.add(1)) }, { from: "a", nest: (e) => e.arr.filter((x: any) => x.gt(1)) }],
  // Windows over windows.
  shift: [{ from: "f", nest: (e) => e.shift(1) }],
  diff: [{ from: "f", nest: (e) => e.diff(1) }],
  pctChange: [{ from: "f", nest: (e) => e.pctChange(1) }],
};
/**
 * Operators that take an expression as an argument besides their receiver, where a lowering may write that operand twice (a divisor
 * masked, a fallback guarded): each has a recipe on the argument side as well, or the reason it cannot. The guide's data does not say
 * which operators these are, so they are named here, and checked against its names.
 */
const TAKES_EXPRESSION = ["add", "sub", "mul", "div", "mod", "floordiv", "pow", "and", "or", "eq", "ne", "ge", "gt", "le", "lt", "fillNull", "between", "inRange"] as const;
const ARGUMENT_NOT_NESTED: Readonly<Record<string, string>> = {
  between: "its bounds are literals or parameters, never an expression",
  inRange: "an expression bound is a date or a time, and the result is a Bool, which no operator turns back into either",
};
/** Operators that cannot take their own result, or reach it through another operator that compiles or is specified, and why. */
const NOT_NESTED: Readonly<Record<string, string>> = {
  inRange: "a Bool, which no operator turns back into a date or a time",
  is: "a Bool, which no operator turns back into an Enum",
  values: "the labels of an Enum, constants that take no argument",
  at: "a map's value, and a value of a map is no map: `map.at(k).at(k)` needs a map of maps, which no operator builds",
  keys: "an array of a map's keys, and an array has no keys",
  asc: "a sort key spec for sortBy/orderBy, not an expression",
  desc: "a sort key spec for sortBy/orderBy, not an expression",
  ...Object.fromEntries(["corr", "count", "cov", "ewm", "first", "last", "max", "mean", "median", "min", "nunique", "quantile", "std", "sum", "sumOrNull", "var", "wavg"].map((name) => [name, "a reduction, whose argument is a row expression and not a reduction (S4)"])),
};

test("L13 [fixture]: an operator nested inside itself grows the SQL linearly in the depth, for every operator the guide lists on a row expression", async () => {
  const listed = new Set(Object.values((await import("../spec/data/types.json", { with: { type: "json" } })).default.operators.row).flat() as string[]);
  // Complete against the guide, and nothing here the guide no longer lists.
  for (const name of listed) assert.ok(name in NESTED || name in NOT_NESTED, `the guide lists ${name}() on a row expression: say how to nest it (NESTED) or why it cannot be (NOT_NESTED)`);
  for (const name of [...Object.keys(NESTED), ...Object.keys(NOT_NESTED), ...TAKES_EXPRESSION]) assert.ok(listed.has(name), `${name} is not an operator the guide lists`);
  for (const name of TAKES_EXPRESSION) assert.ok((NESTED[name] ?? []).some((recipe) => recipe.side === "argument") || name in ARGUMENT_NOT_NESTED, `${name}() takes an expression as an argument: nest it on that side too, or say why it cannot be`);
  for (const name of Object.keys(ARGUMENT_NOT_NESTED)) assert.ok((TAKES_EXPRESSION as readonly string[]).includes(name), `${name} is not listed as taking an expression`);
  // An event time and a tie-break: an operation that depends on the order of rows has a total one here (S1).
  const table: any = chdf.tableRef("x", "y", { n: t.Nullable(t.Int32), i: t.Int32, f: t.Float64, nf: t.Nullable(t.Float64), d: t.Decimal(18, 4), z: t.Decimal(18, 0), w: t.Decimal(76, 4), b: t.Bool, nb: t.Nullable(t.Bool), s: t.String, day: t.Date, at: t.DateTime("UTC"), a: t.Array(t.Int32) }).withRoles({ eventTime: "at", tieBreakSeq: "i" });
  const model = chdf.catalog(snapshotOf([snapshotTable("x", "y", [["n", "Nullable(Int32)"], ["i", "Int32"], ["f", "Float64"], ["nf", "Nullable(Float64)"], ["d", "Decimal(18, 4)"], ["z", "Decimal(18, 0)"], ["w", "Decimal(76, 4)"], ["b", "Bool"], ["nb", "Nullable(Bool)"], ["s", "String"], ["day", "Date"], ["at", "DateTime('UTC')"], ["a", "Array(Int32)"]])]));
  const nested = (recipe: Nest, depth: number): { sql(): { sql: string } } => {
    if (recipe.asData) {
      let node: object = { kind: "col", name: recipe.from };
      for (let level = 0; level < depth; level++) node = recipe.nest(node, undefined, level);
      return model.frame(loadPlan(JSON.stringify({ irVersion: "0.5.0", root: { kind: "project", mode: "select", exprs: [["z", node]], source: { kind: "scan", database: "x", table: "y", final: false } } }), { mode: "safe" })) as never;
    }
    return table.select((r: any) => {
      let e = r[recipe.from];
      for (let level = 0; level < depth; level++) e = recipe.nest(e, r, level);
      return { z: e };
    });
  };
  const DEPTHS = [4, 8, 16] as const;
  const grown: string[] = [];
  const refused: string[] = [];
  const faster: string[] = [];
  for (const [name, recipes] of Object.entries(NESTED)) {
    recipes.forEach((recipe, which) => {
      const what = `${name}() #${which + 1}${recipe.side === "argument" ? " on the argument" : ""}`;
      let length: number[];
      try {
        length = DEPTHS.map((depth) => nested(recipe, depth).sql().sql.length);
      } catch (error) {
        assert.ok(error instanceof ChdfError && error.code === "E-CAPABILITY", `${what}: ${String(error)}`);
        refused.push(what);
        return;
      }
      // Linear: levels 8 to 16 add per level what levels 4 to 8 did. The bound allows half as much again and 4 characters, for a
      // parameter's name that grows a digit; a text that writes its argument twice adds per level all it has, which at those
      // depths is a hundred times as much and more.
      const [early, late] = [(length[1]! - length[0]!) / 4, (length[2]! - length[1]!) / 8];
      grown.push(`${what} ${late.toFixed(0)}/level`);
      if (late > 1.5 * early + 4) faster.push(`${what} grows ${early.toFixed(0)} characters per level from depth 4 to 8 and ${late.toFixed(0)} from 8 to 16: lengths ${length.join(", ")}`);
    });
  }
  if (process.env["CHDF_NEST_REPORT"]) console.log(`nested: ${grown.join("; ")}\nrefused today: ${refused.join(", ")}`);
  assert.deepEqual(faster, [], "every nested operator grows the SQL linearly");
  // Not vacuous: the list tests behind the guard of S27, which once doubled (decision 0040), are measured.
  assert.ok(grown.some((g) => g.startsWith("isIn() #1 ")) && grown.some((g) => g.startsWith("isIn() #2 ")), `nested: ${grown.join("; ")}; refused today: ${refused.join(", ")}`);
});

test("§10 source map [fixture]: reading map takes time linear in the SQL, an entry's path is made when it is read, and what it made travels with the entry", () => {
  // Every path of a chain together is quadratic in its depth: a path is made only where an entry's path is read (decision 0039).
  const chain = (n: number): typeof trades => {
    let frame = trades;
    for (let i = 0; i < n; i++) frame = frame.sortBy("ts").limit(1000 + i);
    return frame;
  };
  const [small, large] = [chain(250), chain(4000)];
  linear("reading map", 16, () => small.sql().map, () => large.sql().map);
  const q = large.sql();
  // The innermost entry at the end of the SQL is the outermost stage's limit, at the root; the one at the table is the scan, 8 000 deep.
  const innermost = (offset: number) => q.map.filter((e) => e.range[0] <= offset && offset < e.range[1]).reduce((a, b) => (b.range[0] >= a.range[0] && b.range[1] <= a.range[1] ? b : a));
  assert.deepEqual(innermost(q.sql.length - 1).path, ["root"]);
  const table = innermost(q.sql.indexOf("`market`.`trades`"));
  assert.equal(table.path.length, 8001);
  assert.equal(table.verb, 0);
  // An own, enumerable accessor that keeps what it made: the same array each time, and JSON, a spread and structuredClone carry it.
  assert.equal(table.path, table.path);
  assert.deepEqual(Object.keys(table), ["path", "verb", "range"]);
  for (const copy of [JSON.parse(JSON.stringify(table)), { ...table }, structuredClone(table)]) assert.deepEqual(copy.path, table.path);
});

// ---- L15: one canonical form, one hash ------------------------------------------------

test("L15 [fixture]: canonical keys are in code-unit order, whatever JavaScript would do with a key like 2024", () => {
  // No node this version builds has a key its author chose: names are in lists (spec §3.1 rule 2). The contracts
  // have such objects, so the writer must not depend on that. A plan-shaped value stands in for one.
  const keyed = { irVersion: "0.5.0", root: { kind: "annotate", units: { b: 1, "2024": 2, a: 3, "10": 4, "9": 5, "-1": 6, "01": 7, é: 8, Z: 9, "": 10, "1e3": 11 } } } as unknown as Plan;
  assert.deepEqual(Object.keys((keyed.root as unknown as { units: object }).units).slice(0, 3), ["9", "10", "2024"], "JavaScript lists integer-like keys first, in numeric order");
  assert.equal(canonicalize(keyed), '{"irVersion":"0.5.0","root":{"kind":"annotate","units":{"":10,"-1":6,"01":7,"10":4,"1e3":11,"2024":2,"9":5,"Z":9,"a":3,"b":1,"é":8}}}');
  // The order does not depend on how many keys there are, on how they were inserted, or on the depth.
  const many = Object.fromEntries(Array.from({ length: 200 }, (_, i) => [String((i * 7919) % 1000), i]));
  const expected = `{${Object.keys(many).sort().map((key) => `"${key}":${many[key]}`).join(",")}}`;
  assert.equal(canonicalize(many as unknown as Plan), expected);
  assert.equal(canonicalize(reversed(many) as Plan), expected);
  // What JSON cannot hold is written as JSON.stringify writes it, and a key with no value is not written.
  assert.equal(canonicalize({ b: [undefined, NaN, -0, 1e21, " \ud800\"\\", null, true], a: undefined, c: {}, d: [] } as unknown as Plan), '{"b":[null,null,0,1e+21," \\ud800\\"\\\\",null,true],"c":{},"d":[]}');
  assert.equal(canonicalize(reversed(built.toIR()) as Plan), canonicalize(built.toIR()));
});

test("L15 [fixture]: equal plans built two ways give identical bytes and hashes, in separate processes", () => {
  const script = new URL("./ways.ts", import.meta.url).pathname;
  const ask = (args: string[], more: { input?: string; env?: Record<string, string>; flags?: string[] } = {}): Record<string, Told> => {
    const run = spawnSync(process.execPath, [...(more.flags ?? []), script, ...args], { encoding: "utf8", maxBuffer: 1 << 26, input: more.input ?? "", env: { ...process.env, ...more.env } });
    assert.equal(run.status, 0, run.stderr);
    return JSON.parse(run.stdout) as Record<string, Told>;
  };
  // Every case spelt a different way in each process, under a different zone, locale and hash seed.
  const told = [
    ask(["build", "0"]),
    ask(["build", "1"], { env: { TZ: "Asia/Kolkata", LANG: "tr_TR.UTF-8", LC_ALL: "tr_TR.UTF-8" } }),
    ask(["build", "2"], { env: { TZ: "America/St_Johns" }, flags: ["--hash-seed=7"] }),
    ask(["build", "3"], { flags: ["--hash-seed=4242", "--no-opt"] }),
    ask(["build", "5"], { env: { TZ: "Pacific/Chatham" }, flags: ["--max-lazy"] }),
  ];
  const names = Object.keys(told[0]!);
  assert.deepEqual(names, [...Object.keys(ways), "generated 1", "generated 2", "generated 3", "generated 4", "generated 5"]);
  for (const name of names) for (const other of told.slice(1)) assert.deepEqual(other[name], told[0]![name], name);
  assert.equal(new Set(names.map((name) => told[0]![name]!.hash)).size, names.length, "and different plans have different hashes");

  // In this process too, every spelling of every case.
  for (const [name, spellings] of Object.entries(ways)) {
    assert.ok(spellings.length >= 2, name);
    for (const spell of spellings) {
      const plan = spell().toIR();
      assert.deepEqual({ bytes: canonicalize(plan), hash: planHash(plan) }, { bytes: told[0]![name]!.bytes, hash: told[0]![name]!.hash }, name);
    }
  }

  // Built in one process, loaded in another: the same bytes, the same hash, the same SQL.
  const loaded = ask(["load"], { input: JSON.stringify(Object.fromEntries(names.map((name) => [name, told[0]![name]!.bytes]))), env: { TZ: "Australia/Lord_Howe" }, flags: ["--hash-seed=99"] });
  for (const name of names) assert.deepEqual(loaded[name], told[0]![name], name);
});

test("L15 [fixture]: what the canonical form does not erase is a different plan", () => {
  const different = [
    orders.filter((r: Row) => r.qty.gt(1)).filter((r: Row) => r.id.gt(1)),
    orders.filter((r: Row) => r.id.gt(1)).filter((r: Row) => r.qty.gt(1)),
    orders.filter((r: Row) => [r.qty.gt(1), r.id.gt(1)]),
    orders.filter((r: Row) => [r.id.gt(1), r.qty.gt(1)]),
    orders.filter((r: Row) => r.qty.gt(1).and(r.id.gt(1))),
    orders.select("id", "qty"),
    orders.select("qty", "id"),
    orders.sortBy("id", "qty"),
    orders.sortBy("qty", "id"),
    orders.sortBy("id").sortBy("qty"),
    orders.groupBy(["id", "qty"]).agg(() => ({ n: count() as never })),
    orders.groupBy(["qty", "id"]).agg(() => ({ n: count() as never })),
    orders.distinct(),
    orders.distinct().distinct(),
    orders.limit(5),
    orders.limit(5).limit(5),
  ].map((frame) => planHash(frame.toIR()));
  assert.equal(new Set(different).size, different.length);
});

/** What must hold of every plan: built twice it is one plan, and loaded it is the same plan again. Returns what is wrong, or nothing. */
function sameEveryWay(steps: readonly Step[]): string | undefined {
  const [first, second] = [apply(steps), apply(steps)];
  const plan = first.toIR();
  const bytes = canonicalize(plan);
  const hash = planHash(plan);
  const compiled = JSON.stringify(first.sql());
  if (canonicalize(second.toIR()) !== bytes || planHash(second.toIR()) !== hash) return "built twice, it has two canonical forms or two hashes";
  if (JSON.stringify(second.sql()) !== compiled) return "built twice, it compiles two ways";
  if (bytes !== JSON.stringify(sortedCopy(plan))) return "its canonical form is not JSON with sorted keys";
  for (const [how, input] of [["from its bytes", bytes], ["from plain data", JSON.parse(bytes)], ["with its keys reversed", reversed(JSON.parse(bytes))]] as const) {
    let loaded: Plan;
    try {
      loaded = loadPlan(input, ANY_SIZE);
    } catch (error) {
      return `loaded ${how}, it is refused: ${String(error)}`;
    }
    if (canonicalize(loaded) !== bytes) return `loaded ${how}, it has other bytes`;
    if (planHash(loaded) !== hash) return `loaded ${how}, it has another hash`;
    if (JSON.stringify(compile(loaded.root as never, orderSources, bindingsOf({ steps }))) !== compiled) return `loaded ${how}, it compiles to other SQL, parameters or settings`;
  }
  // Read from its canonical source text (spec §5.4), it is the same plan, and so the same compilation.
  const text = toSource(plan as never);
  const read = parseSource(text, ANY_SIZE);
  if (canonicalize(read) !== bytes || planHash(read) !== hash) return `read from its source, it is another plan:\n${text}`;
  if (toSource(read) !== text) return "read from its source, its source is another text";
  if (JSON.stringify(compile(read.root as never, orderSources, bindingsOf({ steps }))) !== compiled) return "read from its source, it compiles to other SQL, parameters or settings";
  return undefined;
}

/** The smallest chain that still fails: steps are removed one at a time while what is left is a chain and fails. */
function shrink(steps: readonly Step[], fails: (steps: readonly Step[]) => string | undefined): readonly Step[] {
  let least = steps;
  for (let before = Infinity; least.length < before; ) {
    before = least.length;
    for (let i = least.length - 1; i >= 0; i--) {
      const without = [...least.slice(0, i), ...least.slice(i + 1)];
      let failed: string | undefined;
      try {
        failed = fails(without);
      } catch {
        // Without that step the rest is not a chain: a later step names a column it made.
      }
      if (failed) least = without;
    }
  }
  return least;
}

test("L15 [property]: a generated plan has one canonical form, one hash and one compilation, however it is built or loaded", () => {
  let verbs = 0;
  const kinds = new Set<string>();
  let withDrop: readonly Step[] | undefined;
  for (let seed = 1; seed <= 400; seed++) {
    const steps = generate(seed, 1 + (seed % 24));
    if (!withDrop && steps[0]?.verb === "drop" && steps.length > 10) withDrop = steps;
    verbs += steps.length;
    for (const step of steps) kinds.add(step.verb);
    const wrong = sameEveryWay(steps);
    if (wrong) {
      const least = shrink(steps, sameEveryWay);
      assert.fail(`seed ${seed}: ${sameEveryWay(least) ?? wrong}\nshrunk from ${steps.length} steps to ${least.length}: ${JSON.stringify(least)}`);
    }
  }
  assert.deepEqual([...kinds].sort(), ["agg", "assign", "bind", "distinct", "distinctValues", "drop", "expect", "filter", "last", "limit", "pipe", "rename", "select", "selectAs", "sortBy", "valueCounts"], "the generator reaches every verb");
  assert.ok(verbs > 3000, `${verbs} verbs over 400 plans`);
  // The shrinker finds the step that matters: a property that fails on any chain with a drop shrinks to that drop.
  // (A chain that opens with the drop: every step after it can go, last first, and none before it has to stay for it.)
  for (let seed = 1; !withDrop && seed <= 400; seed++) {
    const steps = generate(seed, 20);
    if (steps[0]?.verb === "drop" && steps.length > 10) withDrop = steps;
  }
  assert.ok(withDrop, "found a chain opening with drop of length > 10");
  const least = shrink(withDrop, (steps) => (apply(steps) && steps.some((step) => step.verb === "drop") ? "has a drop" : undefined));
  assert.deepEqual(least.map((step) => step.verb), ["drop"]);
});
