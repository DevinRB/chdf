// The laws that hold before any SQL exists: L1, L2, L10, L15.

import assert from "node:assert/strict";
import { start } from "node:repl";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { canonicalize, count, param, planHash, t, tableRef } from "../src/index.ts";
import { trades } from "./fixture.ts";

test("L1 [fixture]: a frame is not thenable, and awaiting one yields the frame", async () => {
  assert.equal("then" in trades, false);
  assert.equal(await trades, trades);
  // A table with a column called `then` is still not thenable, and the column is reachable.
  const odd = tableRef("x", "y", { then: t.String, n: t.UInt8 });
  assert.equal(await odd, odd);
  assert.equal(typeof odd.c.then.eq, "function");
});

test("L2 [fixture]: the column namespace is frozen, has no prototype, and holds own data properties only", () => {
  // `__proto__` needs a computed key: as a plain key in an object literal it would set the prototype instead.
  const odd = tableRef("x", "y", { constructor: t.String, ["__proto__"]: t.String, then: t.String, c: t.String, filter: t.String, "http.route": t.String, "2024": t.UInt8 });
  assert.equal(Object.getPrototypeOf(odd.c), null);
  assert.ok(Object.isFrozen(odd.c));
  for (const [name, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(odd.c))) {
    assert.ok("value" in descriptor && !descriptor.get && !descriptor.set, `${name} is a data property`);
  }
  assert.deepEqual(Object.keys(odd.c).sort(), ["2024", "__proto__", "c", "constructor", "filter", "http.route", "then"]);
  assert.equal(odd.col("http.route"), odd.c["http.route"]);
});

test("L2 [fixture]: a schema-preserving verb reuses the namespace, and a schema-changing one shares what it did not change", () => {
  const filtered = trades.filter((r) => r.qty.gt(1)).sortBy("ts").limit(10).distinct().bind({});
  assert.equal(filtered.c, trades.c);
  const assigned = trades.assign((r) => ({ notional: r.price.mul(r.qty) }));
  assert.notEqual(assigned.c, trades.c);
  assert.equal(assigned.c.price, trades.c.price);
  assert.equal(assigned.c.symbol, trades.c.symbol);
});

test("L2 [fixture]: Node's completer offers the names of a namespace, and the namespace is as it was", async () => {
  // What Tab calls in Node's REPL. The browsers' consoles are measured in experiments/E1.
  const odd = tableRef("x", "y", { constructor: t.String, ["__proto__"]: t.String, then: t.String, ts: t.String, c: t.String, filter: t.String, "http.route": t.String, "2024": t.UInt8 });
  const before = Object.entries(Object.getOwnPropertyDescriptors(odd.c));
  const server = start({ input: new PassThrough(), output: new PassThrough(), terminal: false, prompt: "" });
  server.context.odd = odd;
  const complete = (line: string) => new Promise<string[]>((resolve, reject) => server.completer(line, (error, result) => (error || !result ? reject(error) : resolve(result[0].filter(Boolean)))));
  try {
    // After a dot a completer offers identifiers: `http.route` and `2024` are reached with brackets (spec §4.1).
    assert.deepEqual((await complete("odd.c.")).sort(), ["odd.c.__proto__", "odd.c.c", "odd.c.constructor", "odd.c.filter", "odd.c.then", "odd.c.ts"]);
    assert.deepEqual(await complete("odd.c.th"), ["odd.c.then"]);
    // The frame offers its verbs, and no column: `ts` is a column only.
    const onFrame = await complete("odd.");
    assert.ok(onFrame.includes("odd.filter") && onFrame.includes("odd.c") && !onFrame.includes("odd.ts"));
  } finally {
    server.close();
  }
  assert.ok(Object.isFrozen(odd.c));
  assert.equal(Object.getPrototypeOf(odd.c), null);
  const after = Object.entries(Object.getOwnPropertyDescriptors(odd.c));
  assert.equal(after.length, before.length);
  for (const [i, [name, descriptor]] of after.entries()) {
    assert.equal(name, before[i]![0]);
    assert.ok("value" in descriptor && descriptor.value === before[i]![1].value && !descriptor.writable && !descriptor.configurable, `${name} is the data property it was`);
  }
});

test("L10 [fixture]: building and compiling need no network, clock, randomness, timer or storage", () => {
  const saved = { fetch: globalThis.fetch, now: Date.now, random: Math.random, setTimeout: globalThis.setTimeout, setInterval: globalThis.setInterval };
  const refuse = (name: string) => () => { throw new Error(`${name} was called`); };
  try {
    Object.assign(globalThis, { fetch: refuse("fetch"), setTimeout: refuse("setTimeout"), setInterval: refuse("setInterval") });
    Date.now = refuse("Date.now");
    Math.random = refuse("Math.random");
    const q = trades
      .filter((r) => [r.symbol.eq("SPY"), r.ts.ge("2026-10-05T14:30:00Z")])
      .groupBy("side")
      .agg((r) => ({ n: count(), v: r.qty.sum() }))
      .sortBy("side")
      .sql();
    assert.match(q.sql, /^SELECT /);
    assert.equal(planHash(trades.toIR()).length, 32);
  } finally {
    Object.assign(globalThis, { fetch: saved.fetch, setTimeout: saved.setTimeout, setInterval: saved.setInterval });
    Date.now = saved.now;
    Math.random = saved.random;
  }
});

test("L15 [fixture]: the same plan built two ways compiles to the same bytes", () => {
  const one = () => trades.filter((r) => r.symbol.eq(param("s"))).filter((r) => r.qty.gt(1)).groupBy(["symbol", "side"]).agg((r) => ({ v: r.qty.sum() }));
  const big = trades.c.qty.gt(1);
  const two = () => trades.filter(trades.c.symbol.eq(param("s"))).filter(big).groupBy(["symbol", "side"]).agg(() => ({ v: trades.c.qty.sum() }));
  assert.equal(canonicalize(one().toIR()), canonicalize(two().toIR()));
  assert.equal(planHash(one().toIR()), planHash(two().toIR()));
  assert.deepEqual(one().bind({ s: "SPY" }).sql(), two().bind({ s: "SPY" }).sql());
  assert.notEqual(planHash(one().toIR()), planHash(trades.toIR()));
});

test("a frame and its expressions are immutable", () => {
  assert.ok(Object.isFrozen(trades));
  assert.ok(Object.isFrozen(trades.c.qty));
  assert.ok(Object.isFrozen(trades.toIR().root));
  assert.throws(() => { (trades as unknown as { node: unknown }).node = null; }, TypeError);
});
