// loadPlan and the canonical form (spec §3.1, §12.3): a plan is plain data that
// loads safely from an untrusted source, and has one canonical form and one
// hash. L11, L13 and L15.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { types } from "node:util";
import * as chdf from "../src/index.ts";
import { ChdfError, count, loadPlan, param, subquery, t, type LoadOptions, type Plan } from "../src/index.ts";
import { parseSource, toSource } from "../src/source.ts";
import { MAX_DEPTH, MAX_NODES } from "../src/load.ts";
import { MAX_EXPR_DEPTH, compile } from "../src/bind.ts";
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

test("L11 [fixture]: loaded plans produce identical canonical JSON, planHash, SQL, and parameters as builder-created plans", () => {
  const plan = built.toIR();
  const bytes = canonicalize(plan);
  for (const [what, input] of [["canonical text", bytes], ["a hand-written object", honest], ["hand-written text", JSON.stringify(honest)], ["keys in another order", reversed(honest)], ["indented text", JSON.stringify(honest, null, 2)]] as const) {
    const loaded = loadPlan(input, SAFE);
    assert.equal(canonicalize(loaded), bytes, what);
    assert.equal(planHash(loaded), planHash(plan), what);
    const bindings = { side: "BUY", cap: 100 };
    assert.deepEqual(compile(loaded.root as never, tradeSources, new Map(Object.entries(bindings))), built.bind(bindings).sql() as unknown, what);
    assert.equal(loadPlan(loaded, { mode: "trusted" }) === loaded, false, "reloading should return a distinct object");
    assert.equal(canonicalize(loadPlan(loaded, { mode: "trusted" })), bytes, "reloaded plan should preserve canonical JSON");
  }
});

test("L11 [fixture]: neg, abs, pow, and widen round-trip through loadPlan and reject invalid ops/types", () => {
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

test("L11 [fixture]: loadPlan returns a deeply frozen plain object isolated from subsequent mutations to the input", () => {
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
  assert.equal(nodes, 71, "expected exact node count across plan objects and arrays");
  everyNode(source, (node) => assert.equal(Object.isFrozen(node), false, "input object must remain unfrozen"));
  source.root.n = 1_000_000;
  source.root.source = { kind: "rawQuery" };
  assert.equal(canonicalize(loaded), bytes);
  assert.throws(() => ((loaded.root as { n: number }).n = 1), TypeError);
});

test("L11, L13 [fixture]: malicious permalink corpus entries fail with E-IR without executing input code, hanging, or polluting prototypes", () => {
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
    if (!what.startsWith("a proxy")) assert.equal(ran.count, 0, `${what}: loading executed code from input`);
  }
  assert.deepEqual(loaded, []);
  assert.equal(big, 7);
  assert.ok(slowest < 20_000, `the slowest entry took ${slowest.toFixed(0)} ms`);
  assert.equal(({} as { polluted?: unknown }).polluted, undefined);
  assert.equal(([] as { polluted?: unknown }).polluted, undefined);
  assert.deepEqual([Object.getOwnPropertyNames(Object.prototype), Object.getOwnPropertyNames(Array.prototype), Object.getOwnPropertyNames(Function.prototype)].map(String), before);
});

test("L11 [fixture]: valid IR nodes for newly built features load cleanly and produce expected compile-time errors or SQL", () => {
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
    else if (/_OR_NULL$/.test(what)) assert.throws(() => compile(loaded.root as never, tradeSources, new Map()), /E-TYPE: (floordiv|mod) requires numeric operands, not String/, what);
    // IS_NAN compiles since A18. Here it stands on a Bool predicate: a type error.
    else if (what === "the unary operator IS_NAN") assert.throws(() => compile(loaded.root as never, tradeSources, new Map()), /E-TYPE: isNaN needs a float, not Bool/, what);
    else assert.throws(() => compile(loaded.root as never, tradeSources, new Map()), /E-CAPABILITY: Compiling /, what);
  }
});

test("L11 [fixture]: Enum types with custom server-assigned numeric codes (zero, negative, extremes, Enum16) load and hash intact (decision 0033)", () => {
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

test("L8, L11 [fixture]: SQL injection payloads in any plan string field either fail with E-IR or compile only as quoted identifiers or bound parameters", () => {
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
      assert.notEqual(reference, undefined, `${shown} loaded unexpectedly in a non-freeform field`);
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
  // Nor can a name a `drop` lists: pass 1 validates it against the columns of the frame, as the verb does (issue #96).
  assert.deepEqual([...positions].sort(), ["database", "keys", "measures", "table", "value"]);
  // 375 arrive as names now that a text in the names of a `drop` is refused by name: the floor was 500 while those were counted.
  assert.ok(asName > 350 && asValue > 200 && refused > 5000, `${asName} as names, ${asValue} as values, ${refused} refused`);
});

test("L11 [fixture]: loadPlan accepts same-major IR versions, includes irVersion in planHash, and rejects newer majors with E-IR (spec §3.1)", () => {
  const scan = { kind: "scan", database: "market", table: "trades", final: false };
  const hashes = ["0.5.0", "0.5.1", "0.6.0", "0.4.0", "0.0.0", "0.99.12"].map((irVersion) => {
    const loaded = loadPlan({ irVersion, root: scan }, SAFE);
    assert.equal(loaded.irVersion, irVersion);
    return planHash(loaded);
  });
  assert.equal(hashes[0], planHash(trades.toIR()));
  assert.equal(new Set(hashes).size, hashes.length, "different IR versions must produce distinct plan hashes");
  for (const irVersion of ["1.0.0", "1.5.0", "2.0.0", "10.0.0"]) assert.equal(outcome({ irVersion, root: scan }), "E-IR", irVersion);
});

test("L11 [fixture]: loadPlan requires an explicit mode and enforces safe vs trusted restrictions on raw SQL and allowFunctions", () => {
  for (const options of [null, {}, { mode: "unsafe" }, { mode: true }, { maxNodes: 5 }]) assert.equal(outcome(honest, options as never), "E-TYPE", JSON.stringify(options));
  assert.throws(() => (loadPlan as (json: unknown) => Plan)(honest), /E-TYPE: loadPlan\(\) requires a mode/);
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

test("L11 [fixture]: arbitrary identifiers (including __proto__, numeric names, quotes, and Unicode) and string values load and quote safely", () => {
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

test("L13 [fixture]: oversized plans fail with E-IR above maxNodes or maxDepth", () => {
  assert.deepEqual([MAX_NODES, MAX_DEPTH], [10_000, 256], "default maxNodes and maxDepth values");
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

  // Custom caller limits.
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
  assert.equal(outcome(honest, { mode: "safe", maxNodes: 48, maxDepth: 11 }), "loaded", "honest plan has 48 nodes (including 2 names) and depth 11");
  assert.equal(outcome(honest, { mode: "safe", maxDepth: 10 }), "E-IR");
});

test("L13 [fixture]: loading, canonicalizing, and hashing are iterative (100,000-deep plans do not overflow the stack)", () => {
  for (const text of [chainText(100_000), nestedText(100_000)]) {
    const loaded = loadPlan(text, ANY_SIZE);
    const bytes = canonicalize(loaded);
    assert.equal(bytes.length, text.length);
    assert.equal(canonicalize(JSON.parse(text) as Plan), bytes, "plain data canonicalizes identically without recursion");
    assert.match(planHash(loaded), /^[0-9a-f]{32}$/);
    assert.equal(planHash(loadPlan(bytes, ANY_SIZE)), planHash(loaded));
  }
});

/** Minimum runtime across several runs, in milliseconds. */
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
 * Checks that `large` scales linearly relative to `small`, which is `factor` times smaller.
 * A quadratic step takes `factor` times longer than linear, so a threshold halfway between
 * linear and quadratic on a log scale separates the two while tolerating CPU noise and cache misses.
 * Retries up to 3 times to filter out transient slow runs.
 */
function linear(what: string, factor: number, small: () => void, large: () => void): void {
  const slack = Math.sqrt(factor);
  let ratios = "";
  for (let attempt = 0; attempt < 3; attempt++) {
    // Repeat the small input so its elapsed time is well above timer resolution.
    const a = fastest(() => { for (let i = 0; i < 8; i++) small(); }) / 8;
    const b = fastest(large);
    if (b / a < factor * slack) return;
    ratios += ` ${a.toFixed(3)} ms then ${b.toFixed(3)} ms;`;
  }
  assert.fail(`${what} is not linear: for ${factor}x nodes,${ratios} linear is ${factor}x and quadratic is ${factor * factor}x`);
}

/** A chain of `n` constant-width verbs where each node has a fixed number of fields. */
function constantWidth(n: number): typeof trades {
  let frame = trades.filter((r) => r.qty.gt(0));
  for (let i = 1; i < n; i++) frame = i % 3 === 0 ? frame.filter((r) => r.qty.gt(i)) : i % 3 === 1 ? frame.sortBy({ by: "ts", dir: i % 2 ? "asc" : "desc" }) : frame.limit(i);
  return frame;
}

test("L13 [fixture]: canonicalize(), planHash(), and loadPlan() run in linear time on constant-width chains", () => {
  const SMALL = 500;
  const FACTOR = 32;
  const small = constantWidth(SMALL).toIR();
  const large = constantWidth(SMALL * FACTOR).toIR();
  const text = [canonicalize(small), canonicalize(large)] as const;
  assert.ok(text[1].length / text[0].length < FACTOR * 1.05, "canonical byte length is linear in node count");

  // Count work directly: each hash encodes bytes once, and loadPlan freezes each constructed node.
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
  // Reload from bytes so no cached hash exists.
  const fresh = (i: 0 | 1): Plan => loadPlan(text[i], ANY_SIZE);
  const work = ([0, 1] as const).map((i) => {
    const plan = fresh(i);
    return { ...counted(() => planHash(plan)), load: counted(() => fresh(i)).frozen };
  });
  assert.ok(work[1]!.encoded / work[0]!.encoded < FACTOR * 1.05, `planHash encoded ${work[0]!.encoded} then ${work[1]!.encoded} characters`);
  assert.ok(work[1]!.load / work[0]!.load < FACTOR * 1.05, `loadPlan froze ${work[0]!.load} then ${work[1]!.load} objects`);

  // Also measure wall time to catch quadratic stack scans (such as JSON.stringify cycle checks).
  linear("canonicalize", FACTOR, () => canonicalize(small), () => canonicalize(large));
  linear("loadPlan", FACTOR, () => fresh(0), () => fresh(1));
  // Hashes are memoized per node, so clone the chain before each timing run.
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

test("L13 [fixture]: sql() compiles constant-width multi-stage chains in linear time", () => {
  // Back-to-back limits cannot share a stage, producing n nested SELECTs; copying inner SQL per stage would be quadratic.
  // Deeper than a few thousand stages, compile() currently hits stack limits (issue #85).
  const chain = (n: number): typeof trades => {
    let frame = trades;
    for (let i = 0; i < n; i++) frame = i % 2 ? frame.limit(1000 - (i % 7)) : frame.sortBy("ts").limit(2000 + i);
    return frame;
  };
  const [small, large] = [chain(100), chain(1600)];
  assert.ok(large.sql().sql.length / small.sql().sql.length < 16 * 1.05, "SQL length is linear in node count");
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
  rsub: [{ from: "f", nest: (e, r) => e.rsub(r.f) }, { from: "d", nest: (e, r) => e.rsub(r.d) }, argument("f", (e, r) => r.f.rsub(e)), argument("d", (e, r) => r.d.rsub(e))],
  // A product has the places of both operands (S13): by a decimal of none, and by an integer, it keeps its own at any depth.
  mul: [{ from: "f", nest: (e, r) => e.mul(r.f) }, { from: "d", nest: (e, r) => e.mul(r.z) }, { from: "d", nest: (e, r) => e.mul(r.i) }, argument("f", (e, r) => r.f.mul(e)), argument("d", (e, r) => r.z.mul(e)), argument("d", (e, r) => r.i.mul(e))],
  // S13 masks a divisor that is zero: a doubling there shows only on the argument side. A decimal quotient is written one of three
  // ways (decision 0045): in 128 bits (a Decimal(9, 2) by an integer), in 256 (d), and by divideDecimal (w, of 76 digits).
  div: [
    { from: "f", nest: (e, r) => e.div(r.f) }, { from: "d", nest: (e, r) => e.div(r.d) }, { from: "d", nest: (e, r) => e.div(r.i) }, { from: "w", nest: (e, r) => e.div(r.w) },
    argument("f", (e, r) => r.f.div(e)), argument("d", (e, r) => r.d.div(e)), argument("d", (e, r) => r.i.div(e)), argument("w", (e, r) => r.w.div(e)),
  ],
  rdiv: [
    { from: "f", nest: (e, r) => e.rdiv(r.f) }, { from: "d", nest: (e, r) => e.rdiv(r.d) },
    argument("f", (e, r) => r.f.rdiv(e)), argument("d", (e, r) => r.d.rdiv(e)),
  ],
  divOrNull: [
    { from: "nf", nest: (e, r) => e.divOrNull(r.f) }, { from: "d", nest: (e, r) => e.divOrNull(r.d) },
    argument("nf", (e, r) => r.f.divOrNull(e)), argument("d", (e, r) => r.d.divOrNull(e)),
  ],
  divOrZero: [
    { from: "f", nest: (e, r) => e.divOrZero(r.f) }, { from: "d", nest: (e, r) => e.divOrZero(r.d) },
    argument("f", (e, r) => r.f.divOrZero(e)), argument("d", (e, r) => r.d.divOrZero(e)),
  ],
  mod: [{ from: "f", nest: (e, r) => e.mod(r.f) }, { from: "n", nest: (e, r) => e.mod(r.i) }, argument("f", (e, r) => r.f.mod(e)), argument("n", (e, r) => r.i.mod(e))],
  floordiv: [{ from: "f", nest: (e, r) => e.floordiv(r.f) }, { from: "n", nest: (e, r) => e.floordiv(r.i) }, argument("f", (e, r) => r.f.floordiv(e)), argument("n", (e, r) => r.i.floordiv(e))],
  pow: [{ from: "f", nest: (e, r) => e.pow(r.f) }, argument("f", (e, r) => r.f.pow(e))],
  // A type has a widest size: each widen is cast back, so the depth is not bounded by the sizes.
  widen: [{ from: "i", nest: (e) => e.widen().cast(t.Int32) }],
  round: [{ from: "f", nest: (e) => e.round(2) }, { from: "d", nest: (e) => e.round(2) }, { from: "i", nest: (e) => e.round(-1) }],
  floor: [{ from: "f", nest: (e) => e.floor() }, { from: "d", nest: (e) => e.floor() }],
  ceil: [{ from: "f", nest: (e) => e.ceil() }, { from: "d", nest: (e) => e.ceil() }],
  sign: [{ from: "f", nest: (e) => e.sign() }, { from: "d", nest: (e) => e.sign() }],
  ln: [{ from: "f", nest: (e) => e.ln() }],
  log2: [{ from: "f", nest: (e) => e.log2() }],
  log10: [{ from: "f", nest: (e) => e.log10() }],
  exp: [{ from: "f", nest: (e) => e.exp() }],
  sqrt: [{ from: "f", nest: (e) => e.sqrt() }],
  erf: [{ from: "f", nest: (e) => e.erf() }],
  erfc: [{ from: "f", nest: (e) => e.erfc() }],
  cast: [{ from: "i", nest: (e) => e.cast(t.Int64).cast(t.Int32) }],
  tryCast: [
    { from: "s", nest: (e) => e.tryCast(t.Int64).tryCast(t.String) },
    { from: "i", nest: (e) => e.tryCast(t.Int64).tryCast(t.Int32) },
    { from: "s", nest: (e) => e.tryCast(t.Date).tryCast(t.String) },
  ],
  as: [{ from: "f", nest: (e) => e.as(t.Float64) }],
  and: [{ from: "nb", nest: (e, r) => e.and(r.b) }, argument("nb", (e, r) => r.b.and(e))],
  or: [{ from: "nb", nest: (e, r) => e.or(r.b) }, argument("nb", (e, r) => r.b.or(e))],
  not: [{ from: "nb", nest: (e) => e.not() }],
  eq: [{ from: "nb", nest: (e, r) => e.eq(r.b) }, argument("nb", (e, r) => r.b.eq(e))],
  eqNullSafe: [
    { from: "b", nest: (e, r) => e.eqNullSafe(r.b) },
    { from: "nb", nest: (e, r) => e.eqNullSafe(r.nb).nullIf(false) },
    argument("b", (e, r) => r.b.eqNullSafe(e)),
    argument("nb", (e, r) => r.nb.eqNullSafe(e).nullIf(false)),
  ],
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
  notIn: [
    { from: "nb", nest: (e) => e.notIn([]) },
    { from: "nb", nest: (e, _, level) => e.notIn(param(`l${level}`)) },
    { from: "nb", nest: (e) => e.notIn([true]) },
    { from: "b", nest: (e) => e.notIn([]) },
  ],
  isNull: [{ from: "nb", nest: (e) => e.isNull() }, { from: "nb", nest: (e) => e.isNull().isIn([]) }],
  notNull: [{ from: "nb", nest: (e) => e.notNull() }],
  fillNull: [{ from: "nf", nest: (e, r) => e.fillNull(r.nf) }, { from: "nf", nest: (e) => e.fillNull(0).nanToNull() }, argument("nf", (e, r) => r.nf.fillNull(e))],
  nullIf: [{ from: "nf", nest: (e, r) => e.nullIf(r.nf) }, argument("nf", (e, r) => r.nf.nullIf(e))],
  mapValues: [
    { from: "s", nest: (e) => e.mapValues({ a: "b", b: "a" }, "c") },
    argument("s", (e, r) => r.s.mapValues({ a: e, b: "b" }, "c")),
  ],
  coalesce: [{ from: "nf", nest: (e, r) => e.coalesce(r.nf, 0).nanToNull() }, argument("nf", (e, r) => r.nf.coalesce(e, r.nf))],
  nanToNull: [{ from: "nf", nest: (e) => e.nanToNull().fillNull(0) }],
  finiteOrNull: [{ from: "nf", nest: (e) => e.finiteOrNull() }, { from: "f", nest: (e) => e.finiteOrNull().fillNull(0) }],
  // A test of a number is a Bool, which a cast brings back to a number.
  isNaN: [{ from: "f", nest: (e) => e.isNaN().cast(t.Float64) }],
  isFinite: [{ from: "f", nest: (e) => e.isFinite().cast(t.Float64) }, { from: "nf", nest: (e) => e.isFinite().cast(t.Float64) }],
  isInfinite: [{ from: "f", nest: (e) => e.isInfinite().cast(t.Float64) }, { from: "nf", nest: (e) => e.isInfinite().cast(t.Float64) }],
  ge: [{ from: "f", nest: (e, r) => e.ge(r.f).cast(t.Float64) }, argument("f", (e, r) => r.f.ge(e).cast(t.Float64))],
  gt: [{ from: "f", nest: (e, r) => e.gt(r.f).cast(t.Float64) }, argument("f", (e, r) => r.f.gt(e).cast(t.Float64))],
  le: [{ from: "f", nest: (e, r) => e.le(r.f).cast(t.Float64) }, argument("f", (e, r) => r.f.le(e).cast(t.Float64))],
  lt: [{ from: "f", nest: (e, r) => e.lt(r.f).cast(t.Float64) }, argument("f", (e, r) => r.f.lt(e).cast(t.Float64))],
  between: [
    { from: "f", nest: (e) => e.between(0, 1).cast(t.Float64) },
    argument("f", (e, r) => r.f.between(e, r.f).cast(t.Float64)),
    argument("f", (e, r) => r.f.between(r.f, e).cast(t.Float64)),
  ],
  clamp: [
    { from: "f", nest: (e, r) => e.clamp(r.f, r.f) },
    { from: "nf", nest: (e, r) => e.clamp(r.nf, r.nf) },
    argument("f", (e, r) => r.f.clamp(e, r.f)),
    argument("f", (e, r) => r.f.clamp(r.f, e)),
    argument("nf", (e, r) => r.nf.clamp(e, r.nf)),
  ],
  greatest: [
    { from: "f", nest: (e, r) => e.greatest(r.f) },
    { from: "nf", nest: (e, r) => e.greatest(r.nf) },
    { from: "d", nest: (e, r) => e.greatest(r.d) },
    argument("f", (e, r) => r.f.greatest(e)),
    argument("nf", (e, r) => r.nf.greatest(e)),
    argument("d", (e, r) => r.d.greatest(e)),
  ],
  least: [
    { from: "f", nest: (e, r) => e.least(r.f) },
    { from: "nf", nest: (e, r) => e.least(r.nf) },
    { from: "d", nest: (e, r) => e.least(r.d) },
    argument("f", (e, r) => r.f.least(e)),
    argument("nf", (e, r) => r.nf.least(e)),
    argument("d", (e, r) => r.d.least(e)),
  ],
  plus: [{ from: "day", nest: (e) => e.plus("1d") }, { from: "at", nest: (e) => e.plus("1h") }],
  minus: [{ from: "day", nest: (e) => e.minus("1d") }, { from: "at", nest: (e) => e.minus("1h") }],
  lastDayOfMonth: [{ from: "day", nest: (e) => e.lastDayOfMonth() }, { from: "d32", nest: (e) => e.lastDayOfMonth() }],
  addMonths: [{ from: "day", nest: (e, r) => e.addMonths(r.i) }, { from: "at", nest: (e, r) => e.addMonths(r.i) }, argument("i", (e, r) => r.day.addMonths(e).dt.diff(r.day, "d").cast(t.Int64))],
  addDays: [{ from: "day", nest: (e, r) => e.addDays(r.i) }, { from: "at", nest: (e, r) => e.addDays(r.i) }, argument("i", (e, r) => r.day.addDays(e).dt.diff(r.day, "d").cast(t.Int64))],
  addYears: [{ from: "day", nest: (e, r) => e.addYears(r.i) }, { from: "at", nest: (e, r) => e.addYears(r.i) }, argument("i", (e, r) => r.day.addYears(e).dt.diff(r.day, "y").cast(t.Int64))],
  addWeeks: [{ from: "day", nest: (e, r) => e.addWeeks(r.i) }, { from: "at", nest: (e, r) => e.addWeeks(r.i) }, argument("i", (e, r) => r.day.addWeeks(e).dt.diff(r.day, "w").cast(t.Int64))],
  startOfWeek: [{ from: "day", nest: (e) => e.startOfWeek() }, { from: "d32", nest: (e) => e.startOfWeek() }],
  endOfWeek: [{ from: "day", nest: (e) => e.endOfWeek() }, { from: "d32", nest: (e) => e.endOfWeek() }],
  startOfMonth: [{ from: "day", nest: (e) => e.startOfMonth() }, { from: "d32", nest: (e) => e.startOfMonth() }],
  endOfMonth: [{ from: "day", nest: (e) => e.endOfMonth() }, { from: "d32", nest: (e) => e.endOfMonth() }],
  startOfQuarter: [{ from: "day", nest: (e) => e.startOfQuarter() }, { from: "d32", nest: (e) => e.startOfQuarter() }],
  startOfYear: [{ from: "day", nest: (e) => e.startOfYear() }, { from: "d32", nest: (e) => e.startOfYear() }],
  endOfQuarter: [{ from: "day", nest: (e) => e.endOfQuarter() }, { from: "d32", nest: (e) => e.endOfQuarter() }],
  endOfYear: [{ from: "day", nest: (e) => e.endOfYear() }, { from: "d32", nest: (e) => e.endOfYear() }],
  dt: [
    { from: "at", nest: (e) => e.dt.floor("1h") },
    { from: "at", nest: (e, r) => e.dt.format("%Y-%m-%dT%H:%M:%SZ", { tz: "UTC" }).dt.parse({ format: "%Y-%m-%dT%H:%M:%SZ", type: t.DateTime("UTC"), tz: "UTC" }).fillNull(r.at) },
    { from: "day", nest: (e) => e.dt.endOfWeek().dt.endOfMonth() },
  ],
  str: [
    { from: "s", nest: (e) => e.str.lower() },
    { from: "s", nest: (e) => e.str.slice(1, 3) },
    { from: "s", nest: (e) => e.str.concat("-") },
    { from: "s", nest: (e) => e.str.replace("a", "b").str.replaceOne("b", "c").str.trim().str.padLeft(5, "0") },
    { from: "s", nest: (e, r) => e.str.replaceRegex(r.s, r.s) },
    { from: "s", nest: (e, r) => r.s.str.replaceRegex(e, r.s) },
    { from: "s", nest: (e, r) => r.s.str.replaceRegex(r.s, e) },
  ],
  bytes: [{ from: "s", nest: (e) => e.bytes.slice(1, 3) }],
  unbrand: [{ from: "s", nest: (e) => e.unbrand() }],
  arr: [
    { from: "a", nest: (e) => e.arr.map((x: any) => x.add(1)) },
    { from: "a", nest: (e) => e.arr.filter((x: any) => x.gt(1)) },
    { from: "a", nest: (e) => e.arr.distinct() },
    { from: "a", nest: (e) => e.arr.sort() },
    { from: "a", nest: (e) => e.arr.sort({ dir: "desc" }) },
    { from: "a", nest: (e) => e.arr.reverse() },
    { from: "a", nest: (e) => e.arr.slice(1, 2) },
  ],
  jsonPath: [{ from: "s", nest: (e) => e.jsonPath("a", t.String) }],
  // Windows over windows.
  shift: [{ from: "f", nest: (e) => e.shift(1) }, { from: "f", nest: (e) => e.shift(1, { default: 0 }) }],
  lag: [{ from: "f", nest: (e) => e.lag(1) }, { from: "f", nest: (e) => e.lag(1, { default: 0 }) }],
  lead: [{ from: "f", nest: (e) => e.lead(1) }, { from: "f", nest: (e) => e.lead(1, { default: 0 }) }],
  diff: [{ from: "f", nest: (e) => e.diff(1) }],
  pctChange: [{ from: "f", nest: (e) => e.pctChange(1) }],
};
/**
 * Operators that take an expression as an argument besides their receiver, where a lowering may write that operand twice (a divisor
 * masked, a fallback guarded): each has a recipe on the argument side as well, or the reason it cannot. The guide's data does not say
 * which operators these are, so they are named here, and checked against its names.
 */
const TAKES_EXPRESSION = ["add", "sub", "rsub", "mul", "div", "rdiv", "divOrNull", "divOrZero", "mod", "floordiv", "pow", "and", "or", "eq", "eqNullSafe", "ne", "ge", "gt", "le", "lt", "fillNull", "nullIf", "mapValues", "coalesce", "between", "clamp", "greatest", "least", "inRange", "addMonths", "addDays", "addYears", "addWeeks"] as const;
const ARGUMENT_NOT_NESTED: Readonly<Record<string, string>> = {
  inRange: "an expression bound is a date or a time, and the result is a Bool, which no operator turns back into either",
};
/** Operators that cannot take their own result, or reach it through another operator that compiles or is specified, and why. */
const NOT_NESTED: Readonly<Record<string, string>> = {
  inRange: "a Bool, which no operator turns back into a date or a time",
  isEndOfMonth: "a Bool, which no operator turns back into a date or a time",
  matches: "a Bool, which no operator turns back into a String (delegates to str.match())",
  is: "a Bool, which no operator turns back into an Enum",
  values: "the labels of an Enum, constants that take no argument",
  at: "a map's value, and a value of a map is no map: `map.at(k).at(k)` needs a map of maps, which no operator builds",
  map: "map accessors return values, arrays, booleans, or counts; no operator constructs a Map",
  tupleAt: "a tuple element is not a tuple unless the tuple itself nests tuples",
  tupleField: "a named tuple field is not a tuple unless the tuple itself nests tuples",
  jsonHas: "a Bool, which no operator turns back into JSON",
  jsonKeys: "an Array(String), which no operator turns back into JSON",
  keys: "an array of a map's keys, and an array has no keys",
  asc: "a sort key spec for sortBy/orderBy, not an expression",
  desc: "a sort key spec for sortBy/orderBy, not an expression",
  ...Object.fromEntries(["any", "anyLast", "argMax", "argMin", "corr", "count", "cov", "ewm", "first", "groupArray", "groupUniqArray", "last", "max", "mean", "median", "min", "nunique", "quantile", "quantiles", "std", "stringAgg", "sum", "sumOrNull", "topK", "var", "wavg"].map((name) => [name, "a reduction, whose argument is a row expression and not a reduction (S4)"])),
};

test("L13 [fixture]: nested row operators grow generated SQL linearly in nesting depth", async () => {
  const listed = new Set(Object.values((await import("../spec/data/types.json", { with: { type: "json" } })).default.operators.row).flat() as string[]);
  // Complete against the guide, with no stale entries.
  for (const name of listed) assert.ok(name in NESTED || name in NOT_NESTED, `guide lists ${name}() on a row expression: add it to NESTED or explain why in NOT_NESTED`);
  for (const name of [...Object.keys(NESTED), ...Object.keys(NOT_NESTED), ...TAKES_EXPRESSION]) assert.ok(listed.has(name), `${name} is not listed as a row operator in the guide`);
  for (const name of TAKES_EXPRESSION) assert.ok((NESTED[name] ?? []).some((recipe) => recipe.side === "argument") || name in ARGUMENT_NOT_NESTED, `${name}() accepts an expression argument: add an argument-side recipe or explain why in ARGUMENT_NOT_NESTED`);
  for (const name of Object.keys(ARGUMENT_NOT_NESTED)) assert.ok((TAKES_EXPRESSION as readonly string[]).includes(name), `${name} is not in TAKES_EXPRESSION`);
  // Include eventTime and tieBreakSeq so order-dependent operations have a total order (S1).
  const table: any = chdf.tableRef("x", "y", { n: t.Nullable(t.Int32), i: t.Int32, f: t.Float64, nf: t.Nullable(t.Float64), d: t.Decimal(18, 4), z: t.Decimal(18, 0), w: t.Decimal(76, 4), b: t.Bool, nb: t.Nullable(t.Bool), s: t.String, day: t.Date, d32: t.Date32, at: t.DateTime("UTC"), a: t.Array(t.Int32) }).withRoles({ eventTime: "at", tieBreakSeq: "i" });
  const model = chdf.catalog(snapshotOf([snapshotTable("x", "y", [["n", "Nullable(Int32)"], ["i", "Int32"], ["f", "Float64"], ["nf", "Nullable(Float64)"], ["d", "Decimal(18, 4)"], ["z", "Decimal(18, 0)"], ["w", "Decimal(76, 4)"], ["b", "Bool"], ["nb", "Nullable(Bool)"], ["s", "String"], ["day", "Date"], ["d32", "Date32"], ["at", "DateTime('UTC')"], ["a", "Array(Int32)"]])]));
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
      // Linear check: levels 8..16 should add roughly the same chars/level as levels 4..8 (with headroom for
      // parameter name digit growth); duplicating an operand doubles SQL size at each level.
      const [early, late] = [(length[1]! - length[0]!) / 4, (length[2]! - length[1]!) / 8];
      grown.push(`${what} ${late.toFixed(0)}/level`);
      if (late > 1.5 * early + 4) faster.push(`${what} grows ${early.toFixed(0)} chars/level from depth 4..8 and ${late.toFixed(0)} chars/level from 8..16: lengths ${length.join(", ")}`);
    });
  }
  if (process.env["CHDF_NEST_REPORT"]) console.log(`nested: ${grown.join("; ")}\nrefused today: ${refused.join(", ")}`);
  assert.deepEqual(faster, [], "every nested operator must grow SQL linearly");
  // Ensure S27 list tests (which previously doubled, decision 0040) are actually measured.
  assert.ok(grown.some((g) => g.startsWith("isIn() #1 ")) && grown.some((g) => g.startsWith("isIn() #2 ")), `nested: ${grown.join("; ")}; refused today: ${refused.join(", ")}`);
});

test("§10 source map [fixture]: reading map is linear in SQL size, lazily computes path on access, and preserves path across copies", () => {
  // Eagerly computing every path is quadratic in chain depth, so paths are computed lazily on read (decision 0039).
  const chain = (n: number): typeof trades => {
    let frame = trades;
    for (let i = 0; i < n; i++) frame = frame.sortBy("ts").limit(1000 + i);
    return frame;
  };
  const [small, large] = [chain(250), chain(4000)];
  linear("reading map", 16, () => small.sql().map, () => large.sql().map);
  const q = large.sql();
  // The innermost entry at the end of the SQL is the outermost limit at root; the table entry is the scan 8,000 levels deep.
  const innermost = (offset: number) => q.map.filter((e) => e.range[0] <= offset && offset < e.range[1]).reduce((a, b) => (b.range[0] >= a.range[0] && b.range[1] <= a.range[1] ? b : a));
  assert.deepEqual(innermost(q.sql.length - 1).path, ["root"]);
  const table = innermost(q.sql.indexOf("`market`.`trades`"));
  assert.equal(table.path.length, 8001);
  assert.equal(table.verb, 0);
  // Own enumerable getter caches its array and survives JSON serialization, object spread, and structuredClone.
  assert.equal(table.path, table.path);
  assert.deepEqual(Object.keys(table), ["path", "verb", "range"]);
  for (const copy of [JSON.parse(JSON.stringify(table)), { ...table }, structuredClone(table)]) assert.deepEqual(copy.path, table.path);
});

// ---- L15: one canonical form, one hash ------------------------------------------------

test("L15 [fixture]: canonical JSON sorts object keys in UTF-16 code-unit order (including integer-like keys)", () => {
  // No node this version builds has user-chosen object keys (names live in arrays, spec §3.1 rule 2),
  // but contracts allow such objects so canonicalize() must still sort keys by code unit.
  const keyed = { irVersion: "0.5.0", root: { kind: "annotate", units: { b: 1, "2024": 2, a: 3, "10": 4, "9": 5, "-1": 6, "01": 7, é: 8, Z: 9, "": 10, "1e3": 11 } } } as unknown as Plan;
  assert.deepEqual(Object.keys((keyed.root as unknown as { units: object }).units).slice(0, 3), ["9", "10", "2024"], "JavaScript enumerates integer-like keys first in numeric order");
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

test("L15 [fixture]: equivalent plans produce identical canonical bytes, hashes, and SQL across processes, timezones, and locales", () => {
  const script = new URL("./ways.ts", import.meta.url).pathname;
  const ask = (args: string[], more: { input?: string; env?: Record<string, string>; flags?: string[] } = {}): Record<string, Told> => {
    const run = spawnSync(process.execPath, [...(more.flags ?? []), script, ...args], { encoding: "utf8", maxBuffer: 1 << 26, input: more.input ?? "", env: { ...process.env, ...more.env } });
    assert.equal(run.status, 0, run.stderr);
    return JSON.parse(run.stdout) as Record<string, Told>;
  };
  // Each process builds an equivalent spelling under a different timezone, locale, and V8 hash seed.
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
  assert.equal(new Set(names.map((name) => told[0]![name]!.hash)).size, names.length, "different plans must have different hashes");

  // Also check every spelling in the current process.
  for (const [name, spellings] of Object.entries(ways)) {
    assert.ok(spellings.length >= 2, name);
    for (const spell of spellings) {
      const plan = spell().toIR();
      assert.deepEqual({ bytes: canonicalize(plan), hash: planHash(plan) }, { bytes: told[0]![name]!.bytes, hash: told[0]![name]!.hash }, name);
    }
  }

  // Built in one process, loaded in another: identical bytes, hash, and SQL.
  const loaded = ask(["load"], { input: JSON.stringify(Object.fromEntries(names.map((name) => [name, told[0]![name]!.bytes]))), env: { TZ: "Australia/Lord_Howe" }, flags: ["--hash-seed=99"] });
  for (const name of names) assert.deepEqual(loaded[name], told[0]![name], name);
});

test("L15 [fixture]: distinct plan structures produce distinct hashes", () => {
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

/** Verifies determinism and round-trip identity across build, loadPlan, and canonical source. Returns an error message or undefined. */
function sameEveryWay(steps: readonly Step[]): string | undefined {
  const [first, second] = [apply(steps), apply(steps)];
  const plan = first.toIR();
  const bytes = canonicalize(plan);
  const hash = planHash(plan);
  const compiled = JSON.stringify(first.sql());
  if (canonicalize(second.toIR()) !== bytes || planHash(second.toIR()) !== hash) return "building twice produced different canonical bytes or hashes";
  if (JSON.stringify(second.sql()) !== compiled) return "building twice produced different compiled SQL";
  if (bytes !== JSON.stringify(sortedCopy(plan))) return "canonical form does not match key-sorted JSON";
  for (const [how, input] of [["from canonical bytes", bytes], ["from parsed JSON", JSON.parse(bytes)], ["with reversed keys", reversed(JSON.parse(bytes))]] as const) {
    let loaded: Plan;
    try {
      loaded = loadPlan(input, ANY_SIZE);
    } catch (error) {
      return `loading ${how} failed: ${String(error)}`;
    }
    if (canonicalize(loaded) !== bytes) return `loading ${how} changed canonical bytes`;
    if (planHash(loaded) !== hash) return `loading ${how} changed planHash`;
    if (JSON.stringify(compile(loaded.root as never, orderSources, bindingsOf({ steps }))) !== compiled) return `loading ${how} changed compiled SQL, params, or settings`;
  }
  // Round-tripping through canonical source text (spec §5.4) must yield the exact same plan and compilation.
  const text = toSource(plan as never);
  const read = parseSource(text, ANY_SIZE);
  if (canonicalize(read) !== bytes || planHash(read) !== hash) return `round-tripping through canonical source changed plan:\n${text}`;
  if (toSource(read) !== text) return "round-tripping through canonical source changed source text";
  if (JSON.stringify(compile(read.root as never, orderSources, bindingsOf({ steps }))) !== compiled) return "round-tripping through canonical source changed compiled SQL, params, or settings";
  return undefined;
}

/** Shrinks a failing chain by removing steps one at a time while preserving validity and failure. */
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
        // Removing that step invalidated a later step referencing a column it created.
      }
      if (failed) least = without;
    }
  }
  return least;
}

test("L15 [property]: generated plans keep identical canonical bytes, hash, source, and SQL across build and load round-trips", () => {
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
  assert.deepEqual([...kinds].sort(), ["agg", "assign", "bind", "distinct", "distinctValues", "drop", "expect", "filter", "last", "limit", "pipe", "rename", "select", "selectAs", "sortBy", "valueCounts"], "generator must cover every verb");
  assert.ok(verbs > 3000, `${verbs} verbs over 400 plans`);
  // Sanity-check shrink(): a predicate failing on any chain containing drop must shrink to just that drop.
  for (let seed = 1; !withDrop && seed <= 400; seed++) {
    const steps = generate(seed, 20);
    if (steps[0]?.verb === "drop" && steps.length > 10) withDrop = steps;
  }
  assert.ok(withDrop, "found a chain opening with drop of length > 10");
  const least = shrink(withDrop, (steps) => (apply(steps) && steps.some((step) => step.verb === "drop") ? "has a drop" : undefined));
  assert.deepEqual(least.map((step) => step.verb), ["drop"]);
});

test("L13, L11 [fixture]: compiler bounds deep built expressions, rejects unknown drop/rename columns on loaded plans, and rejects ill-formed Enum labels (#96, decision 0116)", () => {
  // 1. Loaded plans with unknown drop/rename column names fail compile() with E-NAME.
  const scan = { kind: "scan", database: "market", table: "trades", final: false };
  const badDrop = loadPlan({ irVersion: "0.5.0", root: { kind: "drop", source: scan, names: ["no_such_col"] } }, SAFE);
  assert.throws(() => compile(badDrop.root as never, tradeSources, new Map()), /E-NAME/);
  const badRename = loadPlan({ irVersion: "0.5.0", root: { kind: "rename", source: scan, pairs: [["no_such_col", "alias"]] } }, SAFE);
  assert.throws(() => compile(badRename.root as never, tradeSources, new Map()), /E-NAME/);

  // 2. Built chains of 4,000 verbs compile without stack overflow; built expressions deeper than MAX_EXPR_DEPTH fail with E-IR (never RangeError).
  const tbl = chdf.tableRef("db", "t", { x: t.Int64 });
  let deepChain = tbl;
  for (let i = 0; i < 4000; i++) deepChain = deepChain.filter((r) => r.x.gt(i));
  assert.ok(deepChain.sql().sql.length > 0, "4,000-verb chain compiles stack-free");

  const okExpr = tbl.assign((r) => {
    let e = r.x;
    for (let i = 0; i < MAX_EXPR_DEPTH - 2; i++) e = e.add(1);
    return { y: e };
  });
  assert.ok(okExpr.sql().sql.length > 0, "expression within MAX_EXPR_DEPTH compiles");

  const tooDeepExpr = tbl.assign((r) => {
    let e = r.x;
    for (let i = 0; i < MAX_EXPR_DEPTH + 10; i++) e = e.add(1);
    return { y: e };
  });
  assert.throws(
    () => tooDeepExpr.sql(),
    (err: unknown) => err instanceof ChdfError && err.code === "E-IR",
    "expression exceeding MAX_EXPR_DEPTH must fail cleanly with E-IR instead of RangeError",
  );

  // 3. t.Enum rejects lone surrogates (variadic & map) and out-of-range Enum16 label counts with E-TYPE.
  assert.throws(() => t.Enum("\uD800"), (err: unknown) => err instanceof ChdfError && err.code === "E-TYPE");
  assert.throws(() => t.Enum({ "\uDC00": 1 }), (err: unknown) => err instanceof ChdfError && err.code === "E-TYPE");
  assert.throws(() => t.Enum16({ a: 32768 }), (err: unknown) => err instanceof ChdfError && err.code === "E-TYPE");
  assert.throws(
    () => t.Enum(...Array.from({ length: 32768 }, (_, i) => `l${i}`)),
    (err: unknown) => err instanceof ChdfError && err.code === "E-TYPE",
  );
});

test("L11, S25 [fixture]: loadPlan safe mode accepts str.replaceRegex with String literals, params, or expressions (decision 0184, #459) and keeps constant-only str.extract/str.split strict", () => {
  const litPlan = JSON.parse(canonicalize(trades.select((r) => ({ s: r.symbol.str.upper().str.replaceRegex("[^A-Z0-9]", "") })).toIR()));
  const paramPlan = JSON.parse(canonicalize(trades.select((r) => ({ s: r.symbol.str.replaceRegex(param("pat"), param("rep")) })).toIR()));
  assert.equal(outcome(litPlan, SAFE), "loaded");
  assert.equal(outcome(paramPlan, SAFE), "loaded");

  // Decision 0184: str.replaceRegex accepts String expressions for both pattern and replacement (verified on ClickHouse 26.8 & 26.12).
  const dynPat = JSON.parse(JSON.stringify(litPlan));
  dynPat.root.exprs[0][1].args[1] = { kind: "col", name: "symbol" };
  assert.equal(outcome(dynPat, SAFE), "loaded");
  assert.doesNotThrow(() => compile(loadPlan(dynPat, SAFE).root as never, tradeSources, new Map()));

  const dynRep = JSON.parse(JSON.stringify(litPlan));
  dynRep.root.exprs[0][1].args[2] = { kind: "col", name: "symbol" };
  assert.equal(outcome(dynRep, SAFE), "loaded");
  assert.doesNotThrow(() => compile(loadPlan(dynRep, SAFE).root as never, tradeSources, new Map()));

  // Non-String parameters or columns in str.replaceRegex fail with E-TYPE on compile; wrong arity fails loadPlan with E-IR.
  const badIntParam = JSON.parse(JSON.stringify(litPlan));
  badIntParam.root.exprs[0][1].args[1] = { kind: "param", name: "p", type: "Int64" };
  assert.throws(() => compile(loadPlan(badIntParam, SAFE).root as never, tradeSources, new Map([["p", 1n]])), (e: ChdfError) => e.code === "E-TYPE");

  const badIntRepCol = JSON.parse(JSON.stringify(litPlan));
  badIntRepCol.root.exprs[0][1].args[2] = { kind: "col", name: "qty" };
  assert.throws(() => compile(loadPlan(badIntRepCol, SAFE).root as never, tradeSources, new Map()), (e: ChdfError) => e.code === "E-TYPE");

  const badArity = JSON.parse(JSON.stringify(litPlan));
  badArity.root.exprs[0][1].args.pop();
  assert.equal(outcome(badArity, SAFE), "E-IR");

  // Constant-only regex/split built-ins (str.extract, str.extractAll, str.split) still reject column expressions and non-String params in loadPlan.
  for (const name of ["str.extract", "str.extractAll", "str.split"] as const) {
    const base = JSON.parse(canonicalize(trades.select((r) => ({ s: (r.symbol.str as any)[name.slice(4)]("a") })).toIR()));
    assert.equal(outcome(base, SAFE), "loaded");
    const colArg = JSON.parse(JSON.stringify(base));
    colArg.root.exprs[0][1].args[1] = { kind: "col", name: "symbol" };
    assert.equal(outcome(colArg, SAFE), "E-IR");
    const intParam = JSON.parse(JSON.stringify(base));
    intParam.root.exprs[0][1].args[1] = { kind: "param", name: "p", type: "Int64" };
    assert.equal(outcome(intParam, SAFE), "E-IR");
  }
});

test("L11, L13 [fixture]: loadPlan validates subquery() in safe mode and enforces MAX_NODES/MAX_DEPTH across nested subplans (#495)", () => {
  const acct = chdf.tableRef("market", "acct_load", { account_no: t.String, period: t.UInt32, balance: t.Int64 });
  const valid = JSON.parse(canonicalize(acct.filter((r) => r.period.eq(subquery(acct.agg((x) => ({ m: x.period.max() }))))).toIR()));
  assert.equal(outcome(valid, SAFE), "loaded");

  // Unsafe raw node inside a subquery subplan is rejected in safe mode (L11).
  const withRaw = JSON.parse(JSON.stringify(valid));
  withRaw.root.predicates[0].rhs.plan.measures[0][1] = { kind: "raw", sql: "1" };
  assert.equal(outcome(withRaw, SAFE), "E-IR");

  // Nested subqueries exceeding MAX_DEPTH fail with E-IR (L13).
  let subRoot: unknown = valid.root.predicates[0].rhs.plan;
  for (let i = 0; i < MAX_DEPTH; i++) {
    subRoot = {
      kind: "filter",
      source: { kind: "scan", database: "market", table: "acct_load" },
      predicates: [{ kind: "bin", op: "EQ", lhs: { kind: "col", name: "period" }, rhs: { kind: "subquery", plan: subRoot } }],
    };
  }
  assert.equal(outcome({ v: "0.5", root: subRoot }, { mode: "safe", maxNodes: 1e9 }), "E-IR");

  // Subquery node budget counts toward MAX_NODES (L13).
  const many = { ...valid, root: { ...valid.root, predicates: Array.from({ length: 12 }, () => valid.root.predicates[0]) } };
  assert.equal(outcome(many, { mode: "safe", maxNodes: 20, maxDepth: 1e9 }), "E-IR");
});

test("L11, S15, S25 [fixture]: loadPlan safe mode round-trips calendar primitives and enforces schema/compile checks (#510)", () => {
  const cal = chdf.tableRef("market", "cal_load_510", {
    d: t.Date,
    d32: t.Date32,
    ts: t.DateTime64(3, "America/New_York"),
    unzoned: t.DateTime(),
    n: t.Int32,
  });
  const q = cal
    .filter((r) => r.d32.ge(chdf.lit("2026-03-31", t.Date32).addMonths(-1)))
    .select((r) => ({
      ldm_d: r.d.lastDayOfMonth(),
      eom_d32: r.d32.isEndOfMonth(),
      soq_ts: r.ts.startOfQuarter({ tz: "UTC" }),
      am_param: r.d32.addMonths(param("m")),
      ad_col: r.ts.addDays(r.n),
    }));
  const bytes = canonicalize(q.toIR());
  const loaded = loadPlan(bytes, SAFE);
  assert.equal(canonicalize(loaded), bytes);
  assert.equal(planHash(loaded), planHash(q.toIR()));
  const calSources = new Map([[sourceKey("market", "cal_load_510"), (cal as unknown as { cols: readonly Col[] }).cols]]);
  assert.deepEqual(compile(loaded.root as never, calSources, new Map([["m", -1]])), q.bind({ m: -1 }).sql() as unknown);

  // Invalid builtin options fail loadPlan with E-IR.
  const badOpt = JSON.parse(bytes);
  badOpt.root.exprs[0][1].options = { bogus: "x" };
  assert.equal(outcome(badOpt, SAFE), "E-IR");

  const badTz = JSON.parse(bytes);
  badTz.root.exprs[2][1].options = { tz: "Invalid Zone" };
  assert.equal(outcome(badTz, SAFE), "E-IR");

  // Extra positional arg to lastDayOfMonth or missing offset arg to addMonths fails loadPlan with E-IR.
  const extraArg = JSON.parse(bytes);
  extraArg.root.exprs[0][1].args.push({ kind: "lit", type: "Int64", value: "1" });
  assert.equal(outcome(extraArg, SAFE), "E-IR");

  const missingArg = JSON.parse(bytes);
  missingArg.root.exprs[3][1].args = [{ kind: "col", name: "d32" }];
  assert.equal(outcome(missingArg, SAFE), "E-IR");

  // S15: tz on Date or unzoned DateTime loaded via IR still compiles with E-TYPE.
  const dateWithTz = JSON.parse(bytes);
  dateWithTz.root.exprs[0][1].options = { tz: "UTC" };
  const loadedDateTz = loadPlan(dateWithTz, SAFE);
  assert.throws(() => compile(loadedDateTz.root as never, calSources, new Map([["m", -1]])), /E-TYPE/);
});

test("L11, L15 [fixture]: (§8.1, §8.2, §8.3) loadPlan, parseOverlay, and catalog() validate dual-clock recordedAt, vintagePolicy, recordedAsOf, and asofJoin options", async () => {
  const { parseOverlay } = await import("../src/pull.ts");
  const left = chdf.tableRef("market", "dc_load_l", {
    sym: t.String,
    ts: t.DateTime64(3, "UTC"),
    rec_at: t.DateTime64(3, "UTC"),
    decision_rec: t.DateTime64(3, "UTC"),
    px: t.Float64,
  }).withRoles({ entityKeys: ["sym"], eventTime: "ts", knownAt: { column: "ts" }, recordedAt: { column: "rec_at", collapsed: true } });
  const right = chdf.tableRef("market", "dc_load_r", {
    sym: t.String,
    ts: t.DateTime64(3, "UTC"),
    r_rec: t.DateTime64(3, "UTC"),
    seq: t.UInt64,
    bid: t.Float64,
  }).withRoles({ entityKeys: ["sym"], eventTime: "ts", knownAt: { column: "ts" }, recordedAt: { column: "r_rec" } });

  const localSources = new Map([
    [sourceKey("market", "dc_load_l"), (left as unknown as { cols: readonly Col[] }).cols],
    [sourceKey("market", "dc_load_r"), (right as unknown as { cols: readonly Col[] }).cols],
  ]);

  const plans = [
    left.expect(chdf.law.causal({ recordedAsOf: "decision_rec", vintagePolicy: "allowBackfill" }), { assume: true }),
    left.join(right, { on: "sym", how: "left", knownAt: "later", recordedAt: "later", suffix: "_r" }),
    left.asofJoin(right, { on: "sym", time: ["ts", "ts"], tieBreak: "seq", recordedAt: { left: "rec_at", right: "r_rec", allowExact: false }, suffix: "_r" }),
    left.asofJoin(right, { on: "sym", time: ["ts", "ts"], tieBreak: "unique", recordedAt: { right: "r_rec", cutoff: param("rec_cutoff"), allowExact: true }, suffix: "_r" }),
  ];

  for (const [i, frame] of plans.entries()) {
    const plan = frame.toIR();
    const bytes = canonicalize(plan);
    const loaded = loadPlan(bytes, SAFE);
    assert.equal(canonicalize(loaded), bytes);
    assert.equal(planHash(loaded), planHash(plan));
    const binds = i === 3 ? new Map([["rec_cutoff", "2026-10-05T14:00:00Z"]]) : new Map();
    const bound = i === 3 ? frame.bind({ rec_cutoff: "2026-10-05T14:00:00Z" }) : frame;
    assert.deepEqual(compile(loaded.root as never, localSources, binds), bound.sql() as unknown);
  }

  // Invalid vintagePolicy (including non-canonical "strict" which must be omitted) & invalid recordedAt specs fail E-IR.
  const expIr = JSON.parse(canonicalize(plans[0]!.toIR()));
  for (const badPolicy of ["strict", "lax", 123]) {
    const mutated = JSON.parse(JSON.stringify(expIr));
    mutated.root.laws[0].law.vintagePolicy = badPolicy;
    assert.equal(outcome(mutated, SAFE), "E-IR", String(badPolicy));
  }
  const badRecordedAnnotate = JSON.parse(canonicalize(left.toIR()));
  badRecordedAnnotate.root.roles.recordedAt = { column: "rec_at", collapsed: false };
  assert.equal(outcome(badRecordedAnnotate, SAFE), "E-IR");

  const badAsofPair = JSON.parse(canonicalize(plans[2]!.toIR()));
  const bothFields = JSON.parse(JSON.stringify(badAsofPair));
  bothFields.root.recordedAt.cutoff = { kind: "lit", type: "DateTime64(3, 'UTC')", value: "1791208800000" };
  assert.equal(outcome(bothFields, SAFE), "E-IR");
  const missingAllowExact = JSON.parse(JSON.stringify(badAsofPair));
  delete missingAllowExact.root.recordedAt.allowExact;
  assert.equal(outcome(missingAllowExact, SAFE), "E-IR");
  const rawCutoff = JSON.parse(canonicalize(plans[3]!.toIR()));
  rawCutoff.root.recordedAt.cutoff = { kind: "raw", parts: [{ text: "now64()" }] };
  assert.equal(outcome(rawCutoff, SAFE), "E-IR");

  // parseOverlay + catalog({ roles }) validate Roles.recordedAt
  const validOverlay = parseOverlay({
    schema_version: "core-chdf-overlay/v1",
    annotations: [{ database: "market", table: "dc_load_l", roles: { recordedAt: { column: "rec_at", collapsed: true } } }],
  });
  assert.deepEqual(validOverlay.annotations![0]!.roles.recordedAt, { column: "rec_at", collapsed: true });
  assert.throws(() => parseOverlay({ schema_version: "core-chdf-overlay/v1", annotations: [{ database: "market", table: "dc_load_l", roles: { recordedAt: { column: "rec_at", collapsed: false } } }] }), /E-TYPE/);

  const goodSnap = snapshotOf([{ ...snapshotTable("m", "tbl", [["ts", "DateTime64(3, 'UTC')"], ["rec", "DateTime64(3, 'UTC')"], ["x", "Int64"]]), roles: { inferred: {}, annotated: { eventTime: "ts", recordedAt: { column: "rec" } } } }]);
  assert.deepEqual((chdf.catalog(goodSnap) as any).db.m.tbl.roles().roles.recordedAt, { column: "rec" });
  const badMissingCol = snapshotOf([{ ...snapshotTable("m", "tbl", [["ts", "DateTime64(3, 'UTC')"], ["x", "Int64"]]), roles: { inferred: {}, annotated: { recordedAt: { column: "rec" } } } }]);
  assert.throws(() => chdf.catalog(badMissingCol), /E-IR/);
  const badInferredRec = snapshotOf([{ ...snapshotTable("m", "tbl", [["ts", "DateTime64(3, 'UTC')"], ["rec", "DateTime64(3, 'UTC')"], ["x", "Int64"]]), roles: { inferred: { recordedAt: { column: "rec" } }, annotated: {} } }]);
  assert.throws(() => chdf.catalog(badInferredRec), /E-IR/);
  assert.throws(
    () => (chdf.catalog(snapshotOf([snapshotTable("m", "tbl", [["ts", "DateTime64(3, 'UTC')"], ["x", "Int64"]])])) as any).annotate([{ database: "m", table: "tbl", roles: { recordedAt: { column: "rec" } } }]),
    /E-NAME/,
  );
});

test("§8.1, §8.3, L11 [fixture]: loadPlan validates Roles.concordance, law.between, and law.matches cleanly and rejects invalid shapes in safe mode (#513)", () => {
  const f = chdf
    .tableRef("fin", "positions", { fund_id: t.String, rate: t.Float64 })
    .withRoles({ concordance: true, identifiers: [["fund_id", { scheme: "fund" }]] })
    .expect(chdf.law.between("rate", 0, 0.25, { minExclusive: true }), { check: true })
    .expect(chdf.law.matches("fund_id", "^fund:[a-z0-9_.-]+$"), { assume: true });
  const raw = JSON.parse(canonicalize(f.toIR()));
  assert.equal(outcome(raw, SAFE), "loaded");

  // Reject reversed bounds, non-boolean concordance, and missing matches pattern:
  const betweenIdx = raw.root.laws.findIndex((entry: { law: { kind: string } }) => entry.law.kind === "between");
  const matchesIdx = raw.root.laws.findIndex((entry: { law: { kind: string } }) => entry.law.kind === "matches");
  assert.ok(betweenIdx >= 0 && matchesIdx >= 0);

  const badBounds = JSON.parse(JSON.stringify(raw));
  badBounds.root.laws[betweenIdx].law.min = 1;
  assert.equal(outcome(badBounds, SAFE), "E-IR");

  const emptyExclusive = JSON.parse(JSON.stringify(raw));
  emptyExclusive.root.laws[betweenIdx].law.max = 0;
  assert.equal(outcome(emptyExclusive, SAFE), "E-IR");

  const badConcordance = JSON.parse(JSON.stringify(raw));
  badConcordance.root.source.roles.concordance = "yes";
  assert.equal(outcome(badConcordance, SAFE), "E-IR");

  const missingMatchPattern = JSON.parse(JSON.stringify(raw));
  delete missingMatchPattern.root.laws[matchesIdx].law.pattern;
  assert.equal(outcome(missingMatchPattern, SAFE), "E-IR");
});

test("L11 [fixture]: loadPlan validates argMax/argMin arity, rejects distinct and non-comparable keys, and round-trips canonical IR (#511)", () => {
  const quotes = chdf.tableRef("market", "quotes_load_511", {
    sym: t.String,
    series: t.String,
    ts: t.DateTime64(3, "UTC"),
    val: t.Nullable(t.Decimal(18, 4)),
    tags: t.Array(t.String),
  });
  const q = quotes.groupBy("sym").agg((r) => ({
    one: r.val.argMax(r.ts).where(r.val.gt(0)),
    two: r.val.argMin([r.series.eq("DGS10"), r.ts]),
  }));
  const bytes = canonicalize(q.toIR());
  const loaded = loadPlan(bytes, SAFE);
  assert.equal(canonicalize(loaded), bytes);
  assert.equal(planHash(loaded), planHash(q.toIR()));
  const srcMap = new Map([[sourceKey("market", "quotes_load_511"), (quotes as unknown as { cols: readonly Col[] }).cols]]);
  assert.deepEqual(compile(loaded.root as never, srcMap, new Map()), q.sql() as unknown);

  // < 2 args in agg node fails loadPlan with E-IR.
  const tooFew = JSON.parse(bytes);
  tooFew.root.measures[0][1].args = [{ kind: "col", name: "val" }];
  assert.equal(outcome(tooFew, SAFE), "E-IR");

  // distinct: true on argMax/argMin compiles to E-COMBO (rejected by pass 1 even on raw IR).
  const badDistinct = JSON.parse(bytes);
  badDistinct.root.measures[0][1].distinct = true;
  const loadedDist = loadPlan(badDistinct, SAFE);
  assert.throws(() => compile(loadedDist.root as never, srcMap, new Map()), (e: ChdfError) => e.code === "E-COMBO");

  // Non-comparable key in IR fails compile with E-TYPE.
  const badKey = JSON.parse(bytes);
  badKey.root.measures[0][1].args[1] = { kind: "col", name: "tags" };
  const loadedKey = loadPlan(badKey, SAFE);
  assert.throws(() => compile(loadedKey.root as never, srcMap, new Map()), (e: ChdfError) => e.code === "E-TYPE");
});

test("L11, S15, S27 [fixture]: (#529) loadPlan/canonicalize/compile validates calendar primitives, tz options, calendar dt.diff, and temporal casts", () => {
  const cal = chdf.tableRef("market", "cal_load_529", {
    d: t.Date,
    d32: t.Date32,
    ts: t.DateTime64(3, "UTC"),
    unz: t.DateTime(),
  });
  const q = cal.select((r) => ({
    sow: r.d.startOfWeek(),
    som: r.ts.startOfMonth({ tz: "America/New_York" }),
    soy: r.d32.startOfYear(),
    eoq: r.d.endOfQuarter(),
    eoy: r.ts.endOfYear({ tz: "UTC" }),
    ay: r.unz.addYears(1, { tz: "UTC" }),
    aw: r.unz.addWeeks(-2, { tz: "America/New_York" }),
    dm: r.ts.dt.diff(chdf.now(), "mo", { tz: "UTC" }),
    c: r.ts.cast(t.Date32),
  }));
  const bytes = canonicalize(q.toIR());
  const loaded = loadPlan(bytes, SAFE);
  assert.equal(canonicalize(loaded), bytes);
  const srcMap = new Map([[sourceKey("market", "cal_load_529"), (cal as unknown as { cols: readonly Col[] }).cols]]);
  assert.deepEqual(compile(loaded.root as never, srcMap, new Map()), q.sql() as unknown);

  // Refused temporal cast node in loaded IR still throws E-CAPABILITY on compile.
  const badCast = JSON.parse(bytes);
  badCast.root.exprs[8][1] = { kind: "cast", arg: { kind: "col", name: "unz" }, to: "Date32" };
  const loadedBadCast = loadPlan(badCast, SAFE);
  assert.throws(() => compile(loadedBadCast.root as never, srcMap, new Map()), (e: ChdfError) => e.code === "E-CAPABILITY");

  // Unknown unit or tz on fixed dt.diff unit fails loadPlan/compile cleanly.
  const badTzOnFixed = JSON.parse(bytes);
  badTzOnFixed.root.exprs[7][1].options = { unit: "h", tz: "UTC" };
  const loadedBadDiff = loadPlan(badTzOnFixed, SAFE);
  assert.throws(() => compile(loadedBadDiff.root as never, srcMap, new Map()), (e: ChdfError) => e.code === "E-TYPE");
});

test("L11, L13, L15 [fixture]: (decision 0193, #580) loadPlan safe mode validates and rejects malformed sample, unpivot, rollup/cube, centered roll, quantiles, topK, and windowFunnel IR", () => {
  const tbl = chdf.tableRef("market", "wave4_580", {
    sym: t.String,
    venue: t.String,
    ts: t.DateTime64(3, "UTC"),
    id: t.UInt64,
    px: t.Float64,
    bid: t.Float64,
    ok: t.Bool,
  });
  const srcMap = new Map([[sourceKey("market", "wave4_580"), (tbl as unknown as { cols: readonly Col[] }).cols]]);

  const q1 = tbl
    .sample(0.2, { offset: 0.4 })
    .expect(chdf.law.unique("sym", "ts", "id"), { assume: true })
    .assign((r) => ({
      c_row: r.px.mean().roll({ preceding: 1, following: 2, by: "sym", orderBy: ["ts", "id"] }),
      c_time: r.px.mean().roll({ preceding: "1h", following: "30m", on: "ts", by: "sym" }),
    }))
    .groupBy("sym", "venue")
    .withRollup()
    .agg((r) => ({
      qs: r.px.quantiles([0.25, 0.75]),
      tk: r.venue.topK(3, { loadFactor: 4 }),
      wf: chdf.windowFunnel({ window: "1h", on: r.ts, conditions: [r.ok, r.px.gt(0)], mode: "strict_once" }),
    }));
  const bytes1 = canonicalize(q1.toIR());
  const loaded1 = loadPlan(bytes1, SAFE);
  assert.equal(canonicalize(loaded1), bytes1);
  assert.equal(planHash(loaded1), planHash(q1.toIR()));
  assert.deepEqual(compile(loaded1.root as never, srcMap, new Map()), q1.sql() as unknown);

  const q2 = tbl
    .unpivot({ columns: ["px", "bid"], nameAs: "metric", valueAs: "val" })
    .groupBy("sym", "metric")
    .withCube()
    .agg((r) => ({ s: r.val.sum() }));
  const bytes2 = canonicalize(q2.toIR());
  const loaded2 = loadPlan(bytes2, SAFE);
  assert.equal(canonicalize(loaded2), bytes2);
  assert.deepEqual(compile(loaded2.root as never, srcMap, new Map()), q2.sql() as unknown);

  // Negative scan.sample validations
  const base1 = JSON.parse(bytes1);
  for (const badSample of [
    { kind: "fraction", value: "0" },
    { kind: "fraction", value: "1.5" },
    { kind: "fraction", value: "0.5", offset: "1" },
    { kind: "fraction", value: "0.5", offset: "-0.1" },
    { kind: "rows", value: "0" },
    { kind: "rows", value: "100", offset: "-1" },
    { kind: "bogus", value: "0.5" },
  ]) {
    const m = JSON.parse(JSON.stringify(base1));
    m.root.source.source.source.sample = badSample;
    assert.equal(outcome(m, SAFE), "E-IR", JSON.stringify(badSample));
  }

  // Negative aggregate.modifier validations
  const badMod = JSON.parse(JSON.stringify(base1));
  badMod.root.modifier = "groupingSets";
  assert.equal(outcome(badMod, SAFE), "E-IR");

  const modNoKeys = JSON.parse(JSON.stringify(base1));
  modNoKeys.root.keys = [];
  assert.equal(outcome(modNoKeys, SAFE), "E-IR");

  // Negative roll.following validations
  const badRowFol = JSON.parse(JSON.stringify(base1));
  badRowFol.root.source.exprs[0][1].scope.frame.following = -1;
  assert.equal(outcome(badRowFol, SAFE), "E-IR");

  const zeroRowRoll = JSON.parse(JSON.stringify(base1));
  zeroRowRoll.root.source.exprs[0][1].scope.frame.rows = 0;
  zeroRowRoll.root.source.exprs[0][1].scope.frame.following = 0;
  assert.equal(outcome(zeroRowRoll, SAFE), "E-IR");

  const badTimeFol = JSON.parse(JSON.stringify(base1));
  badTimeFol.root.source.exprs[1][1].scope.frame.following = { kind: "fixed", ns: "0" };
  assert.equal(outcome(badTimeFol, SAFE), "E-IR");

  // Negative quantiles, topK, windowFunnel validations
  const emptyPs = JSON.parse(JSON.stringify(base1));
  emptyPs.root.measures[0][1].options.ps = [];
  assert.equal(outcome(emptyPs, SAFE), "E-IR");

  const oobPs = JSON.parse(JSON.stringify(base1));
  oobPs.root.measures[0][1].options.ps = ["1.1"];
  assert.equal(outcome(oobPs, SAFE), "E-IR");

  const badTopK = JSON.parse(JSON.stringify(base1));
  badTopK.root.measures[1][1].options.n = 0;
  assert.equal(outcome(badTopK, SAFE), "E-IR");

  const badLoadFactor = JSON.parse(JSON.stringify(base1));
  badLoadFactor.root.measures[1][1].options.loadFactor = 0;
  assert.equal(outcome(badLoadFactor, SAFE), "E-IR");

  const badWfMode = JSON.parse(JSON.stringify(base1));
  badWfMode.root.measures[2][1].options.mode = "invalid_mode";
  assert.equal(outcome(badWfMode, SAFE), "E-IR");

  const badWfArity = JSON.parse(JSON.stringify(base1));
  badWfArity.root.measures[2][1].args = [{ kind: "col", name: "ts" }];
  assert.equal(outcome(badWfArity, SAFE), "E-IR");

  const badWfWin = JSON.parse(JSON.stringify(base1));
  badWfWin.root.measures[2][1].options.window = -5;
  assert.equal(outcome(badWfWin, SAFE), "E-IR");

  // Negative unpivot validations
  const base2 = JSON.parse(bytes2);
  const emptyUnpiv = JSON.parse(JSON.stringify(base2));
  emptyUnpiv.root.source.columns = [];
  assert.equal(outcome(emptyUnpiv, SAFE), "E-IR");

  const dupUnpiv = JSON.parse(JSON.stringify(base2));
  dupUnpiv.root.source.columns = ["px", "px"];
  assert.equal(outcome(dupUnpiv, SAFE), "E-IR");

  const sameOut = JSON.parse(JSON.stringify(base2));
  sameOut.root.source.valueAs = "metric";
  assert.equal(outcome(sameOut, SAFE), "E-IR");

  const reservedOut = JSON.parse(JSON.stringify(base2));
  reservedOut.root.source.nameAs = "_chdf_bad";
  assert.equal(outcome(reservedOut, SAFE), "E-IR");
});



