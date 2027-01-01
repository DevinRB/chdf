// Pure builder laws checked before SQL execution: L1, L2, L10, L15.

import assert from "node:assert/strict";
import { start } from "node:repl";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { aggFn, canonicalize, catalog, count, lit, param, planHash, t, tableRef } from "../src/index.ts";
import { trades } from "./fixture.ts";
import { snapshotOf, table } from "./snapshots.ts";

test("L1 [fixture]: frame is not thenable and awaiting it resolves to the frame itself", async () => {
  assert.equal("then" in trades, false);
  assert.equal(await trades, trades);
  // A table containing a column named `then` is still not thenable, and the column stays accessible under `.c`.
  const odd = tableRef("x", "y", { then: t.String, n: t.UInt8 });
  assert.equal(await odd, odd);
  assert.equal(typeof odd.c.then.eq, "function");
});

test("L2 [fixture]: column namespace is frozen, null-prototype, and contains only own data properties", () => {
  // Use a computed key for `__proto__` so JS creates an own property instead of setting the prototype.
  const odd = tableRef("x", "y", { constructor: t.String, ["__proto__"]: t.String, then: t.String, c: t.String, filter: t.String, "http.route": t.String, "2024": t.UInt8 });
  assert.equal(Object.getPrototypeOf(odd.c), null);
  assert.ok(Object.isFrozen(odd.c));
  for (const [name, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(odd.c))) {
    assert.ok("value" in descriptor && !descriptor.get && !descriptor.set, `${name} must be an own data property`);
  }
  assert.deepEqual(Object.keys(odd.c).sort(), ["2024", "__proto__", "c", "constructor", "filter", "http.route", "then"]);
  assert.equal(odd.col("http.route"), odd.c["http.route"]);
});

test("L2 [fixture]: schema-preserving verbs reuse the namespace and schema-changing verbs share unchanged column refs", () => {
  const filtered = trades.filter((r) => r.qty.gt(1)).sortBy("ts").limit(10).distinct().bind({});
  assert.equal(filtered.c, trades.c);
  const assigned = trades.assign((r) => ({ notional: r.price.mul(r.qty) }));
  assert.notEqual(assigned.c, trades.c);
  assert.equal(assigned.c.price, trades.c.price);
  assert.equal(assigned.c.symbol, trades.c.symbol);
});

test("L2 [fixture]: Node REPL tab-completion lists namespace properties without mutating the namespace", async () => {
  // Exercises Node's REPL completer (browser consoles are measured separately in experiments/E1).
  const odd = tableRef("x", "y", { constructor: t.String, ["__proto__"]: t.String, then: t.String, ts: t.String, c: t.String, filter: t.String, "http.route": t.String, "2024": t.UInt8 });
  const before = Object.entries(Object.getOwnPropertyDescriptors(odd.c));
  const server = start({ input: new PassThrough(), output: new PassThrough(), terminal: false, prompt: "" });
  server.context.odd = odd;
  const complete = (line: string) => new Promise<string[]>((resolve, reject) => server.completer(line, (error, result) => (error || !result ? reject(error) : resolve(result[0].filter(Boolean)))));
  try {
    // Dot completion lists identifier-safe names; non-identifiers like `http.route` and `2024` use bracket syntax (spec §4.1).
    assert.deepEqual((await complete("odd.c.")).sort(), ["odd.c.__proto__", "odd.c.c", "odd.c.constructor", "odd.c.filter", "odd.c.then", "odd.c.ts"]);
    assert.deepEqual(await complete("odd.c.th"), ["odd.c.then"]);
    // Frame completion lists verbs and `.c`, never column names directly.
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
    assert.ok("value" in descriptor && descriptor.value === before[i]![1].value && !descriptor.writable && !descriptor.configurable, `${name} descriptor must remain unchanged`);
  }
});

test("L10 [fixture]: building and compiling queries never access network, clock, randomness, or timers", () => {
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

test("L15 [fixture]: equivalent plans built via callback or direct refs produce identical canonical IR, hash, and SQL", () => {
  const one = () => trades.filter((r) => r.symbol.eq(param("s"))).filter((r) => r.qty.gt(1)).groupBy(["symbol", "side"]).agg((r) => ({ v: r.qty.sum() }));
  const big = trades.c.qty.gt(1);
  const two = () => trades.filter(trades.c.symbol.eq(param("s"))).filter(big).groupBy(["symbol", "side"]).agg(() => ({ v: trades.c.qty.sum() }));
  assert.equal(canonicalize(one().toIR()), canonicalize(two().toIR()));
  assert.equal(planHash(one().toIR()), planHash(two().toIR()));
  assert.deepEqual(one().bind({ s: "SPY" }).sql(), two().bind({ s: "SPY" }).sql());
  assert.notEqual(planHash(one().toIR()), planHash(trades.toIR()));
});

test("frames, expressions, and IR root nodes are frozen and immutable", () => {
  assert.ok(Object.isFrozen(trades));
  assert.ok(Object.isFrozen(trades.c.qty));
  assert.ok(Object.isFrozen(trades.toIR().root));
  assert.throws(() => { (trades as unknown as { node: unknown }).node = null; }, TypeError);
});

test("L1, L10, L11 [fixture]: cross-realm Symbol.for brand guards recognize Fr and ChdfError without violating L1/L2/L10", async () => {
  const { ChdfError, isChdfError } = await import("../src/errors.ts");
  const { isFrame } = await import("../src/frame.ts");

  assert.equal(isFrame(trades), true);
  assert.equal(isFrame(null), false);
  assert.equal(isFrame({}), false);
  // Simulated cross-realm Frame branded with Symbol.for("chdf.frame")
  const foreignFrame = Object.freeze({ [Symbol.for("chdf.frame")]: true });
  assert.equal(isFrame(foreignFrame), true);
  assert.equal("then" in trades, false);
  assert.equal(Object.getPrototypeOf(trades.c), null);

  const realErr = new ChdfError("E-TYPE", "bad input", { suggestion: "fix it", verb: 1, expression: "x + 1" });
  assert.equal(realErr instanceof ChdfError, true);
  assert.equal(realErr instanceof Error, true);
  assert.equal(isChdfError(realErr), true);
  assert.equal(new Error("plain") instanceof ChdfError, false);
  assert.equal((null as unknown) instanceof ChdfError, false);
  assert.equal(isChdfError(undefined), false);

  const netErr = new ChdfError("E-NETWORK", "timeout", { retryable: true });
  assert.equal(netErr.code, "E-NETWORK");
  assert.equal(netErr.retryable, true);
  const srvErr = new ChdfError("E-SERVER", "rate limited", { httpStatus: 429, retryable: true });
  assert.equal(srvErr.httpStatus, 429);
  assert.equal(srvErr.retryable, true);
  const abortErr = new ChdfError("E-ABORTED", "cancelled", { retryable: false });
  assert.equal(abortErr.code, "E-ABORTED");
  assert.equal(abortErr.retryable, false);

  // Simulated cross-realm ChdfError branded with Symbol.for("chdf.error")
  const foreignErr = Object.assign(new Error("E-OFFLINE: offline"), {
    [Symbol.for("chdf.error")]: true,
    code: "E-OFFLINE",
    suggestion: "connect first",
  });
  assert.equal(isChdfError(foreignErr), true);
  assert.equal(foreignErr instanceof ChdfError, true);

  // Subclass instanceof still respects its own prototype chain
  class SubChdfError extends ChdfError {}
  const sub = new SubChdfError("E-TYPE", "sub");
  assert.equal(sub instanceof SubChdfError, true);
  assert.equal(sub instanceof ChdfError, true);
  assert.equal(realErr instanceof SubChdfError, false);
});

test("L1, L2, L10, L15 [fixture]: Frame.final(), lit(null, type), and aggFn.*.with() preserve builder purity, namespace identity, and deterministic planHash (decision 0136)", async () => {
  const fin = trades.final();
  assert.equal("then" in fin, false);
  assert.equal(await fin, fin);
  assert.equal(fin.c, trades.c);
  assert.equal(fin.final(), fin, "final() is idempotent on a final scan");
  assert.notEqual(planHash(fin.toIR()), planHash(trades.toIR()), "final scan has distinct planHash");

  const cat = catalog({
    ...snapshotOf([table("market", "trades", [["symbol", "String"], ["side", "String"]])]),
    functions: { scalar: [], aggregate: ["topK"] as never, combinators: [] },
  });
  const base = cat.db.market!.trades!;
  const q1 = base.final().groupBy("side").agg((r) => ({ top: aggFn.topK.with(3)(r.symbol!), missing: lit(null, t.String).min() }));
  const q2 = base.final().groupBy("side").agg((r) => ({ top: aggFn.topK.with(3)(r.symbol!), missing: lit(null, t.Nullable(t.String)).min() }));
  assert.equal(canonicalize(q1.toIR()), canonicalize(q2.toIR()));
  assert.equal(planHash(q1.toIR()), planHash(q2.toIR()));
  assert.deepEqual(q1.sql(), q2.sql());
});

test("L1, L2, L10, L15 [fixture]: Wave C3 explode(), t.JSON/jsonPath, t.Tuple/tupleAt, array builtins, windowed filter/sortBy, and collate preserve purity and determinism (decision 0139)", async () => {
  const { desc, rank } = await import("../src/index.ts");
  const tbl = tableRef("market", "c3_pure", {
    sym: t.String,
    tags: t.Array(t.String),
    payload: t.JSON,
    pair: t.Tuple(t.String, t.Int64),
  });
  const exploded = tbl.explode("tags", { as: "tag", outer: true });
  assert.equal("then" in exploded, false);
  assert.equal(await exploded, exploded);
  assert.equal(Object.getPrototypeOf(exploded.c), null);
  assert.ok(Object.isFrozen(exploded.c));
  assert.ok("tag" in exploded.c);

  const buildChain = () =>
    tbl
      .assign((r) => ({
        hasA: r.tags.arr.exists((x) => x.eq("a")),
        allOk: r.tags.arr.all((x) => x.str.len().gt(0)),
        uniq: r.tags.arr.distinct(),
        sorted: r.tags.arr.sort(),
        age: r.payload.jsonPath("user.age", t.Int64),
        k: r.pair.tupleAt(1),
      }))
      .explode("uniq", { as: "u" })
      .filter((r) => rank({ orderBy: desc("age") }).over({ by: r.sym }).le(2))
      .sortBy({ by: "sym", collate: "en" });

  const q1 = buildChain();
  const q2 = buildChain();
  assert.equal(canonicalize(q1.toIR()), canonicalize(q2.toIR()));
  assert.equal(planHash(q1.toIR()), planHash(q2.toIR()));
  assert.deepEqual(q1.sql(), q2.sql());
});

test("L10 [fixture]: synchronous manifest migration and HMAC-SHA256 signing/verification never touch network, clock, randomness, timers, or WebCrypto (decision 0142)", async () => {
  const { seal } = await import("../src/seal.ts");
  const { canonicalManifestPayload, migrateManifest, signManifest, verifyManifest, verifyManifestSignature } = await import("../src/sealed.ts");
  const saved = {
    fetch: globalThis.fetch,
    now: Date.now,
    random: Math.random,
    setTimeout: globalThis.setTimeout,
    setInterval: globalThis.setInterval,
  };
  const refuse = (name: string) => () => { throw new Error(`${name} was called`); };
  try {
    Object.assign(globalThis, { fetch: refuse("fetch"), setTimeout: refuse("setTimeout"), setInterval: refuse("setInterval") });
    Date.now = refuse("Date.now");
    Math.random = refuse("Math.random");
    const out = seal(
      { q: trades.filter((r) => r.symbol.eq(param("sym"))).select("symbol", "price") },
      { target: "endpoints", signKey: "l10-secret", signKeyId: "k-pure" },
    );
    assert.equal(out.manifest.sealVersion, "1.0");
    assert.ok(out.signature);
    assert.ok(canonicalManifestPayload(out.manifest).startsWith("chdf-manifest-v1\n"));
    const verified = verifyManifest(out.manifest, { signature: out.signature, verifyKey: "l10-secret", keyId: "k-pure" });
    const legacy = { ...JSON.parse(JSON.stringify(verified)), sealVersion: "0.5" };
    const migrated = migrateManifest(legacy);
    assert.equal(migrated.sealVersion, "1.0");
    assert.equal(migrated.migratedFrom, "0.5");
    const sig2 = signManifest(migrated, { key: "l10-secret", keyId: "k-pure" });
    assert.equal(verifyManifestSignature(migrated, sig2, { key: "l10-secret", keyId: "k-pure" }), true);
  } finally {
    Object.assign(globalThis, { fetch: saved.fetch, setTimeout: saved.setTimeout, setInterval: saved.setInterval });
    Date.now = saved.now;
    Math.random = saved.random;
  }
});

test("L17, L20 [fixture]: verifyDtsParity catches missing union members, unknown widening, missing/extra exported types, and arity drift", async () => {
  const { mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { verifyDtsParity } = await import("../tools/build.ts");

  const dir = mkdtempSync(join(tmpdir(), "chdf-dts-parity-test-"));
  try {
    const raw = join(dir, "raw.d.ts");
    const good = join(dir, "good.d.ts");
    const bad = join(dir, "bad.d.ts");
    const baseSrc = [
      `export type ObjectFormat = "Parquet" | "CSV" | "Vortex";`,
      `export interface CatalogDiff { readonly added: readonly string[]; }`,
      `export interface MigrationPlan { readonly diff: CatalogDiff; }`,
      `export interface ExtraOk { readonly id: string; }`,
      `export declare function analyzeFormula(a: string, b: number, c?: boolean): string[];`,
      `export {};`,
    ].join("\n");
    writeFileSync(raw, baseSrc, "utf8");
    writeFileSync(good, baseSrc, "utf8");
    writeFileSync(
      bad,
      [
        `export type ObjectFormat = "Parquet" | "CSV";`,
        `export interface CatalogDiff { readonly added: readonly string[]; }`,
        `export interface MigrationPlan { readonly diff: unknown; }`,
        `export interface PhantomLeak { readonly x: number; }`,
        `export declare function analyzeFormula(a: string, b: number): string[];`,
        `export {};`,
      ].join("\n"),
      "utf8",
    );

    const ok = verifyDtsParity([{ label: "good", rawDts: raw, distDts: good }]);
    assert.deepEqual(ok.problems, []);

    const drift = verifyDtsParity([{ label: "bad", rawDts: raw, distDts: bad }]).problems.join("\n");
    assert.match(drift, /literal union "ObjectFormat" drifted/);
    assert.match(drift, /property "MigrationPlan\.diff" widened to unknown/);
    assert.match(drift, /missing type exports in dist \.d\.ts: \[ExtraOk\]/);
    assert.match(drift, /extra type exports in dist \.d\.ts: \[PhantomLeak\]/);
    assert.match(drift, /value "analyzeFormula" call signature arities drifted/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

